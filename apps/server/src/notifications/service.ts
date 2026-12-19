import { ServiceUnavailableException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { Infrastructure } from "../infrastructure";
import { NotificationSettings } from "../settings/notifications";
import { PLATFORM_TENANT } from "../tenants";
import {
  DiscordChannel,
  EmailChannel,
  NotificationChannel,
  renderNotice,
  statusLabel,
} from "./channels";
import { TelegramChannel } from "./telegram";
import { CATEGORY_LABELS, DEFAULT_MESSAGES, noticeType, renderMessage } from "./notices";
import { errorCode } from "../jobs/fulfillment";
import { required } from "../config";
import { OutboxEvent } from "@prisma/client";

const NOTIFIED = ["request.created", "request.status", "issue.created", "issue.updated"];
type Recipient = { email: string; locale: string; tenantId: string };
type NoticeTarget = {
  title: string;
  status: string;
  /** Where it opens, after the environment's address prefix. */
  path: string;
  users: Recipient[];
  /** What a channel message's placeholders are filled with, besides status and link. */
  values: { user: string; environment: string; category?: string; comment?: string };
};
/** Long comments are cut short in channel messages. */
const COMMENT_LENGTH = 500;
const clip = (text: string) =>
  text.length > COMMENT_LENGTH ? text.slice(0, COMMENT_LENGTH - 1).trimEnd() + "…" : text;
/** Accounts read without their environment (older callers) belong to the platform. */
const recipient = (user: { email: string; locale: string; tenantId?: string }): Recipient => ({
  email: user.email,
  locale: user.locale,
  tenantId: user.tenantId ?? PLATFORM_TENANT,
});
const requestTitle = (request: { entity: { title: string }; scope: unknown }) => {
  const scope = request.scope as { kind?: string; season?: { name?: string } };
  return request.entity.title + (scope.kind === "season" ? ` · ${scope.season?.name ?? ""}` : "");
};

export class Notifications {
  constructor(
    private readonly infrastructure: Infrastructure,
    private readonly settings: NotificationSettings,
    private readonly email: NotificationChannel = new EmailChannel(),
    private readonly discord: NotificationChannel = new DiscordChannel(),
    private readonly telegram: NotificationChannel = new TelegramChannel(),
  ) {}
  async run(eventId: string) {
    const { db, redis } = this.infrastructure;
    const event = await db.outboxEvent.findUnique({ where: { id: eventId } });
    if (!event || !NOTIFIED.includes(event.type)) {
      return;
    }
    const notice = event.type.startsWith("issue.")
      ? await this.issueNotice(event)
      : await this.requestNotice(event);
    if (!notice) {
      return;
    }
    const { title, status, path, users, values } = notice;
    // The platform's settings deliver everything. Each person's link opens at their own
    // environment's address; the channels link to the platform's.
    const prefixes = await this.prefixes([...new Set(users.map((user) => user.tenantId))]);
    const config = await this.settings.configuration();
    const deliveries: {
      channel: "email" | "discord" | "telegram";
      recipient: string;
      locale: string;
      tenantId: string;
    }[] = [];
    if (config.emailEnabled && event.createdAt >= new Date(config.emailSince)) {
      // The same address can belong to people at two environments: each hears with its own link.
      const recipients = new Map(
        users.map((user) => [`${user.tenantId} ${user.email}`, user] as const),
      );
      for (const user of recipients.values()) {
        deliveries.push({
          channel: "email",
          recipient: user.email,
          locale: user.locale,
          tenantId: user.tenantId,
        });
      }
    }
    // Discord and Telegram get the kinds of notice chosen for each.
    const kind = noticeType(event.type, status);
    if (
      kind &&
      config.notices[kind].discord &&
      config.discordEnabled &&
      event.createdAt >= new Date(config.discordSince)
    ) {
      deliveries.push({
        channel: "discord",
        recipient: createHash("sha256").update(config.discordWebhook).digest("hex"),
        locale: config.discordLocale,
        tenantId: PLATFORM_TENANT,
      });
    }
    if (
      kind &&
      config.notices[kind].telegram &&
      config.telegramToken &&
      config.telegramEnabled &&
      config.telegramChatId &&
      event.createdAt >= new Date(config.telegramSince)
    ) {
      deliveries.push({
        channel: "telegram",
        recipient: config.telegramChatId,
        locale: config.telegramLocale,
        tenantId: PLATFORM_TENANT,
      });
    }
    const origin = new URL(required("APP_ORIGIN")).origin;
    let failure: unknown;
    for (const target of deliveries) {
      const record = await db.notificationDelivery.upsert({
        where: {
          eventId_channel_recipient_tenantId: {
            eventId,
            channel: target.channel,
            recipient: target.recipient,
            tenantId: target.tenantId,
          },
        },
        create: {
          eventId,
          channel: target.channel,
          recipient: target.recipient,
          tenantId: target.tenantId,
        },
        update: {},
      });
      if (record.status === "sent") {
        continue;
      }
      const key = `pedirr:delivery:${record.id}`;
      const owner = randomUUID();
      if (!(await redis.set(key, owner, "EX", 90, "NX"))) {
        failure = new ServiceUnavailableException({ code: "DELIVERY_BUSY", retryAfterSeconds: 90 });
        continue;
      }
      try {
        // Recheck after taking the lease: another worker may have completed before it was acquired.
        if (
          (await db.notificationDelivery.findUnique({ where: { id: record.id } }))?.status ===
          "sent"
        ) {
          continue;
        }
        await db.notificationDelivery.update({
          where: { id: record.id },
          data: { status: "sending", attempts: { increment: 1 }, lastError: null },
        });
        const channel = { email: this.email, discord: this.discord, telegram: this.telegram };
        const link = origin + prefixes.get(target.tenantId) + path;
        const rendered = renderNotice(target.locale, title, status, link);
        // Discord and Telegram post the administrator's message for this kind of notice.
        if (kind && target.channel !== "email") {
          rendered.message = renderMessage(config.messages[kind] ?? DEFAULT_MESSAGES[kind], {
            ...values,
            category: values.category
              ? (CATEGORY_LABELS[target.locale] ?? CATEGORY_LABELS.en)[values.category]
              : undefined,
            title,
            status: statusLabel(target.locale, status),
            link,
          });
        }
        await channel[target.channel].send(config, target.recipient, rendered, record.id);
        await db.notificationDelivery.update({
          where: { id: record.id },
          data: { status: "sent", lastError: null },
        });
      } catch (error) {
        await db.notificationDelivery.update({
          where: { id: record.id },
          data: { status: "failed", lastError: errorCode(error) },
        });
        failure ??= error;
      } finally {
        await redis.eval(
          `if redis.call('GET',KEYS[1])==ARGV[1] then return redis.call('DEL',KEYS[1]) end; return 0`,
          1,
          key,
          owner,
        );
      }
    }
    if (failure) {
      throw failure;
    }
  }

  private async requestNotice(event: OutboxEvent): Promise<NoticeTarget | undefined> {
    const { db } = this.infrastructure;
    // Requests with parts address only the subscribers whose own status changed.
    const payload = event.payload as { requestId: string; status: string; userIds?: string[] };
    const request = await db.request.findUnique({
      where: { id: payload.requestId },
      include: {
        entity: true,
        subscribers: {
          where: {
            createdAt: { lte: event.createdAt },
            user: { active: true },
            ...(Array.isArray(payload.userIds) ? { userId: { in: payload.userIds } } : {}),
          },
          include: {
            user: {
              select: {
                email: true,
                locale: true,
                tenantId: true,
                tenant: { select: { name: true } },
              },
            },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!request) {
      return undefined;
    }
    const users = request.subscribers.map((subscription) => recipient(subscription.user));
    // Who asked: the one who just did for a new request, else the first of those it concerns.
    const asker = request.subscribers[0]?.user;
    if (event.type === "request.created") {
      users.push(...(await this.admins()));
    }
    return {
      title: requestTitle(request),
      status: payload.status,
      path: `/requests/${request.id}`,
      users,
      values: { user: asker?.email ?? "", environment: asker?.tenant.name ?? "" },
    };
  }
  private async issueNotice(event: OutboxEvent): Promise<NoticeTarget | undefined> {
    const payload = event.payload as {
      issueId: string;
      status?: string;
      audience?: "admins" | "reporter";
      actorId?: string;
    };
    const issue = await this.infrastructure.db.issue.findUnique({
      where: { id: payload.issueId },
      include: {
        request: { include: { entity: true } },
        reporter: {
          select: {
            id: true,
            email: true,
            locale: true,
            active: true,
            tenantId: true,
            tenant: { select: { name: true } },
          },
        },
      },
    });
    if (!issue) {
      return undefined;
    }
    // New issues go to administrators; updates go to the other side of the conversation.
    const audience = event.type === "issue.created" ? "admins" : payload.audience;
    const users =
      audience === "reporter"
        ? issue.reporter.active && issue.reporter.id !== payload.actorId
          ? [recipient(issue.reporter)]
          : []
        : await this.admins(payload.actorId);
    return {
      title: requestTitle(issue.request) + (issue.part ? ` · ${issue.part}` : ""),
      // An update back to open is a reopening, not a new issue.
      status:
        event.type === "issue.created"
          ? "OPEN"
          : payload.status === "OPEN"
            ? "REOPENED"
            : (payload.status ?? "COMMENT"),
      path: `/issues/${issue.id}`,
      users,
      values: {
        user: issue.reporter.email,
        environment: issue.reporter.tenant.name,
        category: issue.category,
        // A new issue's description, else what this update's author wrote with it.
        comment: clip(
          event.type === "issue.created"
            ? issue.description
            : ((
                await this.infrastructure.db.issueComment.findFirst({
                  where: {
                    issueId: issue.id,
                    authorId: payload.actorId,
                    createdAt: { lte: event.createdAt },
                  },
                  orderBy: { createdAt: "desc" },
                  select: { body: true },
                })
              )?.body ?? ""),
        ),
      },
    };
  }
  /** Platform administrators, who approve requests and answer issues from every environment. */
  private async admins(except?: string): Promise<Recipient[]> {
    const admins = await this.infrastructure.db.user.findMany({
      where: { active: true, role: "ADMIN", ...(except ? { id: { not: except } } : {}) },
      select: { email: true, locale: true },
    });
    return admins.map((admin) => ({ ...admin, tenantId: PLATFORM_TENANT }));
  }
  /** Each environment's address prefix: none for the platform, /<code> for a reseller. */
  private async prefixes(tenantIds: string[]) {
    const prefixes = new Map([[PLATFORM_TENANT, ""]]);
    const resellers = tenantIds.filter((id) => id !== PLATFORM_TENANT);
    if (resellers.length) {
      const rows = await this.infrastructure.db.tenant.findMany({
        where: { id: { in: resellers } },
        select: { id: true, code: true },
      });
      for (const row of rows) {
        prefixes.set(row.id, `/${row.code}`);
      }
    }
    return prefixes;
  }
}
