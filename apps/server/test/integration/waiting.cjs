const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { HttpException, ServiceUnavailableException } = require("@nestjs/common");
const { PrismaClient } = require("@prisma/client");
const { RequestsService } = require("../../dist/requests/service");
const { WaitingRequests } = require("../../dist/requests/waiting");

const DAY = 86400000;
async function main() {
  const schema = "test_waiting_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", schema);
  const db = new PrismaClient({ datasourceUrl: url.href });
  try {
    execFileSync("npx", ["prisma", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url.href },
      stdio: "ignore",
    });
    const plan = await db.plan.create({ data: { name: "Everything", allContent: true } });
    const elsewhere = await db.plan.create({
      data: {
        name: "Another league",
        grants: { create: { kind: "LEAGUE", hubId: "another", name: "Another" } },
      },
    });
    const person = (email, data = {}) =>
      db.user.create({
        data: { email, passwordHash: "unused", role: "USER", planId: plan.id, ...data },
      });
    const fan = await person("fan@example.invalid");
    const other = await person("other@example.invalid");
    const limited = await person("limited@example.invalid", { weeklyRequestLimit: 0 });
    const outside = await person("outside@example.invalid", { planId: elsewhere.id });
    const paused = await person("paused@example.invalid", { active: false });

    let down = true;
    let reads = 0;
    let held = false;
    const league = { id: "league", name: "League", shortId: "lg-100", isActive: true };
    const hub = (value) => async (id) => {
      reads++;
      if (down) {
        throw new ServiceUnavailableException({ code: "METADATA_BUSY", reason: "timeout" });
      }
      return value(id);
    };
    const metadata = {
      league: hub(() => league),
      event: hub((id) => ({
        id,
        name: `Real name of ${id}`,
        leagueId: league.id,
        scheduledStart: "2026-11-10T10:00:00Z",
      })),
    };
    const partInfo = {
      supported: true,
      defaults: ["Prelims", "Main Card"],
      parts: [
        { name: "Prelims", number: 1 },
        { name: "Main Card", number: 2 },
      ],
    };
    const requests = new RequestsService({ db }, metadata, {
      check: async () => ({ state: held ? "available" : "missing" }),
      parts: async () => partInfo,
    });
    const waiting = new WaitingRequests({ db }, requests);
    const event = (identifier, more = {}) => ({ kind: "event", identifier, ...more });
    const code = (expected) => (error) =>
      error instanceof HttpException && error.getResponse().code === expected;

    // Hub does not answer: the request is kept, once, and nobody else hears of it.
    const kept = await waiting.submit(event("one", { title: " A vs B " }), fan);
    assert.deepEqual(kept, { created: false, waiting: true, request: null });
    await waiting.submit(event("one", { title: "A vs B" }), fan);
    const [mine] = await waiting.list(fan);
    assert.equal((await waiting.list(fan)).length, 1);
    assert.deepEqual([mine.title, mine.error, mine.parts], ["A vs B", null, []]);
    assert.ok(!("userId" in mine));
    assert.deepEqual(await waiting.list(other), []);
    await assert.rejects(waiting.cancel(other, mine.id), code("WAITING_NOT_FOUND"));
    assert.equal(await db.request.count(), 0);
    assert.equal(await db.outboxEvent.count(), 0);
    assert.equal((await requests.quota(fan)).used, 0);

    // Still down: it goes on waiting, and a few failures in a row spare Hub the rest.
    for (const id of ["two", "three", "four", "five"]) {
      await waiting.submit(event(id), other);
    }
    reads = 0;
    assert.deepEqual(await waiting.retry(), { sent: 0, refused: 0, waiting: 3 });
    assert.equal(reads, 3);
    // Those not tried go first the next time.
    const tried = await db.waitingRequest.findMany({ orderBy: { attemptedAt: "asc" } });
    await waiting.retry();
    const second = await db.waitingRequest.findUnique({ where: { id: tried[0].id } });
    assert.ok(second.attemptedAt > tried[0].attemptedAt);
    // Cancelled while waiting.
    for (const row of await waiting.list(other)) {
      assert.deepEqual(await waiting.cancel(other, row.id), { ok: true });
    }

    // Hub is back: each is sent with the rules of now, and refusals say why.
    await waiting.submit(event("limited"), limited);
    await waiting.submit(event("outside"), outside);
    await waiting.submit(event("paused"), paused);
    down = false;
    assert.deepEqual(await waiting.retry(), { sent: 1, refused: 2, waiting: 0 });
    const sent = await db.request.findFirstOrThrow({
      include: { subscribers: true, entity: true },
    });
    assert.equal(sent.status, "PENDING");
    // The name comes from Hub, never from what the browser sent.
    assert.equal(sent.entity.title, "Real name of one");
    assert.deepEqual(
      sent.subscribers.map((item) => [item.userId, item.countsTowardQuota]),
      [[fan.id, true]],
    );
    assert.equal(await db.outboxEvent.count({ where: { type: "request.created" } }), 1);
    assert.deepEqual(await waiting.list(fan), []);
    assert.equal((await waiting.list(limited))[0].error, "WEEKLY_LIMIT_REACHED");
    assert.equal((await waiting.list(outside))[0].error, "PLAN_NOT_ALLOWED");
    // A disabled account's waits, and refused ones are not tried again.
    assert.equal((await waiting.list(paused))[0].error, null);
    assert.deepEqual(await waiting.retry(), { sent: 0, refused: 0, waiting: 0 });

    // Asking again after a refusal sends it at once and clears the notice.
    await db.user.update({ where: { id: limited.id }, data: { weeklyRequestLimit: 5 } });
    assert.equal((await waiting.submit(event("limited"), limited)).created, true);
    assert.deepEqual(await waiting.list(limited), []);

    // Already in the library by then.
    down = true;
    await waiting.submit(event("held"), fan);
    down = false;
    held = true;
    await waiting.retry();
    held = false;
    assert.equal((await waiting.list(fan))[0].error, "ALREADY_AVAILABLE");
    await waiting.cancel(fan, (await waiting.list(fan))[0].id);

    // Others request it by parts: the whole event becomes the parts chosen by default.
    await requests.create(event("fight", { parts: ["Main Card"] }), other);
    down = true;
    await waiting.submit(event("fight"), fan);
    down = false;
    assert.equal((await waiting.retry()).sent, 1);
    const fight = await db.requestSubscriber.findFirstOrThrow({
      where: { userId: fan.id, request: { parts: { some: {} } } },
    });
    assert.deepEqual([...fight.parts].sort(), ["Main Card", "Prelims"]);

    // After seven days the person is told to ask again.
    down = true;
    await waiting.submit(event("late"), fan);
    await waiting.retry(Date.now() + 6 * DAY);
    assert.equal((await waiting.list(fan))[0].error, null);
    await waiting.retry(Date.now() + 8 * DAY);
    assert.equal((await waiting.list(fan))[0].error, "WAITING_EXPIRED");

    // Beyond the most a person may keep, the usual error; other errors are never kept.
    await db.waitingRequest.createMany({
      data: Array.from({ length: 50 }, (_, index) => ({
        userId: other.id,
        kind: "event",
        identifier: `many-${index}`,
        title: "Many",
      })),
    });
    await assert.rejects(waiting.submit(event("too-many"), other), code("METADATA_BUSY"));
    await waiting.submit(event("many-1"), other);
    await assert.rejects(
      waiting.submit({ kind: "season", identifier: "season" }, fan),
      code("SEASON_REQUESTS_NOT_ALLOWED"),
    );
    // Deleting the account deletes what it had waiting.
    await db.user.delete({ where: { id: paused.id } });
    assert.equal(await db.waitingRequest.count({ where: { identifier: "paused" } }), 0);
    console.log("Waiting requests integration passed");
  } finally {
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.$disconnect();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
