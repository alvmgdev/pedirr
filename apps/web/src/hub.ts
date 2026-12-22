import { api, ApiError, type Item, type Page } from "./api";

/**
 * What the browser asks Sportarr Hub itself, so that people do not share the server's limited
 * calls: events outside Pedirr's own copy, and pages the server is slow to answer. Everything
 * found this way is only shown once Pedirr has said which leagues the viewer's plan includes;
 * requests always go through the server, which checks them on its own.
 */
const HUB = "https://sportarr.net";
const HUB_TIMEOUT_MS = 8000;
/** How long the server is waited for before the browser asks Hub too. */
const SERVER_HEAD_START_MS = 1500;

export type SearchResults = {
  results: Item[];
  /** Kinds with more matches than are returned. */
  limited?: string[];
  /** Nothing held the words, so these are names that resemble them. */
  similar?: boolean;
};
type Allowed = { all: boolean; leagues: { id: string; shortId: string | null }[] };
type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null;
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
const invalid = () => new ApiError(502, "METADATA_INVALID");
const isBusy = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.code === "METADATA_BUSY";

async function askHub(path: string, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, HUB_TIMEOUT_MS);
  signal?.addEventListener("abort", abort);
  try {
    // Hub learns the visitor's address, as with its pictures, but not who they are or from where.
    const response = await fetch(HUB + path, {
      signal: controller.signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (!response.ok) {
      throw new Error(`Hub answered ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** Finds the plan's leagues among the given ones, by Hub ID or short ID. */
async function allowedLeagues(ids: (string | undefined)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  const allowed = await api<Allowed>(
    `/catalog/allowed?leagues=${wanted.map(encodeURIComponent).join(",")}`,
  );
  return {
    all: allowed.all,
    find: (id?: string) =>
      allowed.leagues.find((league) => id && (league.id === id || league.shortId === id)),
  };
}

/** Events matching a search in the whole of Hub: up to 25, the nearest dates first. */
async function hubEvents(query: string, signal?: AbortSignal): Promise<Item[]> {
  const answer = await askHub(`/api/v2/json/search/event/${encodeURIComponent(query)}`, signal);
  const rows = isRow(answer) && isRow(answer.data) ? (answer.data.search ?? []) : null;
  if (!Array.isArray(rows)) {
    throw invalid();
  }
  const events = rows.filter(
    (row): row is Row => isRow(row) && Boolean(text(row.hubId) && text(row.strEvent)),
  );
  if (!events.length) {
    return [];
  }
  const allowed = await allowedLeagues(events.map((row) => text(row.idLeague)));
  return events
    .filter((row) => allowed.all || allowed.find(text(row.idLeague)))
    .map((row) => ({
      id: row.hubId as string,
      name: row.strEvent as string,
      entityType: "event",
      leagueId: allowed.find(text(row.idLeague))?.id,
      leagueName: text(row.strLeague),
      sportName: text(row.strSport),
      scheduledStart: text(row.strTimestamp),
      status: text(row.strStatus),
      posterUrl: text(row.strPoster),
      thumbUrl: text(row.strThumb),
    }));
}

/** What Hub adds to a search: asked by the browser or, when it cannot reach Hub, by the server. */
export async function searchMore(query: string, signal?: AbortSignal): Promise<Item[]> {
  try {
    return await hubEvents(query, signal);
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    const more = await api<SearchResults>(`/catalog/search/more?q=${encodeURIComponent(query)}`);
    return more.results;
  }
}

/** A catalog page read from Hub, for the paths of Pedirr's API that mirror one of Hub's. */
async function hubRead<T>(path: string): Promise<T> {
  const url = new URL(path, "http://catalog.invalid");
  const [, , kind, id, list] = url.pathname.split("/");
  if (url.searchParams.has("page")) {
    url.searchParams.set("page_size", "50");
  }
  const answer = await askHub(
    `/api/public/v1/${[kind, id, list].filter(Boolean).join("/")}${url.search}`,
  );
  const items = isRow(answer) && Array.isArray(answer.items) ? answer.items : [answer];
  if (!items.every((item) => isRow(item) && text(item.id) && text(item.name))) {
    throw invalid();
  }
  if (kind === "teams") {
    return answer as T;
  }
  // The league each thing belongs to: itself, the one whose seasons are listed, or its own.
  const leagueOf = (item: Item) => (kind === "leagues" ? decodeURIComponent(id) : item.leagueId);
  const allowed = await allowedLeagues((items as Item[]).map(leagueOf));
  const visible = (items as Item[]).filter((item) => allowed.all || allowed.find(leagueOf(item)));
  // A team's events mix leagues; anything else is inside the plan or not.
  if (!visible.length && items.length && !url.searchParams.has("team")) {
    throw new ApiError(403, "PLAN_NOT_ALLOWED");
  }
  return (
    isRow(answer) && Array.isArray(answer.items)
      ? { ...(answer as unknown as Page), items: visible }
      : answer
  ) as T;
}

/**
 * Reads a catalog page from the server and, when it is slow or Hub does not answer it, from Hub
 * as well: whichever comes first. A refusal from Pedirr, such as the plan's, is final.
 */
export function readCatalog<T>(path: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let asked = false;
    let hubFailed = false;
    let serverError: ApiError | undefined;
    const ask = () => {
      if (asked) {
        return;
      }
      asked = true;
      hubRead<T>(path).then(resolve, (error: unknown) => {
        hubFailed = true;
        if (error instanceof ApiError && error.code === "PLAN_NOT_ALLOWED") {
          reject(error);
        } else if (serverError) {
          reject(serverError);
        }
      });
    };
    const timer = setTimeout(ask, SERVER_HEAD_START_MS);
    api<T>(path).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        if (!isBusy(error) || hubFailed) {
          reject(error);
          return;
        }
        serverError = error;
        ask();
      },
    );
  });
}
