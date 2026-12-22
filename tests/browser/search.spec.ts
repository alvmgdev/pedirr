import { test, expect, type Page, type Route } from "@playwright/test";

const user = {
  id: "viewer",
  email: "viewer@example.invalid",
  role: "USER",
  locale: "en",
  timezone: "UTC",
  plan: null as object | null,
};
const own = [
  { id: "team-1", name: "Real Madrid", entityType: "team" },
  { id: "event-1", name: "Real Madrid vs Getafe", entityType: "event", leagueId: "liga" },
];
const hubRow = (id: string, name: string, league: string, date: string) => ({
  hubId: id,
  strEvent: name,
  idLeague: league,
  strLeague: league,
  strTimestamp: date,
});

/** Pedirr and Hub, as each test wants them; `calls` keeps what was asked of both. */
async function serve(
  page: Page,
  handlers: Record<string, (route: Route, url: URL) => unknown> = {},
  viewer = user,
) {
  const calls: string[] = [];
  const answer = async (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/v1", "");
    calls.push(decodeURIComponent(path + url.search));
    const key = Object.keys(handlers)
      .filter((prefix) => path.startsWith(prefix))
      .sort((a, b) => b.length - a.length)[0];
    if (key) {
      return handlers[key](route, url);
    }
    if (path === "/auth/me") {
      return route.fulfill({ json: viewer });
    }
    if (path === "/catalog/search") {
      return route.fulfill({ json: { results: own, limited: [], similar: false } });
    }
    if (path === "/catalog/allowed") {
      return route.fulfill({ json: { all: true, leagues: [] } });
    }
    if (path.startsWith("/api/v2/json/search/event/")) {
      return route.fulfill({ json: { data: { search: null } } });
    }
    return route.fulfill({ json: { items: [], page: 1, totalPages: 1 } });
  };
  await page.route("**/api/v1/**", answer);
  await page.route("https://sportarr.net/**", answer);
  return { calls, asked: (prefix: string) => calls.filter((call) => call.startsWith(prefix)) };
}
const field = (page: Page) => page.getByRole("searchbox", { name: "Search" });
const heading = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });
const HUB_SEARCH = "/api/v2/json/search/event/";
const busy = (route: Route) =>
  route.fulfill({ status: 503, json: { code: "METADATA_BUSY", retryAfterSeconds: 30 } });

test("results appear while typing and Hub is asked once, when typing stops", async ({ page }) => {
  const { asked } = await serve(page, {
    [HUB_SEARCH]: (route) =>
      route.fulfill({
        json: {
          data: {
            search: [
              hubRow("event-1", "Repeated", "lg-1", "2099-01-01T00:00:00Z"),
              hubRow("old", "Old Clasico", "lg-1", "2010-01-01T00:00:00Z"),
              hubRow("next", "Next Clasico", "lg-1", "2099-01-01T00:00:00Z"),
            ],
          },
        },
      }),
  });
  await page.goto("/");
  await field(page).pressSequentially("real madrid", { delay: 60 });
  await expect(heading(page, "Real Madrid")).toBeVisible();
  // Hub's events join the copy's, without repeating any: coming ones first, then the past.
  await expect(page.locator(".fixture-event h3")).toHaveText([
    "Real Madrid vs Getafe",
    "Next Clasico",
    "Old Clasico",
  ]);
  expect(asked(HUB_SEARCH)).toEqual([HUB_SEARCH + "real madrid"]);
  await expect(page).toHaveURL(/q=real\+madrid/);
  // Counters per kind, and a kind on its own.
  const kinds = page.getByRole("navigation", { name: "Filter returned results" });
  await expect(kinds.getByRole("button")).toHaveText(["All 4", "Leagues 0", "Teams 1", "Events 3"]);
  await kinds.getByRole("button", { name: "Teams" }).click();
  await expect(page.locator(".fixture-event")).toHaveCount(0);
  // Typing on keeps the kind; going back leaves the search and empties the field.
  await field(page).press("End");
  await field(page).pressSequentially(" cf");
  await expect(page).toHaveURL(/q=real\+madrid\+cf&type=team/);
  await page.getByRole("button", { name: "This week" }).click();
  await expect(field(page)).toHaveValue("");
  await page.goBack();
  await expect(field(page)).toHaveValue("real madrid cf");
});

test("going back from an event returns to the search and its results", async ({ page }) => {
  await serve(page);
  await page.goto("/");
  await field(page).fill("real madrid");
  await page.getByRole("link", { name: /Real Madrid vs Getafe/ }).click();
  await expect(page).toHaveURL(/catalog\/event\/event-1/);
  await page.goBack();
  await expect(field(page)).toHaveValue("real madrid");
  await expect(heading(page, "Real Madrid")).toBeVisible();
  // One more step leaves the search, however many letters it took.
  await page.goBack();
  await expect(field(page)).toHaveValue("");
  await expect(page).not.toHaveURL(/q=/);
});

test("previous results stay while the next ones load", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await serve(page, {
    "/catalog/search": async (route, url) => {
      if (url.searchParams.get("q") === "real") {
        return route.fulfill({ json: { results: own } });
      }
      await held;
      return route.fulfill({
        json: { results: [{ id: "n", name: "Real Betis", entityType: "team" }] },
      });
    },
  });
  await page.goto("/?q=real");
  await expect(heading(page, "Real Madrid")).toBeVisible();
  await field(page).fill("real betis");
  await expect(page).toHaveURL(/betis/);
  await expect(heading(page, "Real Madrid")).toBeVisible();
  release();
  await expect(heading(page, "Real Betis")).toBeVisible();
  await expect(heading(page, "Real Madrid")).toHaveCount(0);
});

test("only the plan's leagues are shown from Hub", async ({ page }) => {
  const { asked } = await serve(
    page,
    {
      "/catalog/allowed": (route) =>
        route.fulfill({ json: { all: false, leagues: [{ id: "liga", shortId: "lg-1" }] } }),
      [HUB_SEARCH]: (route) =>
        route.fulfill({
          json: {
            data: {
              search: [
                hubRow("in", "Inside", "lg-1", "2020-01-01T00:00:00Z"),
                hubRow("out", "Outside", "lg-2", "2020-01-01T00:00:00Z"),
              ],
            },
          },
        }),
    },
    { ...user, plan: { id: "p", name: "Football", allContent: false } },
  );
  await page.goto("/?q=side");
  await expect(heading(page, "Inside")).toBeVisible();
  await expect(heading(page, "Outside")).toHaveCount(0);
  expect(asked("/catalog/allowed")).toEqual(["/catalog/allowed?leagues=lg-1,lg-2"]);
});

test("the server stands in for Hub, and failing too leaves a retry", async ({ page }) => {
  let failing = true;
  const { asked } = await serve(page, {
    [HUB_SEARCH]: (route) => route.abort(),
    "/catalog/search/more": (route) =>
      failing
        ? busy(route)
        : route.fulfill({
            json: { results: [{ id: "far", name: "Far Away Final", entityType: "event" }] },
          }),
  });
  await page.goto("/?q=real");
  await expect(page.getByText("More events could not be loaded.")).toBeVisible();
  // What Pedirr has is still there, and nothing says the catalog is busy.
  await expect(heading(page, "Real Madrid")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  failing = false;
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(heading(page, "Far Away Final")).toBeVisible();
  expect(asked("/catalog/search/more")).toHaveLength(2);
});

test("similar names are said to be so, until Hub has real matches", async ({ page }) => {
  let found = false;
  await serve(page, {
    "/catalog/search": (route) =>
      route.fulfill({ json: { results: own, similar: true, limited: ["event"] } }),
    [HUB_SEARCH]: (route) =>
      route.fulfill({
        json: {
          data: { search: found ? [hubRow("x", "Exact", "l", "2020-01-01T00:00:00Z")] : null },
        },
      }),
  });
  await page.goto("/?q=real+madird");
  await expect(page.getByText("These names are similar.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Events" })).toHaveText("Events 1+");
  found = true;
  await page.goto("/?q=exact");
  await expect(page.locator(".fixture-event h3").first()).toHaveText("Exact");
  await expect(page.getByText("These names are similar.")).toHaveCount(0);
});

test("a full list of events or a two-letter search does not ask Hub", async ({ page }) => {
  const { asked } = await serve(page, {
    "/catalog/search": (route) =>
      route.fulfill({ json: { results: own, similar: false, limited: ["event"] } }),
  });
  await page.goto("/?q=vs");
  await expect(heading(page, "Real Madrid")).toBeVisible();
  await field(page).fill("madrid");
  await expect(page).toHaveURL(/madrid/);
  await page.waitForTimeout(1200);
  expect(asked(HUB_SEARCH)).toEqual([]);
});

test("a page the server cannot answer is read from Hub, inside the plan only", async ({ page }) => {
  const event = { id: "far", name: "Final 1999", leagueId: "liga" };
  let leagues = [{ id: "liga", shortId: "lg-1" }];
  await serve(page, {
    "/catalog/events/far": busy,
    "/catalog/allowed": (route) => route.fulfill({ json: { all: false, leagues } }),
    "/api/public/v1/events/far": (route) => route.fulfill({ json: event }),
    "/requests/lookup": (route) => route.fulfill({ json: { state: "missing" } }),
  });
  await page.goto("/catalog/event/far");
  await expect(page.getByRole("heading", { name: "Final 1999" }).first()).toBeVisible();
  leagues = [];
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("plan");
  await expect(page.getByText("Final 1999")).toHaveCount(0);
});

test("a slow server does not hold a page that Hub answers", async ({ page }) => {
  await serve(page, {
    "/catalog/teams/t1": () => new Promise(() => {}),
    "/catalog/events": busy,
    "/api/public/v1/teams/t1": (route) => route.fulfill({ json: { id: "t1", name: "Slow Team" } }),
    "/api/public/v1/events": (route, url) => {
      expect(url.search).toBe("?team=t1&page=1&order=desc&page_size=50");
      return route.fulfill({
        json: {
          items: [{ id: "e", name: "Team Final", leagueId: "liga" }],
          page: 1,
          totalPages: 1,
        },
      });
    },
  });
  await page.goto("/catalog/team/t1");
  await expect(heading(page, "Team Final")).toBeVisible();
  await expect(page.getByText("Slow Team").first()).toBeVisible();
});
