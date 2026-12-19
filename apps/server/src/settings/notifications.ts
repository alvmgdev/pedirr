import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Injectable,
  Post,
  Put,
} from "@nestjs/common";
import { randomInt } from "node:crypto";
import { ApiProperty } from "@nestjs/swagger";
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";
import { Admin } from "../auth";
import { Infrastructure } from "../infrastructure";
import { PLATFORM_TENANT } from "../tenants";
import { SecretBox } from "./secrets";
import {
  TELEGRAM_CHAT,
  TELEGRAM_TOKEN,
  TelegramChannel,
  telegramClient,
} from "../notifications/telegram";
import { DiscordChannel, NotificationChannel } from "../notifications/channels";
import {
  DEFAULT_MESSAGES,
  MESSAGE_MAX_LENGTH,
  NOTICE_TYPES,
  NoticeType,
  Notices,
  messagesWithDefaults,
  placeholdersFor,
  withDefaults,
} from "../notifications/notices";

/**
 * Notifications are the platform's alone: its SMTP mails everyone, resellers' clients included,
 * and its Discord and Telegram channels hear about every environment.
 */
const SETTING_KEY = "notifications";

export class TelegramChatInput {
  @ApiProperty({
    description:
      "The group or channel ID (such as -1001234567890) or a public channel's @username.",
  })
  @IsString()
  @MaxLength(64)
  chatId!: string;
}
export class NotificationTestInput {
  @ApiProperty({ enum: ["discord", "telegram"] })
  @IsIn(["discord", "telegram"])
  channel!: "discord" | "telegram";
}
/** What a test posts, in the channel's language. */
const TEST_MESSAGES: Record<string, string> = {
  en: "Pedirr test message: this channel is ready for notices.",
  es: "Mensaje de prueba de Pedirr: este canal está listo para recibir avisos.",
};
export class NotificationInput {
  @ApiProperty() @IsBoolean() emailEnabled!: boolean;
  @ApiProperty() @IsString() @MaxLength(253) smtpHost!: string;
  @ApiProperty() @IsInt() @Min(1) @Max(65535) smtpPort!: number;
  @ApiProperty({ enum: ["tls", "starttls", "plain"] })
  @IsIn(["tls", "starttls", "plain"])
  smtpSecurity!: "tls" | "starttls" | "plain";
  @ApiProperty() @IsString() @MaxLength(254) smtpUser!: string;
  @ApiProperty({ required: false, writeOnly: true })
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(1024)
  smtpPassword?: string;
  @ApiProperty()
  @ValidateIf((o) => o.emailEnabled || o.emailFrom !== "")
  @IsEmail()
  @MaxLength(254)
  emailFrom!: string;
  @ApiProperty() @IsBoolean() discordEnabled!: boolean;
  @ApiProperty({ required: false, writeOnly: true })
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(2048)
  discordWebhook?: string;
  @ApiProperty({ enum: ["en", "es"] }) @IsIn(["en", "es"]) discordLocale!: "en" | "es";
  @ApiProperty({ required: false, description: "Post notices to the linked Telegram chat." })
  @ValidateIf((_, v) => v !== undefined)
  @IsBoolean()
  telegramEnabled?: boolean;
  @ApiProperty({ required: false, enum: ["en", "es"] })
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(["en", "es"])
  telegramLocale?: "en" | "es";
  @ApiProperty({
    required: false,
    writeOnly: true,
    description: "The platform's bot token from @BotFather; platform only. Empty removes it.",
  })
  @ValidateIf((_, v) => v !== undefined)
  @IsString()
  @MaxLength(256)
  telegramToken?: string;
  @ApiProperty({
    required: false,
    description:
      "Which kinds of notice the Discord channel and the Telegram chat get, as { [kind]: { discord, telegram } }. Kinds left out keep their current choice.",
  })
  @ValidateIf((_, v) => v !== undefined)
  @IsObject()
  notices?: Partial<Record<NoticeType, { discord?: boolean; telegram?: boolean }>>;
  @ApiProperty({
    required: false,
    description:
      "The message Discord and Telegram post for each kind of notice, as { [kind]: text } with {placeholders}. An empty text restores the default; kinds left out keep theirs.",
  })
  @ValidateIf((_, v) => v !== undefined)
  @IsObject()
  messages?: Partial<Record<NoticeType, string>>;
}
type Telegram = {
  telegramEnabled: boolean;
  telegramLocale: "en" | "es";
  telegramChatId: string | null;
  telegramChatTitle: string | null;
  telegramSince: string;
};
export type NotificationConfig = Omit<
  NotificationInput,
  | "smtpPassword"
  | "discordWebhook"
  | "telegramEnabled"
  | "telegramLocale"
  | "telegramToken"
  | "notices"
  | "messages"
> &
  Telegram & {
    smtpPassword: string;
    discordWebhook: string;
    telegramToken: string;
    emailSince: string;
    discordSince: string;
    notices: Notices;
    /** Only the messages the administrator changed; the rest are the defaults. */
    messages: Partial<Record<NoticeType, string>>;
  };
type Stored = Omit<NotificationConfig, "smtpPassword" | "discordWebhook" | "telegramToken"> & {
  encryptedPassword: string | null;
  encryptedWebhook: string | null;
  // The platform's bot only: its encrypted token and its @username.
  encryptedTelegramToken: string | null;
  telegramBot: string | null;
};
/** One-time codes linking a Telegram chat, posted there as "/link CODE". */
const LINK_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const TELEGRAM_LINK_SECONDS = 1800;
export const telegramLinkKey = (code: string) => `pedirr:telegram:link:${code}`;
/** Environments with an unused code, scored by when it expires; the bot is read only meanwhile. */
export const TELEGRAM_PENDING = "pedirr:telegram:pending";
/** The current code, so a new one replaces it. */
const CODE_KEY = `pedirr:telegram:code:${PLATFORM_TENANT}`;
const telegramNotConfigured = () =>
  new BadRequestException({
    code: "TELEGRAM_NOT_CONFIGURED",
    message: "The platform has not set up a Telegram bot yet",
  });
export function discordUrl(value: string): string {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.hostname !== "discord.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(url.pathname)
    ) {
      throw new Error();
    }
    return url.href;
  } catch {
    throw new BadRequestException({
      code: "INVALID_DISCORD_WEBHOOK",
      message: "Enter a Discord webhook URL",
    });
  }
}
/** The saved choices with the given ones over them; anything else is refused. */
function noticesFrom(input: NotificationInput["notices"], previous: Notices): Notices {
  const invalid = () =>
    new BadRequestException({
      code: "INVALID_NOTICES",
      message: "Choose notices by kind, with true or false for discord and telegram",
    });
  const next = withDefaults(previous);
  for (const [type, channels] of Object.entries(input ?? {})) {
    if (!(NOTICE_TYPES as readonly string[]).includes(type)) {
      throw invalid();
    }
    if (typeof channels !== "object" || channels === null || Array.isArray(channels)) {
      throw invalid();
    }
    for (const [channel, on] of Object.entries(channels)) {
      if (!["discord", "telegram"].includes(channel) || typeof on !== "boolean") {
        throw invalid();
      }
      next[type as NoticeType][channel as "discord" | "telegram"] = on;
    }
  }
  return next;
}
/**
 * The changed messages with the given ones over them. Only messages that differ from the default
 * are kept, so an improved default reaches everyone who never changed theirs.
 */
function messagesFrom(
  input: NotificationInput["messages"],
  previous: Partial<Record<NoticeType, string>>,
): Partial<Record<NoticeType, string>> {
  const next = { ...previous };
  for (const [type, text] of Object.entries(input ?? {})) {
    if (!(NOTICE_TYPES as readonly string[]).includes(type) || typeof text !== "string") {
      throw new BadRequestException({
        code: "INVALID_MESSAGES",
        message: "Write each message as text, by kind of notice",
      });
    }
    const message = text.replace(/\r\n?/g, "\n").trim();
    if (message.length > MESSAGE_MAX_LENGTH) {
      throw new BadRequestException({
        code: "MESSAGE_TOO_LONG",
        message: `Keep each message within ${MESSAGE_MAX_LENGTH} characters`,
      });
    }
    if (!message || message === DEFAULT_MESSAGES[type as NoticeType]) {
      delete next[type as NoticeType];
    } else {
      next[type as NoticeType] = message;
    }
  }
  return next;
}
@Injectable()
export class NotificationSettings {
  private readonly box = new SecretBox();
  /** How the bot token is checked with Telegram; replaced in tests. */
  telegram = telegramClient;
  /** How test messages are posted; replaced in tests. */
  channels: Record<"discord" | "telegram", NotificationChannel> = {
    discord: new DiscordChannel(),
    telegram: new TelegramChannel((token) => this.telegram(token)),
  };
  constructor(private readonly infrastructure: Infrastructure) {}
  private async stored(): Promise<Stored> {
    const row = await this.infrastructure.db.setting.findUnique({ where: { key: SETTING_KEY } });
    const saved = row?.value as Partial<Stored> | undefined;
    const now = new Date().toISOString();
    // Settings saved before Telegram existed take its defaults.
    return {
      emailEnabled: false,
      smtpHost: "",
      smtpPort: 587,
      smtpSecurity: "starttls",
      smtpUser: "",
      emailFrom: "",
      discordEnabled: false,
      discordLocale: "en",
      encryptedPassword: null,
      encryptedWebhook: null,
      emailSince: now,
      discordSince: now,
      telegramEnabled: false,
      telegramLocale: "en",
      telegramChatId: null,
      telegramChatTitle: null,
      telegramSince: now,
      encryptedTelegramToken: null,
      telegramBot: null,
      ...saved,
      // Settings saved before notices could be chosen get what the channels heard then.
      notices: withDefaults(saved?.notices),
      messages: saved?.messages ?? {},
    };
  }
  private async write(value: Stored) {
    await this.infrastructure.db.setting.upsert({
      where: { key: SETTING_KEY },
      create: { key: SETTING_KEY, value },
      update: { value },
    });
  }
  async publicSettings() {
    const {
      encryptedPassword,
      encryptedWebhook,
      encryptedTelegramToken,
      telegramBot,
      telegramChatId,
      telegramChatTitle,
      ...settings
    } = await this.stored();
    return {
      ...settings,
      hasSmtpPassword: Boolean(encryptedPassword),
      hasDiscordWebhook: Boolean(encryptedWebhook),
      hasTelegramToken: Boolean(encryptedTelegramToken),
      telegramBot,
      telegramChat: telegramChatId ? { title: telegramChatTitle ?? telegramChatId } : null,
      telegramLinkPending: Boolean(await this.infrastructure.redis.exists(CODE_KEY)),
      messages: messagesWithDefaults(settings.messages),
      defaultMessages: DEFAULT_MESSAGES,
      placeholders: Object.fromEntries(NOTICE_TYPES.map((type) => [type, placeholdersFor(type)])),
    };
  }
  async configuration(): Promise<NotificationConfig> {
    const { encryptedPassword, encryptedWebhook, encryptedTelegramToken, ...settings } =
      await this.stored();
    return {
      ...settings,
      smtpPassword: encryptedPassword ? this.box.decrypt(encryptedPassword, "smtp.password") : "",
      discordWebhook: encryptedWebhook ? this.box.decrypt(encryptedWebhook, "discord.webhook") : "",
      telegramToken: encryptedTelegramToken
        ? this.box.decrypt(encryptedTelegramToken, "telegram.token")
        : "",
    };
  }
  /** Checks a bot token with Telegram and returns the bot's @username. */
  private async checkToken(token: string) {
    const invalid = () =>
      new BadRequestException({
        code: "TELEGRAM_TOKEN_INVALID",
        message: "Telegram did not accept this bot token",
      });
    if (!TELEGRAM_TOKEN.test(token)) {
      throw invalid();
    }
    try {
      return (await this.telegram(token).getMe()).username;
    } catch (error) {
      const code =
        error instanceof HttpException && (error.getResponse() as { code?: string }).code;
      throw code === "TELEGRAM_TOKEN_INVALID" ? invalid() : error;
    }
  }
  async save(input: NotificationInput) {
    const previous = await this.stored();
    if (input.emailEnabled && (!input.smtpHost || !/^[a-zA-Z0-9.-]+$/.test(input.smtpHost))) {
      throw new BadRequestException({
        code: "INVALID_SMTP_HOST",
        message: "Enter an SMTP hostname or IPv4 address",
      });
    }
    if (
      input.smtpPassword === undefined &&
      previous.encryptedPassword &&
      (input.smtpHost !== previous.smtpHost ||
        input.smtpUser !== previous.smtpUser ||
        input.smtpPort !== previous.smtpPort ||
        input.smtpSecurity !== previous.smtpSecurity)
    ) {
      throw new BadRequestException({
        code: "SMTP_PASSWORD_REQUIRED",
        message: "Provide a password when changing the SMTP connection",
      });
    }
    const { smtpPassword, discordWebhook, telegramToken, notices, messages, ...publicValues } =
      input;
    let { encryptedTelegramToken, telegramBot } = previous;
    if (telegramToken !== undefined) {
      const token = telegramToken.trim();
      telegramBot = token ? await this.checkToken(token) : null;
      encryptedTelegramToken = token ? this.box.encrypt(token, "telegram.token") : null;
    }
    const telegramEnabled = input.telegramEnabled ?? previous.telegramEnabled;
    if (telegramEnabled && !telegramBot) {
      throw telegramNotConfigured();
    }
    const encryptedPassword =
      smtpPassword === undefined
        ? previous.encryptedPassword
        : smtpPassword
          ? this.box.encrypt(smtpPassword, "smtp.password")
          : null;
    const encryptedWebhook =
      discordWebhook === undefined
        ? previous.encryptedWebhook
        : discordWebhook
          ? this.box.encrypt(discordUrl(discordWebhook), "discord.webhook")
          : null;
    if (input.discordEnabled && !encryptedWebhook) {
      throw new BadRequestException({
        code: "DISCORD_WEBHOOK_REQUIRED",
        message: "Provide a Discord webhook",
      });
    }
    const now = new Date().toISOString();
    await this.write({
      ...publicValues,
      notices: noticesFrom(notices, previous.notices),
      messages: messagesFrom(messages, previous.messages),
      encryptedPassword,
      encryptedWebhook,
      emailSince: input.emailEnabled && !previous.emailEnabled ? now : previous.emailSince,
      discordSince: input.discordEnabled && !previous.discordEnabled ? now : previous.discordSince,
      // The linked chat changes only through linking.
      telegramEnabled,
      telegramLocale: input.telegramLocale ?? previous.telegramLocale,
      telegramChatId: previous.telegramChatId,
      telegramChatTitle: previous.telegramChatTitle,
      telegramSince: telegramEnabled && !previous.telegramEnabled ? now : previous.telegramSince,
      encryptedTelegramToken,
      telegramBot,
    });
    return this.publicSettings();
  }
  /**
   * A one-time code to post as "/link CODE" in the group or channel to link, where the bot must
   * already be an administrator. A new code replaces the previous one.
   */
  async startTelegramLink() {
    const bot = (await this.stored()).telegramBot;
    if (!bot) {
      throw telegramNotConfigured();
    }
    const redis = this.infrastructure.redis;
    const previous = await redis.get(CODE_KEY);
    if (previous) {
      await redis.del(telegramLinkKey(previous));
    }
    const code = Array.from(
      { length: 8 },
      () => LINK_ALPHABET[randomInt(LINK_ALPHABET.length)],
    ).join("");
    await redis.set(telegramLinkKey(code), PLATFORM_TENANT, "EX", TELEGRAM_LINK_SECONDS);
    await redis.set(CODE_KEY, code, "EX", TELEGRAM_LINK_SECONDS);
    await redis.zadd(TELEGRAM_PENDING, Date.now() + TELEGRAM_LINK_SECONDS * 1000, PLATFORM_TENANT);
    return { code, bot, expiresInSeconds: TELEGRAM_LINK_SECONDS };
  }
  /** Records the chat where the code was posted. */
  async linkTelegram(chat: { id: string; title: string }) {
    const previous = await this.stored();
    await this.write({ ...previous, telegramChatId: chat.id, telegramChatTitle: chat.title });
    await this.infrastructure.redis.del(CODE_KEY);
    await this.infrastructure.redis.zrem(TELEGRAM_PENDING, PLATFORM_TENANT);
  }
  /**
   * Links a chat by its ID instead of a code: the platform administrator's alternative to
   * posting "/link CODE". The bot must already be in the chat, which Telegram confirms.
   */
  async setTelegramChat(chatId: string) {
    const { telegramToken } = await this.configuration();
    if (!telegramToken) {
      throw telegramNotConfigured();
    }
    const id = chatId.trim();
    const notFound = () =>
      new BadRequestException({
        code: "TELEGRAM_CHAT_NOT_FOUND",
        message: "The bot is not in that group or channel",
      });
    if (!TELEGRAM_CHAT.test(id)) {
      throw notFound();
    }
    let chat;
    try {
      chat = await this.telegram(telegramToken).getChat(id);
    } catch (error) {
      const code =
        error instanceof HttpException && (error.getResponse() as { code?: string }).code;
      throw code === "TELEGRAM_DELIVERY_FAILED" || code === "TELEGRAM_FORBIDDEN"
        ? notFound()
        : error;
    }
    await this.linkTelegram({
      id: String(chat.id),
      title: chat.title ?? (chat.username ? `@${chat.username}` : String(chat.id)),
    });
    return this.publicSettings();
  }
  /** Posts a test message with the saved settings, whether or not the channel is enabled. */
  async sendTest(channel: "discord" | "telegram") {
    const config = await this.configuration();
    if (channel === "discord" && !config.discordWebhook) {
      throw new BadRequestException({
        code: "DISCORD_WEBHOOK_REQUIRED",
        message: "Provide a Discord webhook",
      });
    }
    if (channel === "telegram" && !config.telegramToken) {
      throw telegramNotConfigured();
    }
    if (channel === "telegram" && !config.telegramChatId) {
      throw new BadRequestException({
        code: "TELEGRAM_NOT_LINKED",
        message: "Link a group or channel first",
      });
    }
    const locale = channel === "discord" ? config.discordLocale : config.telegramLocale;
    const message = TEST_MESSAGES[locale] ?? TEST_MESSAGES.en;
    await this.channels[channel].send(
      config,
      channel === "telegram" ? config.telegramChatId! : "test",
      { subject: message, text: "", url: "", message },
      "test",
    );
    return { sent: true };
  }
  async unlinkTelegram() {
    const previous = await this.stored();
    await this.write({ ...previous, telegramChatId: null, telegramChatTitle: null });
    return this.publicSettings();
  }
  /** The latest attempts, every environment's people included. */
  deliveries() {
    return this.infrastructure.db.notificationDelivery.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }
}
@Admin()
@Controller("admin/settings/notifications")
export class NotificationSettingsController {
  constructor(private readonly settings: NotificationSettings) {}
  @Get() get() {
    return this.settings.publicSettings();
  }
  @Put() save(@Body() input: NotificationInput) {
    return this.settings.save(input);
  }
  @Get("deliveries") deliveries() {
    return this.settings.deliveries();
  }
  @Post("telegram/link") startTelegramLink() {
    return this.settings.startTelegramLink();
  }
  @Delete("telegram/link") unlinkTelegram() {
    return this.settings.unlinkTelegram();
  }
  @Put("telegram/chat") setTelegramChat(@Body() input: TelegramChatInput) {
    return this.settings.setTelegramChat(input.chatId);
  }
  @Post("test") sendTest(@Body() input: NotificationTestInput) {
    return this.settings.sendTest(input.channel);
  }
}
