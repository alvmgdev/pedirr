import { HttpException, Injectable, NotFoundException } from "@nestjs/common";
import { publicUserSelect, Viewer } from "../auth";
import { Infrastructure, logger } from "../infrastructure";
import { isExpired } from "./quota";
import { RequestsService } from "./service";

export const WAITING_JOB = "waiting-requests";
export const WAITING_EVERY_MS = 60000;
/** After this long the person is told to ask again instead of being kept waiting. */
const GIVE_UP_MS = 7 * 86400000;
/** More than anyone needs during an outage; beyond it the usual error is given. */
const MAX_PER_USER = 50;
const BATCH = 50;
/** Hub, or Sportarr, not answering this many in a row is down: leave the rest for later. */
const FAILURES_TO_STOP = 3;

type Submission = {
  kind: "event" | "season";
  identifier: string;
  parts?: string[];
  title?: string;
};
const codeOf = (error: unknown) => {
  const body = error instanceof HttpException ? error.getResponse() : undefined;
  const code = (body as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
};
/** Failures of the services behind Pedirr, which pass; anything else is an answer. */
const passes = (error: unknown) =>
  !(error instanceof HttpException) ||
  error.getStatus() >= 500 ||
  codeOf(error) === "METADATA_BUSY";

/**
 * Requests made while Hub does not answer. Nothing can be requested without its record from Hub,
 * and one sent by a browser cannot be trusted, so the intention is kept and sent when Hub is back.
 * Until then it is only its owner's: administrators see a request once it exists.
 */
@Injectable()
export class WaitingRequests {
  constructor(
    private readonly infrastructure: Infrastructure,
    private readonly requests: RequestsService,
  ) {}
  /** Creates the request or, when Hub does not answer, keeps it to be sent later. */
  async submit({ title, ...input }: Submission, viewer: Viewer) {
    const { waitingRequest } = this.infrastructure.db;
    const target = { userId: viewer.id, kind: input.kind, identifier: input.identifier };
    try {
      const result = await this.requests.create(input, viewer);
      await waitingRequest.deleteMany({ where: target });
      return result;
    } catch (error) {
      if (codeOf(error) !== "METADATA_BUSY") {
        throw error;
      }
      const others = await waitingRequest.count({
        where: { userId: viewer.id, NOT: { kind: input.kind, identifier: input.identifier } },
      });
      if (others >= MAX_PER_USER) {
        throw error;
      }
    }
    // The title is what the person's page showed; only they ever see it.
    const data = { title: title?.trim() || input.identifier, parts: input.parts ?? [] };
    await waitingRequest.upsert({
      where: { userId_kind_identifier: target },
      create: { ...target, ...data },
      update: { ...data, error: null, createdAt: new Date() },
    });
    return { created: false, waiting: true, request: null };
  }
  async list(viewer: Viewer) {
    return this.infrastructure.db.waitingRequest.findMany({
      where: { userId: viewer.id },
      select: {
        id: true,
        kind: true,
        identifier: true,
        title: true,
        parts: true,
        error: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }
  async cancel(viewer: Viewer, id: string) {
    const { count } = await this.infrastructure.db.waitingRequest.deleteMany({
      where: { id, userId: viewer.id },
    });
    if (!count) {
      throw new NotFoundException({ code: "WAITING_NOT_FOUND", message: "Not waiting" });
    }
    return { ok: true as const };
  }
  /**
   * Without Hub the parts could not be offered, so the whole event was asked for. When others
   * already request it by parts, that means the parts chosen by default.
   */
  private async send(
    row: { kind: string; identifier: string; parts: string[] },
    viewer: Viewer,
  ): Promise<{ request: object | null }> {
    const target = { kind: row.kind as "event" | "season", identifier: row.identifier };
    try {
      return await this.requests.create(
        { ...target, ...(row.parts.length ? { parts: row.parts } : {}) },
        viewer,
      );
    } catch (error) {
      if (codeOf(error) !== "PARTS_REQUIRED") {
        throw error;
      }
      const offered = await this.requests.partOptions(target, viewer);
      const parts = offered.parts.filter((part) => part.selected).map((part) => part.name);
      if (!parts.length) {
        throw error;
      }
      return this.requests.create({ ...target, parts }, viewer);
    }
  }
  /** Sends what is waiting, with the rules and the account as they are now. */
  async retry(now = Date.now()) {
    const { db } = this.infrastructure;
    const rows = await db.waitingRequest.findMany({
      where: { error: null },
      include: { user: { select: { ...publicUserSelect, tenant: true } } },
      orderBy: { attemptedAt: "asc" },
      take: BATCH,
    });
    const counts = { sent: 0, refused: 0, waiting: 0 };
    let failures = 0;
    for (const { user, ...row } of rows) {
      const settle = async (error: string) => {
        // Unless it was cancelled or asked for again meanwhile.
        await db.waitingRequest.updateMany({
          where: { id: row.id, createdAt: row.createdAt },
          data: { error },
        });
        counts.refused++;
      };
      if (now - row.createdAt.getTime() > GIVE_UP_MS) {
        await settle("WAITING_EXPIRED");
        continue;
      }
      if (!user.active || isExpired(user) || !user.tenant.active) {
        // They cannot sign in; should they return in time, it is sent then.
        continue;
      }
      if (failures >= FAILURES_TO_STOP) {
        break;
      }
      // Tried ones go last, so that one that always fails never holds the others back.
      const { count } = await db.waitingRequest.updateMany({
        where: { id: row.id, createdAt: row.createdAt },
        data: { attemptedAt: new Date(now) },
      });
      if (!count) {
        continue;
      }
      try {
        const result = await this.send(row, user as unknown as Viewer);
        failures = 0;
        if (result.request) {
          await db.waitingRequest.deleteMany({ where: { id: row.id } });
          counts.sent++;
        } else {
          await settle("ALREADY_AVAILABLE");
        }
      } catch (error) {
        if (passes(error)) {
          if (!(error instanceof HttpException)) {
            // A fault of Pedirr's own must not hide behind "waiting".
            logger.error({ waitingId: row.id }, "Waiting request failed unexpectedly");
          }
          failures++;
          counts.waiting++;
        } else {
          failures = 0;
          await settle(codeOf(error) ?? "REQUEST_REFUSED");
        }
      }
    }
    if (counts.sent || counts.refused || counts.waiting) {
      logger.info(counts, "Waiting requests");
    }
    return counts;
  }
}
