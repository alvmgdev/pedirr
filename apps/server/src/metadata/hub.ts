import {
  BadGatewayException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Infrastructure, logger } from "../infrastructure";
import {
  appVersion,
  HUB_BACKGROUND_SHARE,
  HUB_REQUESTS_PER_HOUR,
  hubBudget,
  hubTimings,
} from "../config";
import {
  EventFilters,
  LeagueSearch,
  MetadataItem,
  MetadataPage,
  MetadataProvider,
  MetadataSearch,
  TeamRecord,
} from "./provider";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function parseItem(value: unknown): MetadataItem {
  if (
    !record(value) ||
    typeof value.id !== "string" ||
    !value.id ||
    typeof value.name !== "string"
  ) {
    throw new Error("Invalid metadata entity");
  }
  for (const key of ["shortId", "tsdbId", "leagueId", "seasonId", "scheduledStart"]) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== "string") {
      throw new Error("Invalid metadata field");
    }
  }
  return value as MetadataItem;
}
export function parsePage(value: unknown): MetadataPage {
  if (!record(value) || !Array.isArray(value.items)) {
    throw new Error("Invalid metadata page");
  }
  for (const key of ["total", "page", "pageSize", "totalPages"]) {
    if (
      !Number.isSafeInteger(value[key]) ||
      Number(value[key]) < (key === "page" || key === "pageSize" ? 1 : 0)
    ) {
      throw new Error("Invalid metadata pagination");
    }
  }
  return { ...value, items: value.items.map(parseItem) } as MetadataPage;
}
export function parseSearch(value: unknown): MetadataSearch {
  if (
    !record(value) ||
    !Array.isArray(value.results) ||
    typeof value.query !== "string" ||
    !Number.isSafeInteger(value.total) ||
    Number(value.total) < 0
  ) {
    throw new Error("Invalid metadata search");
  }
  const results = value.results.map((item) => {
    const parsed = parseItem(item);
    if (!["league", "team", "event"].includes(String(parsed.entityType))) {
      throw new Error("Invalid metadata result type");
    }
    return parsed as MetadataSearch["results"][number];
  });
  return { query: value.query, total: Number(value.total), results };
}
const optional = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
/** Rows of Hub's TheSportsDB-compatible search; every row needs Hub's ID and a name. */
function mirrorRows(value: unknown, name: "strEvent" | "strTeam") {
  if (!record(value) || !record(value.data)) {
    throw new Error("Invalid mirror search");
  }
  const rows = value.data.search ?? [];
  if (!Array.isArray(rows)) {
    throw new Error("Invalid mirror search");
  }
  return rows.filter(
    (row): row is Record<string, unknown> =>
      record(row) && typeof row.hubId === "string" && typeof row[name] === "string",
  );
}
export function parseMirrorEvents(value: unknown): LeagueSearch["events"] {
  return mirrorRows(value, "strEvent").map((row) => ({
    id: row.hubId as string,
    shortId: optional(row.hubShortId),
    name: row.strEvent as string,
    entityType: "event",
    leagueShortId: optional(row.idLeague),
    leagueName: optional(row.strLeague),
    sportName: optional(row.strSport),
    scheduledStart: optional(row.strTimestamp),
    status: optional(row.strStatus),
    posterUrl: optional(row.strPoster),
    thumbUrl: optional(row.strThumb),
    squareUrl: optional(row.strSquare),
    fanartUrl: optional(row.strFanart),
    bannerUrl: optional(row.strBanner),
    venueName: optional(row.strVenue),
  }));
}
export function parseMirrorTeams(value: unknown): LeagueSearch["teams"] {
  return mirrorRows(value, "strTeam").map((row) => ({
    id: row.hubId as string,
    shortId: optional(row.hubShortId),
    name: row.strTeam as string,
    entityType: "team",
    leagueName: optional(row.strLeague),
    sportName: optional(row.strSport),
    logoUrl: optional(row.strBadge),
    imageUrl: optional(row.strBadge),
  }));
}
export function parseAllTeams(value: unknown): TeamRecord[] {
  if (!record(value) || !Array.isArray(value.list)) {
    throw new Error("Invalid team list");
  }
  return value.list
    .filter(
      (row): row is Record<string, unknown> =>
        record(row) && typeof row.hubId === "string" && typeof row.strTeam === "string",
    )
    .map((row) => ({
      id: row.hubId as string,
      name: row.strTeam as string,
      shortId: optional(row.hubShortId),
      shortName: optional(row.strTeamShort),
      // Hub mixes internal references ("UUID:...") into the alternate names.
      alternateNames: (optional(row.strAlternate) ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => name && !name.startsWith("UUID:")),
      leagueName: optional(row.strLeague),
      sportName: optional(row.strSport),
      country: optional(row.strCountry),
      logoUrl: optional(row.strBadge) ?? optional(row.strLogo),
    }));
}
export function retrySeconds(value: string | null): number {
  if (value === null) {
    return 60;
  }
  const delay = /^\d+$/.test(value)
    ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isFinite(delay) ? Math.max(1, delay) : 60;
}

/**
 * How long an answer is kept after it stops being fresh, to show it when Hub is slow or fails.
 * Pages of a date range are not kept: the background copy reads many and stores them itself.
 */
const KEEP_SECONDS = 3 * 86400;
/** How long a person waits for a fresh answer when an older one can be shown instead. */
const STALE_WAIT_MS = 1000;
/** How long a person waits when there is nothing to show; the call itself goes on and is cached. */
const PERSON_WAIT_MS = 5000;
/** After this many failures in a row, Hub is left alone for a while instead of making people wait. */
const FAILURES_TO_PAUSE = 3;
const PAUSE_SECONDS = 30;
/**
 * Takes one call from the budgets, or returns the seconds to wait for one. Refused calls take
 * nothing. Background calls are also counted apart, so they never use what is kept for people.
 */
const TAKE_CALL = `
for i=1,#KEYS do
  if tonumber(redis.call('GET',KEYS[i]) or '0')>=tonumber(ARGV[i*2-1]) then
    return math.max(1,redis.call('TTL',KEYS[i]))
  end
end
for i=1,#KEYS do
  if redis.call('INCR',KEYS[i])==1 then redis.call('EXPIRE',KEYS[i],ARGV[i*2]) end
end
return 0`;
type Entry<T> = { value: T; freshUntil: number };
export type HubOptions = {
  /** Background work: waits for fresh answers and is held to its share of the budgets. */
  background?: boolean;
  staleWaitMs?: number;
  personWaitMs?: number;
};

@Injectable()
export class HubProvider extends MetadataProvider {
  private readonly budget = hubBudget();
  private readonly timings = hubTimings();
  private readonly options: Required<HubOptions>;
  constructor(
    private readonly infrastructure: Infrastructure,
    @Optional() @Inject("HUB_OPTIONS") options?: HubOptions,
  ) {
    super();
    this.options = {
      background: false,
      staleWaitMs: STALE_WAIT_MS,
      personWaitMs: PERSON_WAIT_MS,
      ...options,
    };
  }
  private unavailable(seconds: number, reason = "upstream", status?: number) {
    return new ServiceUnavailableException({
      code: "METADATA_BUSY",
      message: "Metadata is temporarily unavailable. Try again shortly.",
      retryAfterSeconds: Math.max(1, seconds),
      reason,
      ...(status ? { status } : {}),
    });
  }
  /** What is cached, fresh or not. It was checked when stored, so it is not parsed again. */
  private async cached<T>(key: string): Promise<Entry<T> | undefined> {
    const raw = await this.infrastructure.redis.get(key);
    if (!raw) {
      return undefined;
    }
    try {
      const entry = JSON.parse(raw) as Entry<T>;
      if (typeof entry.freshUntil === "number" && entry.value !== undefined) {
        return entry;
      }
    } catch {
      // Unreadable: dropped below.
    }
    await this.infrastructure.redis.del(key);
    return undefined;
  }
  /**
   * A fresh cached answer, or Hub's. People never wait long: when Hub is slow, fails or may not be
   * called, they get the last known answer, and the call goes on so the next read finds it.
   * Background work decides what Sportarr downloads, so it only takes fresh answers.
   */
  private async read<T>(
    path: string,
    query: Record<string, string | number | undefined>,
    parse: (value: unknown) => T,
    ttl = 300,
    keep = KEEP_SECONDS,
  ): Promise<T> {
    // Paths starting with "/" are outside the public API (Hub's TheSportsDB-compatible search).
    const url = new URL(
      path.startsWith("/")
        ? `https://sportarr.net${path}`
        : `https://sportarr.net/api/public/v1/${path}`,
    );
    for (const [key, value] of Object.entries(query).sort(([a], [b]) => a.localeCompare(b))) {
      if (value !== undefined) {
        url.searchParams.set(key, String(value));
      }
    }
    const key = `pedirr:hub:v2:${createHash("sha256").update(url.href).digest("hex")}`;
    const entry = await this.cached<T>(key);
    if (entry && entry.freshUntil > Date.now()) {
      return entry.value;
    }
    const answer = this.fetch(url, key, parse, ttl, keep);
    if (this.options.background) {
      return answer;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        answer,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(this.unavailable(3, "timeout")),
            entry ? this.options.staleWaitMs : this.options.personWaitMs,
          );
        }),
      ]);
    } catch (error) {
      // Hub saying that something no longer exists is an answer, not a failure.
      if (!entry || error instanceof NotFoundException) {
        throw error;
      }
      return entry.value;
    } finally {
      clearTimeout(timer);
      // Nobody may be waiting any more when it fails.
      answer.catch(() => {});
    }
  }
  /** Why Hub may not be called now: it asked to wait, or it has just failed several times. */
  private async refusal() {
    const redis = this.infrastructure.redis;
    const cooldown = await redis.ttl("pedirr:hub:cooldown");
    if (cooldown > 0) {
      return this.unavailable(cooldown, "upstream_limit");
    }
    const pause = await redis.ttl("pedirr:hub:pause");
    return pause > 0 ? this.unavailable(pause, "upstream") : undefined;
  }
  private async takeCall() {
    const minute = this.budget;
    const hour = HUB_REQUESTS_PER_HOUR;
    const share = (limit: number) => Math.max(1, Math.floor(limit * HUB_BACKGROUND_SHARE));
    const budgets: [string, number, number][] = [
      ["pedirr:hub:budget:minute", minute, 60],
      ["pedirr:hub:budget:hour", hour, 3600],
      ...(this.options.background
        ? ([
            ["pedirr:hub:budget:background:minute", share(minute), 60],
            ["pedirr:hub:budget:background:hour", share(hour), 3600],
          ] as [string, number, number][])
        : []),
    ];
    const wait = Number(
      await this.infrastructure.redis.eval(
        TAKE_CALL,
        budgets.length,
        ...budgets.map(([key]) => key),
        ...budgets.flatMap(([, limit, seconds]) => [limit, seconds]),
      ),
    );
    if (wait > 0) {
      throw this.unavailable(wait, "local_limit");
    }
  }
  /** Counts a failed call; several in a row pause every call for a while. */
  private async failed() {
    const redis = this.infrastructure.redis;
    const failures = await redis.incr("pedirr:hub:failures");
    await redis.expire("pedirr:hub:failures", 120);
    if (failures >= FAILURES_TO_PAUSE) {
      await redis.set("pedirr:hub:pause", "1", "EX", PAUSE_SECONDS);
      logger.warn({ upstream: "hub", failures, seconds: PAUSE_SECONDS }, "Hub calls paused");
    }
  }
  /** One call to Hub, within the budgets, checked and read. Drops `key` when it is gone. */
  private async call<T>(url: URL, parse: (value: unknown) => T, key?: string): Promise<T> {
    const redis = this.infrastructure.redis;
    await this.takeCall();
    let response: Response;
    try {
      response = await fetch(url, {
        signal: AbortSignal.timeout(this.timings.timeoutMs),
        redirect: "error",
        headers: { Accept: "application/json", "User-Agent": `Pedirr/${appVersion}` },
      });
    } catch (error) {
      await this.failed();
      // A slow Hub and an unreachable one need different responses from whoever reads the log.
      throw this.unavailable(
        10,
        error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network",
      );
    }
    if (response.status === 429) {
      const seconds = retrySeconds(response.headers.get("retry-after"));
      // A shorter concurrent response must not reduce an existing cooldown.
      await redis.eval(
        `local ttl=redis.call('TTL',KEYS[1]); if ttl<tonumber(ARGV[1]) then redis.call('SET',KEYS[1],'1','EX',ARGV[1]) end; return 1`,
        1,
        "pedirr:hub:cooldown",
        seconds,
      );
      throw this.unavailable(seconds, "upstream_limit");
    }
    if (response.status === 404) {
      if (key) {
        await redis.del(key);
      }
      throw new NotFoundException({ code: "METADATA_NOT_FOUND", message: "Content not found" });
    }
    if (!response.ok) {
      logger.warn({ upstream: "hub", status: response.status }, "Metadata request failed");
      await this.failed();
      throw this.unavailable(10, "upstream", response.status);
    }
    let value: T;
    try {
      value = parse(await response.json());
    } catch {
      throw new BadGatewayException({
        code: "METADATA_INVALID",
        message: "Metadata provider returned an unexpected response",
      });
    }
    await redis.del("pedirr:hub:failures");
    return value;
  }
  /** Calls Hub once for all identical reads in progress, across replicas, and caches its answer. */
  private async fetch<T>(
    url: URL,
    key: string,
    parse: (value: unknown) => T,
    ttl: number,
    keep: number,
  ): Promise<T> {
    const redis = this.infrastructure.redis;
    const refused = await this.refusal();
    if (refused) {
      throw refused;
    }
    const lock = key + ":lock";
    const owner = randomUUID();
    if (!(await redis.set(lock, owner, "EX", this.timings.lockSeconds, "NX"))) {
      // Share the completed result across API replicas instead of rejecting overlapping reads.
      const deadline = Date.now() + this.timings.waitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const shared = await this.cached<T>(key);
        if (shared && shared.freshUntil > Date.now()) {
          return shared.value;
        }
        const stopped = await this.refusal();
        if (stopped) {
          throw stopped;
        }
        if (!(await redis.get(lock))) {
          return this.fetch(url, key, parse, ttl, keep);
        }
      }
      throw this.unavailable(1, "in_flight");
    }
    try {
      const settled = await this.cached<T>(key);
      if (settled && settled.freshUntil > Date.now()) {
        return settled.value;
      }
      const value = await this.call(url, parse, key);
      const entry: Entry<T> = { value, freshUntil: Date.now() + ttl * 1000 };
      await redis.set(key, JSON.stringify(entry), "EX", ttl + keep);
      return value;
    } finally {
      await redis.eval(
        `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0`,
        1,
        lock,
        owner,
      );
    }
  }
  search(query: string) {
    return this.read(
      "search",
      { q: query.trim(), types: "league,team,event", limit: 20 },
      parseSearch,
    );
  }
  /**
   * Hub's TheSportsDB-compatible search: public like the rest, and unlike the main search it says
   * which league each result belongs to. It returns up to 25 events, nearest dates first.
   */
  async searchWithLeagues(query: string): Promise<LeagueSearch> {
    const q = encodeURIComponent(query.trim());
    const [events, teams] = await Promise.all([
      this.read(`/api/v2/json/search/event/${q}`, {}, parseMirrorEvents),
      this.read(`/api/v2/json/search/team/${q}`, {}, parseMirrorTeams),
    ]);
    return { events, teams };
  }
  async allTeams() {
    const refused = await this.refusal();
    if (refused) {
      throw refused;
    }
    return this.call(new URL("https://sportarr.net/api/v2/json/all/teams"), parseAllTeams);
  }
  sports() {
    // Hub lists a few dozen sports, so one page covers them; they rarely change.
    return this.read("sports", { page: 1, page_size: 100 }, parsePage, 86400);
  }
  leagues(page: number, pageSize = 30) {
    return this.read("leagues", { page, page_size: pageSize }, parsePage, 3600);
  }
  league(id: string) {
    return this.read(`leagues/${encodeURIComponent(id)}`, {}, parseItem);
  }
  seasons(league: string, page: number) {
    return this.read(
      `leagues/${encodeURIComponent(league)}/seasons`,
      { page, page_size: 50 },
      parsePage,
    );
  }
  season(id: string) {
    return this.read(`seasons/${encodeURIComponent(id)}`, {}, parseItem);
  }
  team(id: string) {
    return this.read(`teams/${encodeURIComponent(id)}`, {}, parseItem);
  }
  events({ pageSize = 50, order = "asc", ...filters }: EventFilters) {
    return this.read(
      "events",
      { ...filters, page_size: pageSize, order },
      parsePage,
      filters.season ? 3600 : 120,
      filters.from || filters.to ? 0 : KEEP_SECONDS,
    );
  }
  event(id: string) {
    return this.read(`events/${encodeURIComponent(id)}`, {}, parseItem, 120);
  }
}
