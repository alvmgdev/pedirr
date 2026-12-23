import { BadGatewayException, HttpException } from "@nestjs/common";
import { Prisma, RequestStatus } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Infrastructure } from "../infrastructure";
import { MetadataItem, MetadataProvider } from "../metadata/provider";
import { parseItem } from "../metadata/hub";
import { ContentManager, ManagerEvent, ManagerPart, QueueItem } from "../managers/client";
import { SportarrClient } from "../managers/sportarr";
import { SportarrSettings } from "../settings/sportarr";
import { searchRetrySeconds } from "../config";
import {
  ACTIVE_QUEUE,
  addMonitoredParts,
  effectiveMonitoredParts,
  heldParts,
  isFullEventOnly,
  isOptionalPart,
  OPTIONAL_SEARCH_DAYS,
  partKey,
  partsRequestStatus,
  queuedParts,
  requiredParts,
  selectableParts,
  splitParts,
} from "../requests/parts";
import { refreshSubscribers } from "../requests/subscribers";

const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
const conflict = () =>
  new BadGatewayException({
    code: "REQUEST_METADATA_CHANGED",
    message: "Requested metadata identity or scope changed; administrator review is required",
  });
/**
 * What to log about a failed job: its code and, when the error says, why (for Hub: timeout,
 * network, upstream with the HTTP status, upstream_limit, local_limit or in_flight) and when to
 * retry. Never the message or the response, which may carry user data.
 */
export function failureDetails(error: unknown) {
  const details: { code: string; reason?: string; status?: number; retryAfterSeconds?: number } = {
    code: errorCode(error),
  };
  if (error instanceof HttpException) {
    const body = error.getResponse() as Record<string, unknown>;
    if (typeof body === "object" && body !== null) {
      if (typeof body.reason === "string" && /^[a-z_]+$/.test(body.reason)) {
        details.reason = body.reason;
      }
      if (Number.isInteger(body.status)) {
        details.status = body.status as number;
      }
      if (typeof body.retryAfterSeconds === "number") {
        details.retryAfterSeconds = body.retryAfterSeconds;
      }
    }
  }
  return details;
}
export function errorCode(error: unknown): string {
  if (error instanceof HttpException) {
    const body = error.getResponse();
    if (
      typeof body === "object" &&
      "code" in body &&
      typeof body.code === "string" &&
      /^[A-Z_]+$/.test(body.code)
    ) {
      return body.code;
    }
  }
  return "INTEGRATION_FAILED";
}
export function imported(event: ManagerEvent): boolean {
  return event.hasFile && event.files.some((file) => file.exists === true);
}
const OPTIONAL_PARTS = new Set(["post show"]);
const lower = (value: unknown) => (typeof value === "string" ? value.trim().toLowerCase() : "");

/**
 * Monitored event parts still missing a file, for one search per part.
 *
 * Sportarr's event-level automatic search grabs only the best release, which
 * keeps choosing the part already held, so an event split into parts (for
 * example Early Prelims, Prelims and Main Card) would never be completed. A
 * part search rejects releases of other parts and unlabelled releases, and
 * stops when a whole-event file exists. Parts already downloading, the
 * optional Post Show and parts excluded by event or league monitoring are
 * skipped. While a queue item of unknown part is active, nothing is searched.
 */
export function partsToSearch(
  event: ManagerEvent,
  parts: ManagerPart[],
  leagueMonitoredParts: unknown,
  activity: QueueItem[],
): string[] {
  const files = event.files.filter((file) => file.exists === true);
  if (files.length === 0) {
    return [];
  }
  const wholeEvent = files.some(
    (file) =>
      file.partNumber === 0 ||
      ((file.partNumber === null || file.partNumber === undefined) && !lower(file.partName)),
  );
  if (wholeEvent) {
    return [];
  }
  const active = activity.filter((item) => ACTIVE_QUEUE.includes(item.status));
  if (active.some((item) => !item.part)) {
    return [];
  }
  const configured =
    typeof event.monitoredParts === "string"
      ? event.monitoredParts
      : typeof leagueMonitoredParts === "string"
        ? leagueMonitoredParts
        : null;
  const monitored =
    configured === null ? null : new Set(configured.split(",").map(lower).filter(Boolean));
  const heldNames = new Set(files.map((file) => lower(file.partName)));
  const heldNumbers = new Set(files.map((file) => file.partNumber));
  const busy = new Set(active.map((item) => lower(item.part)));
  return parts
    .filter(
      (part) =>
        part.number > 0 &&
        !OPTIONAL_PARTS.has(lower(part.name)) &&
        (monitored === null || monitored.has(lower(part.name))) &&
        !heldNames.has(lower(part.name)) &&
        !heldNumbers.has(part.number) &&
        !busy.has(lower(part.name)),
    )
    .map((part) => part.name);
}
export function aggregateStatus(
  events: { available: boolean; downloading: boolean }[],
  closed: boolean,
): RequestStatus {
  if (closed && events.length > 0 && events.every((event) => event.available)) {
    return "AVAILABLE";
  }
  return events.some((event) => event.downloading) ? "DOWNLOADING" : "APPROVED";
}
type Plan = { league: MetadataItem; events: MetadataItem[]; closed: boolean };
/** Around its start an event may move or be cancelled, so Hub is read on every run. */
const NEAR_BEFORE_MS = 86400000;
const NEAR_AFTER_MS = 2 * 86400000;
/** Otherwise what Hub said is good for this long; Sportarr is still asked on every run. */
const FAR_SECONDS = 6 * 3600;
/** Whether any event is about to start, on, or just over, or has no date to tell. */
export const playsSoon = (events: MetadataItem[], now = Date.now()) =>
  events.some((event) => {
    const start = Date.parse(event.scheduledStart ?? "");
    return !(start > now + NEAR_BEFORE_MS || start < now - NEAR_AFTER_MS);
  });
export class Fulfillment {
  constructor(
    private readonly infrastructure: Infrastructure,
    private readonly metadata: MetadataProvider,
    private readonly settings: SportarrSettings,
    private readonly managerFactory: (
      config: Awaited<ReturnType<SportarrSettings["configuration"]>>,
    ) => ContentManager = (config) => new SportarrClient(config),
    // How long one run waits for Sportarr to import events it was just asked to refresh.
    private readonly importWait = { attempts: 6, delayMs: 5000 },
  ) {}
  /**
   * What Hub says of a request, read again only every few hours while nothing in it plays soon:
   * requests are checked every five minutes, and an event weeks away hardly ever changes.
   */
  private async plan(id: string, scope: Prisma.JsonValue, status: RequestStatus): Promise<Plan> {
    const { redis } = this.infrastructure;
    const key = `pedirr:request-plan:${id}`;
    const saved = await redis.get(key);
    if (saved) {
      const plan = JSON.parse(gunzipSync(Buffer.from(saved, "base64")).toString()) as Plan;
      if (!playsSoon(plan.events)) {
        return plan;
      }
    }
    const plan = await this.readPlan(scope, status);
    if (!playsSoon(plan.events)) {
      // Compressed: a whole season is over a thousand events.
      const value = gzipSync(JSON.stringify(plan)).toString("base64");
      await redis.set(key, value, "EX", FAR_SECONDS);
    }
    return plan;
  }
  private async readPlan(scopeValue: Prisma.JsonValue, status: RequestStatus): Promise<Plan> {
    const scope = scopeValue as Record<string, unknown>;
    if (!scope || scope.provider !== "hub" || !["event", "season"].includes(String(scope.kind))) {
      throw conflict();
    }
    const savedLeague = parseItem(scope.league);
    if (scope.kind === "event" && status === "AVAILABLE") {
      // Its files are there, so only Sportarr is asked whether they still are. Should they be
      // gone, the request goes back to approved and the next run reads the event from Hub again.
      const saved = parseItem(scope.event);
      if (
        savedLeague.shortId &&
        typeof savedLeague.sportName === "string" &&
        saved.leagueId === savedLeague.id &&
        Date.parse(saved.scheduledStart ?? "") < Date.now()
      ) {
        return { league: savedLeague, events: [saved], closed: true };
      }
    }
    const league = await this.metadata.league(savedLeague.id);
    if (league.id !== savedLeague.id || !league.shortId || typeof league.sportName !== "string") {
      throw conflict();
    }
    if (scope.kind === "event") {
      const saved = parseItem(scope.event);
      const event = await this.metadata.event(saved.id);
      if (event.id !== saved.id || event.leagueId !== league.id) {
        throw conflict();
      }
      return { league, events: [event], closed: true };
    }
    const savedSeason = parseItem(scope.season);
    const season = await this.metadata.season(savedSeason.id);
    if (season.id !== savedSeason.id || season.leagueId !== league.id) {
      throw conflict();
    }
    const events: MetadataItem[] = [];
    const seen = new Set<string>();
    let expectedTotal: number | undefined;
    for (let page = 1; page <= 10000; page++) {
      const result = await this.metadata.events({ league: league.id, season: season.id, page });
      expectedTotal ??= result.total;
      if (result.total !== expectedTotal || result.page !== page) {
        throw conflict();
      }
      for (const item of result.items) {
        if (item.leagueId !== league.id || item.seasonId !== season.id || seen.has(item.id)) {
          throw conflict();
        }
        seen.add(item.id);
        events.push(item);
      }
      if (page >= result.totalPages) {
        if (events.length !== expectedTotal) {
          throw conflict();
        }
        const ended =
          typeof season.endDate === "string" &&
          Date.parse(season.endDate + "T23:59:59Z") < Date.now();
        const closed =
          season.isCurrent === false &&
          ended &&
          events.every((event) => event.status === "completed" || event.status === "cancelled");
        return { league, events, closed };
      }
      if (!result.items.length) {
        throw conflict();
      }
    }
    throw conflict();
  }
  async run(requestId: string) {
    const { db, redis } = this.infrastructure;
    const request = await db.request.findUnique({
      where: { id: requestId },
      include: { parts: true },
    });
    if (!request || !["APPROVED", "DOWNLOADING", "AVAILABLE"].includes(request.status)) {
      return;
    }
    let lock: string | undefined;
    const owner = randomUUID();
    let renewal: NodeJS.Timeout | undefined;
    let lost = false;
    try {
      const config = await this.settings.configuration();
      const managerKey = createHash("sha256").update(config.url).digest("hex");
      lock = `pedirr:manager:${managerKey}:lock`;
      if (!(await redis.set(lock, owner, "EX", 45, "NX"))) {
        throw new HttpException({ code: "MANAGER_BUSY", retryAfterSeconds: 45 }, 503);
      }
      const check = async () => {
        if (lost || (await redis.get(lock!)) !== owner) {
          throw new Error("Manager lease lost");
        }
      };
      renewal = setInterval(() => {
        void redis
          .eval(
            `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('EXPIRE',KEYS[1],45) end; return 0`,
            1,
            lock!,
            owner,
          )
          .then((result) => {
            if (!result) {
              lost = true;
            }
          })
          .catch(() => {
            lost = true;
          });
      }, 10000);
      const plan = await this.plan(request.id, request.scope, request.status);
      const events = plan.events.filter(
        (event) => event.isActive !== false && event.status !== "cancelled",
      );
      // Validate every identity before allowing any remote write.
      for (const event of events) {
        if (
          !event.shortId ||
          !/^ev-\d+$/.test(event.shortId) ||
          !event.scheduledStart ||
          !Number.isFinite(Date.parse(event.scheduledStart))
        ) {
          throw conflict();
        }
      }
      const manager = this.managerFactory(config);
      await manager.assertWriteCompatibility();
      await check();
      const league = await manager.ensureLeague({
        externalId: plan.league.shortId!,
        name: plan.league.name,
        sport: String(plan.league.sportName),
        rootFolderId: config.rootFolderId,
        qualityProfileId: config.qualityProfileId,
      });
      // Requests with parts monitor and search only their approved parts.
      const byParts = request.parts.length > 0;
      const approvedParts = request.parts
        .filter((part) => part.status === "APPROVED")
        .map((part) => part.name);
      const multiPart = byParts && (await manager.multiPartEnabled());
      let existing = await manager.events(league.id);
      // Sportarr must import the events itself. An event made by hand has no team names or
      // local air date, and Sportarr then accepts releases of other games for it.
      const notImported = () =>
        events.filter((event) => !existing.some((item) => item.externalId === event.shortId));
      if (notImported().length) {
        await check();
        await manager.refreshEvents(league.id, [
          ...new Set(
            notImported()
              .map((event) => event.seasonName)
              .filter((season): season is string => typeof season === "string" && season !== ""),
          ),
        ]);
        for (
          let attempt = 0;
          attempt < this.importWait.attempts && notImported().length;
          attempt++
        ) {
          await new Promise((resolve) => setTimeout(resolve, this.importWait.delayMs));
          await check();
          existing = await manager.events(league.id);
        }
      }
      let awaitingImport = false;
      const queue = await manager.queue();
      const retrySeconds = searchRetrySeconds();
      const results: { available: boolean; downloading: boolean }[] = [];
      for (const event of events) {
        await check();
        const before = existing.find((item) => item.externalId === event.shortId);
        // Pedirr starts the monitoring of an event nobody monitored yet, so it may choose its
        // parts; an event already monitored or with its own parts only ever gains parts.
        const starting =
          before !== undefined &&
          !before.monitored &&
          !before.hasFile &&
          typeof before.monitoredParts !== "string";
        const found = await manager.monitorEvent(event.shortId!, league.id, existing);
        if (!found) {
          // Not imported yet: nothing is searched for it, and the run is retried.
          awaitingImport = true;
          results.push({ available: false, downloading: false });
          continue;
        }
        let current = found;
        let definitions: ManagerPart[] = [];
        let wanted: string[] = [];
        if (multiPart) {
          const effective = effectiveMonitoredParts(current.monitoredParts, league.monitoredParts);
          // A "Full Event" event keeps one whole file; its parts are never changed.
          if (!isFullEventOnly(effective)) {
            definitions = selectableParts(await manager.parts(current.id));
            wanted = definitions
              .filter((part) => approvedParts.some((name) => partKey(name) === partKey(part.name)))
              .map((part) => part.name);
          }
          if (wanted.length) {
            // Only ever add parts. An event Pedirr starts monitoring gets the requested ones;
            // any other event keeps everything it already monitors (null already means all).
            const configured = starting || effective === null ? null : splitParts(effective);
            const missing = configured
              ? wanted.filter((name) => !configured.some((item) => partKey(item) === partKey(name)))
              : wanted;
            if (starting || (configured && missing.length)) {
              await check();
              current = await manager.setMonitoredParts(
                current.id,
                addMonitoredParts(definitions, configured ?? [], missing),
              );
            }
          }
        }
        const activity: QueueItem[] = queue.filter((item) => item.eventId === current.id);
        const queued = queuedParts(activity);
        let available: boolean;
        let downloading = activity.some((item) => ACTIVE_QUEUE.includes(item.status));
        let availableParts: string[] = [];
        let downloadingParts: string[] = [];
        let missing: string[] = [];
        if (definitions.length) {
          const held = heldParts(current, definitions);
          availableParts = held.whole ? definitions.map((part) => part.name) : held.names;
          missing = wanted.filter(
            (name) => !availableParts.some((item) => partKey(item) === partKey(name)),
          );
          // An optional part (the Post Show) is fetched when it appears but never blocks.
          available = requiredParts(wanted).every((name) => !missing.includes(name));
          downloadingParts = queued.unknown
            ? missing
            : missing.filter((name) =>
                queued.names.some((item) => partKey(item) === partKey(name)),
              );
          downloading = downloadingParts.length > 0;
        } else {
          available = imported(current);
        }
        const progress = available
          ? 100
          : Math.max(0, ...activity.map((item) => Math.min(100, Math.max(0, item.progress))));
        const state = {
          metadata: json(event),
          remoteId: current.id,
          available,
          progress,
          parts: definitions.map((part) => part.name),
          availableParts,
          downloadingParts,
          downloading,
          checkedAt: new Date(),
        };
        await db.requestEvent.upsert({
          where: { requestId_externalId: { requestId, externalId: event.id } },
          create: { requestId, externalId: event.id, ...state },
          update: { ...state, active: true },
        });
        results.push({ available, downloading });
        const started = Date.parse(event.scheduledStart!);
        if ((definitions.length ? missing.length > 0 : !available) && started <= Date.now()) {
          const searches: { key: string; part?: string }[] = [];
          const partSearch = (part: string) => ({
            key: `pedirr:search:${managerKey}:${current.id}:part:${encodeURIComponent(part.toLowerCase())}`,
            part,
          });
          if (definitions.length) {
            // Search each requested part on its own, so another part is never grabbed instead.
            if (!queued.unknown) {
              // Optional parts are rarely released: search them only in the days after the event.
              const optionalUntil = started + OPTIONAL_SEARCH_DAYS * 86400000;
              for (const part of missing) {
                const busy = queued.names.some((item) => partKey(item) === partKey(part));
                const late = isOptionalPart(part) && Date.now() > optionalUntil;
                if (!busy && !late) {
                  searches.push(partSearch(part));
                }
              }
            }
          } else if (!current.files.some((file) => file.exists === true)) {
            if (!downloading) {
              searches.push({ key: `pedirr:search:${managerKey}:${current.id}` });
            }
          } else {
            const missing = partsToSearch(
              current,
              await manager.parts(current.id),
              league.monitoredParts,
              activity,
            );
            searches.push(...missing.map(partSearch));
          }
          for (const search of searches) {
            if (await redis.set(search.key, owner, "EX", retrySeconds, "NX")) {
              await check();
              try {
                await manager.search(current.id, search.part);
              } catch (error) {
                await redis.expire(search.key, 300);
                throw error;
              }
            }
          }
        }
      }
      await check();
      const progressStatus = aggregateStatus(results, plan.closed);
      const status = byParts ? partsRequestStatus(request.parts, progressStatus) : progressStatus;
      await db.$transaction(async (tx) => {
        await tx.requestEvent.updateMany({
          where: { requestId, externalId: { notIn: events.map((event) => event.id) } },
          data: { active: false },
        });
        const updated = await tx.request.updateMany({
          where: { id: requestId, version: request.version },
          data: {
            status,
            closed: plan.closed,
            integrationState: "synced",
            lastError: null,
            version: { increment: 1 },
          },
        });
        if (!updated.count) {
          throw new Error("Request changed during synchronization");
        }
        if (status !== request.status) {
          await tx.requestHistory.create({
            data: { requestId, action: "synchronized", details: { status } },
          });
          // Requests with parts notify each user from their own status instead.
          if (!byParts) {
            await tx.outboxEvent.create({
              data: { type: "request.status", payload: { requestId, status } },
            });
          }
        }
        await refreshSubscribers(tx, requestId);
      });
      if (awaitingImport) {
        // The events held so far are synchronized; the job retries for the rest.
        throw new HttpException({ code: "EVENT_NOT_IMPORTED", retryAfterSeconds: 120 }, 503);
      }
    } catch (error) {
      await db.request.updateMany({
        where: { id: requestId },
        data: { integrationState: "error", lastError: errorCode(error) },
      });
      throw error;
    } finally {
      if (renewal) {
        clearInterval(renewal);
      }
      if (lock) {
        await redis.eval(
          `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0`,
          1,
          lock,
          owner,
        );
      }
    }
  }
}
