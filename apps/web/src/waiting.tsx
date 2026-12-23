import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { api, ApiError, client } from "./api";
import { Artwork, ErrorMessage, Status } from "./ui";

/** A request made while Hub did not answer; the server sends it once it does. */
export type WaitingRequest = {
  id: string;
  kind: "event" | "season";
  identifier: string;
  title: string;
  parts: string[];
  /** Why it could not be sent; null while it waits. */
  error: string | null;
  createdAt: string;
};
export const hubIsDown = (error: unknown) =>
  error instanceof ApiError && error.code === "METADATA_BUSY";

export function useWaiting() {
  return useQuery({
    queryKey: ["waiting"],
    queryFn: async () => {
      const rows = await api<WaitingRequest[]>("/requests/waiting");
      return Array.isArray(rows) ? rows : [];
    },
    // Sent by the server within a minute of Hub answering again.
    refetchInterval: (query) => (query.state.data?.some((row) => !row.error) ? 30000 : false),
  });
}
/** Gives up a waiting request, or dismisses the notice of one that could not be sent. */
export function CancelWaiting({ row }: { row: WaitingRequest }) {
  const { t } = useTranslation();
  const cancel = useMutation({
    mutationFn: () => api("/requests/waiting/" + row.id, "DELETE"),
    // It may have been sent meanwhile, so the requests are read again whatever the answer.
    onSettled: () => {
      void client.invalidateQueries({ queryKey: ["waiting"] });
      void client.invalidateQueries({ queryKey: ["requests"] });
    },
  });
  const gone = cancel.error instanceof ApiError && cancel.error.code === "WAITING_NOT_FOUND";
  return (
    <>
      <button
        className="quiet"
        disabled={cancel.isPending}
        aria-label={`${t(row.error ? "dismiss" : "cancelRequest")}: ${row.title}`}
        onClick={() => cancel.mutate()}
      >
        {t(row.error ? "dismiss" : "cancelRequest")}
      </button>
      {!gone && <ErrorMessage error={cancel.error} />}
    </>
  );
}
const reasons: Record<string, string> = {
  PLAN_NOT_ALLOWED: "notInPlan",
  WEEKLY_LIMIT_REACHED: "weeklyLimitReached",
  ALREADY_AVAILABLE: "alreadyAvailable",
  SEASON_REQUESTS_NOT_ALLOWED: "seasonRequestsNotAllowed",
  WAITING_EXPIRED: "waitingExpired",
};
/** On top of the person's requests: what waits to be sent, and what could not be. */
export function WaitingList({ rows }: { rows: WaitingRequest[] }) {
  const { t } = useTranslation();
  if (!rows.length) {
    return null;
  }
  return (
    <section className="waiting-list" aria-label={t("waitingTitle")}>
      <div className="request-list">
        {rows.map((row) => (
          <article className="request-row" key={row.id}>
            <Artwork item={{ id: row.identifier, name: row.title }} kind={row.kind} />
            <div className="request-name">
              <h2>
                <Link to={`/catalog/${row.kind}/${encodeURIComponent(row.identifier)}`}>
                  {row.title}
                </Link>
              </h2>
              {row.parts.length > 0 && <p>{row.parts.join(", ")}</p>}
              <p>{t(row.error ? (reasons[row.error] ?? "waitingRefused") : "waitingShort")}</p>
            </div>
            <div className="waiting-actions">
              <Status value={row.error ? "NOT_SENT" : "WAITING"} />
              <CancelWaiting row={row} />
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
