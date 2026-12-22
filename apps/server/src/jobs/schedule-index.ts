import { copyWindow } from "../config";
import { searchText } from "../metadata/text";
import { Queue } from "bullmq";
import { Prisma } from "@prisma/client";
import { Infrastructure } from "../infrastructure";
import { MetadataProvider } from "../metadata/provider";
import { DAY, daySlices, isoDay, SCHEDULE_SETTING, scheduleCopy } from "../metadata/schedule";
import { INDEX_CHECK_EVERY_MS, PagedJob, pagedSync, text } from "./paged-sync";

export const SCHEDULE_INDEX_JOB = "schedule-index";
/**
 * The whole window once a day, and today and tomorrow every hour, since that is where start
 * times and cancellations change most. Only a whole run removes events and makes the copy usable.
 * The whole window is checked every hour and copied when its last complete copy is a day old, so
 * a copy that failed is retried within the hour.
 */
export const SCHEDULE_WINDOWS = {
  full: { ...copyWindow(), everyMs: INDEX_CHECK_EVERY_MS, maxAgeMs: DAY, whole: true },
  near: { pastDays: 0, futureDays: 1, everyMs: 3600000, maxAgeMs: 0, whole: false },
} as const;
type ScheduleJob = PagedJob & { window: keyof typeof SCHEDULE_WINDOWS };

const date = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? new Date(value) : null;

/** Whether the whole window should be copied now: never done, or not in the last day. */
export async function scheduleIndexStale(infrastructure: Infrastructure, now = Date.now()) {
  const copy = await scheduleCopy(infrastructure);
  const { pastDays, futureDays, maxAgeMs } = SCHEDULE_WINDOWS.full;
  return (
    !copy ||
    now - copy.completedAt > maxAgeMs ||
    // The window was changed, or copied by a version that did not record it.
    copy.pastDays !== pastDays ||
    copy.futureDays !== futureDays
  );
}

/**
 * Copies Hub's events of a window, a page of 100 per job. The whole window also removes the
 * events Hub no longer lists there and those that have left it.
 */
export function indexSchedule(
  infrastructure: Infrastructure,
  metadata: MetadataProvider,
  queue: Queue,
  job: ScheduleJob,
  now = Date.now(),
) {
  const db = infrastructure.db;
  const name = job.window === "near" ? "near" : "full";
  const window = SCHEDULE_WINDOWS[name];
  // Hub cannot answer the whole window at once: it is read in ranges of at most a week.
  const ranges = (startedAt: number) =>
    daySlices(
      isoDay(startedAt - window.pastDays * DAY),
      isoDay(startedAt + window.futureDays * DAY),
    );
  return pagedSync(
    infrastructure,
    queue,
    {
      name: SCHEDULE_INDEX_JOB,
      key: `schedule-${name}`,
      fetch: (page, startedAt, slice) =>
        metadata.events({ ...ranges(startedAt)[slice], page, pageSize: 100, order: "asc" }),
      slices: (startedAt) => ranges(startedAt).length,
      row: (event, syncedAt) => {
        const data = {
          name: event.name,
          leagueId: text(event.leagueId),
          homeTeamId: text(event.homeTeamId),
          homeTeamName: text(event.homeTeamName),
          homeTeamBadgeUrl: text(event.homeTeamBadgeUrl),
          awayTeamId: text(event.awayTeamId),
          awayTeamName: text(event.awayTeamName),
          awayTeamBadgeUrl: text(event.awayTeamBadgeUrl),
          scheduledStart: date(event.scheduledStart),
          status: text(event.status),
          isActive: event.isActive !== false,
          item: event as Prisma.InputJsonValue,
          searchText: searchText(
            event.name,
            event.homeTeamName,
            event.awayTeamName,
            event.leagueName,
          ),
          syncedAt,
        };
        return db.hubEvent.upsert({
          where: { id: event.id },
          create: { id: event.id, ...data },
          update: data,
        });
      },
      finish: async (startedAt, at) => {
        if (!window.whole) {
          return {};
        }
        const removed = await db.hubEvent.deleteMany({ where: { syncedAt: { lt: startedAt } } });
        const value = {
          completedAt: new Date(at).toISOString(),
          pastDays: window.pastDays,
          futureDays: window.futureDays,
        };
        await db.setting.upsert({
          where: { key: SCHEDULE_SETTING },
          create: { key: SCHEDULE_SETTING, value },
          update: { value },
        });
        return { removed: removed.count };
      },
      // Today and tomorrow are copied on every run; the whole window only when a day old.
      ...(window.whole ? { due: () => scheduleIndexStale(infrastructure, now) } : {}),
    },
    job,
    now,
  );
}
