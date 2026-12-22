const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const Redis = require("ioredis");

process.env.HUB_REQUESTS_PER_MINUTE = "10";
const { HubProvider } = require("../../dist/metadata/hub");

/** The Hub budgets against a real Redis, since they live in a script it runs. */
async function main() {
  const prefix = `test_hub_${randomUUID()}:`;
  const redis = new Redis(process.env.REDIS_URL, { keyPrefix: prefix });
  const plain = new Redis(process.env.REDIS_URL);
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async (url) => {
    calls++;
    return Response.json({ id: String(url), name: "League" });
  };
  const people = new HubProvider({ redis });
  const worker = new HubProvider({ redis }, { background: true });
  const refusals = async (provider, count, name) => {
    let refused = 0;
    for (let index = 0; index < count; index++) {
      await provider.league(`${name}-${index}`).catch((error) => {
        const body = error.getResponse();
        assert.equal(body.reason, "local_limit");
        assert.ok(body.retryAfterSeconds >= 1 && body.retryAfterSeconds <= 60);
        refused++;
      });
    }
    return refused;
  };
  try {
    // Background work stops at half of the budget, however much it asks for.
    assert.equal(await refusals(worker, 12, "worker"), 7);
    assert.equal(calls, 5);
    // The other half is still there for people: refused calls took nothing.
    assert.equal(await refusals(people, 5, "person"), 0);
    assert.equal(calls, 10);
    assert.equal(await refusals(people, 1, "late"), 1);
    assert.equal(calls, 10);
    // What is already known costs nothing, even with the budget spent.
    await people.league("person-0");
    const key = "pedirr:hub:budget:";
    assert.equal(await redis.get(key + "minute"), "10");
    assert.equal(await redis.get(key + "background:minute"), "5");
    assert.ok((await redis.ttl(key + "hour")) > 3500);
    // The hourly budget holds after the minute has passed.
    await redis.del(key + "minute", key + "background:minute");
    await redis.set(key + "hour", "1500", "EX", 40);
    assert.equal(await refusals(people, 1, "hour"), 1);
    // An answer that is no longer fresh is still kept for days, for when Hub fails.
    const stored = (await plain.keys(`${prefix}pedirr:hub:v2:*`))[0];
    assert.ok((await plain.ttl(stored)) > 2 * 86400);
    console.log(
      "Hub integration passed: budgets per minute and hour, a background share that leaves the rest to people, refused calls that cost nothing, and answers kept for days.",
    );
  } finally {
    global.fetch = originalFetch;
    const keys = await plain.keys(`${prefix}*`);
    if (keys.length) {
      await plain.del(...keys);
    }
    await redis.quit();
    await plain.quit();
  }
}
main().catch((error) => {
  console.error("Hub integration test failed:", error);
  process.exitCode = 1;
});
