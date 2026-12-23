import { NOTICE_TYPES } from "./notifications/notices";
import { OpenAPIObject } from "@nestjs/swagger";
import {
  SchemaObject,
  ReferenceObject,
  OperationObject,
} from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";

type Schema = SchemaObject | ReferenceObject;
const string: SchemaObject = { type: "string" };
const boolean: SchemaObject = { type: "boolean" };
const integer: SchemaObject = { type: "integer" };
const uuid: SchemaObject = { type: "string", format: "uuid" };
const date: SchemaObject = { type: "string", format: "date-time" };
const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const ref = (name: string): ReferenceObject => ({ $ref: `#/components/schemas/${name}` });
const array = (items: Schema): SchemaObject => ({ type: "array", items });
const object = (
  properties: Record<string, Schema>,
  required = Object.keys(properties),
): SchemaObject => ({ type: "object", properties, required });
const enumeration = (...values: string[]): SchemaObject => ({ type: "string", enum: values });
const json: SchemaObject = {
  description: "JSON value stored by Pedirr or supplied by the metadata provider.",
};
const status = enumeration("PENDING", "APPROVED", "REJECTED", "DOWNLOADING", "AVAILABLE");
const page = (item: Schema, size: number): SchemaObject =>
  object({
    items: array(item),
    total: integer,
    page: integer,
    pageSize: { type: "integer", enum: [size] },
  });
const requestProperties = {
  id: uuid,
  entityId: uuid,
  entity: ref("CatalogEntity"),
  scopeKey: string,
  scope: ref("RequestScope"),
  status,
  integrationState: string,
  lastError: nullable(string),
  reviewedBy: nullable(uuid),
  rejectionReason: nullable(string),
  version: integer,
  createdAt: date,
  updatedAt: date,
  closed: boolean,
  parts: array(object({ name: string, status, rejectionReason: nullable(string) })),
  _count: {
    ...object({ subscribers: integer }),
    description:
      "Followers the viewer may know about: everyone's for platform administrators, a reseller's own clients for its administrator, and only themselves for users.",
  },
};
const issueStatus = enumeration("OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED");
const issueProperties = {
  id: uuid,
  status: issueStatus,
  category: enumeration(
    "WRONG_CONTENT",
    "MISSING_CONTENT",
    "QUALITY",
    "LANGUAGE",
    "PLAYBACK",
    "OTHER",
  ),
  part: nullable(string),
  description: string,
  createdAt: date,
  updatedAt: date,
  resolvedAt: nullable(date),
  mine: boolean,
  awaitingYou: {
    ...boolean,
    description:
      "Waiting for the caller: for platform administrators, the reporter acted last; for the reporter, an administrator did.",
  },
  reporter: {
    ...nullable(
      object({
        id: uuid,
        email: { type: "string", format: "email" },
        environment: {
          ...nullable(object({ code: nullable(string), name: string })),
          description: "Platform administrators only.",
        },
      }),
    ),
    description: "Shown to administrators only.",
  },
  request: object({
    id: uuid,
    title: string,
    kind: enumeration("event", "season"),
    season: nullable(string),
  }),
  event: nullable(object({ id: uuid, name: nullable(string) })),
  comments: integer,
};
const subscription = {
  ...nullable(object({ parts: array(string), status })),
  description: "The viewer's own parts (empty for the whole request) and status.",
};
const schemas: Record<string, SchemaObject> = {
  PublicUser: object({
    id: uuid,
    email: { type: "string", format: "email" },
    role: enumeration("ADMIN", "RESELLER", "USER"),
    active: boolean,
    locale: enumeration("en", "es"),
    theme: {
      ...enumeration("dark", "light", "system"),
      description: "Colour theme; system follows the device.",
    },
    timezone: string,
    autoApprove: nullable(boolean),
    weeklyRequestLimit: {
      ...nullable(integer),
      description: "New requests allowed in any seven days; null means no limit.",
    },
    expiresAt: {
      ...nullable(date),
      description: "When the account stops working; null means never.",
    },
    plan: {
      ...nullable(object({ id: uuid, name: string, allContent: boolean })),
      description: "What the user may request; null means everything.",
    },
    tenantId: string,
    tenant: {
      ...object({ code: nullable(string), name: string }),
      description: "The account's environment: the platform (no code) or a reseller.",
    },
  }),
  ListedUser: {
    allOf: [
      ref("PublicUser"),
      object({
        weeklyRequestsUsed: {
          ...nullable(integer),
          description:
            "Requests counting against the weekly limit in the last seven days; null without a limit.",
        },
      }),
    ],
  },
  Quota: object({
    limit: { ...nullable(integer), description: "Null when the viewer has no weekly limit." },
    used: integer,
    remaining: nullable(integer),
    resetsAt: {
      ...nullable(date),
      description: "When the next request frees up, once none are left.",
    },
  }),
  Plan: object({
    id: uuid,
    name: string,
    allContent: { ...boolean, description: "Every sport and league; grants are ignored." },
    grants: array(object({ kind: enumeration("SPORT", "LEAGUE"), hubId: string, name: string })),
    users: { ...integer, description: "Users on this plan." },
    packages: { ...integer, description: "Packages that include this plan." },
    createdAt: date,
    updatedAt: date,
  }),
  PlanPackage: object({
    id: uuid,
    name: string,
    plans: array(object({ id: uuid, name: string })),
    resellers: { ...integer, description: "Resellers given this package." },
    createdAt: date,
    updatedAt: date,
  }),
  Reseller: object({
    id: uuid,
    code: { ...string, description: "Address code: the reseller lives at /<code>/." },
    name: string,
    active: boolean,
    maxUsers: { ...nullable(integer), description: "Client limit; null means none." },
    createdAt: date,
    package: nullable(object({ id: uuid, name: string })),
    admin: nullable(object({ id: uuid, email: string })),
    clients: integer,
  }),
  TelegramLink: object({
    code: { ...string, description: 'Post "/link CODE" in the group or channel to link.' },
    bot: { ...string, description: "The bot to add there as an administrator first." },
    expiresInSeconds: integer,
  }),
  Ok: object({ ok: { type: "boolean", enum: [true] } }),
  CsrfToken: object({
    token: {
      type: "string",
      description:
        "Send as x-csrf-token on writes. Fetch again after login; tokens are session-bound.",
    },
  }),
  ApiError: object(
    {
      code: string,
      message: { oneOf: [string, array(string)] },
      statusCode: integer,
      error: string,
      retryAfterSeconds: integer,
      upstreamStatus: integer,
      reason: string,
    },
    [],
  ),
  MetadataItem: {
    ...object(
      {
        id: string,
        name: string,
        shortId: nullable(string),
        tsdbId: nullable(string),
        leagueId: nullable(string),
        seasonId: nullable(string),
        scheduledStart: nullable(string),
      },
      ["id", "name"],
    ),
    additionalProperties: true,
    description:
      "Provider metadata. Optional fields may be absent or null; identifiers remain in their provider namespace.",
  },
  MetadataPage: object({
    items: array(ref("MetadataItem")),
    total: integer,
    page: integer,
    pageSize: integer,
    totalPages: integer,
  }),
  MetadataSearch: object({
    query: string,
    total: integer,
    results: array({
      allOf: [ref("MetadataItem"), object({ entityType: enumeration("league", "team", "event") })],
    }),
  }),
  ExternalIdentifier: object({
    id: uuid,
    entityId: uuid,
    provider: string,
    namespace: string,
    value: string,
  }),
  CatalogEntity: object({
    id: uuid,
    kind: enumeration("LEAGUE", "TEAM", "EVENT"),
    title: string,
    metadata: json,
    updatedAt: date,
    identifiers: array(ref("ExternalIdentifier")),
  }),
  RequestScope: {
    oneOf: [
      object({
        kind: enumeration("event"),
        provider: enumeration("hub"),
        event: ref("MetadataItem"),
        league: ref("MetadataItem"),
      }),
      object({
        kind: enumeration("season"),
        provider: enumeration("hub"),
        season: ref("MetadataItem"),
        league: ref("MetadataItem"),
      }),
    ],
  },
  ContentRequest: object(requestProperties),
  RequestListItem: object({
    ...requestProperties,
    subscribed: boolean,
    subscription,
    requestedBy: {
      ...nullable(
        object({
          at: date,
          email: { ...nullable({ type: "string", format: "email" }) },
          environment: nullable(object({ code: nullable(string), name: string })),
          others: integer,
        }),
      ),
      description:
        "The first follower the viewer may see (of the chosen environment, for platform administrators) and when they asked. Users only get the date; resellers' administrators get their own clients without an environment.",
    },
  }),
  RequestDetail: object({
    ...requestProperties,
    subscribed: boolean,
    subscribers: {
      ...nullable(
        array(
          object({
            email: { type: "string", format: "email" },
            environment: {
              ...nullable(object({ code: nullable(string), name: string })),
              description: "Platform administrators only: the subscriber's environment.",
            },
            parts: array(string),
            status,
            createdAt: date,
          }),
        ),
      ),
      description:
        "Administrators only: the subscribers they may know about (a reseller's administrator, its own clients) with their parts (empty for the whole request) and status.",
    },
    subscription: {
      ...nullable(object({ parts: array(string), status, createdAt: date })),
      description: "The viewer's own parts, status and when they asked.",
    },
    events: array(
      object({
        id: uuid,
        metadata: json,
        available: boolean,
        progress: { type: "number" },
        checkedAt: nullable(date),
        parts: array(string),
        availableParts: array(string),
        downloadingParts: array(string),
      }),
    ),
    history: array(object({ id: uuid, action: string, details: json, createdAt: date })),
  }),
  CreateRequestResult: {
    oneOf: [
      object({ created: boolean, request: ref("ContentRequest") }),
      object({
        created: { type: "boolean", enum: [false] },
        available: { type: "boolean", enum: [true] },
        request: { type: "object", nullable: true, enum: [null] },
      }),
      object({
        created: { type: "boolean", enum: [false] },
        waiting: {
          type: "boolean",
          enum: [true],
          description: "Hub did not answer: kept, and sent when it does.",
        },
        request: { type: "object", nullable: true, enum: [null] },
      }),
    ],
  },
  Issue: object(issueProperties),
  IssueDetail: object({
    ...issueProperties,
    timeline: array(
      object({
        id: uuid,
        body: nullable(string),
        status: nullable(issueStatus),
        createdAt: date,
        author: nullable(
          object({
            role: enumeration("ADMIN", "RESELLER", "USER"),
            mine: boolean,
            email: { ...nullable(string), description: "Shown to administrators only." },
          }),
        ),
      }),
    ),
  }),
  PartOptions: object({
    supported: boolean,
    parts: array(
      object({
        name: string,
        optional: boolean,
        selected: boolean,
        state: enumeration("none", "requested", "downloading", "available"),
      }),
    ),
  }),
  Availability: {
    oneOf: [
      object({ state: enumeration("not_allowed") }),
      object({
        state: enumeration("requested"),
        request: object({ id: uuid, status }),
        subscribed: boolean,
        visible: {
          ...boolean,
          description: "Whether someone of the viewer's environment follows it, so it opens.",
        },
      }),
      object(
        {
          state: enumeration("available", "missing", "unknown"),
          reason: enumeration("not_configured", "unreachable", "identity", "incomplete"),
        },
        ["state"],
      ),
    ],
  },
  SportarrSettingsResult: object({
    configured: boolean,
    url: string,
    hasApiKey: boolean,
    rootFolderId: nullable(integer),
    qualityProfileId: nullable(integer),
    rootFolderPath: {
      ...nullable(string),
      description: "The saved folder's path when it was saved; null for older settings.",
    },
    qualityProfileName: {
      ...nullable(string),
      description: "The saved profile's name when it was saved; null for older settings.",
    },
  }),
  SportarrConnection: object({
    appName: enumeration("Sportarr"),
    version: string,
    leagues: integer,
    rootFolders: array(object({ id: integer, path: string })),
    qualityProfiles: array(object({ id: integer, name: string })),
  }),
  NotificationSettingsResult: object({
    emailEnabled: boolean,
    smtpHost: string,
    smtpPort: integer,
    smtpSecurity: enumeration("tls", "starttls", "plain"),
    smtpUser: string,
    emailFrom: string,
    discordEnabled: boolean,
    discordLocale: enumeration("en", "es"),
    emailSince: date,
    discordSince: date,
    hasSmtpPassword: boolean,
    hasDiscordWebhook: boolean,
    telegramEnabled: boolean,
    telegramLocale: enumeration("en", "es"),
    telegramSince: date,
    hasTelegramToken: {
      ...boolean,
      description: "The platform's bot token is set; platform only.",
    },
    telegramBot: {
      ...nullable(string),
      description: "The platform bot's @username, which every environment posts with.",
    },
    telegramChat: {
      ...nullable(object({ title: string })),
      description: "The linked Telegram group or channel.",
    },
    telegramLinkPending: {
      ...boolean,
      description: "A link code was issued and is neither used nor expired.",
    },
    notices: {
      ...object(
        Object.fromEntries(
          NOTICE_TYPES.map((type) => [type, object({ discord: boolean, telegram: boolean })]),
        ),
      ),
      description: "Which kinds of notice the Discord channel and the Telegram chat get.",
    },
    messages: {
      ...object(Object.fromEntries(NOTICE_TYPES.map((type) => [type, string]))),
      description: "The message each kind of notice posts to Discord and Telegram.",
    },
    defaultMessages: {
      ...object(Object.fromEntries(NOTICE_TYPES.map((type) => [type, string]))),
      description: "Each kind's default message, which an empty message restores.",
    },
    placeholders: {
      ...object(Object.fromEntries(NOTICE_TYPES.map((type) => [type, array(string)]))),
      description: "The {placeholders} each kind's message can use.",
    },
  }),
  NotificationDelivery: object({
    id: uuid,
    eventId: uuid,
    channel: enumeration("email", "discord", "telegram"),
    recipient: {
      type: "string",
      description: "Email address or SHA-256 webhook fingerprint; never a webhook URL.",
    },
    status: enumeration("pending", "sending", "sent", "failed"),
    attempts: integer,
    lastError: nullable(string),
    tenantId: { ...string, description: "The environment whose settings sent it." },
    createdAt: date,
  }),
};

// Explicit response contracts supplement Nest's request DTO discovery. Missing routes fail startup.
const responses: Record<string, Schema> = {
  "GET health/live": object({ status: enumeration("ok"), service: enumeration("pedirr-api") }),
  "GET health/ready": object({
    status: enumeration("ok"),
    database: enumeration("ok"),
    queue: enumeration("ok"),
    worker: enumeration("ok"),
  }),
  "GET auth/csrf": ref("CsrfToken"),
  "GET auth/config": object({
    registrationEnabled: boolean,
    environment: {
      ...nullable(object({ code: string, name: string, active: boolean })),
      description: "The reseller addressed by /<code>/; null at the platform.",
    },
  }),
  "POST auth/register": ref("PublicUser"),
  "POST auth/login": ref("PublicUser"),
  "POST auth/logout": ref("Ok"),
  "GET auth/me": ref("PublicUser"),
  "PATCH me": ref("PublicUser"),
  "POST me/password": ref("Ok"),
  "GET admin/users/{id}": ref("PublicUser"),
  "GET admin/users": page(ref("ListedUser"), 50),
  "POST admin/users": ref("PublicUser"),
  "PATCH admin/users/{id}": ref("PublicUser"),
  "GET admin/policies": ref("AccessPolicy"),
  "GET admin/plans": array(ref("Plan")),
  "GET admin/plans/sports": array(object({ id: string, name: string })),
  "GET admin/plans/{id}": ref("Plan"),
  "POST admin/plans": ref("Plan"),
  "PUT admin/plans/{id}": ref("Plan"),
  "DELETE admin/plans/{id}": ref("Ok"),
  "GET admin/packages": array(ref("PlanPackage")),
  "GET admin/packages/{id}": ref("PlanPackage"),
  "POST admin/packages": ref("PlanPackage"),
  "PUT admin/packages/{id}": ref("PlanPackage"),
  "DELETE admin/packages/{id}": ref("Ok"),
  "GET admin/resellers": array(ref("Reseller")),
  "GET admin/resellers/{id}": ref("Reseller"),
  "POST admin/resellers": ref("Reseller"),
  "PATCH admin/resellers/{id}": ref("Reseller"),
  "POST admin/resellers/{id}/admin-password": ref("Ok"),
  "GET reseller/overview": object({
    code: string,
    name: string,
    maxUsers: nullable(integer),
    package: nullable(
      object({ id: uuid, name: string, plans: array(object({ id: uuid, name: string })) }),
    ),
    clients: integer,
  }),
  "GET reseller/clients": page(ref("ListedUser"), 50),
  "GET reseller/clients/{id}": ref("PublicUser"),
  "POST reseller/clients": ref("PublicUser"),
  "PATCH reseller/clients/{id}": ref("PublicUser"),
  "POST reseller/clients/{id}/password": ref("Ok"),
  "PATCH admin/policies": ref("AccessPolicy"),
  // `similar`: nothing holds the words, so these names resemble them. `limited`: kinds that may
  // have more matches than are returned.
  "GET catalog/search": {
    allOf: [
      ref("MetadataSearch"),
      object({ similar: boolean, limited: array(enumeration("league", "team", "event")) }),
    ],
  },
  "GET catalog/search/more": object({ results: array(ref("MetadataItem")) }),
  "GET catalog/allowed": object({
    all: boolean,
    leagues: array(object({ id: string, shortId: nullable(string) })),
  }),
  "GET catalog/leagues": ref("MetadataPage"),
  "GET catalog/leagues/{id}": ref("MetadataItem"),
  "GET catalog/leagues/{id}/seasons": ref("MetadataPage"),
  "GET catalog/seasons/{id}": ref("MetadataItem"),
  "GET catalog/teams/{id}": ref("MetadataItem"),
  "GET catalog/events": ref("MetadataPage"),
  "GET catalog/events/{id}": ref("MetadataItem"),
  "GET catalog/upcoming": object({
    items: array(ref("MetadataItem")),
    page: integer,
    hasMore: boolean,
    nextPage: nullable(integer),
  }),
  "GET catalog/popular": object({
    basis: enumeration("local-requests"),
    items: array({ allOf: [ref("CatalogEntity"), object({ requestCount: integer })] }),
  }),
  "GET requests": page(ref("RequestListItem"), 30),
  "POST requests": ref("CreateRequestResult"),
  "GET requests/waiting": array(
    object({
      id: uuid,
      kind: enumeration("event", "season"),
      identifier: string,
      title: string,
      parts: array(string),
      error: nullable(string),
      createdAt: date,
    }),
  ),
  "DELETE requests/waiting/{id}": ref("Ok"),
  "GET requests/lookup": ref("Availability"),
  "GET requests/parts": ref("PartOptions"),
  "GET requests/quota": ref("Quota"),
  "POST requests/{id}/issues": ref("Issue"),
  "GET issues": page(ref("Issue"), 30),
  "GET issues/open": object({
    open: integer,
    awaiting: { ...integer, description: "Issues waiting for the caller's answer." },
  }),
  "GET issues/{id}": ref("IssueDetail"),
  "POST issues/{id}/comments": ref("IssueDetail"),
  "PATCH issues/{id}": ref("IssueDetail"),
  "GET requests/{id}": ref("RequestDetail"),
  "POST requests/{id}/review": ref("ContentRequest"),
  "GET admin/settings/sportarr": ref("SportarrSettingsResult"),
  "PUT admin/settings/sportarr": ref("SportarrSettingsResult"),
  "POST admin/settings/sportarr/test": ref("SportarrConnection"),
  "GET admin/settings/notifications": ref("NotificationSettingsResult"),
  "PUT admin/settings/notifications": ref("NotificationSettingsResult"),
  "GET admin/settings/notifications/deliveries": array(ref("NotificationDelivery")),
  "POST admin/settings/notifications/telegram/link": ref("TelegramLink"),
  "DELETE admin/settings/notifications/telegram/link": ref("NotificationSettingsResult"),
  "PUT admin/settings/notifications/telegram/chat": ref("NotificationSettingsResult"),
  "POST admin/settings/notifications/test": object({ sent: boolean }),
};

export function completeOpenApi(document: OpenAPIObject, origin: string): OpenAPIObject {
  document.components ??= {};
  document.components.schemas = { ...document.components.schemas, ...schemas };
  document.components.securitySchemes = {
    Session: {
      type: "apiKey",
      in: "cookie",
      name: new URL(origin).protocol === "https:" ? "__Host-pedirr_session" : "pedirr_session",
      description:
        "Obtain the HttpOnly session cookie from POST /api/v1/auth/login. Browser clients send cookies automatically.",
    },
  };
  document.info.description +=
    "\n\nA reseller's API is the same, served under /<code>/api/v1 with its own session cookie; an unknown code answers TENANT_NOT_FOUND. Write requests require the exact configured Origin and x-csrf-token from GET /api/v1/auth/csrf. Refresh the token after login. Administrators manage settings and approvals. Errors may use a stable code or Nest validation messages; clients must also handle the HTTP status. Dates use ISO 8601; page numbers start at 1. Secrets are write-only.";
  for (const [path, item] of Object.entries(document.paths)) {
    for (const method of ["get", "post", "put", "patch", "delete"] as const) {
      const operation: OperationObject | undefined = item?.[method];
      if (!operation) {
        continue;
      }
      const route = path.replace(/^\/api\/v1\//, "");
      const schema = responses[`${method.toUpperCase()} ${route}`];
      if (!schema) {
        throw new Error(`Missing OpenAPI response contract: ${method} ${path}`);
      }
      const publicRoute =
        route.startsWith("health/") ||
        ["auth/csrf", "auth/config", "auth/login", "auth/register"].includes(route);
      operation.security = publicRoute ? [] : [{ Session: [] }];
      const code = method === "post" ? "201" : "200";
      operation.responses[code] = {
        description: "Successful response",
        content: { "application/json": { schema } },
      };
      operation.responses.default = {
        description:
          "Error. Authentication: 401; CSRF/permissions: 403; invalid input: 400; stale review/identity conflict: 409; rate limit: 429; upstream failure: 502/503. Retry delays, when supplied, are in retryAfterSeconds.",
        content: { "application/json": { schema: ref("ApiError") } },
      };
      if (route.startsWith("admin/") || route.endsWith("/review")) {
        operation.description = `${operation.description ?? ""}\nRequires the ADMIN role.`.trim();
      }
      if (!["get"].includes(method)) {
        operation.parameters ??= [];
        operation.parameters.push(
          {
            name: "x-csrf-token",
            in: "header",
            required: true,
            schema: string,
            description: "Session-bound token from GET /api/v1/auth/csrf.",
          },
          {
            name: "Origin",
            in: "header",
            required: true,
            schema: string,
            description: "Must exactly equal APP_ORIGIN, including the port.",
          },
        );
      }
    }
  }
  return document;
}
