const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { HubProvider, parsePage, retrySeconds } = require("../dist/metadata/hub");
const { CatalogController } = require("../dist/metadata/controller");
const { Schedule } = require("../dist/metadata/schedule");
const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});
/** Just enough Redis for the Hub client; budgets are tested against a real one (hub.cjs). */
function fixture(options) {
  const data = new Map();
  const redis = {
    get: async (key) => data.get(key) ?? null,
    del: async (key) => data.delete(key),
    ttl: async (key) => (data.has(key) ? Number(data.get(key)) : -2),
    incr: async (key) => data.set(key, Number(data.get(key) ?? 0) + 1).get(key),
    expire: async () => 1,
    set: async (key, value, _, seconds, nx) => {
      if (nx && data.has(key)) {
        return null;
      }
      data.set(key, key.endsWith(":pause") ? seconds : value);
      return "OK";
    },
    eval: async (script, keys, key, value) => {
      if (key.includes(":budget:")) {
        return 0;
      }
      if (key.endsWith(":cooldown")) {
        data.set(key, value);
        return 1;
      }
      if (data.get(key) === value) {
        data.delete(key);
      }
      return 1;
    },
  };
  /** Makes everything cached so far old, as if its time had passed. */
  const age = () => {
    for (const [key, value] of data) {
      if (/^pedirr:hub:v2:[a-f0-9]+$/.test(key)) {
        data.set(key, JSON.stringify({ ...JSON.parse(value), freshUntil: 0 }));
      }
    }
  };
  return { provider: new HubProvider({ redis }, options), data, redis, age };
}
/** Catalog access for viewers without a restrictive plan. */
const unrestricted = { scope: async () => null, includes: () => true };
/** A schedule without a complete local copy, so it reads Hub through `metadata`. */
const hubSchedule = (metadata) =>
  new Schedule({ db: { setting: { findUnique: async () => null } } }, metadata);
test("search uses the documented contract and reuses shared cached results", async () => {
  const { provider, redis } = fixture();
  let calls = 0;
  global.fetch = async (url) => {
    calls++;
    assert.equal(url.pathname, "/api/public/v1/search");
    assert.equal(url.searchParams.get("types"), "league,team,event");
    assert.equal(url.searchParams.get("q"), "Real Madrid");
    return Response.json({
      query: "Real Madrid",
      total: 1,
      results: [{ id: "uuid", name: "Real Madrid", shortId: "tm-123", entityType: "team" }],
    });
  };
  const first = await provider.search("Real Madrid");
  const secondReplica = new HubProvider({ redis });
  assert.deepEqual(await secondReplica.search("Real Madrid"), first);
  assert.equal(calls, 1);
});
test("429 cooldown applies to other routes and honors Retry-After", async () => {
  const { provider } = fixture();
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return new Response("", { status: 429, headers: { "Retry-After": "120" } });
  };
  await assert.rejects(
    provider.league("nfl"),
    (error) => error.getResponse().retryAfterSeconds === 120,
  );
  await assert.rejects(
    provider.team("arsenal"),
    (error) => error.getResponse().retryAfterSeconds === 120,
  );
  assert.equal(calls, 1);
  assert.equal(retrySeconds("invalid"), 60);
  assert.ok(retrySeconds(new Date(Date.now() + 30000).toUTCString()) >= 29);
});
test("malformed pages fail without being cached and release the request lock", async () => {
  const { provider } = fixture();
  global.fetch = async () =>
    Response.json({
      items: [{ title: "Missing identity" }],
      total: 1,
      page: 1,
      pageSize: 50,
      totalPages: 1,
    });
  await assert.rejects(
    provider.events({ page: 1 }),
    (error) => error.getResponse().code === "METADATA_INVALID",
  );
  global.fetch = async () =>
    Response.json({ items: [], total: 0, page: 1, pageSize: 50, totalPages: 0 });
  assert.equal((await provider.events({ page: 1 })).total, 0);
  assert.throws(() => parsePage({ items: [], total: 0, page: -1, pageSize: 50, totalPages: 0 }));
});
test("event filters preserve explicit season and provider identifiers", async () => {
  const { provider } = fixture();
  global.fetch = async (url) => {
    assert.equal(url.searchParams.get("league"), "league-uuid");
    assert.equal(url.searchParams.get("season"), "sn-123");
    assert.equal(url.searchParams.get("page"), "2");
    assert.equal(url.searchParams.get("page_size"), "50");
    assert.equal(url.searchParams.get("order"), "desc");
    return Response.json({
      items: [{ id: "event-uuid", shortId: "ev-123", tsdbId: "987", name: "Final" }],
      total: 51,
      page: 2,
      pageSize: 50,
      totalPages: 2,
    });
  };
  const page = await provider.events({
    league: "league-uuid",
    season: "sn-123",
    page: 2,
    order: "desc",
  });
  assert.equal(page.items[0].tsdbId, "987");
  assert.equal(page.items[0].shortId, "ev-123");
});
test("upcoming excludes past, cancelled, and undated entries while preserving pagination", async () => {
  const future = new Date(Date.now() + 3600000).toISOString();
  const metadata = {
    events: async () => ({
      page: 1,
      totalPages: 3,
      items: [
        { id: "past", scheduledStart: "2000-01-01T00:00:00Z" },
        { id: "future", scheduledStart: future },
        { id: "cancelled", scheduledStart: future, status: "cancelled" },
        { id: "undated", scheduledStart: null },
      ],
    }),
  };
  const controller = new CatalogController(
    metadata,
    { rate: async () => {} },
    {},
    unrestricted,
    hubSchedule(metadata),
  );
  const result = await controller.upcoming({ page: 1 }, { viewer: { id: "viewer" } });
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["future"],
  );
  assert.equal(result.hasMore, true);
});

test("overlapping metadata reads share the completed cache entry across replicas", async () => {
  const { provider, redis } = fixture();
  let calls = 0;
  global.fetch = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 150));
    return Response.json({ id: "league", name: "League" });
  };
  const second = new HubProvider({ redis });
  const [a, b] = await Promise.all([provider.league("league"), second.league("league")]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
});

test("upcoming preserves the broadcast-date margin and skips past-only pages with an explicit next cursor", async () => {
  const calls = [];
  const future = new Date(Date.now() + 3600000).toISOString();
  const metadata = {
    events: async (filters) => {
      calls.push(filters);
      return {
        page: filters.page,
        totalPages: 4,
        items:
          filters.page === 1
            ? [{ id: "past", scheduledStart: "2000-01-01T00:00:00Z" }]
            : [{ id: "future", scheduledStart: future }],
      };
    },
  };
  const controller = new CatalogController(
    metadata,
    { rate: async () => {} },
    {},
    unrestricted,
    hubSchedule(metadata),
  );
  const result = await controller.upcoming({ page: 1 }, { viewer: { id: "viewer" } });
  assert.equal(calls[0].from, new Date(Date.now() - 86400000).toISOString().slice(0, 10));
  // Hub is asked a week at a time, never the whole margin at once.
  assert.equal(calls[0].to, new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10));
  assert.equal(calls[0].pageSize, 100);
  assert.deepEqual(
    calls.map((item) => item.page),
    [1, 2],
  );
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["future"],
  );
  assert.equal(result.nextPage, 3);
});

test("empty upcoming scans are bounded and do not report false exhaustion", async () => {
  let calls = 0;
  const metadata = {
    events: async ({ page }) => {
      calls++;
      return { page, totalPages: 20, items: [] };
    },
  };
  const controller = new CatalogController(
    metadata,
    { rate: async () => {} },
    {},
    unrestricted,
    hubSchedule(metadata),
  );
  const result = await controller.upcoming({ page: 1 }, { viewer: { id: "viewer" } });
  assert.equal(calls, 5);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextPage, 6);
});

test("background copies leave most of the Hub budget to people", () => {
  const { backgroundDelayMs } = require("../dist/jobs/paged-sync");
  // A budget of 20 calls a minute allows copies 6 of them: one every 10 seconds.
  assert.equal(backgroundDelayMs(20), 10000);
  assert.equal(backgroundDelayMs(1), 60000);
  // Never faster than 500 calls an hour, however large the budget per minute.
  assert.equal(backgroundDelayMs(60), 7200);
  assert.equal(backgroundDelayMs(1000), 7200);
});

test("Hub's league-aware search reads events with their league and teams with theirs", async () => {
  const { provider } = fixture();
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return String(url).includes("/search/event/")
      ? Response.json({
          data: {
            search: [
              {
                hubId: "event-uuid",
                hubShortId: "ev-1",
                strEvent: "UFC 300 Pereira vs Hill",
                idLeague: "lg-000079",
                strLeague: "UFC",
                strSport: "Combat",
                strTimestamp: "2024-04-14T02:00:00+00:00",
                strPoster: "https://sportarr.net/poster.jpg",
              },
              { strEvent: "No Hub ID" },
            ],
          },
        })
      : Response.json({ data: { search: null } });
  };
  const found = await provider.searchWithLeagues(" UFC 300 ");
  assert.deepEqual(urls.sort(), [
    "https://sportarr.net/api/v2/json/search/event/UFC%20300",
    "https://sportarr.net/api/v2/json/search/team/UFC%20300",
  ]);
  assert.equal(found.events.length, 1);
  assert.deepEqual(
    [found.events[0].id, found.events[0].leagueShortId, found.events[0].scheduledStart],
    ["event-uuid", "lg-000079", "2024-04-14T02:00:00+00:00"],
  );
  assert.equal(found.events[0].posterUrl, "https://sportarr.net/poster.jpg");
  assert.deepEqual(found.teams, []);
});

test("unexpected league-aware search responses are refused", () => {
  const { parseMirrorEvents, parseMirrorTeams } = require("../dist/metadata/hub");
  for (const value of [null, {}, { data: { search: "x" } }]) {
    assert.throws(() => parseMirrorEvents(value));
  }
  assert.deepEqual(
    parseMirrorTeams({
      data: {
        search: [
          { hubId: "t", strTeam: "Boston Celtics", strLeague: "NBA", strSport: "Basketball" },
        ],
      },
    }).map((team) => [team.id, team.name, team.leagueName, team.sportName]),
    [["t", "Boston Celtics", "NBA", "Basketball"]],
  );
});

test("Hub failures say whether Hub timed out, was unreachable or answered with an error", async () => {
  const reasonOf = async (fetcher) => {
    const { provider } = fixture();
    global.fetch = fetcher;
    try {
      await provider.events({ page: 1 });
    } catch (error) {
      const body = error.getResponse();
      return [body.code, body.reason, body.status];
    }
    assert.fail("expected a failure");
  };
  assert.deepEqual(
    await reasonOf(async () => {
      throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
    }),
    ["METADATA_BUSY", "timeout", undefined],
  );
  assert.deepEqual(
    await reasonOf(async () => {
      throw new TypeError("fetch failed");
    }),
    ["METADATA_BUSY", "network", undefined],
  );
  assert.deepEqual(await reasonOf(async () => new Response("bad gateway", { status: 502 })), [
    "METADATA_BUSY",
    "upstream",
    502,
  ]);
});

test("league-aware searches are served from the cache when repeated", async () => {
  const { provider } = fixture();
  let calls = 0;
  global.fetch = async (url) => {
    calls++;
    return Response.json({
      data: {
        search: String(url).includes("/event/")
          ? [{ hubId: "e", strEvent: "Sevilla vs Betis", idLeague: "lg-1" }]
          : [{ hubId: "t", strTeam: "Sevilla", strLeague: "La Liga" }],
      },
    });
  };
  const first = await provider.searchWithLeagues("sevilla");
  assert.deepEqual(await provider.searchWithLeagues("sevilla"), first);
  assert.equal(first.events[0].name, "Sevilla vs Betis");
  assert.equal(calls, 2);
});

test("people get the last known answer when Hub fails or is slow, and the next read is fresh", async () => {
  const { provider, data, age } = fixture({ staleWaitMs: 30, personWaitMs: 60 });
  global.fetch = async () => Response.json({ id: "ufc", name: "Old name" });
  await provider.league("ufc");
  age();
  global.fetch = async () => new Response("", { status: 502 });
  assert.equal((await provider.league("ufc")).name, "Old name");
  // Slow: the old answer comes at once, and the call goes on and replaces it.
  global.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return Response.json({ id: "ufc", name: "New name" });
  };
  const started = Date.now();
  assert.equal((await provider.league("ufc")).name, "Old name");
  assert.ok(Date.now() - started < 110);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await provider.league("ufc")).name, "New name");
  // Hub saying it is gone is an answer: the old one is neither shown nor kept.
  age();
  global.fetch = async () => new Response("", { status: 404 });
  await assert.rejects(
    provider.league("ufc"),
    (error) => error.getResponse().code === "METADATA_NOT_FOUND",
  );
  assert.equal([...data.keys()].filter((key) => key.includes(":v2:")).length, 0);
});

test("with nothing to show, a person waits a bounded time and the answer is kept", async () => {
  const { provider } = fixture({ personWaitMs: 40 });
  global.fetch = async () => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    return Response.json({ id: "ufc", name: "UFC" });
  };
  await assert.rejects(provider.league("ufc"), (error) => {
    const { reason, retryAfterSeconds } = error.getResponse();
    return reason === "timeout" && retryAfterSeconds === 3;
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  global.fetch = async () => assert.fail("already cached");
  assert.equal((await provider.league("ufc")).name, "UFC");
});

test("background work never acts on an old answer", async () => {
  const { provider, redis, age } = fixture();
  global.fetch = async () => Response.json({ id: "ev", name: "Final" });
  await provider.event("ev");
  age();
  global.fetch = async () => new Response("", { status: 502 });
  await assert.rejects(
    new HubProvider({ redis }, { background: true }).event("ev"),
    (error) => error.getResponse().reason === "upstream",
  );
});

test("after three failures in a row Hub is left alone, and a success starts the count again", async () => {
  const { provider, data } = fixture();
  let calls = 0;
  const fail = async () => {
    calls++;
    return new Response("", { status: 503 });
  };
  global.fetch = fail;
  await assert.rejects(provider.league("a"));
  await assert.rejects(provider.league("b"));
  global.fetch = async () => Response.json({ id: "c", name: "C" });
  await provider.league("c");
  global.fetch = fail;
  await assert.rejects(provider.league("d"));
  await assert.rejects(provider.league("e"));
  assert.equal(data.has("pedirr:hub:pause"), false);
  await assert.rejects(provider.league("f"));
  assert.equal(calls, 5);
  await assert.rejects(
    provider.league("g"),
    (error) => error.getResponse().retryAfterSeconds === 30,
  );
  assert.equal(calls, 5);
});

test("search text ignores case, accents and punctuation, and never holds a wildcard", () => {
  const { searchKey, searchText } = require("../dist/metadata/text");
  assert.equal(searchKey("  Atlético-Madrid (B) "), "atletico madrid b");
  assert.equal(searchKey("Łódź", null, "Bodø/Glimt"), "lodz bodo glimt");
  assert.equal(searchKey("Αλβανία"), "αλβανια");
  assert.equal(searchKey("100%_\\"), "100");
  assert.equal(searchKey("%%"), "");
  assert.equal(searchText("Real Madrid", "MAD"), "real madrid , mad");
  assert.equal(searchText("UFC"), "ufc ,");
  // Each other name stands apart, so that one of them can be matched whole.
  assert.equal(searchText("UEFA Cup", "UC", null, "", "Cup"), "uefa cup , uc , cup");
});

test("the list of every team is read with its other names, and is not cached", async () => {
  const { provider, data } = fixture();
  global.fetch = async (url) => {
    assert.equal(String(url), "https://sportarr.net/api/v2/json/all/teams");
    return Response.json({
      list: [
        {
          hubId: "t1",
          hubShortId: "tm-1",
          strTeam: "APOEL",
          strAlternate: "APOEL Nicosia, UUID:98821e15",
          strLeague: "Cyprus First Division",
          strSport: "Soccer",
          strBadge: "https://sportarr.net/b.png",
        },
        { strTeam: "No Hub ID" },
      ],
    });
  };
  assert.deepEqual(await provider.allTeams(), [
    {
      id: "t1",
      name: "APOEL",
      shortId: "tm-1",
      shortName: null,
      alternateNames: ["APOEL Nicosia"],
      leagueName: "Cyprus First Division",
      sportName: "Soccer",
      country: null,
      logoUrl: "https://sportarr.net/b.png",
    },
  ]);
  assert.equal(data.size, 0);
  global.fetch = async () => Response.json({ list: null });
  await assert.rejects(
    provider.allTeams(),
    (error) => error.getResponse().code === "METADATA_INVALID",
  );
});
