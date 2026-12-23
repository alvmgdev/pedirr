import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Infrastructure } from "../infrastructure";
import { teamItem } from "./copy";
import {
  importance,
  likeness,
  matches,
  phrase,
  SEARCH_LIMIT,
  similarly,
  matchesOr,
  words,
} from "./query";
import { searchKey } from "./text";
import { MetadataItem, MetadataPage, MetadataProvider, MetadataSearch } from "./provider";

export const DAY = 86400000;
const WEEK = 7 * DAY;
/**
 * How old a complete copy may be. It reaches 14 days ahead, so for a week it still covers the
 * seven days the schedule shows; a slightly old schedule beats waiting for a Hub that is down.
 */
const MAX_AGE = WEEK;
/** The setting recording the last complete copy of the schedule, which makes it usable. */
export const SCHEDULE_SETTING = "index.schedule";
export const SCHEDULE_PAGE_SIZE = 60;
const ORDER = [
  { scheduledStart: "asc" },
  { id: "asc" },
] satisfies Prisma.HubEventOrderByWithRelationInput[];
type Result = MetadataSearch["results"][number];

/** A UTC calendar day as Hub's date filters take it. */
export const isoDay = (at: number) => new Date(at).toISOString().slice(0, 10);
/**
 * The longest date range, in days, asked of Hub at once. Hub answers week-long ranges in about
 * two seconds and times out on ranges of ten days or more, whatever the timeout.
 */
export const HUB_RANGE_DAYS = 7;
/**
 * Splits the days from `from` to `to` into consecutive ranges of at most `size` days. Hub's
 * `from` and `to` both include their day (it filters by each event's local date), so each range
 * starts the day after the previous one ends: no day is asked twice or left out.
 */
export function daySlices(from: string, to: string, size = HUB_RANGE_DAYS) {
  const slices: { from: string; to: string }[] = [];
  const last = Date.parse(`${to}T00:00:00Z`);
  for (let start = Date.parse(`${from}T00:00:00Z`); start <= last;) {
    const end = Math.min(start + (size - 1) * DAY, last);
    slices.push({ from: isoDay(start), to: isoDay(end) });
    start = end + DAY;
  }
  return slices;
}

/** The last complete copy, if any: when it finished and the days it covers. */
export async function scheduleCopy(infrastructure: Infrastructure) {
  const setting = await infrastructure.db.setting.findUnique({ where: { key: SCHEDULE_SETTING } });
  const value = setting?.value as Record<string, unknown> | undefined;
  return typeof value?.completedAt === "string"
    ? {
        completedAt: Date.parse(value.completedAt),
        pastDays: value.pastDays,
        futureDays: value.futureDays,
      }
    : undefined;
}

/**
 * The schedule of the next seven days and plan search of events and teams. Both come from the
 * local copy of Hub's events, where they are paged and filtered by
 * league in one query; until a complete, recent copy exists, the schedule comes from Hub.
 * `leagues` null means every league.
 */
@Injectable()
export class Schedule {
  constructor(
    private readonly infrastructure: Infrastructure,
    private readonly metadata: MetadataProvider,
  ) {}
  /** Whether a complete copy finished recently enough to be used. */
  async ready(now = Date.now()) {
    const copy = await scheduleCopy(this.infrastructure);
    return copy !== undefined && now - copy.completedAt <= MAX_AGE;
  }
  /** Events starting in the next seven days, soonest first. */
  async upcoming(leagues: Set<string> | null, page: number, now = Date.now()) {
    return (await this.ready(now))
      ? this.localUpcoming(leagues, page, now)
      : this.hubUpcoming(leagues, page, now);
  }
  /**
   * Teams and events found in the local copy, among the given leagues (every league with null).
   * `similar` looks for names that resemble the query instead of holding its words.
   */
  async search(leagues: Set<string> | null, query: string, similar = false): Promise<Result[]> {
    const key = searchKey(query);
    if (!key) {
      return [];
    }
    const [teams, events] = await Promise.all([
      this.searchTeams(leagues, key, similar),
      this.searchEvents(leagues, key, similar),
    ]);
    return [...teams, ...events];
  }
  private where(leagues: Set<string> | null): Prisma.HubEventWhereInput {
    return {
      isActive: true,
      // A null status is not "cancelled"; a plain `not` would also drop it.
      OR: [{ status: null }, { status: { not: "cancelled" } }],
      ...(leagues ? { leagueId: { in: [...leagues] } } : {}),
    };
  }
  private async localUpcoming(leagues: Set<string> | null, page: number, now: number) {
    const rows = await this.infrastructure.db.hubEvent.findMany({
      where: {
        ...this.where(leagues),
        scheduledStart: { gte: new Date(now), lte: new Date(now + WEEK) },
      },
      select: { item: true },
      orderBy: ORDER,
      skip: (page - 1) * SCHEDULE_PAGE_SIZE,
      take: SCHEDULE_PAGE_SIZE + 1,
    });
    const hasMore = rows.length > SCHEDULE_PAGE_SIZE;
    return {
      items: rows.slice(0, SCHEDULE_PAGE_SIZE).map((row) => row.item as MetadataItem),
      page,
      hasMore,
      nextPage: hasMore ? page + 1 : null,
    };
  }
  /**
   * Hub cannot filter by several leagues, so its pages are filtered here. Empty pages are skipped
   * (at most five per call) without claiming that a partially scanned schedule is exhausted.
   */
  /**
   * Page `page` of the given date ranges read one after another, as if they were one list:
   * Pedirr's page numbers continue from one range into the next.
   */
  private async slicedPage(
    slices: { from: string; to: string }[],
    page: number,
    firsts: Map<number, MetadataPage>,
  ) {
    let before = 0;
    for (const [index, slice] of slices.entries()) {
      // Each range's first page says how many it has; read it once per scan.
      const first =
        firsts.get(index) ?? (await this.metadata.events({ ...slice, page: 1, pageSize: 100 }));
      firsts.set(index, first);
      if (page <= before + first.totalPages) {
        const local = page - before;
        const result =
          local === 1
            ? first
            : await this.metadata.events({ ...slice, page: local, pageSize: 100 });
        return { result, hasMore: local < first.totalPages || index < slices.length - 1 };
      }
      before += first.totalPages;
    }
    return { result: { items: [] as MetadataItem[] }, hasMore: false };
  }
  private async hubUpcoming(leagues: Set<string> | null, first: number, now: number) {
    // Hub filters by each event's local date, the schedule by start time: a day either side
    // covers every time zone. Asked in ranges Hub can answer.
    const slices = daySlices(isoDay(now - DAY), isoDay(now + WEEK));
    const firsts = new Map<number, MetadataPage>();
    for (let page = first; page < first + 5; page++) {
      const { result, hasMore } = await this.slicedPage(slices, page, firsts);
      const items = result.items.filter(
        (item) =>
          item.scheduledStart &&
          Date.parse(item.scheduledStart) >= now &&
          Date.parse(item.scheduledStart) <= now + WEEK &&
          item.status !== "cancelled" &&
          item.isActive !== false &&
          (!leagues || leagues.has(item.leagueId ?? "")),
      );
      if (items.length || !hasMore || page === first + 4) {
        return { items, page, hasMore, nextPage: hasMore ? page + 1 : null };
      }
    }
    throw new Error("Unreachable upcoming pagination");
  }
  private async searchEvents(leagues: Set<string> | null, key: string, similar: boolean) {
    const [called, exactly] = similar
      ? [new Map<string, string[]>(), []]
      : await Promise.all([this.leaguesCalled(key), this.leaguesNamed(key)]);
    const ofLeague = (word: string) => {
      const ids = called.get(word);
      return ids ? Prisma.sql`e."leagueId" = ANY(${ids})` : null;
    };
    const text = Prisma.sql`e."searchText"`;
    const order = similar ? likeness(text, key) : phrase(text, key);
    return similarly(this.infrastructure.db, similar, async (tx) => {
      const rows = await tx.$queryRaw<{ item: MetadataItem }[]>`
        SELECT e."item" FROM "HubEvent" e
        WHERE e."isActive" AND e."status" IS DISTINCT FROM 'cancelled'
          AND ${
            similar
              ? matches(Prisma.sql`e."searchText"`, key, true)
              : matchesOr(Prisma.sql`e."searchText"`, key, ofLeague)
          }
          ${leagues ? Prisma.sql`AND e."leagueId" = ANY(${[...leagues]})` : Prisma.empty}
        ORDER BY ${
          exactly.length
            ? // Holding the words comes first, as Hub also calls the Premier League "England"; then
              // "ucl" means the Champions League before anything starting with it, like UCLA.
              Prisma.sql`(${order}) < 2 DESC, e."leagueId" = ANY(${exactly}) DESC,`
            : Prisma.empty
        }
          ${order},
          -- What is on or still to come first, soonest first; then the past, latest first.
          COALESCE(e."scheduledStart" < now() - interval '4 hours', true),
          abs(extract(epoch FROM e."scheduledStart" - now())), e."id"
        LIMIT ${SEARCH_LIMIT}`;
      return rows.map((row) => ({ ...row.item, entityType: "event" as const }));
    });
  }
  /**
   * The leagues that go by each word of a search. Events only carry their league's full name, so
   * this is how "f1 bahrain" or "epl" find theirs.
   */
  private async leaguesCalled(key: string) {
    const called = new Map<string, string[]>();
    const rows = await this.infrastructure.db.$queryRaw<{ word: string; ids: string[] }[]>`
      SELECT w.word, array_agg(l."id") AS ids
      FROM unnest(${words(key)}::text[]) AS w(word)
      JOIN "HubLeague" l ON ' ' || l."searchText" || ' ' LIKE '% ' || w.word || ' %'
      GROUP BY w.word`;
    rows.forEach((row) => called.set(row.word, row.ids));
    return called;
  }
  /** The leagues whose name, or another they go by, is the whole search: "ucl", "nba". */
  private async leaguesNamed(key: string) {
    const rows = await this.infrastructure.db.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "HubLeague"
      WHERE ' , ' || "searchText" || ' , ' LIKE ${`% , ${key} , %`}`;
    return rows.map((row) => row.id);
  }
  /**
   * A team belongs to a plan through its own league or by playing in one of the plan's leagues:
   * Hub gives each team a single league, so a cup would otherwise have no teams.
   */
  private searchTeams(leagues: Set<string> | null, key: string, similar: boolean) {
    const plays = (condition: Prisma.Sql) => Prisma.sql`(
      EXISTS (SELECT 1 FROM "HubEvent" e WHERE e."homeTeamId" = t."id" ${condition})
      OR EXISTS (SELECT 1 FROM "HubEvent" e WHERE e."awayTeamId" = t."id" ${condition}))`;
    const ids = leagues && [...leagues];
    return similarly(this.infrastructure.db, similar, async (tx) => {
      const rows = await tx.$queryRaw<Parameters<typeof teamItem>[0][]>`
        SELECT t."id", t."shortId", t."name", t."leagueName", t."sportName", t."country",
          t."logoUrl"
        FROM "HubTeam" t
        WHERE ${matches(Prisma.sql`t."searchText"`, key, similar)}
          ${
            ids
              ? Prisma.sql`AND (EXISTS (
                  SELECT 1 FROM "HubLeague" l
                  WHERE l."name" = t."leagueName" AND l."id" = ANY(${ids})
                    AND (l."sportName" IS NULL OR t."sportName" IS NULL
                      OR l."sportName" = t."sportName"))
                OR ${plays(Prisma.sql`AND e."leagueId" = ANY(${ids})`)})`
              : Prisma.empty
          }
        ORDER BY ${similar ? likeness(Prisma.sql`t."searchText"`, key) : phrase(Prisma.sql`t."searchText"`, key)},
          -- Teams playing around now before those that no longer do, and the major ones first.
          ${plays(Prisma.empty)} DESC, ${importance(Prisma.sql`t."shortId"`)}, t."id"
        LIMIT ${SEARCH_LIMIT}`;
      return rows.map((row) => ({ ...teamItem(row), entityType: "team" as const }));
    });
  }
}
