import { test, expect } from "@playwright/test";

/** What the channels get by default: requests and new issues. */
const notices = Object.fromEntries(
  [
    "request.created",
    "request.approved",
    "request.rejected",
    "request.downloading",
    "request.available",
    "issue.created",
    "issue.comment",
    "issue.in_progress",
    "issue.resolved",
    "issue.closed",
    "issue.reopened",
  ].map((kind) => {
    const on = kind.startsWith("request.") || kind === "issue.created";
    return [kind, { discord: on, telegram: on }];
  }),
);
/** Each kind's message, its default and its placeholders, as the server sends them. */
const defaultMessages = Object.fromEntries(
  Object.keys(notices).map((kind) => [kind, `${kind}: {title}\n{link}`]),
);
const messageSettings = {
  messages: defaultMessages,
  defaultMessages,
  placeholders: Object.fromEntries(
    Object.keys(notices).map((kind) => [
      kind,
      kind.startsWith("issue.")
        ? ["title", "status", "user", "environment", "link", "category", "comment"]
        : ["title", "status", "user", "environment", "link"],
    ]),
  ),
};
const admin = {
  id: "admin-1",
  email: "admin@example.invalid",
  role: "ADMIN",
  active: true,
  locale: "en",
  timezone: "UTC",
  autoApprove: null,
  tenantId: "platform",
  tenant: { code: null, name: "Pedirr" },
};
test("administrator tests Sportarr, selects defaults and saves without redisplaying the key", async ({
  page,
}) => {
  let saved = false;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = {};
    if (path.endsWith("/auth/me")) {
      body = admin;
    } else if (path.endsWith("/auth/csrf")) {
      body = { token: "test-token" };
    } else if (path.endsWith("/sportarr/test")) {
      expect(route.request().postDataJSON()).toEqual({
        url: "http://sportarr:8989/sports",
        apiKey: "fixture-key",
      });
      body = {
        version: "4.1.11.0",
        rootFolders: [{ id: 1, path: "/sports" }],
        qualityProfiles: [{ id: 2, name: "HD" }],
      };
    } else if (path.endsWith("/settings/sportarr")) {
      if (route.request().method() === "PUT") {
        expect(route.request().postDataJSON()).toEqual({
          url: "http://sportarr:8989/sports",
          apiKey: "fixture-key",
          rootFolderId: 1,
          qualityProfileId: 2,
        });
        saved = true;
      }
      body = {
        url: saved ? "http://sportarr:8989/sports" : "",
        hasApiKey: saved,
        rootFolderId: saved ? 1 : null,
        qualityProfileId: saved ? 2 : null,
      };
    }
    await route.fulfill({ json: body });
  });
  await page.goto("/admin?tab=sportarr");
  await page.getByLabel("Server URL").fill("http://sportarr:8989/sports");
  await page.getByLabel("API key").fill("fixture-key");
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("status")).toContainText("Connection successful");
  await page.getByLabel("Library folder").selectOption("1");
  await page.getByLabel("Quality profile").selectOption("2");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved", { exact: true })).toBeVisible();
  await expect(page.getByLabel("API key")).toHaveValue("");
  expect(saved).toBe(true);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: "test-results/admin-mobile.png",
    fullPage: true,
  });
});
test("administrator can set policies and sees protection for the last administrator", async ({
  page,
}) => {
  let policy = {
    registrationEnabled: false,
    userAutoApprove: false,
    adminAutoApprove: false,
  };
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = {};
    let status = 200;
    if (path.endsWith("/auth/me")) {
      body = admin;
    } else if (path.endsWith("/auth/csrf")) {
      body = { token: "test-token" };
    } else if (path.endsWith("/admin/policies")) {
      if (route.request().method() === "PATCH") {
        policy = route.request().postDataJSON();
      }
      body = policy;
    } else if (path.endsWith("/admin/plans") || path.endsWith("/admin/resellers")) {
      body = [];
    } else if (path.endsWith("/admin/users")) {
      body = { items: [admin], total: 1 };
    } else if (path.endsWith("/admin/users/admin-1")) {
      status = route.request().method() === "GET" ? 200 : 409;
      body = status === 200 ? admin : { code: "LAST_ADMIN" };
    }
    await route.fulfill({ status, json: body });
  });
  await page.goto("/admin?tab=policies");
  await page.getByLabel("Allow registration").check();
  await page.getByLabel("Auto-approve user requests").check();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("status")).toHaveText("Changes saved");
  expect(policy).toEqual({
    registrationEnabled: true,
    userAutoApprove: true,
    adminAutoApprove: false,
  });
  await page.getByRole("link", { name: "Users", exact: true }).click();
  await expect(page.locator(".user-list input, .user-list select")).toHaveCount(0);
  await page.getByRole("link", { name: /admin@example.invalid/ }).click();
  await expect(page).toHaveURL(/admin\/users\/admin-1/);
  await page.getByLabel("Active account").uncheck();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "At least one active administrator must remain.",
  );
});
test("ordinary users cannot open administration", async ({ page }) => {
  await page.route("**/api/v1/**", (route) => route.fulfill({ json: { ...admin, role: "USER" } }));
  await page.goto("/admin");
  await expect(page.getByRole("alert")).toContainText("You do not have access");
  await expect(page.getByRole("link", { name: "Administration" })).toHaveCount(0);
});

test("notification form preserves saved secrets when fields are left blank", async ({ page }) => {
  const settings = {
    emailEnabled: false,
    smtpHost: "smtp.example.invalid",
    smtpPort: 587,
    smtpSecurity: "starttls",
    smtpUser: "sender",
    emailFrom: "sender@example.invalid",
    discordEnabled: false,
    discordLocale: "en",
    hasSmtpPassword: true,
    hasDiscordWebhook: true,
    notices,
    ...messageSettings,
  };
  let saved = false;
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    let body: unknown = {};
    if (path.endsWith("/auth/me")) {
      body = admin;
    } else if (path.endsWith("/auth/csrf")) {
      body = { token: "test-token" };
    } else if (path.endsWith("/notifications/deliveries")) {
      body = [];
    } else if (path.endsWith("/settings/notifications")) {
      if (route.request().method() === "PUT") {
        const input = route.request().postDataJSON();
        expect(input.smtpPassword).toBeUndefined();
        expect(input.discordWebhook).toBeUndefined();
        expect(input.emailEnabled).toBe(true);
        expect(input.discordEnabled).toBe(true);
        expect(input.smtpPort).toBe(587);
        // Every kind is sent, with the comment switched on for Telegram only.
        expect(Object.keys(input.notices)).toHaveLength(11);
        expect(input.notices["issue.comment"]).toEqual({ discord: false, telegram: true });
        expect(input.notices["request.available"]).toEqual({ discord: true, telegram: true });
        // Every message is sent; the one edited carries the placeholder inserted.
        expect(Object.keys(input.messages)).toHaveLength(11);
        expect(input.messages["issue.comment"]).toBe("💬 {user}: {comment}");
        saved = true;
      }
      body = settings;
    }
    await route.fulfill({ json: body });
  });
  await page.goto("/admin?tab=notifications");
  await page.getByLabel("Enable email notifications").check();
  // Each channel has its own tab; the form keeps what every tab holds.
  await page.getByRole("tab", { name: /Discord/ }).click();
  await page.getByLabel("Enable Discord notifications").check();
  const choices = page.getByRole("region", { name: "What Discord and Telegram get" });
  await expect(choices.getByLabel("New request on Discord")).toBeChecked();
  await expect(choices.getByLabel("New comment on an issue on Telegram")).not.toBeChecked();
  await choices.getByLabel("New comment on an issue on Telegram").click();
  // Each kind's message opens below its row, with its placeholders and a live preview.
  await choices
    .getByRole("button", { name: "Edit the message for New comment on an issue" })
    .click();
  const message = choices.getByLabel("Message for New comment on an issue", { exact: true });
  await expect(message).toHaveValue("issue.comment: {title}\n{link}");
  await message.fill("💬 {user}: ");
  await choices.getByRole("button", { name: /^Insert \{comment\}/ }).click();
  await expect(message).toHaveValue("💬 {user}: {comment}");
  await expect(choices.getByText("💬 fan@example.com: The audio is out of sync")).toBeVisible();
  await expect(choices.getByRole("button", { name: "Restore the default message" })).toBeVisible();
  // Requests offer no category or comment.
  await choices.getByRole("button", { name: "Edit the message for New request" }).click();
  await expect(choices.getByRole("button", { name: /^Insert \{link\}/ })).toHaveCount(1);
  await expect(choices.getByRole("button", { name: /^Insert \{comment\}/ })).toHaveCount(0);
  await choices.getByRole("button", { name: "Close the message for New request" }).click();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved", { exact: true })).toBeVisible();
  expect(saved).toBe(true);
});

test("the platform sets its Telegram bot with a token that is never shown again", async ({
  page,
}) => {
  let settings = {
    emailEnabled: false,
    smtpHost: "",
    smtpPort: 587,
    smtpSecurity: "starttls",
    smtpUser: "",
    emailFrom: "",
    discordEnabled: false,
    discordLocale: "en",
    hasSmtpPassword: false,
    hasDiscordWebhook: false,
    notices,
    ...messageSettings,
    telegramEnabled: false,
    telegramLocale: "en",
    telegramBot: null as string | null,
    hasTelegramToken: false,
    telegramChat: null,
    telegramLinkPending: false,
  };
  const token = "123456789:" + "A".repeat(35);
  let sent: Record<string, unknown> = {};
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: admin });
    }
    if (path.endsWith("/auth/csrf")) {
      return route.fulfill({ json: { token: "test-token" } });
    }
    if (path.endsWith("/notifications/deliveries")) {
      return route.fulfill({ json: [] });
    }
    if (route.request().method() === "PUT") {
      sent = route.request().postDataJSON();
      settings = { ...settings, telegramBot: "PedirrAvisosBot", hasTelegramToken: true };
    }
    return route.fulfill({ json: settings });
  });
  await page.goto("/admin?tab=notifications");
  await page.getByRole("tab", { name: /Telegram/ }).click();
  await expect(page.getByText("Create a bot with @BotFather")).toBeVisible();
  await page.getByLabel("Telegram bot token").fill(token);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved", { exact: true })).toBeVisible();
  expect(sent.telegramToken).toBe(token);
  await expect(page.getByLabel("Telegram bot token")).toHaveValue("");
  await expect(page.getByText("Bot: @PedirrAvisosBot.")).toBeVisible();
  // With a bot, the platform can link its group or channel.
  await expect(page.getByRole("button", { name: "Link a group or channel" })).toBeVisible();
  await expect(page.getByLabel("Enable Telegram notifications")).toBeVisible();
});

test("the platform links its Telegram group by posting a one-time code", async ({ page }) => {
  const settings = {
    emailEnabled: false,
    smtpHost: "",
    smtpPort: 587,
    smtpSecurity: "starttls",
    smtpUser: "",
    emailFrom: "",
    discordEnabled: false,
    discordLocale: "en",
    hasSmtpPassword: false,
    hasDiscordWebhook: false,
    notices,
    ...messageSettings,
    telegramEnabled: false,
    telegramLocale: "en",
    telegramBot: "PedirrAvisosBot",
    hasTelegramToken: true,
    telegramChat: null,
    telegramLinkPending: false,
  };
  let stage: "idle" | "pending" | "linked" = "idle";
  let readsWhilePending = 0;
  const writes: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: admin });
    }
    if (path.endsWith("/auth/csrf")) {
      return route.fulfill({ json: { token: "test-token" } });
    }
    if (path.endsWith("/notifications/deliveries")) {
      return route.fulfill({ json: [] });
    }
    if (path.endsWith("/notifications/telegram/link") && request.method() === "POST") {
      writes.push("link");
      stage = "pending";
      return route.fulfill({
        json: { code: "7F3K9QAB", bot: "PedirrAvisosBot", expiresInSeconds: 1800 },
      });
    }
    // The code is posted in the group after a couple of looks.
    if (stage === "pending" && ++readsWhilePending > 1) {
      stage = "linked";
    }
    return route.fulfill({
      json: {
        ...settings,
        telegramLinkPending: stage === "pending",
        telegramChat: stage === "linked" ? { title: "Pedirr Alerts" } : null,
      },
    });
  });
  await page.goto("/admin?tab=notifications");
  await page.getByRole("tab", { name: /Telegram/ }).click();
  await expect(page.getByText("No group or channel linked yet.")).toBeVisible();
  await page.getByRole("button", { name: "Link a group or channel" }).click();
  const steps = page.getByRole("status").filter({ hasText: "/link" });
  await expect(steps).toContainText("add @PedirrAvisosBot to your group or channel");
  await expect(steps.locator("code")).toHaveText("/link 7F3K9QAB");
  // Once the code is used, the panel shows the chat and drops the code.
  await expect(page.getByText("Pedirr Alerts", { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(page.getByText("/link 7F3K9QAB")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Link another group or channel" })).toBeVisible();
  expect(writes).toEqual(["link"]);
});

test("the platform links Telegram by chat ID and sends test messages", async ({ page }) => {
  let settings = {
    emailEnabled: false,
    smtpHost: "",
    smtpPort: 587,
    smtpSecurity: "starttls",
    smtpUser: "",
    emailFrom: "",
    discordEnabled: false,
    discordLocale: "en",
    hasSmtpPassword: false,
    hasDiscordWebhook: false,
    telegramEnabled: false,
    telegramLocale: "en",
    telegramBot: "PedirrAvisosBot",
    hasTelegramToken: true,
    telegramChat: null as { title: string } | null,
    telegramLinkPending: false,
    notices,
    ...messageSettings,
  };
  const tests: string[] = [];
  const chats: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: admin });
    }
    if (path.endsWith("/auth/csrf")) {
      return route.fulfill({ json: { token: "test-token" } });
    }
    if (path.endsWith("/notifications/deliveries")) {
      return route.fulfill({ json: [] });
    }
    if (path.endsWith("/notifications/telegram/chat")) {
      const { chatId } = request.postDataJSON();
      chats.push(chatId);
      if (chatId !== "-1001234567890") {
        return route.fulfill({
          status: 400,
          json: { code: "TELEGRAM_CHAT_NOT_FOUND", message: "Not there" },
        });
      }
      settings = { ...settings, telegramChat: { title: "Pedirr Alerts" } };
      return route.fulfill({ json: settings });
    }
    if (path.endsWith("/notifications/test")) {
      tests.push(request.postDataJSON().channel);
      return route.fulfill({ json: { sent: true } });
    }
    return route.fulfill({ json: settings });
  });
  await page.goto("/admin?tab=notifications");
  // Discord cannot be tested before it has a webhook.
  await page.getByRole("tab", { name: /Discord/ }).click();
  const discordPanel = page.getByRole("tabpanel", { name: /Discord/ });
  await expect(discordPanel.getByRole("button", { name: "Send a test message" })).toBeDisabled();
  await expect(discordPanel.getByText("Save a webhook to send a test message.")).toBeVisible();
  await page.getByRole("tab", { name: /Telegram/ }).click();
  const panel = page.getByRole("tabpanel", { name: /Telegram/ });
  await expect(panel.getByRole("button", { name: "Send a test message" })).toBeDisabled();
  const chatId = panel.getByLabel("Or enter the chat ID");
  await chatId.fill("-42");
  await chatId.press("Enter");
  await expect(panel.getByText("The bot is not in that group or channel")).toBeVisible();
  await chatId.fill(" -1001234567890 ");
  await panel.getByRole("button", { name: "Use this chat" }).click();
  await expect(panel.getByText("Pedirr Alerts", { exact: true })).toBeVisible();
  await expect(chatId).toHaveValue("");
  expect(chats).toEqual(["-42", "-1001234567890"]);
  await panel.getByRole("button", { name: "Send a test message" }).click();
  await expect(panel.getByRole("status")).toHaveText("Test message sent: check Telegram.");
  expect(tests).toEqual(["telegram"]);
});

/** A configured Sportarr whose lists either load or fail to. */
async function savedSportarr(page: import("@playwright/test").Page, reachable: boolean) {
  const tests: unknown[] = [];
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/auth/me")) {
      return route.fulfill({ json: admin });
    }
    if (path.endsWith("/auth/csrf")) {
      return route.fulfill({ json: { token: "test-token" } });
    }
    if (path.endsWith("/sportarr/test")) {
      tests.push(route.request().postDataJSON());
      return reachable
        ? route.fulfill({
            json: {
              version: "4.1.11.0",
              rootFolders: [
                { id: 1, path: "/media/other" },
                { id: 3, path: "/media/sports" },
              ],
              qualityProfiles: [
                { id: 2, name: "SD" },
                { id: 4, name: "HD-1080p" },
              ],
            },
          })
        : route.fulfill({ status: 502, json: { code: "SPORTARR_UNREACHABLE" } });
    }
    return route.fulfill({
      json: {
        configured: true,
        url: "http://sportarr:8989",
        hasApiKey: true,
        rootFolderId: 3,
        qualityProfileId: 4,
        rootFolderPath: "/media/sports",
        qualityProfileName: "HD-1080p",
      },
    });
  });
  return tests;
}

test("saved Sportarr choices show their names as soon as the page opens", async ({ page }) => {
  const tests = await savedSportarr(page, true);
  await page.goto("/admin?tab=sportarr");
  // Sportarr's lists are asked for with the saved URL and key, without pressing anything.
  await expect(page.getByRole("status")).toContainText("Connection successful");
  expect(tests).toEqual([{ url: "http://sportarr:8989" }]);
  await expect(page.getByLabel("Library folder").locator("option:checked")).toHaveText(
    "/media/sports",
  );
  await expect(page.getByLabel("Quality profile").locator("option:checked")).toHaveText("HD-1080p");
});

test("saved Sportarr choices keep their saved names when Sportarr is down", async ({ page }) => {
  await savedSportarr(page, false);
  await page.goto("/admin?tab=sportarr");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByLabel("Library folder").locator("option:checked")).toHaveText(
    "/media/sports (saved)",
  );
  await expect(page.getByLabel("Quality profile").locator("option:checked")).toHaveText(
    "HD-1080p (saved)",
  );
});
