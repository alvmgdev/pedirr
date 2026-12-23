import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

const viewer = {
  id: "user",
  role: "USER",
  email: "viewer@example.invalid",
  active: true,
  locale: "en",
  timezone: "UTC",
  autoApprove: null,
  tenantId: "platform",
  tenant: { code: null, name: "Pedirr" },
  weeklyRequestLimit: null,
  expiresAt: null,
};

test("administrators switch the weekly limit and expiration on and off", async ({ page }) => {
  const writes: { method: string; body: Record<string, unknown> }[] = [];
  const created = { ...viewer, id: "11111111-1111-4111-8111-111111111111" };
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: { ...viewer, id: "admin", role: "ADMIN" } });
    }
    if (path.endsWith("/auth/csrf")) {
      return route.fulfill({ json: { token: "fixture-token" } });
    }
    if (request.method() !== "GET") {
      writes.push({ method: request.method(), body: request.postDataJSON() });
      Object.assign(created, request.postDataJSON());
    }
    if (path.endsWith("/admin/users") || path.endsWith(`/admin/users/${created.id}`)) {
      return route.fulfill({ json: created });
    }
    return route.fulfill({ json: /\/admin\/(plans|resellers)$/.test(path) ? [] : {} });
  });
  await page.goto("/admin/users/new");
  const weekly = page.getByRole("checkbox", { name: "Weekly request limit" });
  const expiry = page.getByRole("checkbox", { name: "Expiration date" });
  // Both start off, which means no limit and no expiration, and say so.
  await expect(weekly).not.toBeChecked();
  await expect(expiry).not.toBeChecked();
  await expect(weekly).toHaveAccessibleDescription(/as many requests as they want/);
  await expect(expiry).toHaveAccessibleDescription(/never expires/);
  await expect(page.getByLabel("Requests per week")).toHaveCount(0);

  await page.getByLabel("Email", { exact: true }).fill(created.email);
  await page.getByLabel("Password", { exact: true }).fill("fixture-long-password");
  await weekly.check();
  await expect(weekly).toHaveAccessibleDescription(/last 7 days/);
  const count = page.getByLabel("Requests per week");
  await expect(count).toHaveAttribute("required", "");
  await count.fill("5");
  await expiry.check();
  await page.getByLabel("Expires at the end of").fill("2026-12-31");
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "best-practice"])
    .analyze();
  expect(results.violations.map((item) => item.id)).toEqual([]);
  await page.getByRole("button", { name: "Create user" }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/users/${created.id}$`));
  expect(writes[0].body).toMatchObject({ weeklyRequestLimit: 5 });
  // The end of the chosen day in the administrator's time zone: the browser's, UTC in these tests.
  const expiresAt = new Date(String(writes[0].body.expiresAt));
  expect([expiresAt.getUTCFullYear(), expiresAt.getUTCMonth(), expiresAt.getUTCDate()]).toEqual([
    2026, 11, 31,
  ]);
  expect([expiresAt.getUTCHours(), expiresAt.getUTCMinutes()]).toEqual([23, 59]);

  // Editing shows the saved values; switching a limit off removes it.
  await expect(page.getByRole("checkbox", { name: "Weekly request limit" })).toBeChecked();
  await expect(page.getByLabel("Requests per week")).toHaveValue("5");
  await expect(page.getByLabel("Expires at the end of")).toHaveValue("2026-12-31");
  await page.getByRole("checkbox", { name: "Weekly request limit" }).uncheck();
  await page.getByRole("checkbox", { name: "Expiration date" }).uncheck();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved", { exact: true })).toBeVisible();
  expect(writes[1].body).toMatchObject({ weeklyRequestLimit: null, expiresAt: null });
});

test("users see what is left of their weekly limit", async ({ page }) => {
  const limited = { ...viewer, weeklyRequestLimit: 2, expiresAt: "2027-01-31T22:59:59.999Z" };
  const quota = { limit: 2, used: 2, remaining: 0, resetsAt: "2026-12-01T10:30:00.000Z" };
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = {};
    if (path.endsWith("/auth/me")) {
      body = limited;
    } else if (path.endsWith("/requests/quota")) {
      body = quota;
    } else if (path.endsWith("/catalog/events/event-1")) {
      body = { id: "event-1", name: "A vs B" };
    } else if (path.endsWith("/requests/lookup")) {
      body = { state: "missing" };
    } else if (path.endsWith("/requests/parts")) {
      body = { supported: false, parts: [] };
    }
    return route.fulfill({ json: body });
  });
  await page.goto("/catalog/event/event-1");
  await expect(page.getByText("0 of 2 requests left this week")).toBeVisible();
  await expect(page.getByText("Your next request frees up on Dec 1, 2026")).toBeVisible();
  await expect(page.getByRole("button", { name: "Request this event" })).toBeDisabled();

  // The "i" beside it explains the rolling window, on click and with the keyboard.
  const info = page.getByRole("button", { name: "How the weekly limit works" });
  await info.click();
  await expect(page.getByText(/last 7 days, not since Monday/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText(/last 7 days, not since Monday/)).toBeHidden();
  // Hovering opens it; a click then keeps it open, and a second click closes it.
  await page.mouse.move(0, 0);
  await info.hover();
  await expect(page.getByText(/last 7 days, not since Monday/)).toBeVisible();
  await info.click();
  await page.mouse.move(0, 0);
  await expect(page.getByText(/last 7 days, not since Monday/)).toBeVisible();
  await info.click();
  await expect(page.getByText(/last 7 days, not since Monday/)).toBeHidden();

  await page.goto("/account");
  await expect(page.getByRole("heading", { name: "Your limits" })).toBeVisible();
  await expect(page.getByText("0 of 2 requests left this week")).toBeVisible();
  await expect(page.getByText("Your account expires on Jan 31, 2027")).toBeVisible();
});

test("an account without limits says so", async ({ page }) => {
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const unlimited = { limit: null, used: 0, remaining: null, resetsAt: null };
    return route.fulfill({
      json: path.endsWith("/auth/me") ? viewer : path.endsWith("/requests/quota") ? unlimited : {},
    });
  });
  await page.goto("/account");
  await expect(page.getByText("You can make as many requests as you want.")).toBeVisible();
  await expect(page.getByText("Your account does not expire.")).toBeVisible();
});

test("administrators and resellers see each account's weekly requests", async ({ page }) => {
  const admin = { ...viewer, id: "admin", role: "ADMIN" };
  const row = (id: string, email: string, extra: Record<string, unknown>) => ({
    ...viewer,
    id,
    email,
    plan: null,
    ...extra,
  });
  const items = [
    row("a", "admin@example.invalid", { role: "ADMIN", weeklyRequestsUsed: null }),
    row("b", "free@example.invalid", { weeklyRequestsUsed: null }),
    row("c", "some@example.invalid", { weeklyRequestLimit: 3, weeklyRequestsUsed: 1 }),
    row("d", "spent@example.invalid", {
      weeklyRequestLimit: 2,
      weeklyRequestsUsed: 2,
      expiresAt: "2026-12-31T23:59:59.999Z",
    }),
  ];
  let me: Record<string, unknown> = admin;
  await page.route("**/api/v1/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: me });
    }
    if (path.endsWith("/admin/users") || path.endsWith("/reseller/clients")) {
      return route.fulfill({ json: { items, total: items.length, page: 1 } });
    }
    if (path.endsWith("/reseller/overview")) {
      return route.fulfill({
        json: { code: "k7x2p", name: "Example", maxUsers: null, package: null, clients: 4 },
      });
    }
    return route.fulfill({
      json: path.endsWith("/admin/resellers") || path.endsWith("/admin/plans") ? [] : {},
    });
  });
  await page.goto("/admin?tab=users");
  const rowOf = (email: string) => page.getByRole("row", { name: new RegExp(email) });
  await expect(rowOf("admin@example.invalid")).toContainText("No limit");
  await expect(rowOf("free@example.invalid")).toContainText("No limit");
  await expect(rowOf("some@example.invalid")).toContainText("1 of 3 this week");
  await expect(rowOf("spent@example.invalid")).toContainText("2 of 2 this week");
  await expect(rowOf("some@example.invalid")).toContainText("Never");
  await expect(rowOf("spent@example.invalid")).toContainText("Dec 31, 2026");
  // Headed columns, and the whole row opens the account.
  await expect(page.getByRole("columnheader", { name: "Weekly requests" })).toBeVisible();
  await expect(page.getByRole("columnheader", { name: "Expires" })).toBeVisible();
  // The note above the list explains the window when hovered with a mouse.
  await page.getByRole("button", { name: "How the weekly limit works" }).hover();
  await expect(page.getByText(/last 7 days, not since Monday/)).toBeVisible();
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "best-practice"])
    .analyze();
  expect(results.violations.map((item) => item.id)).toEqual([]);

  me = { ...admin, role: "RESELLER", tenantId: "t1", tenant: { code: "k7x2p", name: "Example" } };
  await page.goto("/k7x2p/admin");
  await expect(rowOf("some@example.invalid")).toContainText("1 of 3 this week");
  await expect(page.getByRole("button", { name: "How the weekly limit works" })).toBeVisible();
});

test("account lists search, filter and sort through the address", async ({ page }) => {
  const admin = { ...viewer, id: "admin", role: "ADMIN" };
  const asked: URLSearchParams[] = [];
  await page.route("**/api/v1/**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/auth/me")) {
      return route.fulfill({ json: admin });
    }
    if (url.pathname.endsWith("/admin/users")) {
      asked.push(url.searchParams);
      const items = [
        { ...viewer, id: "u1", email: "ana@example.invalid", plan: null, weeklyRequestsUsed: null },
      ];
      return route.fulfill({ json: { items, total: 1, page: 1 } });
    }
    if (url.pathname.endsWith("/admin/plans")) {
      return route.fulfill({
        json: [{ id: "11111111-1111-4111-8111-111111111111", name: "Fights" }],
      });
    }
    return route.fulfill({ json: path(url) });
  });
  const path = (url: URL) => (url.pathname.endsWith("/admin/resellers") ? [] : {});
  const last = () => asked.at(-1)!;
  await page.goto("/admin?tab=users");
  await expect(page.getByText("1 account")).toBeVisible();

  await page.getByRole("searchbox", { name: "Search by email" }).fill("ana");
  await expect.poll(() => last().get("q")).toBe("ana");
  await expect(page).toHaveURL(/q=ana/);
  await page.getByLabel("Status").selectOption("expired");
  await expect.poll(() => last().get("status")).toBe("expired");
  await page.getByRole("combobox", { name: "Plan", exact: true }).selectOption({ label: "Fights" });
  await expect.poll(() => last().get("plan")).toBe("11111111-1111-4111-8111-111111111111");
  await page.getByLabel("Role").selectOption("USER");
  await expect.poll(() => last().get("role")).toBe("USER");

  // Clicking a header sorts by it, then reverses; the header says so.
  const expires = page.getByRole("columnheader", { name: /Expires/ });
  await expires.getByRole("button").click();
  await expect.poll(() => [last().get("sort"), last().get("order")]).toEqual(["expires", null]);
  await expect(expires).toHaveAttribute("aria-sort", "ascending");
  await expires.getByRole("button").click();
  await expect.poll(() => last().get("order")).toBe("desc");
  await expect(expires).toHaveAttribute("aria-sort", "descending");
  await page.getByLabel("Sort by").selectOption({ label: "Newest first" });
  await expect.poll(() => [last().get("sort"), last().get("order")]).toEqual(["created", "desc"]);

  // The address keeps the view across a reload; "Clear filters" empties them.
  await page.reload();
  await expect(page.getByLabel("Status")).toHaveValue("expired");
  await expect(page.getByRole("searchbox", { name: "Search by email" })).toHaveValue("ana");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect
    .poll(() => [last().get("q"), last().get("status"), last().get("role")])
    .toEqual([null, null, null]);
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "best-practice"])
    .analyze();
  expect(results.violations.map((item) => item.id)).toEqual([]);
});
