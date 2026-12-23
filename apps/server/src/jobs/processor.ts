import { Job, Queue } from "bullmq";
import { Infrastructure } from "../infrastructure";
import { Notifications } from "../notifications/service";
import { dispatch } from "./dispatch";
import { Fulfillment } from "./fulfillment";
import { indexLeagues, LEAGUE_INDEX_JOB } from "./league-index";
import { indexSchedule, SCHEDULE_INDEX_JOB } from "./schedule-index";
import { indexTeams, TEAM_INDEX_JOB } from "./team-index";
import { pollTelegram, TELEGRAM_POLL_JOB } from "./telegram-poll";
import { WAITING_JOB, WaitingRequests } from "../requests/waiting";
import { NotificationSettings } from "../settings/notifications";
import { MetadataProvider } from "../metadata/provider";

export function createProcessor(
  infrastructure: Infrastructure,
  queue: Queue,
  fulfillment: Fulfillment,
  notifications: Notifications,
  metadata: MetadataProvider,
  settings?: NotificationSettings,
  waiting?: WaitingRequests,
) {
  return async (job: Job) => {
    if (job.name === "dispatch") {
      return dispatch(infrastructure, queue);
    }
    if (job.name === "notify" && typeof job.data.eventId === "string") {
      await notifications.run(job.data.eventId);
      await infrastructure.db.outboxEvent.updateMany({
        where: { id: job.data.eventId, processedAt: null },
        data: { processedAt: new Date() },
      });
      return;
    }
    if (job.name === LEAGUE_INDEX_JOB) {
      return indexLeagues(infrastructure, metadata, queue, job.data);
    }
    if (job.name === TEAM_INDEX_JOB) {
      return indexTeams(infrastructure, metadata);
    }
    if (job.name === WAITING_JOB && waiting) {
      return waiting.retry();
    }
    if (job.name === TELEGRAM_POLL_JOB && settings) {
      return pollTelegram(infrastructure, settings);
    }
    if (job.name === SCHEDULE_INDEX_JOB) {
      return indexSchedule(infrastructure, metadata, queue, job.data);
    }
    if (job.name === "sync" && typeof job.data.requestId === "string") {
      return fulfillment.run(job.data.requestId);
    }
    throw new Error("Unsupported work item");
  };
}
