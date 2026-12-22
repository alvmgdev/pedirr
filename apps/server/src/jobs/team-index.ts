import { Prisma } from "@prisma/client";
import { Infrastructure } from "../infrastructure";
import { MetadataProvider } from "../metadata/provider";
import { searchText } from "../metadata/text";

export const TEAM_INDEX_JOB = "team-index";
const TEAM_INDEX_SETTING = "index.teams";
const MAX_AGE_MS = 86400000;
const CHUNK = 2000;

/** Whether Hub's teams were never copied or were copied more than a day ago. */
export async function teamIndexStale(infrastructure: Infrastructure, now = Date.now()) {
  const setting = await infrastructure.db.setting.findUnique({
    where: { key: TEAM_INDEX_SETTING },
  });
  const value = setting?.value as { completedAt?: unknown } | undefined;
  const at = typeof value?.completedAt === "string" ? Date.parse(value.completedAt) : NaN;
  return !Number.isFinite(at) || now - at > MAX_AGE_MS;
}

/** Copies every team (over 20,000), which Hub serves in one call. */
export async function indexTeams(
  infrastructure: Infrastructure,
  metadata: MetadataProvider,
  now = Date.now(),
) {
  if (!(await teamIndexStale(infrastructure, now))) {
    return { skipped: "fresh" as const };
  }
  const db = infrastructure.db;
  const teams = [...new Map((await metadata.allTeams()).map((team) => [team.id, team])).values()];
  // Hub losing most of its teams at once is a fault of that answer, not news.
  if (teams.length < (await db.hubTeam.count()) / 2) {
    throw new Error("Incomplete team list");
  }
  const syncedAt = new Date(now);
  for (let start = 0; start < teams.length; start += CHUNK) {
    const rows = teams.slice(start, start + CHUNK).map((team) => {
      return Prisma.sql`(${team.id}, ${team.shortId}, ${team.name}, ${team.leagueName},
        ${team.sportName}, ${team.country}, ${team.logoUrl},
        ${searchText(team.name, team.shortName, ...team.alternateNames)}, ${syncedAt})`;
    });
    await db.$executeRaw`
      INSERT INTO "HubTeam" ("id", "shortId", "name", "leagueName", "sportName", "country",
        "logoUrl", "searchText", "syncedAt")
      VALUES ${Prisma.join(rows)}
      ON CONFLICT ("id") DO UPDATE SET "shortId" = EXCLUDED."shortId", "name" = EXCLUDED."name",
        "leagueName" = EXCLUDED."leagueName", "sportName" = EXCLUDED."sportName",
        "country" = EXCLUDED."country", "logoUrl" = EXCLUDED."logoUrl",
        "searchText" = EXCLUDED."searchText", "syncedAt" = EXCLUDED."syncedAt"`;
  }
  const removed = await db.hubTeam.deleteMany({ where: { syncedAt: { lt: syncedAt } } });
  const value = { completedAt: syncedAt.toISOString() };
  await db.setting.upsert({
    where: { key: TEAM_INDEX_SETTING },
    create: { key: TEAM_INDEX_SETTING, value },
    update: { value },
  });
  return { teams: teams.length, removed: removed.count };
}
