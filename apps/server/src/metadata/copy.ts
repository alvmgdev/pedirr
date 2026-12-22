import { HttpException } from "@nestjs/common";
import { Infrastructure } from "../infrastructure";
import { MetadataItem, MetadataProvider } from "./provider";

type Db = Infrastructure["db"];
/** Copied rows older than this are only used when Hub does not answer. */
const FRESH_MS = 2 * 86400000;
/** How long Hub is waited for when the copy has something to show instead. */
const HUB_WAIT_MS = 1000;

/** Hub's answer, or the copy when Hub is busy, fails or takes too long. */
async function hubOrCopy(hub: Promise<MetadataItem>, copy: MetadataItem | null) {
  if (!copy) {
    return hub;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      hub,
      new Promise<MetadataItem>((resolve) => {
        timer = setTimeout(() => resolve(copy), HUB_WAIT_MS);
      }),
    ]);
  } catch (error) {
    // Anything but "busy" (such as "not found") is Hub's answer.
    const body = error instanceof HttpException ? error.getResponse() : undefined;
    if ((body as { code?: string } | undefined)?.code === "METADATA_BUSY") {
      return copy;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    hub.catch(() => {});
  }
}
const isFresh = (row: { syncedAt: Date }) => Date.now() - row.syncedAt.getTime() <= FRESH_MS;

/** An event from the local copy, which holds it as Hub lists it, or from Hub. */
export async function catalogEvent(db: Db, metadata: MetadataProvider, id: string) {
  const row = await db.hubEvent.findUnique({ where: { id } });
  const copy = row ? (row.item as MetadataItem) : null;
  return row && isFresh(row) ? copy! : hubOrCopy(metadata.event(id), copy);
}
/** A team from the local copy or from Hub. */
export async function catalogTeam(db: Db, metadata: MetadataProvider, id: string) {
  const row = await db.hubTeam.findUnique({ where: { id } });
  const copy = row ? teamItem(row) : null;
  return row && isFresh(row) ? copy! : hubOrCopy(metadata.team(id), copy);
}
/** A league from Hub, whose record says more (a description), or from the local index. */
export async function catalogLeague(db: Db, metadata: MetadataProvider, id: string) {
  const row = await db.hubLeague.findFirst({ where: { OR: [{ id }, { shortId: id }] } });
  return hubOrCopy(metadata.league(id), row ? leagueItem(row) : null);
}

export function leagueItem(row: {
  id: string;
  shortId: string | null;
  name: string;
  sportId: string | null;
  sportName: string | null;
  country: string | null;
  logoUrl: string | null;
}): MetadataItem {
  return {
    id: row.id,
    name: row.name,
    shortId: row.shortId,
    sportId: row.sportId,
    sportName: row.sportName,
    country: row.country,
    logoUrl: row.logoUrl,
    imageUrl: row.logoUrl,
  };
}
export function teamItem(row: {
  id: string;
  shortId: string | null;
  name: string;
  leagueName: string | null;
  sportName: string | null;
  country: string | null;
  logoUrl: string | null;
}): MetadataItem {
  return {
    id: row.id,
    name: row.name,
    shortId: row.shortId,
    // Hub files teams without a league under "_No League <sport>".
    leagueName: row.leagueName?.startsWith("_") ? null : row.leagueName,
    sportName: row.sportName,
    country: row.country,
    logoUrl: row.logoUrl,
    imageUrl: row.logoUrl,
  };
}
