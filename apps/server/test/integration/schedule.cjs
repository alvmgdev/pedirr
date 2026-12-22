// A window small enough to follow page by page.
process.env.CATALOG_PAST_DAYS = "7";
process.env.CATALOG_FUTURE_DAYS = "14";
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { PrismaClient } = require("@prisma/client");
const Redis = require("ioredis");
const { CatalogController } = require("../../dist/metadata/controller");
const { CatalogAccess } = require("../../dist/metadata/access");
const { Schedule, SCHEDULE_PAGE_SIZE, SCHEDULE_SETTING } = require("../../dist/metadata/schedule");
const { indexSchedule, scheduleIndexStale } = require("../../dist/jobs/schedule-index");

const HOUR = 3600000;
const DAY = 24 * HOUR;

async function main() {
  const schema = "test_schedule_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", schema);
  const db = new PrismaClient({ datasourceUrl: url.href });
  const redis = new Redis(process.env.REDIS_URL);
  const infrastructure = { db, redis };
  try {
    execFileSync("npx", ["prisma", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url.href },
      stdio: "ignore",
    });
    for (const key of ["schedule-full", "schedule-near", "pace"]) {
      await redis.del(`pedirr:index:${key}`);
    }
    const now = Date.now();
    const at = (offset) => new Date(now + offset).toISOString();
    // Hub's schedule: plenty of NBA games to page through, a few fights, and edge cases.
    let hub = [
      ...Array.from({ length: 70 }, (_, index) => ({
        id: `nba-${String(index).padStart(2, "0")}`,
        name: `Lakers vs Team ${index}`,
        leagueId: "league-nba",
        homeTeamId: "team-lakers",
        homeTeamName: "Los Angeles Lakers",
        homeTeamBadgeUrl: "https://example.invalid/lakers.png",
        awayTeamId: `team-${index}`,
        awayTeamName: `Team ${index}`,
        scheduledStart: at((index + 1) * HOUR),
        status: "scheduled",
      })),
      { id: "ufc-1", name: "UFC 320", leagueId: "league-ufc", scheduledStart: at(2 * DAY) },
      { id: "ufc-past", name: "UFC 319", leagueId: "league-ufc", scheduledStart: at(-3 * DAY) },
      { id: "ufc-late", name: "UFC 321", leagueId: "league-ufc", scheduledStart: at(10 * DAY) },
      // The window's last day, in its last (one-day) range.
      { id: "ufc-edge", name: "UFC 322", leagueId: "league-ufc", scheduledStart: at(14 * DAY) },
      {
        id: "ufc-off",
        name: "UFC Cancelled",
        leagueId: "league-ufc",
        scheduledStart: at(DAY),
        status: "cancelled",
      },
      {
        id: "wnba-1",
        name: "Sparks vs Liberty",
        leagueId: "league-wnba",
        scheduledStart: at(HOUR),
      },
    ];
    const calls = [];
    const metadata = {
      events: async (filters) => {
        calls.push(filters);
        const from = Date.parse(`${filters.from}T00:00:00Z`);
        const to = Date.parse(`${filters.to}T00:00:00Z`) + DAY;
        const inWindow = hub.filter((event) => {
          const start = Date.parse(event.scheduledStart);
          return start >= from && start < to;
        });
        const size = 25;
        return {
          items: inWindow.slice((filters.page - 1) * size, filters.page * size),
          total: inWindow.length,
          page: filters.page,
          pageSize: size,
          totalPages: Math.max(1, Math.ceil(inWindow.length / size)),
        };
      },
    };
    const queued = [];
    const queue = { add: async (name, data, options) => queued.push({ name, data, options }) };
    async function run(window, when = Date.now()) {
      queued.length = 0;
      let job = { window };
      for (let step = 0; step < 20; step++) {
        // Pages run back to back here; the shared pace is checked on its own below.
        await redis.del("pedirr:index:pace");
        const result = await indexSchedule(infrastructure, metadata, queue, job, when);
        if (result.done) {
          return result;
        }
        assert.equal(queued.at(-1).name, "schedule-index");
        job = queued.at(-1).data;
      }
      throw new Error("Run did not finish");
    }

    // The whole window: 7 days back to 14 ahead, paged, with every page using the same window.
    assert.equal(await scheduleIndexStale(infrastructure), true);
    const schedule = new Schedule(infrastructure, metadata);
    assert.equal(await schedule.ready(), false);
    const finished = await run("full");
    // Hub cannot answer 22 days at once: the window is read as 7, 7, 7 and 1 days, each range
    // starting the day after the previous one ends, all in one run.
    const windows = [...new Set(calls.map((call) => `${call.from}..${call.to}`))];
    const day = (offset) => new Date(now + offset * DAY).toISOString().slice(0, 10);
    assert.deepEqual(windows, [
      `${day(-7)}..${day(-1)}`,
      `${day(0)}..${day(6)}`,
      `${day(7)}..${day(13)}`,
      `${day(14)}..${day(14)}`,
    ]);
    assert.equal(finished.slice, 3);
    assert.ok(calls.every((call) => call.pageSize === 100));
    assert.ok(queued.every((item) => item.options.backoff?.type === "index"));
    assert.ok(await db.hubEvent.findUnique({ where: { id: "ufc-edge" } }));
    assert.equal(await db.hubEvent.count(), hub.length);
    assert.equal(await schedule.ready(), true);
    assert.equal(await scheduleIndexStale(infrastructure), false);
    // A run that fails in its second range neither cleans up nor marks the copy complete, and
    // releases its lock: the retry of that page resumes the run, and finishes it.
    const completed = (await db.setting.findUniqueOrThrow({ where: { key: SCHEDULE_SETTING } }))
      .value.completedAt;
    await db.setting.update({
      where: { key: SCHEDULE_SETTING },
      data: { value: { completedAt: new Date(now - 2 * DAY).toISOString() } },
    });
    await db.hubEvent.create({
      data: { id: "stale-row", name: "Gone", syncedAt: new Date(now - 30 * DAY), item: {} },
    });
    const events = metadata.events;
    let failing = true;
    metadata.events = async (filters) => {
      if (failing && filters.from === day(0)) {
        throw Object.assign(new Error("Hub timed out"), { code: "METADATA_BUSY" });
      }
      return events(filters);
    };
    queued.length = 0;
    let job = { window: "full" };
    let failed;
    for (let step = 0; step < 20 && !failed; step++) {
      await redis.del("pedirr:index:pace");
      try {
        const result = await indexSchedule(infrastructure, metadata, queue, job, now - 60000);
        job = queued.at(-1).data;
        assert.ok(!result.done);
      } catch (error) {
        failed = error;
      }
    }
    assert.match(failed.message, /timed out/);
    assert.equal(job.slice, 1);
    assert.equal(await redis.get("pedirr:index:schedule-full"), null);
    assert.ok(await db.hubEvent.findUnique({ where: { id: "stale-row" } }));
    assert.equal(await scheduleIndexStale(infrastructure), true);
    // Another run starting meanwhile makes the old one stop in whatever range it is.
    await redis.set("pedirr:index:schedule-full", "123");
    await redis.del("pedirr:index:pace");
    assert.deepEqual(await indexSchedule(infrastructure, metadata, queue, job, now - 50000), {
      skipped: "superseded",
    });
    await redis.del("pedirr:index:schedule-full");
    failing = false;
    for (let step = 0; step < 20; step++) {
      await redis.del("pedirr:index:pace");
      const result = await indexSchedule(infrastructure, metadata, queue, job, now - 40000);
      if (result.done) {
        break;
      }
      job = queued.at(-1).data;
    }
    assert.equal(await db.hubEvent.findUnique({ where: { id: "stale-row" } }), null);
    assert.equal(await scheduleIndexStale(infrastructure), false);
    assert.notEqual(
      (await db.setting.findUniqueOrThrow({ where: { key: SCHEDULE_SETTING } })).value.completedAt,
      completed,
    );
    metadata.events = events;

    // The hourly check does not copy the whole window again while its last copy is fresh.
    calls.length = 0;
    assert.deepEqual(await indexSchedule(infrastructure, metadata, queue, { window: "full" }), {
      skipped: "fresh",
    });
    assert.equal(calls.length, 0);
    const stored = await db.hubEvent.findUniqueOrThrow({ where: { id: "nba-00" } });
    assert.equal(stored.homeTeamName, "Los Angeles Lakers");
    assert.equal(stored.item.homeTeamBadgeUrl, "https://example.invalid/lakers.png");

    // Background copies share one pace: a copy finding it taken waits its turn, page unchanged.
    await redis.set("pedirr:index:pace", "1", "PX", 5000);
    queued.length = 0;
    const waiting = await indexSchedule(infrastructure, metadata, queue, { window: "near" });
    assert.ok(waiting.waiting > 0 && waiting.waiting <= 5000);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].data.page, 1);
    assert.ok(queued[0].options.delay > 0);
    await redis.del("pedirr:index:schedule-near");
    // The hourly run covers today and tomorrow, updates what changed and removes nothing.
    calls.length = 0;
    hub = hub.map((event) =>
      event.id === "wnba-1" ? { ...event, name: "Sparks vs Liberty (moved)" } : event,
    );
    const removedFromHub = hub.find((event) => event.id === "nba-69");
    hub = hub.filter((event) => event !== removedFromHub);
    await run("near");
    assert.equal(calls[0].from, new Date(now).toISOString().slice(0, 10));
    assert.equal(calls[0].to, new Date(now + DAY).toISOString().slice(0, 10));
    assert.equal(
      (await db.hubEvent.findUniqueOrThrow({ where: { id: "wnba-1" } })).name,
      "Sparks vs Liberty (moved)",
    );
    assert.ok(await db.hubEvent.findUnique({ where: { id: "nba-69" } }));
    // A day later the whole window is due again, and removes what Hub no longer lists.
    await db.setting.update({
      where: { key: "index.schedule" },
      data: { value: { completedAt: new Date(Date.now() - 2 * DAY).toISOString() } },
    });
    const full = await run("full", Date.now() + 1000);
    assert.equal(full.removed, 1);
    assert.equal(await db.hubEvent.findUnique({ where: { id: "nba-69" } }), null);

    // Users on a plan, the whole catalog for others.
    await db.hubLeague.createMany({
      data: [
        {
          id: "league-ufc",
          name: "UFC",
          sportId: "sport-combat",
          searchText: "ufc ,",
          syncedAt: new Date(),
        },
        {
          id: "league-nba",
          name: "NBA",
          sportId: "sport-basketball",
          searchText: "nba ,",
          syncedAt: new Date(),
        },
        {
          id: "league-wnba",
          name: "WNBA",
          sportId: "sport-basketball",
          searchText: "wnba ,",
          syncedAt: new Date(),
        },
      ],
    });
    await db.hubTeam.create({
      data: {
        id: "team-lakers",
        name: "Los Angeles Lakers",
        leagueName: "NBA",
        logoUrl: "https://example.invalid/lakers.png",
        searchText: "los angeles lakers ,",
        syncedAt: new Date(),
      },
    });
    const plan = await db.plan.create({
      data: {
        name: "Fights and NBA",
        grants: {
          create: [
            { kind: "SPORT", hubId: "sport-combat", name: "Combat" },
            { kind: "LEAGUE", hubId: "league-nba", name: "NBA" },
          ],
        },
      },
    });
    const fighter = await db.user.create({
      data: { email: "fighter@example.invalid", passwordHash: "unused", planId: plan.id },
    });
    const free = await db.user.create({
      data: { email: "free@example.invalid", passwordHash: "unused" },
    });
    const controller = new CatalogController(
      { search: async () => assert.fail("Hub search is not used for users on a plan") },
      { rate: async () => {} },
      infrastructure,
      new CatalogAccess(infrastructure, {}),
      schedule,
    );
    const as = (viewer) => ({ viewer });

    // The schedule pages in Pedirr: soonest first, next seven days, no cancelled or past events.
    const first = await controller.upcoming({ page: 1 }, as(free));
    assert.equal(first.items.length, SCHEDULE_PAGE_SIZE);
    assert.deepEqual([first.hasMore, first.nextPage], [true, 2]);
    assert.equal(first.items[0].id, "nba-00");
    const second = await controller.upcoming({ page: 2 }, as(free));
    const everything = [...first.items, ...second.items].map((item) => item.id);
    assert.equal(second.hasMore, false);
    assert.equal(new Set(everything).size, everything.length);
    for (const hidden of ["ufc-past", "ufc-late", "ufc-off"]) {
      assert.equal(everything.includes(hidden), false, hidden);
    }
    assert.ok(everything.includes("wnba-1") && everything.includes("ufc-1"));
    const starts = [...first.items, ...second.items].map((item) => Date.parse(item.scheduledStart));
    assert.deepEqual(
      starts,
      [...starts].sort((a, b) => a - b),
    );
    // For a plan, every page is full of the plan's events: no short pages.
    const planned = await controller.upcoming({ page: 1 }, as(fighter));
    assert.equal(planned.items.length, SCHEDULE_PAGE_SIZE);
    assert.ok(planned.items.every((item) => ["league-nba", "league-ufc"].includes(item.leagueId)));
    const rest = await controller.upcoming({ page: 2 }, as(fighter));
    assert.equal(rest.hasMore, false);
    assert.equal(
      [...planned.items, ...rest.items].some((item) => item.leagueId === "league-wnba"),
      false,
    );

    // Users on a plan find leagues, the teams playing in the copy and its events.
    const lakers = await controller.search({ q: "lakers" }, as(fighter));
    const kinds = (result) => result.results.map((item) => item.entityType);
    assert.deepEqual([...new Set(kinds(lakers))], ["team", "event"]);
    const team = lakers.results.find((item) => item.entityType === "team");
    assert.deepEqual([team.id, team.name], ["team-lakers", "Los Angeles Lakers"]);
    assert.equal(team.logoUrl, "https://example.invalid/lakers.png");
    assert.equal(lakers.results.filter((item) => item.entityType === "event").length, 30);
    const ufc = await controller.search({ q: "ufc" }, as(fighter));
    assert.deepEqual(
      ufc.results.map((item) => [item.entityType, item.name]),
      [
        ["league", "UFC"],
        // Still to come first, soonest first; then the past.
        ["event", "UFC 320"],
        ["event", "UFC 321"],
        ["event", "UFC 322"],
        ["event", "UFC 319"],
      ],
    );
    // Events of leagues outside the plan are not found.
    const sparks = await controller.search({ q: "sparks" }, as(fighter));
    assert.deepEqual(sparks.results, []);

    // A copy a few days old still covers the week shown; one older than a week is not used, and
    // the schedule comes from Hub again.
    const copiedDaysAgo = (days) =>
      db.setting.update({
        where: { key: SCHEDULE_SETTING },
        data: { value: { completedAt: new Date(now - days * DAY).toISOString() } },
      });
    await copiedDaysAgo(6);
    assert.equal(await schedule.ready(), true);
    await copiedDaysAgo(8);
    assert.equal(await schedule.ready(), false);
    let hubAsked = false;
    const asked = [];
    const hubOnly = {
      events: async ({ page, from, to }) => {
        hubAsked = true;
        asked.push(Date.parse(to) - Date.parse(from));
        return { items: [], page, totalPages: 1 };
      },
    };
    const fallback = new CatalogController(
      hubOnly,
      { rate: async () => {} },
      infrastructure,
      new CatalogAccess(infrastructure, {}),
      new Schedule(infrastructure, hubOnly),
    );
    await fallback.upcoming({ page: 1 }, as(free));
    assert.equal(hubAsked, true);
    // Without a local copy, "upcoming" asks Hub in ranges of at most a week too.
    assert.ok(asked.length > 1 && asked.every((span) => span <= 6 * DAY), String(asked));
    console.log(
      "Schedule integration passed: whole copies read in ranges of at most a week within one run (resumed after a failure, stopped when superseded, cleaned up once), hourly copies, a shared background pace, cleanup only on whole runs, readiness and staleness, schedule paging for everyone and for plans, plan search of teams and events, fallback to Hub.",
    );
  } finally {
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.$disconnect();
    await redis.quit();
  }
}
main().catch((error) => {
  console.error("Schedule integration test failed:", error);
  process.exitCode = 1;
});
