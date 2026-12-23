import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  api,
  client,
  mayRequestSeasons,
  type PartOptions,
  type RequestRecord,
  type User,
} from "./api";
import {
  Artwork,
  Breadcrumbs,
  ErrorMessage,
  Loading,
  PageHeader,
  Pager,
  PartsDialog,
  Status,
  timezoneOf,
  SearchBox,
  SortSelect,
  useListParams,
} from "./ui";
import { ReportIssue, RequestIssueList } from "./issues";
import { useResellers } from "./resellers";
import { useWaiting, WaitingList } from "./waiting";
type Subscriber = NonNullable<RequestRecord["subscribers"]>[number];
/**
 * Followers grouped by environment, in order of who asked first. With a single environment
 * (always, for a reseller's administrator) there is one group without a heading (null).
 */
function byEnvironment(subscribers: Subscriber[]): [string | null, Subscriber[]][] {
  const groups = new Map<string, Subscriber[]>();
  for (const subscriber of subscribers) {
    const name = subscriber.environment?.name ?? "";
    groups.set(name, [...(groups.get(name) ?? []), subscriber]);
  }
  return groups.size > 1 ? [...groups] : [[null, subscribers]];
}
/** Who asked first and when: "Requested by ana@… (Fight Club TV) · Nov 12 · +2 more". */
function RequestedBy({ request, user }: { request: RequestRecord; user: User }) {
  const { t, i18n } = useTranslation();
  const by = request.requestedBy;
  if (!by) {
    return null;
  }
  const date = new Intl.DateTimeFormat(i18n.language, {
    dateStyle: "medium",
    timeZone: timezoneOf(user),
  }).format(new Date(by.at));
  if (!by.email) {
    return <p className="requested-by">{t("requestedOn", { date })}</p>;
  }
  return (
    <p className="requested-by">
      {by.environment
        ? t("requestedByIn", { email: by.email, environment: by.environment.name, date })
        : t("requestedByLine", { email: by.email, date })}
      {by.others > 0 && <span className="others"> {t("andOthers", { count: by.others })}</span>}
    </p>
  );
}
export function Requests({ user }: { user: User }) {
  const { t } = useTranslation();
  const list = useListParams();
  const page = list.page;
  const status = list.get("status");
  const mine = list.get("mine") === "true";
  // Platform administrators may narrow the list to one environment.
  const platformAdmin = user.role === "ADMIN";
  const environment = platformAdmin ? list.get("environment") : "";
  const resellers = useResellers(platformAdmin);
  const query = new URLSearchParams(list.query(["status", "q", "order"]));
  query.set("mine", String(mine));
  if (environment) {
    query.set("environment", environment);
  }
  const result = useQuery({
    queryKey: ["requests", query.toString()],
    queryFn: () => api<{ items: RequestRecord[]; total: number }>("/requests?" + query),
    refetchInterval: 30000,
    placeholderData: (previous) => previous,
  });
  const change = list.set;
  // The person's own, on top of the unfiltered list; nobody else sees them.
  const waiting = useWaiting();
  const narrowed = ["q", "status", "environment"].some((key) => list.get(key));
  const waitingRows = page === 1 && !narrowed ? (waiting.data ?? []) : [];
  // What stops waiting has usually just become a request.
  const waitingCount = waiting.data?.length;
  useEffect(() => {
    if (waitingCount !== undefined) {
      void client.invalidateQueries({ queryKey: ["requests"] });
    }
  }, [waitingCount]);
  return (
    <>
      <PageHeader title={t("requests")}>
        <p>{t("requestHelp")}</p>
      </PageHeader>
      <div className="list-toolbar">
        <nav className="filter-tabs" aria-label={t("status")}>
          {["", "PENDING", "APPROVED", "DOWNLOADING", "AVAILABLE", "REJECTED"].map((value) => (
            <button
              key={value}
              aria-pressed={status === value}
              onClick={() => change({ status: value })}
            >
              {t(value || "all")}
            </button>
          ))}
        </nav>
        <div className="filters">
          <SearchBox
            value={list.get("q")}
            label={t("searchTitle")}
            onSearch={(text) => change({ q: text })}
          />
          <SortSelect
            list={list}
            sorts={[
              ["", "", "sortNewest"],
              ["", "asc", "sortOldest"],
            ]}
          />
          {platformAdmin && (
            <label className="inline-filter">
              {t("environment")}
              <select
                value={environment}
                onChange={(event) => change({ environment: event.currentTarget.value })}
              >
                <option value="">{t("allEnvironments")}</option>
                <option value="platform">{t("platform")}</option>
                {resellers.data?.map((reseller) => (
                  <option key={reseller.id} value={reseller.id}>
                    {reseller.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={mine}
              onChange={(event) => change({ mine: event.target.checked ? "true" : "" })}
            />
            {t("mine")}
          </label>
        </div>
      </div>
      <WaitingList rows={waitingRows} />
      {result.isPending ? (
        <Loading />
      ) : result.error ? (
        <ErrorMessage error={result.error} />
      ) : (
        <div className="request-list">
          {result.data?.items.map((request) => (
            <Link className="request-row" key={request.id} to={"/requests/" + request.id}>
              <Artwork
                item={
                  request.scope.event ??
                  request.scope.league ?? { id: request.id, name: request.entity.title }
                }
                kind={request.scope.kind === "event" ? "event" : "league"}
              />
              <div className="request-name">
                <h2>{request.entity.title}</h2>
                <p>{request.scope.season?.name ?? t("event")}</p>
                {request.subscription?.parts.length ? (
                  <p>{request.subscription.parts.join(", ")}</p>
                ) : null}
                <RequestedBy request={request} user={user} />
              </div>
              <Status value={request.subscription?.status ?? request.status} />
            </Link>
          ))}
          {!result.data?.items.length && !waitingRows.length && (
            <p className="empty">
              {t(
                ["q", "status", "mine", "environment"].some((key) => list.get(key))
                  ? "noMatches"
                  : "requestEmpty",
              )}
            </p>
          )}
        </div>
      )}
      <Pager
        page={page}
        more={page * 30 < (result.data?.total ?? 0)}
        onChange={(page) => change({ page: String(page) })}
      />
    </>
  );
}
export function RequestDetail({ user }: { user: User }) {
  const { id = "" } = useParams();
  const { t, i18n } = useTranslation();
  const [reject, setReject] = useState(false);
  const result = useQuery({
    queryKey: ["requests", id],
    queryFn: () => api<RequestRecord>("/requests/" + id),
    refetchInterval: 15000,
  });
  const review = useMutation({
    mutationFn: (body: unknown) => api("/requests/" + id + "/review", "POST", body),
    onSuccess: () => {
      setReject(false);
      void client.invalidateQueries({ queryKey: ["requests"] });
    },
  });
  if (result.isPending) {
    return <Loading />;
  }
  if (result.error) {
    return <ErrorMessage error={result.error} />;
  }
  const request = result.data!;
  const pendingParts = request.parts.filter((part) => part.status === "PENDING");
  const reviewable = request.status === "PENDING" || pendingParts.length > 0;
  const mine = (name: string) =>
    request.subscription !== null &&
    (request.subscription.parts.length === 0 || request.subscription.parts.includes(name));
  const format = (date: string) =>
    new Intl.DateTimeFormat(i18n.language, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: timezoneOf(user),
    }).format(new Date(date));
  return (
    <>
      <Breadcrumbs
        trail={[{ label: t("requests"), to: "/requests" }]}
        current={request.entity.title}
      />
      <header className="detail-heading">
        <div
          className={`detail-artwork${request.scope.kind === "event" ? " detail-artwork-wide" : ""}`}
        >
          <Artwork
            item={
              request.scope.event ??
              request.scope.league ?? { id: request.id, name: request.entity.title }
            }
            kind={request.scope.kind === "event" ? "event" : "league"}
          />
        </div>
        <div className="detail-copy">
          <Status value={request.subscription?.status ?? request.status} />
          <h1>{request.entity.title}</h1>
          <p>{request.scope.season?.name ?? t("event")}</p>
          {user.role === "USER" ? (
            request.subscription?.createdAt && (
              <p className="muted">
                {t("youRequestedOn", { date: format(request.subscription.createdAt) })}
              </p>
            )
          ) : (
            <p className="muted">{t("subscribers", { count: request._count.subscribers })}</p>
          )}
        </div>
        <div className="request-box">
          {!request.subscription && <FollowRequest request={request} user={user} />}
          {(request.subscription || user.role === "ADMIN") && <ReportIssue request={request} />}
          {user.role === "ADMIN" && reviewable && (
            <>
              {pendingParts.length > 0 && (
                <p>
                  {t("pendingParts", { parts: pendingParts.map((part) => part.name).join(", ") })}
                </p>
              )}
              <button
                disabled={review.isPending}
                onClick={() => review.mutate({ decision: "approve", version: request.version })}
              >
                {t("approve")}
              </button>
              <button className="quiet" onClick={() => setReject(!reject)}>
                {t("reject")}
              </button>
              {reject && (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    review.mutate({
                      decision: "reject",
                      version: request.version,
                      reason: String(new FormData(event.currentTarget).get("reason")),
                    });
                  }}
                >
                  <label>
                    {t("reason")}
                    <textarea name="reason" required maxLength={1000} />
                  </label>
                  <button disabled={review.isPending}>{t("reject")}</button>
                </form>
              )}
              <ErrorMessage error={review.error} />
            </>
          )}
        </div>
      </header>
      {request.rejectionReason && <p className="notice">{request.rejectionReason}</p>}
      {request.integrationState === "error" &&
        (request.lastError === "EVENT_NOT_IMPORTED" ? (
          // Not a failure: Sportarr is still importing the event from the Hub.
          <p role="status" className="notice">
            {t("awaitingImport")}
          </p>
        ) : (
          <p role="status" className="notice danger">
            {t("integrationError")}
          </p>
        ))}
      {/* Parts, progress and history side by side on wide screens. */}
      <div className="request-board">
        {(request.parts.length > 0 || Boolean(request.subscribers?.length)) && (
          <div className="request-column">
            {request.parts.length > 0 && (
              <section className="request-parts">
                <h2>{t("parts")}</h2>
                <ul>
                  {request.parts.map((part) => {
                    const events = request.events ?? [];
                    const covering = events.filter((event) => event.parts.includes(part.name));
                    const available = covering.filter((event) =>
                      event.availableParts.includes(part.name),
                    ).length;
                    const downloading = covering.some((event) =>
                      event.downloadingParts.includes(part.name),
                    );
                    const state =
                      part.status !== "APPROVED"
                        ? part.status
                        : covering.length > 0 && available === covering.length
                          ? "AVAILABLE"
                          : downloading
                            ? "DOWNLOADING"
                            : "APPROVED";
                    return (
                      <li key={part.name}>
                        <span className="part-name">{part.name}</span>
                        {mine(part.name) && <span className="part-mine">{t("yourPart")}</span>}
                        <Status value={state} />
                        {request.scope.kind === "season" && covering.length > 0 && (
                          <span className="muted">
                            {t("partEvents", { available, count: covering.length })}
                          </span>
                        )}
                        {part.rejectionReason && <p>{part.rejectionReason}</p>}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {request.subscribers && request.subscribers.length > 0 && (
              <section className="request-subscribers">
                <h2>{t("requestedBy")}</h2>
                {byEnvironment(request.subscribers).map(([environment, followers]) => (
                  <div className="subscriber-group" key={environment ?? ""}>
                    {environment !== null && (
                      <h3>
                        {environment}{" "}
                        <span className="muted">
                          {t("subscribers", { count: followers.length })}
                        </span>
                      </h3>
                    )}
                    <ul>
                      {followers.map((subscriber) => (
                        <li key={`${environment ?? ""}:${subscriber.email}`}>
                          <span className="part-name">{subscriber.email}</span>
                          <span className="muted">
                            {subscriber.parts.length
                              ? subscriber.parts.join(", ")
                              : t("wholeRequest")}
                          </span>
                          <Status value={subscriber.status} />
                          <time className="muted" dateTime={subscriber.createdAt}>
                            {format(subscriber.createdAt)}
                          </time>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </section>
            )}
          </div>
        )}
        <section className="request-progress">
          <h2>{t("progress")}</h2>
          {request.events?.length ? (
            <div className="fixtures">
              {request.events.map((event) => (
                <div className="progress-row" key={event.id}>
                  <h3>{event.metadata.name}</h3>
                  <p>
                    {event.parts.length > 0 && request.parts.length > 0
                      ? event.availableParts.length
                        ? t("partsOnDisk", { parts: event.availableParts.join(", ") })
                        : t("waiting")
                      : t(event.available ? "available" : "waiting")}
                  </p>
                  <progress max={100} value={event.progress} aria-label={event.metadata.name} />
                </div>
              ))}
            </div>
          ) : (
            <p className="empty">{t(request.status === "PENDING" ? "PENDING" : "waiting")}</p>
          )}
        </section>
        <section className="request-history">
          <h2>{t("history")}</h2>
          <ol className="history">
            {request.history?.map((entry) => (
              <li key={entry.id}>
                <strong>{t(entry.details.status ?? entry.action)}</strong>
                <time dateTime={entry.createdAt}>{format(entry.createdAt)}</time>
                {entry.details.reason && <p>{entry.details.reason}</p>}
              </li>
            ))}
          </ol>
        </section>
      </div>
      {(request.subscription || user.role === "ADMIN") && (
        <RequestIssueList request={request} user={user} />
      )}
    </>
  );
}

/**
 * Lets someone who does not follow a request join it from its page: a whole-event request is
 * followed directly; a request with parts asks which parts to follow.
 */
function FollowRequest({ request, user }: { request: RequestRecord; user: User }) {
  const { t } = useTranslation();
  const [choosing, setChoosing] = useState(false);
  const kind = request.scope.kind;
  const identifier = kind === "event" ? request.scope.event?.id : request.scope.season?.id;
  const byParts = request.parts.length > 0;
  const options = useQuery({
    queryKey: ["parts", kind, identifier],
    queryFn: () =>
      api<PartOptions>(
        `/requests/parts?kind=${kind}&identifier=${encodeURIComponent(identifier!)}`,
      ),
    enabled: byParts && Boolean(identifier),
    staleTime: 15000,
  });
  const follow = useMutation({
    mutationFn: (parts?: string[]) =>
      api("/requests", "POST", { kind, identifier, ...(parts ? { parts } : {}) }),
    onSettled: () => void client.invalidateQueries({ queryKey: ["quota"] }),
    onSuccess: () => {
      setChoosing(false);
      void client.invalidateQueries({ queryKey: ["requests"] });
      void client.invalidateQueries({ queryKey: ["parts", kind, identifier] });
    },
  });
  // Seasons need the season grant; the server enforces it too.
  if (!identifier || (kind === "season" && !mayRequestSeasons(user))) {
    return null;
  }
  const supported = options.data?.supported === true;
  return (
    <>
      <button
        className="quiet"
        disabled={follow.isPending || (byParts && !supported)}
        onClick={() => (byParts ? setChoosing(true) : follow.mutate(undefined))}
      >
        {t(byParts ? "requestPartsAction" : "followRequest")}
      </button>
      {!choosing && <ErrorMessage error={follow.error ?? options.error} />}
      {choosing && supported && (
        <PartsDialog
          parts={options.data!.parts}
          busy={follow.isPending}
          error={follow.error}
          onConfirm={(parts) => follow.mutate(parts)}
          onClose={() => {
            setChoosing(false);
            follow.reset();
          }}
        />
      )}
    </>
  );
}
