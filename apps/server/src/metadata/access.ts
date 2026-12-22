import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Viewer } from "../auth";
import { Infrastructure } from "../infrastructure";
import { userAccess } from "../plans";
import { LeagueSearch, MetadataItem, MetadataPage, MetadataSearch } from "./provider";
import { MetadataProvider } from "./provider";
import { leagueItem } from "./copy";
import { importance, likeness, matches, phrase, SEARCH_LIMIT, similarly } from "./query";
import { searchKey } from "./text";

/** What a user on a plan may see: league grants by Hub ID and sport grants by Hub sport ID. */
export type PlanScope = { leagues: Set<string>; sports: Set<string> };
/** The setting recording the last complete copy of the league index. */
export const LEAGUE_INDEX_SETTING = "index.leagues";
const LEAGUE_PAGE_SIZE = 30;
const leagueFields = {
  id: true,
  shortId: true,
  name: true,
  sportId: true,
  sportName: true,
  country: true,
  logoUrl: true,
} as const;

/**
 * Narrows the catalog to a user's plan. Hub cannot filter by several leagues or sports, and its
 * search results do not say which sport a league belongs to, so listings for users on a plan come
 * from the daily league index, and single leagues are checked exactly (asking Hub when a league
 * is not indexed yet). Administrators and users without a restrictive plan see everything.
 */
@Injectable()
export class CatalogAccess {
  constructor(
    private readonly infrastructure: Infrastructure,
    private readonly metadata: MetadataProvider,
  ) {}
  /** The viewer's plan as sets, or null when nothing is restricted. */
  async scope(viewer: Viewer): Promise<PlanScope | null> {
    if (viewer.role === "ADMIN") {
      return null;
    }
    const plan = await userAccess(this.infrastructure.db, viewer.id);
    if (!plan || plan.allContent) {
      return null;
    }
    const ids = (kind: string) =>
      new Set(plan.grants.filter((grant) => grant.kind === kind).map((grant) => grant.hubId));
    return { leagues: ids("LEAGUE"), sports: ids("SPORT") };
  }
  /** Every league ID the plan reaches according to the index, plus its league grants. */
  async leagueIds(scope: PlanScope) {
    const rows = scope.sports.size
      ? await this.infrastructure.db.hubLeague.findMany({
          where: { sportId: { in: [...scope.sports] } },
          select: { id: true },
        })
      : [];
    return new Set([...scope.leagues, ...rows.map((row) => row.id)]);
  }
  /** Whether a known league (with its sport) is in the plan. */
  includes(scope: PlanScope | null, league: { id: string; sportId?: unknown }) {
    return (
      !scope ||
      scope.leagues.has(league.id) ||
      (typeof league.sportId === "string" && scope.sports.has(league.sportId))
    );
  }
  /** Exact check for a league given by Hub UUID or short ID. */
  async allowsLeague(scope: PlanScope | null, identifier: string | null | undefined) {
    if (!scope) {
      return true;
    }
    if (!identifier) {
      return false;
    }
    if (scope.leagues.has(identifier)) {
      return true;
    }
    const row = await this.infrastructure.db.hubLeague.findFirst({
      where: { OR: [{ id: identifier }, { shortId: identifier }] },
      select: { id: true, sportId: true },
    });
    return this.includes(scope, row ?? (await this.metadata.league(identifier)));
  }
  /**
   * The results of a league-aware search that the plan includes. Events name their league by
   * short ID and teams by league name; both are looked up in the index, and anything whose
   * league is unknown there is left out. Events come back with the league's Hub ID.
   */
  async withinPlan(scope: PlanScope, found: LeagueSearch) {
    const db = this.infrastructure.db;
    const shortIds = [...new Set(found.events.map((event) => event.leagueShortId ?? ""))];
    const names = [...new Set(found.teams.map((team) => String(team.leagueName ?? "")))];
    const [byShortId, byName] = await Promise.all([
      db.hubLeague.findMany({
        where: { shortId: { in: shortIds.filter(Boolean) } },
        select: { id: true, shortId: true, sportId: true },
      }),
      db.hubLeague.findMany({
        where: { name: { in: names.filter(Boolean) } },
        select: { id: true, name: true, sportId: true, sportName: true },
      }),
    ]);
    const events = found.events.flatMap(({ leagueShortId, ...event }) => {
      const league = byShortId.find((row) => row.shortId === leagueShortId);
      return league && this.includes(scope, league)
        ? [{ ...event, leagueId: league.id } as MetadataItem]
        : [];
    });
    // A league name can repeat across sports; the team's sport tells them apart.
    const teams = found.teams.filter((team) =>
      byName.some(
        (row) =>
          row.name === team.leagueName &&
          (!team.sportName || !row.sportName || row.sportName === team.sportName) &&
          this.includes(scope, row),
      ),
    );
    return { events, teams };
  }
  /** The given leagues, by Hub ID or short ID, that the index knows and the plan includes. */
  async allowed(scope: PlanScope | null, ids: string[]) {
    const leagues = await this.infrastructure.db.hubLeague.findMany({
      where: { OR: [{ id: { in: ids } }, { shortId: { in: ids } }] },
      select: { id: true, shortId: true, sportId: true },
    });
    return leagues
      .filter((league) => this.includes(scope, league))
      .map(({ id, shortId }) => ({ id, shortId }));
  }
  /** Leagues of the index matching a search; every league without a plan. See Schedule.search. */
  async searchLeagues(
    scope: PlanScope | null,
    query: string,
    similar = false,
  ): Promise<MetadataSearch> {
    const key = searchKey(query);
    const text = Prisma.sql`"searchText"`;
    const rows = !key
      ? []
      : await similarly(
          this.infrastructure.db,
          similar,
          (tx) => tx.$queryRaw<Parameters<typeof leagueItem>[0][]>`
            SELECT "id", "shortId", "name", "sportId", "sportName", "country", "logoUrl"
            FROM "HubLeague"
            WHERE (${matches(text, key, similar)} OR lower("shortId") = lower(${query}))
              ${
                scope
                  ? Prisma.sql`AND ("id" = ANY(${[...scope.leagues]})
                      OR "sportId" = ANY(${[...scope.sports]}))`
                  : Prisma.empty
              }
            ORDER BY ${similar ? likeness(text, key) : phrase(text, key)}, ${importance(Prisma.sql`"shortId"`)}, "id"
            LIMIT ${SEARCH_LIMIT}`,
        );
    return {
      query,
      total: rows.length,
      results: rows.map((row) => ({ ...leagueItem(row), entityType: "league" as const })),
    };
  }
  /** Whether the league index has ever been copied whole. */
  async leaguesReady() {
    const setting = await this.infrastructure.db.setting.findUnique({
      where: { key: LEAGUE_INDEX_SETTING },
    });
    return setting !== null;
  }
  /** A page of the plan's leagues (every league without a plan), shaped like Hub's league list. */
  async leaguePage(scope: PlanScope | null, page: number): Promise<MetadataPage> {
    const where = this.where(scope);
    const [rows, total] = await this.infrastructure.db.$transaction([
      this.infrastructure.db.hubLeague.findMany({
        where,
        select: leagueFields,
        orderBy: { name: "asc" },
        skip: (page - 1) * LEAGUE_PAGE_SIZE,
        take: LEAGUE_PAGE_SIZE,
      }),
      this.infrastructure.db.hubLeague.count({ where }),
    ]);
    return {
      items: rows.map((row) => leagueItem(row)),
      total,
      page,
      pageSize: LEAGUE_PAGE_SIZE,
      totalPages: Math.ceil(total / LEAGUE_PAGE_SIZE),
    };
  }
  private where(scope: PlanScope | null) {
    if (!scope) {
      return {};
    }
    return {
      OR: [{ id: { in: [...scope.leagues] } }, { sportId: { in: [...scope.sports] } }],
    };
  }
}
