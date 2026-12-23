const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { NotFoundException, ServiceUnavailableException } = require("@nestjs/common");
const { PrismaClient } = require("@prisma/client");
const { CatalogAccess } = require("../../dist/metadata/access");
const { catalogEvent, catalogLeague, catalogTeam } = require("../../dist/metadata/copy");
const { Schedule } = require("../../dist/metadata/schedule");
const { searchText } = require("../../dist/metadata/text");
const { indexTeams } = require("../../dist/jobs/team-index");

const DAY = 86400000;
/** The local copy: the teams it takes from Hub, how it is searched, and the pages it serves. */
async function main() {
  const schema = "test_search_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", schema);
  const db = new PrismaClient({ datasourceUrl: url.href });
  const infrastructure = { db };
  const access = new CatalogAccess(infrastructure, {});
  const schedule = new Schedule(infrastructure, {});
  try {
    execFileSync("npx", ["prisma", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url.href },
      stdio: "ignore",
    });
    const syncedAt = new Date();
    const league = (id, name, sport) => ({
      id,
      name,
      shortId: `lg-${id}`,
      sportId: `sport-${sport}`,
      sportName: sport,
      searchText: searchText(name),
      syncedAt,
    });
    await db.hubLeague.createMany({
      data: [
        league("liga", "Spanish La Liga", "Soccer"),
        league("cup", "UEFA Champions League", "Soccer"),
        league("acb", "Liga ACB", "Basketball"),
      ],
    });
    const team = (id, name, leagueName, sportName = "Soccer", alternateNames = []) => ({
      id,
      name,
      leagueName,
      sportName,
      alternateNames,
      shortId: `tm-${id}`,
      shortName: null,
      country: null,
      logoUrl: null,
    });
    let hubTeams = [
      team("rm", "Real Madrid", "Spanish La Liga"),
      team("rmb", "Real Madrid", "Liga ACB", "Basketball"),
      team("rmj", "Real Madrid Juvenil", "_No League Soccer"),
      team("atm", "Atlético Madrid", "Spanish La Liga"),
      team("bay", "Bayern München", "German Bundesliga", "Soccer", ["FC Bayern"]),
      team("old", "Gone FC", "Spanish La Liga"),
    ];
    const teamsFromHub = { allTeams: async () => hubTeams };
    const now = Date.now();
    assert.equal((await indexTeams(infrastructure, teamsFromHub, now)).teams, 6);
    assert.deepEqual(await indexTeams(infrastructure, teamsFromHub, now + DAY / 2), {
      skipped: "fresh",
    });
    // An answer missing most teams changes nothing; a normal one removes what is gone.
    const all = hubTeams;
    hubTeams = all.slice(0, 2);
    await assert.rejects(indexTeams(infrastructure, teamsFromHub, now + 2 * DAY), /Incomplete/);
    assert.equal(await db.hubTeam.count(), 6);
    hubTeams = all.filter((item) => item.id !== "old");
    assert.equal((await indexTeams(infrastructure, teamsFromHub, now + 2 * DAY)).removed, 1);

    const event = (id, name, leagueId, home, away, days, extra = {}) => ({
      id,
      name,
      leagueId,
      homeTeamId: home,
      awayTeamId: away,
      scheduledStart: new Date(now + days * DAY),
      searchText: searchText(name, leagueId === "cup" ? "UEFA Champions League" : "La Liga"),
      item: { id, name, leagueId },
      syncedAt,
      ...extra,
    });
    await db.hubEvent.createMany({
      data: [
        event("past", "Atlético Madrid vs Real Madrid", "liga", "atm", "rm", -5),
        event("late", "Real Madrid vs Atlético Madrid", "liga", "rm", "atm", 40),
        event("soon", "Real Madrid vs Bayern München", "cup", "rm", "bay", 3),
        event("off", "Real Madrid vs Nobody", "cup", "rm", null, 4, { status: "cancelled" }),
      ],
    });
    const search = async (leagues, query, similar) => {
      const found = await schedule.search(leagues && new Set(leagues), query, similar);
      const ids = (kind) => found.filter((item) => item.entityType === kind).map((item) => item.id);
      return { teams: ids("team"), events: ids("event") };
    };
    // Words in any order, without accents; what is to come first, then the past.
    assert.deepEqual((await search(null, "madrid REAL")).events, ["soon", "late", "past"]);
    assert.deepEqual((await search(null, "atletico real")).events, ["late", "past"]);
    assert.deepEqual((await search(null, "Atletico")).teams, ["atm"]);
    assert.deepEqual((await search(null, "fc bayern")).teams, ["bay"]);
    assert.deepEqual((await search(null, "champions madrid")).events, ["soon"]);
    // Teams called exactly that first, the one that plays most before the others.
    assert.deepEqual((await search(null, "real madrid")).teams, ["rm", "rmb", "rmj"]);
    // Events are found by what their league goes by, alone or with other words, plan included.
    await db.hubLeague.update({
      where: { id: "cup" },
      data: { searchText: searchText("UEFA Champions League", "UCL") },
    });
    assert.deepEqual((await search(null, "ucl")).events, ["soon"]);
    assert.deepEqual((await search(null, "ucl bayern")).events, ["soon"]);
    assert.deepEqual((await search(null, "ucl atletico")).events, []);
    assert.deepEqual((await search(["liga"], "ucl")).events, []);
    // A league called exactly that goes before what only starts with it, even if sooner, but not
    // before what holds the word: Hub calls one league just "England".
    await db.hubLeague.update({
      where: { id: "cup" },
      data: { searchText: searchText("UEFA Champions League", "UCL", "Anglia") },
    });
    await db.hubEvent.createMany({
      data: [
        event("ucla", "UCLA vs Fresno", "liga", null, null, 1),
        event("national", "Anglia vs Wales", "liga", null, null, 2),
        event("national-late", "Anglia vs Scotland", "liga", null, null, 9),
      ],
    });
    assert.deepEqual((await search(null, "ucl")).events, ["soon", "ucla"]);
    assert.deepEqual((await search(null, "ucla")).events, ["ucla"]);
    assert.deepEqual((await search(null, "anglia")).events, ["national", "national-late", "soon"]);
    await db.hubEvent.deleteMany({ where: { id: { in: ["ucla", "national", "national-late"] } } });
    // Major teams, which Hub numbered first, go before others that match as well.
    assert.deepEqual((await search(null, "madrid")).teams.slice(0, 2), ["atm", "rm"]);
    // Up to three letters must start a word.
    assert.deepEqual((await search(null, "re")).teams.sort(), ["rm", "rmb", "rmj"]);
    assert.deepEqual((await search(null, "id")).teams, []);
    assert.deepEqual((await search(null, "rid")).teams, []);
    assert.deepEqual(await search(null, "%%"), { teams: [], events: [] });
    // Typing mistakes are found only when asked for similar names.
    assert.deepEqual(await search(null, "real madird"), { teams: [], events: [] });
    assert.equal((await search(null, "real madird", true)).teams[0], "rm");
    assert.deepEqual((await access.searchLeagues(null, "champoins", true)).results[0].id, "cup");
    assert.deepEqual(await search(null, "zzzzqqq", true), { teams: [], events: [] });
    // Swapped letters are found even where few trigrams are left in common.
    assert.deepEqual((await search(null, "byaern munihc", true)).teams, ["bay"]);
    // Each word must resemble something: sharing one of them is not enough.
    assert.deepEqual(await search(null, "madrid bowling", true), { teams: [], events: [] });
    assert.deepEqual(await search(null, "madird 300", true), { teams: [], events: [] });
    // The lower likeness lasted for those searches only.
    const [{ threshold }] = await db.$queryRaw`
      SELECT current_setting('pg_trgm.word_similarity_threshold') AS threshold`;
    assert.equal(Number(threshold), 0.6);

    // A plan: its own leagues' teams and events, and the teams playing in them from elsewhere.
    assert.deepEqual(await search(["cup"], "madrid"), { teams: ["rm"], events: ["soon"] });
    assert.deepEqual((await search(["cup"], "bayern")).teams, ["bay"]);
    // "Liga ACB" is basketball: a team's sport tells leagues apart.
    assert.deepEqual((await search(["acb"], "real madrid")).teams, ["rmb"]);
    assert.deepEqual(await search([], "madrid"), { teams: [], events: [] });
    assert.deepEqual(await search(["acb"], "bayren", true), { teams: [], events: [] });
    const scope = { leagues: new Set(["cup"]), sports: new Set(["sport-Basketball"]) };
    const leagues = async (query) =>
      (await access.searchLeagues(scope, query)).results.map((item) => item.id);
    assert.deepEqual(await leagues("liga"), ["acb"]);
    assert.deepEqual(await leagues("LG-cup"), ["cup"]);

    // Pages: a copied event or team needs no Hub; an old copy only stands in for a busy Hub.
    const never = () => assert.fail("Hub must not be asked");
    assert.equal((await catalogEvent(db, { event: never }, "soon")).leagueId, "cup");
    const madrid = await catalogTeam(db, { team: never }, "rmj");
    assert.deepEqual([madrid.name, madrid.leagueName], ["Real Madrid Juvenil", null]);
    const busy = async () => {
      throw new ServiceUnavailableException({ code: "METADATA_BUSY" });
    };
    const gone = async () => {
      throw new NotFoundException({ code: "METADATA_NOT_FOUND" });
    };
    await db.hubEvent.update({
      where: { id: "soon" },
      data: { syncedAt: new Date(now - 3 * DAY) },
    });
    const moved = async () => ({ id: "soon", name: "Moved" });
    assert.equal((await catalogEvent(db, { event: moved }, "soon")).name, "Moved");
    assert.equal((await catalogEvent(db, { event: busy }, "soon")).leagueId, "cup");
    await assert.rejects(catalogEvent(db, { event: gone }, "soon"), NotFoundException);
    await assert.rejects(catalogEvent(db, { event: busy }, "unknown"), ServiceUnavailableException);
    assert.equal((await catalogLeague(db, { league: busy }, "cup")).sportName, "Soccer");
    const started = Date.now();
    const slow = () => new Promise((resolve) => setTimeout(resolve, 3000, { id: "cup" }).unref());
    assert.equal(
      (await catalogLeague(db, { league: slow }, "lg-cup")).name,
      "UEFA Champions League",
    );
    assert.ok(Date.now() - started < 2000);
    console.log(
      "Catalog search integration passed: teams copied whole and guarded against partial answers, words in any order without accents, typing mistakes, order, plans through leagues and cups, and pages served from the copy.",
    );
  } finally {
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.$disconnect();
  }
}
main().catch((error) => {
  console.error("Catalog search integration test failed:", error);
  process.exitCode = 1;
});
