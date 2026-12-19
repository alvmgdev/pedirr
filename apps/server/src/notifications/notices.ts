/** The kinds of notice the platform's Discord channel and Telegram chat can be sent. */
export const NOTICE_TYPES = [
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
] as const;
export type NoticeType = (typeof NOTICE_TYPES)[number];
export type NoticeChannels = { discord: boolean; telegram: boolean };
export type Notices = Record<NoticeType, NoticeChannels>;

/** What the channels heard before notices could be chosen: requests and new issues. */
export const DEFAULT_NOTICES: Notices = Object.fromEntries(
  NOTICE_TYPES.map((type) => {
    const on = type.startsWith("request.") || type === "issue.created";
    return [type, { discord: on, telegram: on }];
  }),
) as Notices;

/** Saved choices over the defaults, so a kind added later starts as its default. */
export function withDefaults(saved: Partial<Notices> | undefined): Notices {
  return Object.fromEntries(
    NOTICE_TYPES.map((type) => [type, { ...DEFAULT_NOTICES[type], ...saved?.[type] }]),
  ) as Notices;
}

const REQUEST_STATUSES: Record<string, NoticeType> = {
  APPROVED: "request.approved",
  REJECTED: "request.rejected",
  DOWNLOADING: "request.downloading",
  AVAILABLE: "request.available",
};
const ISSUE_STATUSES: Record<string, NoticeType> = {
  COMMENT: "issue.comment",
  IN_PROGRESS: "issue.in_progress",
  RESOLVED: "issue.resolved",
  CLOSED: "issue.closed",
  REOPENED: "issue.reopened",
};

/** The kind of notice an outbox event is; undefined when no channel is ever told about it. */
export function noticeType(eventType: string, status: string | undefined): NoticeType | undefined {
  switch (eventType) {
    case "request.created":
      return "request.created";
    case "request.status":
      return REQUEST_STATUSES[status ?? ""];
    case "issue.created":
      return "issue.created";
    case "issue.updated":
      return ISSUE_STATUSES[status ?? "COMMENT"];
    default:
      return undefined;
  }
}

/** Placeholders a message can use; an issue's also has its category and comment. */
export const REQUEST_PLACEHOLDERS = ["title", "status", "user", "environment", "link"] as const;
export const ISSUE_PLACEHOLDERS = [...REQUEST_PLACEHOLDERS, "category", "comment"] as const;
export type Placeholder = (typeof ISSUE_PLACEHOLDERS)[number];
export const placeholdersFor = (kind: NoticeType): readonly Placeholder[] =>
  kind.startsWith("issue.") ? ISSUE_PLACEHOLDERS : REQUEST_PLACEHOLDERS;
export const MESSAGE_MAX_LENGTH = 1000;

/** The message each kind posts until the administrator writes another. */
export const DEFAULT_MESSAGES: Record<NoticeType, string> = {
  "request.created": "New request: {title}\nRequested by {user} ({environment})\n{link}",
  "request.approved": "Request approved: {title}\n{link}",
  "request.rejected": "Request rejected: {title}\n{link}",
  "request.downloading": "Downloading: {title}\n{link}",
  "request.available": "Now available: {title}\n{link}",
  "issue.created":
    "New issue on {title}: {category}\nReported by {user} ({environment})\n{comment}\n{link}",
  "issue.comment": "New comment on the issue with {title}:\n{comment}\n{link}",
  "issue.in_progress": "Issue in progress: {title}\n{comment}\n{link}",
  "issue.resolved": "Issue resolved: {title}\n{comment}\n{link}",
  "issue.closed": "Issue closed: {title}\n{comment}\n{link}",
  "issue.reopened": "Issue reopened: {title}\n{comment}\n{link}",
};

/** Saved messages over the defaults. */
export function messagesWithDefaults(
  saved: Partial<Record<NoticeType, string>> | undefined,
): Record<NoticeType, string> {
  return Object.fromEntries(
    NOTICE_TYPES.map((type) => [type, saved?.[type] ?? DEFAULT_MESSAGES[type]]),
  ) as Record<NoticeType, string>;
}

/**
 * Fills a message's placeholders. Unknown ones stay as written; known ones without a value are
 * left empty, and so are lines that only held them. The result is plain text for every channel.
 */
export function renderMessage(template: string, values: Partial<Record<Placeholder, string>>) {
  const known = new Set<string>(ISSUE_PLACEHOLDERS);
  return template
    .split("\n")
    .map((line) => {
      let used = false;
      let filled = false;
      const text = line.replace(/\{(\w+)\}/g, (match, name: string) => {
        if (!known.has(name)) {
          return match;
        }
        used = true;
        const value = values[name as Placeholder] ?? "";
        filled ||= value !== "";
        return value;
      });
      return used && !filled && !text.trim() ? null : text;
    })
    .filter((line): line is string => line !== null)
    .join("\n")
    .trim();
}

/** Issue categories as messages name them. */
export const CATEGORY_LABELS: Record<string, Record<string, string>> = {
  en: {
    WRONG_CONTENT: "Wrong content",
    MISSING_CONTENT: "Missing content or part",
    QUALITY: "Video or audio quality",
    LANGUAGE: "Language, audio track or subtitles",
    PLAYBACK: "Does not play or the file is damaged",
    OTHER: "Other problem",
  },
  es: {
    WRONG_CONTENT: "Contenido equivocado",
    MISSING_CONTENT: "Falta contenido o una parte",
    QUALITY: "Calidad de vídeo o audio",
    LANGUAGE: "Idioma, pista de audio o subtítulos",
    PLAYBACK: "No se reproduce o el fichero está dañado",
    OTHER: "Otro problema",
  },
};
