import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

const user = {
  id: "viewer",
  email: "viewer@example.invalid",
  role: "USER",
  active: true,
  locale: "en",
  timezone: "UTC",
};
const event = {
  id: "event-1",
  name: "Reds vs Blues",
  leagueName: "Example League",
  leagueId: "league-1",
  scheduledStart: "2027-01-07T17:30:00Z",
};
const row = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "event",
  identifier: event.id,
  title: event.name,
  parts: [],
  error: null as string | null,
  createdAt: "2026-12-23T10:00:00Z",
};
/** Hub does not answer; the event itself is in Pedirr's copy. */
async function fixtures(page: Page, start: (typeof row)[] = [], locale = "en") {
  const state = { waiting: start, posts: [] as unknown[] };
  await page.route("**/api/v1/**", (route) => {
    const call = route.request();
    const path = new URL(call.url()).pathname.replace("/api/v1", "");
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/auth/me") {
      return json({ ...user, locale });
    }
    if (path === "/auth/csrf") {
      return json({ token: "fixture-token" });
    }
    if (path === "/catalog/events/event-1") {
      return json(event);
    }
    if (path === "/requests/lookup" || path === "/requests/parts") {
      return json({ code: "METADATA_BUSY", reason: "timeout", retryAfterSeconds: 30 }, 503);
    }
    if (path === "/requests/waiting") {
      return json(state.waiting);
    }
    if (path.startsWith("/requests/waiting/") && call.method() === "DELETE") {
      state.waiting = state.waiting.filter((item) => !path.endsWith(item.id));
      return json({ ok: true });
    }
    if (path === "/requests" && call.method() === "POST") {
      state.posts.push(call.postDataJSON());
      state.waiting = [row];
      return json({ created: false, waiting: true, request: null }, 201);
    }
    if (path === "/requests") {
      return json({ items: [], total: 0 });
    }
    return json({});
  });
  return state;
}

test("an event requested while the catalog is down is saved, listed and can be cancelled", async ({
  page,
}) => {
  const state = await fixtures(page);
  await page.goto("/catalog/event/event-1");
  const box = page.getByRole("complementary", { name: "Request" });
  // Said before confirming, parts included, and never as an error.
  await expect(box.getByText("we will save it and send it when it is back")).toBeVisible();
  await expect(box.getByText("all of it is requested")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await box.getByRole("button", { name: "Request this event" }).click();
  await expect(box.getByText("We have saved your request.")).toBeVisible();
  await expect(box.getByText("Waiting", { exact: true })).toBeVisible();
  await expect(box.getByRole("button", { name: "Request this event" })).toHaveCount(0);
  expect(state.posts).toEqual([{ kind: "event", identifier: "event-1", title: event.name }]);

  await page.screenshot({ path: "test-results/waiting-event.png" });
  await page.goto("/requests");
  const list = page.getByRole("region", { name: "Waiting to be sent" });
  await expect(list.getByRole("link", { name: event.name })).toBeVisible();
  await expect(list.getByText("Waiting", { exact: true })).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await list.getByRole("button", { name: "Cancel request" }).click();
  await expect(list).toHaveCount(0);
  expect(state.waiting).toEqual([]);
});

test("a request that could not be sent says why, in Spanish on a phone, and is dismissed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixtures(page, [{ ...row, error: "WEEKLY_LIMIT_REACHED" }], "es");
  await page.goto("/requests");
  const list = page.getByRole("region", { name: "En espera de enviarse" });
  await expect(list.getByText("No enviada")).toBeVisible();
  await expect(list.getByText("Has usado todas las peticiones de esta semana.")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  // It may be asked for again from its page.
  await list.getByRole("link", { name: event.name }).click();
  await expect(page.getByRole("button", { name: "Pedir este evento" })).toBeEnabled();
  await page.goBack();
  await list.getByRole("button", { name: "Descartar" }).click();
  await expect(list).toHaveCount(0);
});
