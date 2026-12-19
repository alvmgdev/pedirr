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
