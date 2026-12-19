const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PrismaClient } = require("@prisma/client");
const { ServiceUnavailableException } = require("@nestjs/common");
const Redis = require("ioredis");
const { Notifications } = require("../../dist/notifications/service");
const { NotificationSettings } = require("../../dist/settings/notifications");
const { pollTelegram } = require("../../dist/jobs/telegram-poll");

async function main() {
  const schema = "test_tenant_notifications_" + randomUUID().replaceAll("-", "");
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set("schema", schema);
  const db = new PrismaClient({ datasourceUrl: url.href });
  const redis = new Redis(process.env.REDIS_URL);
  try {
    execFileSync("npx", ["prisma", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url.href },
      stdio: "ignore",
    });
    process.env.APP_ORIGIN = "https://pedirr.example.invalid";
    process.env.SETTINGS_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    const a = await db.tenant.create({ data: { code: "k7x2p", name: "Fight Club TV" } });
    const b = await db.tenant.create({ data: { code: "other", name: "Other Sports" } });
    const settings = new NotificationSettings({ db, redis });
    const platformChannels = {
      emailEnabled: true,
      smtpHost: "smtp.platform.invalid",
      smtpPort: 587,
      smtpSecurity: "starttls",
      smtpUser: "",
      emailFrom: "noreply@smtp.platform.invalid",
      discordEnabled: true,
      discordWebhook: "https://discord.com/api/webhooks/1/platform",
      discordLocale: "en",
    };
    // A reseller's settings saved by an earlier version are dropped by the migration.
    await db.setting.create({
      data: { key: `notifications:${a.id}`, value: { emailEnabled: true, smtpHost: "old" } },
    });
    await db.$executeRawUnsafe(
      readFileSync(
        join(
          __dirname,
          "../../../../prisma/migrations/202612190001_platform_notifications/migration.sql",
        ),
        "utf8",
      ),
    );
    assert.equal(await db.setting.count({ where: { key: { startsWith: "notifications:" } } }), 0);
    await settings.save(platformChannels);

    const user = (email, role, tenantId) =>
      db.user.create({ data: { email, passwordHash: "unused", role, tenantId, locale: "en" } });
    const admin = await user("admin@example.invalid", "ADMIN", "platform");
    const fan = await user("fan@example.invalid", "USER", "platform");
    const ana = await user("ana@example.invalid", "USER", a.id);
    const bea = await user("bea@example.invalid", "USER", b.id);
    // The same address at the platform and at a reseller.
    const sharedHere = await user("shared@example.invalid", "USER", "platform");
    const sharedThere = await user("shared@example.invalid", "USER", a.id);

    const entity = await db.catalogEntity.create({
      data: { kind: "EVENT", title: "UFC 334", metadata: {} },
    });
    const request = await db.request.create({
      data: {
        entityId: entity.id,
        scopeKey: "event",
        scope: { kind: "event" },
        status: "AVAILABLE",
        subscribers: {
          create: [fan, ana, bea, sharedHere, sharedThere].map((item) => ({ userId: item.id })),
        },
        createdAt: new Date(Date.now() - 60000),
      },
    });

    const sent = [];
    const via = (channel, config) =>
      channel === "email"
        ? config.smtpHost
        : channel === "discord"
          ? config.discordWebhook.split("/").pop()
          : config.telegramToken.split(":")[0];
    const recorder = (channel) => ({
      send: async (config, recipient, notice) =>
        sent.push({
          channel,
          via: via(channel, config),
          recipient:
            channel === "email" ? recipient : channel === "telegram" ? recipient : "channel",
          url: notice.url,
          message: notice.message,
        }),
    });
    const worker = new Notifications(
      { db, redis },
      settings,
      recorder("email"),
      recorder("discord"),
      recorder("telegram"),
    );
    const run = async (type, payload) => {
      sent.length = 0;
      const event = await db.outboxEvent.create({ data: { type, payload } });
      await worker.run(event.id);
      return sent.map((item) => `${item.channel} ${item.via} ${item.recipient} ${item.url}`).sort();
    };
    const origin = process.env.APP_ORIGIN;
    const requestPath = `/requests/${request.id}`;

    // Everyone hears through the platform's settings, each with their own environment's address;
    // one channel message for every environment.
    assert.deepEqual(await run("request.status", { requestId: request.id, status: "AVAILABLE" }), [
      `discord platform channel ${origin}${requestPath}`,
      `email smtp.platform.invalid ana@example.invalid ${origin}/k7x2p${requestPath}`,
      `email smtp.platform.invalid bea@example.invalid ${origin}/other${requestPath}`,
      `email smtp.platform.invalid fan@example.invalid ${origin}${requestPath}`,
      `email smtp.platform.invalid shared@example.invalid ${origin}/k7x2p${requestPath}`,
      `email smtp.platform.invalid shared@example.invalid ${origin}${requestPath}`,
    ]);
    // Platform administrators hear about new requests.
    assert.deepEqual(
      await run("request.created", { requestId: request.id, status: "PENDING", userIds: [ana.id] }),
      [
        `discord platform channel ${origin}${requestPath}`,
        `email smtp.platform.invalid admin@example.invalid ${origin}${requestPath}`,
        `email smtp.platform.invalid ana@example.invalid ${origin}/k7x2p${requestPath}`,
      ],
    );

    // A client's new issue reaches the platform administrators and the channel; the answer
    // reaches the client at the reseller's address.
    const issue = await db.issue.create({
      data: {
        requestId: request.id,
        reporterId: ana.id,
        category: "QUALITY",
        description: "Blurry",
      },
    });
    const issuePath = `/issues/${issue.id}`;
    assert.deepEqual(await run("issue.created", { issueId: issue.id }), [
      `discord platform channel ${origin}${issuePath}`,
      `email smtp.platform.invalid admin@example.invalid ${origin}${issuePath}`,
    ]);
    assert.deepEqual(
      await run("issue.updated", {
        issueId: issue.id,
        status: "RESOLVED",
        audience: "reporter",
        actorId: admin.id,
      }),
      [`email smtp.platform.invalid ana@example.invalid ${origin}/k7x2p${issuePath}`],
    );

    // Comments reach the channel only once chosen; an unchosen kind stops reaching it. Kinds
    // left out of a save keep their choice.
    const discordOnly = (lines) => lines.filter((line) => line.startsWith("discord"));
    const comment = {
      issueId: issue.id,
      status: "COMMENT",
      audience: "reporter",
      actorId: admin.id,
    };
    assert.deepEqual(discordOnly(await run("issue.updated", comment)), []);
    const chosen = await settings.save({
      ...platformChannels,
      notices: { "issue.comment": { discord: true }, "request.available": { discord: false } },
    });
    assert.deepEqual(chosen.notices["issue.comment"], { discord: true, telegram: false });
    assert.deepEqual(discordOnly(await run("issue.updated", comment)), [
      `discord platform channel ${origin}${issuePath}`,
    ]);
    assert.deepEqual(
      discordOnly(await run("request.status", { requestId: request.id, status: "AVAILABLE" })),
      [],
    );
    await settings.save(platformChannels);
    assert.equal((await settings.publicSettings()).notices["issue.comment"].discord, true);
    for (const notices of [
      { "issue.deleted": { discord: true } },
      { "issue.comment": { email: true } },
      { "issue.comment": { discord: "yes" } },
      { "issue.comment": true },
    ]) {
      await assert.rejects(
        settings.save({ ...platformChannels, notices }),
        (error) => error.getResponse().code === "INVALID_NOTICES",
      );
    }
    await settings.save({
      ...platformChannels,
      notices: { "issue.comment": { discord: false }, "request.available": { discord: true } },
    });

    // Discord posts each kind's message: who asked and from which environment, with the link.
    await run("request.created", { requestId: request.id, status: "PENDING", userIds: [ana.id] });
    assert.equal(
      sent.find((item) => item.channel === "discord").message,
      `New request: UFC 334\nRequested by ana@example.invalid (Fight Club TV)\n${origin}${requestPath}`,
    );
    // The administrator's own message; the default is never stored, and an empty one restores it.
    const custom = await settings.save({
      ...platformChannels,
      messages: { "request.created": "  📥 {title} · {user}\r\n{link}  ", "request.available": "" },
    });
    assert.equal(custom.messages["request.created"], "📥 {title} · {user}\n{link}");
    assert.equal(custom.messages["request.available"], custom.defaultMessages["request.available"]);
    assert.deepEqual(custom.placeholders["request.created"], [
      "title",
      "status",
      "user",
      "environment",
      "link",
    ]);
    await run("request.created", { requestId: request.id, status: "PENDING", userIds: [ana.id] });
    assert.equal(
      sent.find((item) => item.channel === "discord").message,
      `📥 UFC 334 · ana@example.invalid\n${origin}${requestPath}`,
    );
    await settings.save({
      ...platformChannels,
      messages: { "request.created": custom.defaultMessages["request.created"] },
    });
    const stored = await db.setting.findUnique({ where: { key: "notifications" } });
    assert.deepEqual(stored.value.messages, {});
    for (const [messages, code] of [
      [{ "request.created": "x".repeat(1001) }, "MESSAGE_TOO_LONG"],
      [{ "request.unknown": "Hi" }, "INVALID_MESSAGES"],
      [{ "request.created": 5 }, "INVALID_MESSAGES"],
    ]) {
      await assert.rejects(
        settings.save({ ...platformChannels, messages }),
        (error) => error.getResponse().code === code,
      );
    }

    // Telegram: the platform's bot, checked with Telegram.
    const botToken = "424242424:" + "B".repeat(35);
    settings.telegram = (token) => ({
      getMe: async () => {
        if (token !== botToken) {
          throw Object.assign(new Error(), {
            getResponse: () => ({ code: "TELEGRAM_TOKEN_INVALID" }),
          });
        }
        return { username: "PedirrTestBot" };
      },
      getChat: async (chatId) => {
        // Telegram answers 400 for chats the bot is not in.
        if (chatId !== "-3003" && chatId !== "@pedirr_news") {
          throw new ServiceUnavailableException({ code: "TELEGRAM_DELIVERY_FAILED" });
        }
        return { id: -3003, title: "Pedirr News" };
      },
      sendMessage: async (chatId, text) => telegramPosts.push([chatId, text]),
    });
    const telegramPosts = [];
    const withTelegram = (extra) => ({ ...platformChannels, ...extra });
    const refused = (expected) => (error) => error.getResponse().code === expected;
    await assert.rejects(
      settings.save(withTelegram({ telegramEnabled: true })),
      refused("TELEGRAM_NOT_CONFIGURED"),
    );
    await assert.rejects(settings.startTelegramLink(), refused("TELEGRAM_NOT_CONFIGURED"));
    await assert.rejects(
      settings.save(withTelegram({ telegramToken: "not-a-token" })),
      refused("TELEGRAM_TOKEN_INVALID"),
    );
    await assert.rejects(
      settings.save(withTelegram({ telegramToken: "1234567:" + "C".repeat(35) })),
      refused("TELEGRAM_TOKEN_INVALID"),
    );
    const platformTelegram = await settings.save(withTelegram({ telegramToken: botToken }));
    assert.deepEqual(
      [platformTelegram.hasTelegramToken, platformTelegram.telegramBot],
      [true, "PedirrTestBot"],
    );
    // The chat is linked by posting the code there. A code an earlier version gave a reseller,
    // still unexpired, links nothing.
    await redis.set("pedirr:telegram:link:OLDCODE1", a.id, "EX", 60);
    const link = await settings.startTelegramLink();
    assert.equal(link.bot, "PedirrTestBot");
    const updates = [
      { update_id: 1, message: { text: "/link OLDCODE1", chat: { id: -2002, title: "Old" } } },
      {
        update_id: 2,
        channel_post: { text: `/link ${link.code}`, chat: { id: -1001, title: "Platform News" } },
      },
    ];
    const posted = [];
    await pollTelegram({ db, redis }, settings, () => ({
      getUpdates: async () => updates,
      sendMessage: async (chatId) => posted.push(chatId),
    }));
    assert.deepEqual(posted, ["-1001"]);
    assert.deepEqual((await settings.publicSettings()).telegramChat, { title: "Platform News" });
    // Once linked nothing is pending, so the bot is no longer read.
    assert.equal(await redis.zcard("pedirr:telegram:pending"), 0);
    assert.deepEqual(
      await pollTelegram({ db, redis }, settings, () => assert.fail("Telegram must not be read")),
      { skipped: "nothing_to_link" },
    );
    await settings.save(withTelegram({ telegramEnabled: true }));
    // The chat hears about every environment's requests, as Discord does.
    const telegramLines = (
      await run("request.status", { requestId: request.id, status: "AVAILABLE" })
    ).filter((line) => line.startsWith("telegram"));
    assert.deepEqual(telegramLines, [`telegram 424242424 -1001 ${origin}${requestPath}`]);
    // Unlinking stops it.
    await settings.unlinkTelegram();
    assert.deepEqual(
      (await run("request.status", { requestId: request.id, status: "APPROVED" })).filter((line) =>
        line.startsWith("telegram"),
      ),
      [],
    );
    // Without the bot Telegram cannot stay enabled.
    await assert.rejects(
      settings.save(withTelegram({ telegramToken: "" })),
      refused("TELEGRAM_NOT_CONFIGURED"),
    );

    // The platform administrator can link a chat by its ID or @username instead of a code; the
    // bot must already be there.
    for (const chatId of ["not a chat", "-123", "@x"]) {
      await assert.rejects(
        settings.setTelegramChat(chatId),
        (error) => error.getResponse().code === "TELEGRAM_CHAT_NOT_FOUND",
      );
    }
    await assert.rejects(
      settings.sendTest("telegram"),
      (error) => error.getResponse().code === "TELEGRAM_NOT_LINKED",
    );
    const byId = await settings.setTelegramChat(" @pedirr_news ");
    assert.deepEqual(byId.telegramChat, { title: "Pedirr News" });
    assert.equal((await settings.configuration()).telegramChatId, "-3003");
    // Test messages go out with the saved settings, in each channel's language.
    await settings.save({ ...platformChannels, telegramLocale: "es" });
    assert.deepEqual(await settings.sendTest("telegram"), { sent: true });
    assert.deepEqual(telegramPosts.at(-1), [
      "-3003",
      "Mensaje de prueba de Pedirr: este canal está listo para recibir avisos.",
    ]);
    const discordTests = [];
    settings.channels.discord = {
      send: async (config, _recipient, notice) =>
        discordTests.push([config.discordWebhook, notice.message]),
    };
    await settings.sendTest("discord");
    assert.deepEqual(discordTests, [
      [
        "https://discord.com/api/webhooks/1/platform",
        "Pedirr test message: this channel is ready for notices.",
      ],
    ]);
    await settings.save({ ...platformChannels, discordEnabled: false, discordWebhook: "" });
    await assert.rejects(
      settings.sendTest("discord"),
      (error) => error.getResponse().code === "DISCORD_WEBHOOK_REQUIRED",
    );

    // The delivery log holds every environment's deliveries.
    const logged = new Set((await settings.deliveries()).map((item) => item.tenantId));
    assert.deepEqual([...logged].sort(), [a.id, b.id, "platform"].sort());
    console.log(
      "Tenant notifications integration passed: reseller settings dropped, every environment's people mailed through the platform with their own address, the same email at two environments, platform administrators, one Discord and Telegram channel for everyone, notice kinds chosen per channel, messages with placeholders (custom, restored, refused), Telegram token checks, linking by code (old reseller codes refused) or by chat ID, unlinking, test messages, and one delivery log.",
    );
  } finally {
    await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await db.$disconnect();
    await redis.quit();
  }
}
main().catch((error) => {
  console.error("Tenant notifications integration test failed:", error);
  process.exitCode = 1;
});
