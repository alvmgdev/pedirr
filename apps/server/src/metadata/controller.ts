import { BadRequestException, Controller, Get, Param, Query, Req } from "@nestjs/common";
import { ApiProperty, ApiTags } from "@nestjs/swagger";
import { Transform, Type } from "class-transformer";
import {
  IsDateString,
  IsIn,
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from "class-validator";
import { AuthRequest, AuthService } from "../auth";
import { Infrastructure, logger } from "../infrastructure";
import { MetadataProvider, MetadataSearch } from "./provider";
import { CatalogAccess, PlanScope } from "./access";
import { catalogEvent, catalogLeague, catalogTeam } from "./copy";
import { Schedule } from "./schedule";
import { planNotAllowed } from "../plans";
import { requestsVisibleTo } from "../requests/visibility";

/** How long a search waits for Hub before answering with what Pedirr has locally. */
const HUB_SEARCH_WAIT_MS = 2000;
type SearchResult = MetadataSearch["results"][number];
export class CatalogPage {
  @ApiProperty({ required: false, default: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page = 1;
}
export class SearchQuery {
  @ApiProperty({ minLength: 2, maxLength: 100 })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  q!: string;
}
export class CatalogIdentifier {
  @ApiProperty() @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/) id!: string;
}
export class EventsQuery extends CatalogPage {
  @ApiProperty({ required: false, enum: ["asc", "desc"], default: "asc" })
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(["asc", "desc"])
  order?: "asc" | "desc";
  @ApiProperty({ required: false })
  @ValidateIf((_, v) => v !== undefined)
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/)
  league?: string;
  @ApiProperty({ required: false })
  @ValidateIf((_, v) => v !== undefined)
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/)
  season?: string;
  @ApiProperty({ required: false })
  @ValidateIf((_, v) => v !== undefined)
  @Matches(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/)
  team?: string;
  @ApiProperty({ required: false, format: "date" })
  @ValidateIf((_, v) => v !== undefined)
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  from?: string;
  @ApiProperty({ required: false, format: "date" })
  @ValidateIf((_, v) => v !== undefined)
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  @IsDateString({ strict: true })
  to?: string;
}

@ApiTags("Discovery")
@Controller("catalog")
export class CatalogController {
  constructor(
    private readonly metadata: MetadataProvider,
    private readonly auth: AuthService,
    private readonly infrastructure: Infrastructure,
    private readonly access: CatalogAccess,
    private readonly schedule: Schedule,
  ) {}
  /** Fails like a request outside the plan would, so pages say why instead of "not found". */
  private async requireLeague(req: AuthRequest, league: string | null | undefined) {
    if (!(await this.access.allowsLeague(await this.access.scope(req.viewer!), league))) {
      throw planNotAllowed();
    }
  }
  private limit(req: AuthRequest) {
    return this.auth.rate(`catalog:${req.viewer!.id}`, 90, 60);
  }
  @Get("search") async search(@Query() query: SearchQuery, @Req() req: AuthRequest) {
    await this.limit(req);
    const started = Date.now();
    const scope = await this.access.scope(req.viewer!);
    // Hub is asked at once but never waited for long: its answers often take seconds. What it
    // returns late is cached by the provider, so asking again (as the page does) finds it.
    const hub = this.hubSearch(scope, query.q);
    const allowed = scope ? await this.access.leagueIds(scope) : null;
    const search = async (similar: boolean) => {
      const [leagues, others] = await Promise.all([
        this.access.searchLeagues(scope, query.q, similar),
        this.schedule.search(allowed, query.q, similar),
      ]);
      return [...leagues.results, ...others];
    };
    const exact = await search(false);
    // Nothing holds those words: probably a typing mistake.
    const local = exact.length ? exact : await search(true);
    const remote = await Promise.race([
      hub,
      new Promise<undefined>((resolve) => {
        const wait = Math.max(0, HUB_SEARCH_WAIT_MS - (Date.now() - started));
        setTimeout(() => resolve(undefined), wait).unref();
      }),
    ]);
    const results = [...local];
    const seen = new Set(results.map((item) => item.id));
    for (const item of remote ?? []) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        results.push(item);
      }
    }
    // How searches feel in production. Never what was searched, which may say who somebody is.
    logger.info(
      {
        ms: Date.now() - started,
        hub: remote === undefined ? "late" : remote === null ? "failed" : "answered",
        local: local.length,
        results: results.length,
      },
      "Catalog search",
    );
    // `partial`: Hub's part is missing, so asking again in a moment may find more.
    return { query: query.q, total: results.length, results, partial: !remote };
  }
  /**
   * Hub's part of a search. Without a plan its main search; on a plan its league-aware search
   * (the main one does not say which league a result belongs to), kept to the plan. Never throws:
   * Hub being busy or down only loses its part, which is then null.
   */
  private async hubSearch(scope: PlanScope | null, query: string): Promise<SearchResult[] | null> {
    try {
      if (!scope) {
        return (await this.metadata.search(query)).results;
      }
      const found = await this.access.withinPlan(
        scope,
        await this.metadata.searchWithLeagues(query),
      );
      return [...found.teams, ...found.events].map((item) => ({
        ...item,
        entityType: item.entityType as "team" | "event",
      }));
    } catch {
      return null;
    }
  }
  @Get("leagues") async leagues(@Query() query: CatalogPage, @Req() req: AuthRequest) {
    await this.limit(req);
    const scope = await this.access.scope(req.viewer!);
    return scope || (await this.access.leaguesReady())
      ? this.access.leaguePage(scope, query.page)
      : this.metadata.leagues(query.page);
  }
  @Get("leagues/:id") async league(@Param() params: CatalogIdentifier, @Req() req: AuthRequest) {
    await this.limit(req);
    const league = await catalogLeague(this.infrastructure.db, this.metadata, params.id);
    if (!this.access.includes(await this.access.scope(req.viewer!), league)) {
      throw planNotAllowed();
    }
    return league;
  }
  @Get("leagues/:id/seasons") async seasons(
    @Param() params: CatalogIdentifier,
    @Query() query: CatalogPage,
    @Req() req: AuthRequest,
  ) {
    await this.limit(req);
    await this.requireLeague(req, params.id);
    return this.metadata.seasons(params.id, query.page);
  }
  @Get("seasons/:id") async season(@Param() params: CatalogIdentifier, @Req() req: AuthRequest) {
    await this.limit(req);
    const season = await this.metadata.season(params.id);
    await this.requireLeague(req, season.leagueId);
    return season;
  }
  @Get("teams/:id") async team(@Param() params: CatalogIdentifier, @Req() req: AuthRequest) {
    await this.limit(req);
    return catalogTeam(this.infrastructure.db, this.metadata, params.id);
  }
  @Get("events") async events(@Query() query: EventsQuery, @Req() req: AuthRequest) {
    await this.limit(req);
    if (query.from && query.to && query.from > query.to) {
      throw new BadRequestException({
        code: "INVALID_DATE_RANGE",
        message: "Start date must precede end date",
      });
    }
    const scope = await this.access.scope(req.viewer!);
    if (scope && query.league) {
      await this.requireLeague(req, query.league);
    }
    if (scope && query.season) {
      await this.requireLeague(req, (await this.metadata.season(query.season)).leagueId);
    }
    const result = await this.metadata.events(query);
    if (!scope || query.league || query.season) {
      return result;
    }
    // A team plays in several leagues; keep the events of leagues in the plan.
    const leagues = await this.access.leagueIds(scope);
    return { ...result, items: result.items.filter((item) => leagues.has(item.leagueId ?? "")) };
  }
  @Get("events/:id") async event(@Param() params: CatalogIdentifier, @Req() req: AuthRequest) {
    await this.limit(req);
    const event = await catalogEvent(this.infrastructure.db, this.metadata, params.id);
    await this.requireLeague(req, event.leagueId);
    return event;
  }
  @Get("upcoming") async upcoming(@Query() query: CatalogPage, @Req() req: AuthRequest) {
    await this.limit(req);
    const scope = await this.access.scope(req.viewer!);
    return this.schedule.upcoming(scope ? await this.access.leagueIds(scope) : null, query.page);
  }
  @Get("popular") async popular(@Req() req: AuthRequest) {
    await this.limit(req);
    const groups = await this.infrastructure.db.request.groupBy({
      by: ["entityId"],
      // Only requests the viewer's environment follows count, so resellers never see each other's.
      where: {
        entity: { kind: "LEAGUE" },
        status: { not: "REJECTED" },
        ...requestsVisibleTo(req.viewer!),
      },
      _count: { _all: true },
      orderBy: { _count: { entityId: "desc" } },
      take: 12,
    });
    const entities = await this.infrastructure.db.catalogEntity.findMany({
      where: { id: { in: groups.map((group) => group.entityId) } },
      include: { identifiers: true },
    });
    const scope = await this.access.scope(req.viewer!);
    return {
      basis: "local-requests",
      items: groups
        .filter((group) => {
          const entity = entities.find((item) => item.id === group.entityId);
          return entity && this.access.includes(scope, entity.metadata as { id: string });
        })
        .map((group) => ({
          ...entities.find((entity) => entity.id === group.entityId)!,
          requestCount: group._count._all,
        })),
    };
  }
}
