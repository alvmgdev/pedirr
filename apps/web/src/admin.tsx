import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  api,
  client,
  isExpired,
  type User,
  PASSWORD_MIN_LENGTH,
  type ListedUser,
  resellerAddress,
} from "./api";
import {
  ErrorMessage,
  Loading,
  PageHeader,
  Pager,
  WeeklyLimitInfo,
  WeeklyUsage,
  RecordTable,
  ExpiresOn,
  AccountFilters,
  ACCOUNT_LIST_KEYS,
  accountSort,
  useListParams,
} from "./ui";
import { limits, UserLimits } from "./fields";
import { Plans, usePlans } from "./plans";
import { Packages, Resellers, useResellerPlans, useResellers } from "./resellers";

function Toggle({ name, checked }: { name: string; checked: boolean }) {
  const { t } = useTranslation();
  return (
    <label className="check">
      <input name={name} type="checkbox" defaultChecked={checked} />
      {t(name)}
    </label>
  );
}
/** Turns a channel on or off, with a line on what it sends. */
function SwitchRow({ name, checked, hint }: { name: string; checked: boolean; hint: string }) {
  const { t } = useTranslation();
  const id = useId();
  return (
    <label className="switch-row">
      <span className="switch-copy">
        <span className="switch-label" id={`${id}-label`}>
          {t(name)}
        </span>
        <span className="muted" id={`${id}-hint`}>
          {hint}
        </span>
      </span>
      <input
        className="switch"
        name={name}
        type="checkbox"
        role="switch"
        defaultChecked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
      />
    </label>
  );
}
type Channel = "email" | "discord" | "telegram";
const channelIcons: Record<Channel, ReactNode> = {
  email: (
    <>
      <rect x="2.5" y="4.5" width="15" height="11" rx="2" />
      <path d="m3 6 7 5 7-5" />
    </>
  ),
  discord: <path d="M4 5.5h12v8H9l-3.5 3v-3H4z" />,
  telegram: (
    <>
      <path d="m17 3.5-14 5.5 4.5 1.7L9 16l2.6-3.7 3.9 2.7z" />
      <path d="m7.5 10.7 6-4.2" />
    </>
  ),
};
/** Tabs for the channels, each showing whether it is on; arrow keys move between them. */
function ChannelTabs({
  channels,
  selected,
  onSelect,
}: {
  channels: { id: Channel; label: string; on: boolean }[];
  selected: Channel;
  onSelect: (channel: Channel) => void;
}) {
  const { t } = useTranslation();
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    <div role="tablist" aria-label={t("channels")} className="channel-tabs">
      {channels.map((channel, index) => (
        <button
          key={channel.id}
          ref={(element) => {
            tabs.current[index] = element;
          }}
          type="button"
          role="tab"
          id={`channel-tab-${channel.id}`}
          aria-selected={selected === channel.id}
          aria-controls={`channel-${channel.id}`}
          tabIndex={selected === channel.id ? 0 : -1}
          onClick={() => onSelect(channel.id)}
          onKeyDown={(event) => {
            const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            if (step) {
              event.preventDefault();
              const next = (index + step + channels.length) % channels.length;
              onSelect(channels[next].id);
              tabs.current[next]?.focus();
            }
          }}
        >
          <svg viewBox="0 0 20 20" aria-hidden="true">
            {channelIcons[channel.id]}
          </svg>
          {channel.label}
          <span className={`channel-state${channel.on ? " on" : ""}`}>
            <span className="channel-state-text">{t(channel.on ? "channelOn" : "channelOff")}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
/** Which plan the user is on; "No plan" lets them request everything. */
/**
 * Which plan the user is on. At the platform, "No plan" lets them request everything; a
 * reseller's clients only get plans of the reseller's package, and without one request nothing.
 */
function PlanSelect({ user, tenantId }: { user?: User; tenantId?: string }) {
  const { t } = useTranslation();
  const reseller = user?.tenant.code ? user.tenantId : tenantId;
  const platformPlans = usePlans(!reseller);
  const resellerPlans = useResellerPlans(reseller);
  const pending = reseller ? resellerPlans.pending : platformPlans.isPending;
  const options = reseller ? resellerPlans.plans : (platformPlans.data ?? []);
  return (
    <label>
      {t("plan")}
      <select
        name="planId"
        defaultValue={user?.plan?.id ?? ""}
        aria-describedby="plan-hint"
        disabled={pending}
        key={(reseller ?? "platform") + (pending ? "-loading" : "")}
      >
        <option value="">{t(reseller ? "noPlanReseller" : "noPlan")}</option>
        {options.map((plan) => (
          <option key={plan.id} value={plan.id}>
            {plan.name}
          </option>
        ))}
      </select>
      <span className="muted field-hint" id="plan-hint">
        {reseller
          ? resellerPlans.packageName
            ? t("planHintReseller", { name: resellerPlans.packageName })
            : t("resellerWithoutPackage")
          : t("planHint")}
      </span>
      <ErrorMessage error={reseller ? resellerPlans.error : platformPlans.error} />
    </label>
  );
}
function Field({
  name,
  value = "",
  type = "text",
  required = false,
  secret = false,
}: {
  name: string;
  value?: string | number;
  type?: string;
  required?: boolean;
  secret?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <label>
      {t(name)}
      <input
        name={name}
        type={type}
        defaultValue={value}
        required={required}
        autoComplete={secret ? "new-password" : undefined}
        min={type === "number" ? 1 : undefined}
      />
      {secret && <small>{t("keepSecret")}</small>}
    </label>
  );
}
function Feedback({ pending, error, saved }: { pending: boolean; error: unknown; saved: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <ErrorMessage error={error} />
      {saved && !pending && (
        <p role="status" className="notice">
          {t("saved")}
        </p>
      )}
      <button disabled={pending}>{t(pending ? "loading" : "save")}</button>
    </>
  );
}
/** The administration sections, grouped as the side menu shows them. */
const ADMIN_SECTIONS = [
  ["adminAccounts", ["users", "resellers"]],
  ["adminContent", ["plans", "packages"]],
  ["adminPlatform", ["policies", "sportarr", "notifications"]],
] as const;
export function Administration({ user }: { user: User }) {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const tab = params.get("tab") ?? "users";
  const menu = useRef<HTMLElement>(null);
  // On narrow screens the menu is one scrolling row: keep the open section in view.
  useEffect(() => {
    menu.current
      ?.querySelector('[aria-current="page"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab]);
  if (user.role !== "ADMIN") {
    return <p role="alert">{t("unauthorized")}</p>;
  }
  return (
    <>
      <PageHeader title={t(tab)} trail={[{ label: t("admin"), to: "/admin" }]} />
      <div className="admin-layout">
        <nav className="admin-menu" aria-label={t("admin")} ref={menu}>
          {ADMIN_SECTIONS.map(([group, items]) => (
            <div key={group} className="admin-menu-group">
              <h2>{t(group)}</h2>
              <ul>
                {items.map((item) => (
                  <li key={item}>
                    <Link
                      to={`/admin?tab=${item}`}
                      aria-current={tab === item ? "page" : undefined}
                    >
                      {t(item)}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
        <div className="admin-content">
          {tab === "users" ? (
            <Users />
          ) : tab === "resellers" ? (
            <Resellers />
          ) : tab === "plans" ? (
            <Plans />
          ) : tab === "packages" ? (
            <Packages />
          ) : tab === "policies" ? (
            <Policies />
          ) : tab === "sportarr" ? (
            <SportarrSettings />
          ) : tab === "notifications" ? (
            <NotificationSettings />
          ) : (
            <p>{t("notFound")}</p>
          )}
        </div>
      </div>
    </>
  );
}
/** Where an account lives: the platform or a reseller's name. */
const environmentName = (user: User, platform: string) =>
  user.tenant.code ? user.tenant.name : platform;

function Users() {
  const { t } = useTranslation();
  const list = useListParams();
  const resellers = useResellers();
  const plans = usePlans();
  const path = "/admin/users?" + list.query([...ACCOUNT_LIST_KEYS, "tenant", "role"]);
  const users = useQuery({
    queryKey: ["users", path],
    queryFn: () => api<{ items: ListedUser[]; total: number }>(path),
    placeholderData: (previous) => previous,
  });
  return (
    <>
      <div className="content-toolbar">
        <p>{t("usersHelp")}</p>
        <Link
          className="button-link"
          // Creating from a reseller's list creates one of its clients.
          to={"/admin/users/new" + (list.get("tenant") ? `?tenant=${list.get("tenant")}` : "")}
        >
          {t("createUser")}
        </Link>
      </div>
      <AccountFilters
        list={list}
        plans={plans.data ?? []}
        extra={
          <>
            <label className="inline-filter">
              {t("environment")}
              <select
                value={list.get("tenant")}
                onChange={(event) => list.set({ tenant: event.currentTarget.value })}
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
            <label className="inline-filter">
              {t("role")}
              <select
                value={list.get("role")}
                onChange={(event) => list.set({ role: event.currentTarget.value })}
              >
                <option value="">{t("anyRole")}</option>
                {["ADMIN", "RESELLER", "USER"].map((role) => (
                  <option key={role} value={role}>
                    {t(role)}
                  </option>
                ))}
              </select>
            </label>
          </>
        }
      />
      {users.isPending ? (
        <Loading />
      ) : users.error ? (
        <ErrorMessage error={users.error} />
      ) : users.data.items.length === 0 ? (
        <p className="empty">{t("noMatches")}</p>
      ) : (
        <div className="user-list">
          <p className="list-note">
            <strong>{t("accounts", { count: users.data.total })}</strong> {t("weeklyListNote")}{" "}
            <WeeklyLimitInfo />
          </p>
          <RecordTable
            label={t("users")}
            className="account-table"
            sort={accountSort(list)}
            columns={[
              { label: t("colEmail"), sort: "email" },
              t("colEnvironment"),
              t("colPlan"),
              t("colWeekly"),
              { label: t("colExpires"), sort: "expires" },
              t("colStatus"),
            ]}
            rows={(users.data?.items ?? []).map((user) => ({
              key: user.id,
              to: `/admin/users/${user.id}`,
              cells: [
                user.email,
                environmentName(user, t("platform")),
                user.role === "USER" ? (user.plan?.name ?? t("noPlanShort")) : t(user.role),
                <WeeklyUsage key="weekly" user={user} />,
                <ExpiresOn key="expires" user={user} />,
                t(!user.active ? "inactive" : isExpired(user) ? "expired" : "active"),
              ],
            }))}
          />
        </div>
      )}
      <Pager
        page={list.page}
        more={list.page * 50 < (users.data?.total ?? 0)}
        onChange={(page) => list.set({ page: String(page) })}
      />
    </>
  );
}
function UserEditor({ user }: { user: User }) {
  const { t } = useTranslation();
  const reseller = user.tenant.code !== null;
  const update = useMutation({
    mutationFn: (body: unknown) => api(`/admin/users/${user.id}`, "PATCH", body),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["users"] });
      void client.invalidateQueries({ queryKey: ["me"] });
      void client.invalidateQueries({ queryKey: ["user", user.id] });
    },
  });
  return (
    <form
      className="panel compact-form"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const approval = data.get("autoApprove");
        update.mutate({
          // A reseller's accounts keep their role.
          ...(reseller ? {} : { role: data.get("role") }),
          active: data.has("active"),
          autoApprove: approval === "inherit" ? null : approval === "true",
          ...limits(data),
        });
      }}
    >
      <p>{user.email}</p>
      <dl className="account-facts">
        <div>
          <dt>{t("environment")}</dt>
          <dd>{environmentName(user, t("platform"))}</dd>
        </div>
        {reseller && (
          <div>
            <dt>{t("role")}</dt>
            <dd>{t(user.role)}</dd>
          </div>
        )}
      </dl>
      <div className="user-controls">
        {!reseller && (
          <label>
            {t("role")}
            <select name="role" defaultValue={user.role} aria-describedby="role-hint">
              <option value="USER">{t("USER")}</option>
              <option value="ADMIN">{t("ADMIN")}</option>
            </select>
            <span className="muted field-hint" id="role-hint">
              {t("roleHint")}
            </span>
          </label>
        )}
        <label>
          {t("autoApprove")}
          <select
            name="autoApprove"
            defaultValue={user.autoApprove === null ? "inherit" : String(user.autoApprove)}
          >
            <option value="inherit">{t("inherit")}</option>
            <option value="true">{t("always")}</option>
            <option value="false">{t("never")}</option>
          </select>
        </label>
        <Toggle name="active" checked={user.active} />
        <PlanSelect user={user} />
        <UserLimits user={user} />
        <button disabled={update.isPending}>{t("save")}</button>
      </div>
      <ErrorMessage error={update.error} />
      {update.isSuccess && (
        <p className="notice" role="status">
          {t("saved")}
        </p>
      )}
    </form>
  );
}
/** Where a new account belongs, with what choosing a reseller means. */
function EnvironmentSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const resellers = useResellers();
  const reseller = resellers.data?.find((item) => item.id === value);
  return (
    <label>
      {t("environment")}
      <select
        value={value}
        onChange={(event) => onChange(event.currentTarget.value)}
        aria-describedby="environment-hint"
      >
        <option value="">{t("platform")}</option>
        {resellers.data?.map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
      </select>
      <span className="muted field-hint" id="environment-hint">
        {!reseller
          ? t("platformUserHint")
          : `${t("resellerClientHint", { address: resellerAddress(reseller.code) })} ${
              reseller.maxUsers === null
                ? ""
                : t("resellerClientsUsed", { count: reseller.clients, max: reseller.maxUsers })
            }`}
      </span>
      <ErrorMessage error={resellers.error} />
    </label>
  );
}
export function UserDetail({ user }: { user: User }) {
  const { id } = useParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const creating = id === "new";
  const [params] = useSearchParams();
  const wanted = params.get("tenant") ?? "";
  const [environment, setEnvironment] = useState(wanted === "platform" ? "" : wanted);
  const detail = useQuery({
    queryKey: ["user", id],
    queryFn: () => api<User>(`/admin/users/${id}`),
    enabled: user.role === "ADMIN" && !creating,
  });
  const create = useMutation({
    mutationFn: (body: unknown) => api<User>("/admin/users", "POST", body),
    onSuccess: (value) => {
      void client.invalidateQueries({ queryKey: ["users"] });
      void client.invalidateQueries({ queryKey: ["resellers"] });
      navigate(`/admin/users/${value.id}`, { replace: true });
    },
  });
  if (user.role !== "ADMIN") {
    return <p role="alert">{t("unauthorized")}</p>;
  }
  return (
    <>
      <PageHeader
        title={t(creating ? "createUser" : "editUser")}
        trail={[
          { label: t("admin"), to: "/admin" },
          { label: t("users"), to: "/admin?tab=users" },
        ]}
      />
      {creating ? (
        <form
          className="panel compact-form"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            create.mutate({
              email: data.get("email"),
              password: data.get("password"),
              ...(environment ? { tenantId: environment } : {}),
              ...limits(data),
            });
          }}
        >
          <EnvironmentSelect value={environment} onChange={setEnvironment} />
          <Field name="email" type="email" required />
          <label>
            {t("password")}
            <input
              name="password"
              type="password"
              autoComplete="new-password"
              minLength={PASSWORD_MIN_LENGTH}
              maxLength={128}
              required
            />
          </label>
          <p className="muted">{t("passwordHint")}</p>
          <PlanSelect tenantId={environment || undefined} />
          <UserLimits />
          <ErrorMessage error={create.error} />
          <button disabled={create.isPending}>{t("createUser")}</button>
        </form>
      ) : detail.isPending ? (
        <Loading />
      ) : detail.error ? (
        <ErrorMessage error={detail.error} />
      ) : (
        <UserEditor key={id} user={detail.data!} />
      )}
    </>
  );
}
type Policy = {
  registrationEnabled: boolean;
  userAutoApprove: boolean;
  adminAutoApprove: boolean;
};
function Policies() {
  const policy = useQuery({
    queryKey: ["policies"],
    queryFn: () => api<Policy>("/admin/policies"),
  });
  const save = useMutation({
    mutationFn: (body: unknown) => api<Policy>("/admin/policies", "PATCH", body),
    onSuccess: (value) => client.setQueryData(["policies"], value),
  });
  if (policy.isPending) {
    return <Loading />;
  }
  if (policy.error) {
    return <ErrorMessage error={policy.error} />;
  }
  return (
    <section className="panel compact-form">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const data = new FormData(event.currentTarget);
          save.mutate(
            Object.fromEntries(
              ["registrationEnabled", "userAutoApprove", "adminAutoApprove"].map((key) => [
                key,
                data.has(key),
              ]),
            ),
          );
        }}
      >
        {(Object.keys(policy.data!) as (keyof Policy)[]).map((key) => (
          <Toggle key={key + String(policy.data![key])} name={key} checked={policy.data![key]} />
        ))}
        <Feedback pending={save.isPending} error={save.error} saved={save.isSuccess} />
      </form>
    </section>
  );
}
type SportarrConfig = {
  configured: boolean;
  url: string;
  rootFolderId: number | null;
  qualityProfileId: number | null;
  /** Names as they were when saved, for display while Sportarr's lists load. */
  rootFolderPath: string | null;
  qualityProfileName: string | null;
  hasApiKey: boolean;
};
type Connection = {
  version: string;
  rootFolders: { id: number; path: string }[];
  qualityProfiles: { id: number; name: string }[];
};
function SportarrSettings() {
  const { t } = useTranslation();
  const settings = useQuery({
    queryKey: ["sportarr-settings"],
    queryFn: () => api<SportarrConfig>("/admin/settings/sportarr"),
  });
  const [connection, setConnection] = useState<Connection>();
  const test = useMutation({
    mutationFn: (body: unknown) => api<Connection>("/admin/settings/sportarr/test", "POST", body),
    onSuccess: setConnection,
  });
  const save = useMutation({
    mutationFn: (body: unknown) => api<SportarrConfig>("/admin/settings/sportarr", "PUT", body),
    onSuccess: (value) => {
      client.setQueryData(["sportarr-settings"], value);
    },
  });
  // The saved settings only hold IDs; ask Sportarr for its folders and profiles right away, so
  // the form shows their names without pressing "Test connection" first.
  const loaded = useRef(false);
  useEffect(() => {
    if (settings.data?.configured && !loaded.current) {
      loaded.current = true;
      test.mutate({ url: settings.data.url });
    }
  }, [settings.data, test]);
  /** The saved choice while Sportarr's lists are not available: its saved name, if known. */
  const saved = (name: string | null) =>
    name ? t("savedName", { name }) : t(test.isPending ? "loading" : "currentSelection");
  const credentials = (form: HTMLFormElement) => {
    const data = new FormData(form);
    return {
      url: String(data.get("url")),
      ...(data.get("apiKey") ? { apiKey: String(data.get("apiKey")) } : {}),
    };
  };
  if (settings.isPending) {
    return <Loading />;
  }
  if (settings.error) {
    return <ErrorMessage error={settings.error} />;
  }
  return (
    <section className="panel compact-form">
      <p>{t("sportarrHelp")}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          save.mutate(
            {
              ...credentials(form),
              rootFolderId: Number(data.get("rootFolderId")),
              qualityProfileId: Number(data.get("qualityProfileId")),
            },
            {
              onSuccess: () => {
                (form.elements.namedItem("apiKey") as HTMLInputElement).value = "";
              },
            },
          );
        }}
      >
        <Field name="url" type="url" value={settings.data!.url} required />
        <Field name="apiKey" type="password" secret />
        <button
          className="quiet"
          type="button"
          disabled={test.isPending}
          onClick={(event) => test.mutate(credentials(event.currentTarget.form!))}
        >
          {t(test.isPending ? "loading" : "testConnection")}
        </button>
        <ErrorMessage error={test.error} />
        {connection && (
          <p role="status" className="notice">
            {t("connected")} · {connection.version}
          </p>
        )}
        <label>
          {t("rootFolder")}
          <select
            name="rootFolderId"
            defaultValue={settings.data!.rootFolderId ?? ""}
            // Remount when the lists arrive so the saved choice stays selected.
            key={connection ? "loaded" : "saved"}
            required
          >
            <option value="">{t("selectOption")}</option>
            {!connection && settings.data!.rootFolderId && (
              <option value={settings.data!.rootFolderId}>
                {saved(settings.data!.rootFolderPath)}
              </option>
            )}
            {connection?.rootFolders.map((root) => (
              <option key={root.id} value={root.id}>
                {root.path}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t("qualityProfile")}
          <select
            name="qualityProfileId"
            defaultValue={settings.data!.qualityProfileId ?? ""}
            key={connection ? "loaded" : "saved"}
            required
          >
            <option value="">{t("selectOption")}</option>
            {!connection && settings.data!.qualityProfileId && (
              <option value={settings.data!.qualityProfileId}>
                {saved(settings.data!.qualityProfileName)}
              </option>
            )}
            {connection?.qualityProfiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </select>
        </label>
        <Feedback pending={save.isPending} error={save.error} saved={save.isSuccess} />
      </form>
    </section>
  );
}
type NotificationsConfig = {
  emailEnabled: boolean;
  hasSmtpPassword: boolean;
  hasDiscordWebhook: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: string;
  smtpUser: string;
  emailFrom: string;
  discordEnabled: boolean;
  discordLocale: string;
  telegramEnabled: boolean;
  telegramLocale: string;
  /** The platform bot's @username; null until the platform sets a bot. */
  telegramBot: string | null;
  hasTelegramToken: boolean;
  telegramChat: { title: string } | null;
  telegramLinkPending: boolean;
  /** Which kinds of notice each channel gets, in the server's order. */
  notices: Record<string, { discord: boolean; telegram: boolean }>;
  /** The message each kind posts, its default and the placeholders it can use. */
  messages: Record<string, string>;
  defaultMessages: Record<string, string>;
  placeholders: Record<string, string[]>;
};
/** Each kind of notice, by its name in the interface. */
const NOTICE_LABELS = {
  "request.created": "noticeRequestCreated",
  "request.approved": "noticeRequestApproved",
  "request.rejected": "noticeRequestRejected",
  "request.downloading": "noticeRequestDownloading",
  "request.available": "noticeRequestAvailable",
  "issue.created": "noticeIssueCreated",
  "issue.comment": "noticeIssueComment",
  "issue.in_progress": "noticeIssueInProgress",
  "issue.resolved": "noticeIssueResolved",
  "issue.closed": "noticeIssueClosed",
  "issue.reopened": "noticeIssueReopened",
} as const;
/** What each placeholder holds, and the status its example shows. */
const PLACEHOLDER_HINTS: Record<string, string> = {
  title: "placeholderTitle",
  status: "placeholderStatus",
  user: "placeholderUser",
  environment: "placeholderEnvironment",
  link: "placeholderLink",
  category: "placeholderCategory",
  comment: "placeholderComment",
};
const EXAMPLE_STATUS: Record<string, string> = {
  "request.created": "PENDING",
  "request.approved": "APPROVED",
  "request.rejected": "REJECTED",
  "request.downloading": "DOWNLOADING",
  "request.available": "AVAILABLE",
  "issue.created": "noticeIssueCreated",
  "issue.comment": "noticeIssueComment",
  "issue.in_progress": "noticeIssueInProgress",
  "issue.resolved": "noticeIssueResolved",
  "issue.closed": "noticeIssueClosed",
  "issue.reopened": "noticeIssueReopened",
};
const noticeField = (kind: string, channel: "discord" | "telegram") => `notice:${kind}:${channel}`;
const messageField = (kind: string) => `message:${kind}`;
/**
 * Fills a message the way the server does: known placeholders once, unknown ones kept, and lines
 * left empty by placeholders dropped.
 */
function fillMessage(template: string, values: Record<string, string>) {
  return template
    .split("\n")
    .map((line) => {
      let used = false;
      let filled = false;
      const text = line.replace(/\{(\w+)\}/g, (match, name: string) => {
        if (!(name in PLACEHOLDER_HINTS)) {
          return match;
        }
        used = true;
        const value = values[name] ?? "";
        filled ||= value !== "";
        return value;
      });
      return used && !filled && !text.trim() ? null : text;
    })
    .filter((line) => line !== null)
    .join("\n")
    .trim();
}
/** One kind's message: the text, the placeholders it can use and a preview. */
function MessageEditor({
  kind,
  label,
  value,
  id,
}: {
  kind: string;
  label: string;
  value: NotificationsConfig;
  id: string;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState(value.messages[kind]);
  const area = useRef<HTMLTextAreaElement>(null);
  const issue = kind.startsWith("issue.");
  const example: Record<string, string> = {
    title: issue ? "UFC 334 · Main Card" : "UFC 334",
    status: t(EXAMPLE_STATUS[kind] ?? kind),
    user: "fan@example.com",
    environment: "Fight Club TV",
    link: `${window.location.origin}/${issue ? "issues" : "requests"}/3f9c2a`,
    category: t("QUALITY"),
    comment: t("placeholderCommentExample"),
  };
  const insert = (name: string) => {
    const field = area.current;
    const token = `{${name}}`;
    const at = field?.selectionStart ?? text.length;
    const to = field?.selectionEnd ?? text.length;
    setText(text.slice(0, at) + token + text.slice(to));
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(at + token.length, at + token.length);
    });
  };
  return (
    <div className="message-editor" id={id}>
      {/* A label beside the field, not around it, so its name is not followed by the text. */}
      <label htmlFor={`${id}-text`}>{t("messageFor", { kind: label })}</label>
      <textarea
        id={`${id}-text`}
        ref={area}
        name={messageField(kind)}
        value={text}
        rows={4}
        maxLength={1000}
        onChange={(event) => setText(event.target.value)}
        aria-describedby={`${id}-hint`}
      />
      <p className="muted" id={`${id}-hint`}>
        {t("messageHint")}
      </p>
      <div className="placeholder-list" role="group" aria-label={t("placeholders")}>
        {value.placeholders[kind].map((name) => (
          <button
            key={name}
            type="button"
            className="placeholder-chip"
            onClick={() => insert(name)}
            title={t(PLACEHOLDER_HINTS[name] ?? name)}
            aria-label={t("insertPlaceholder", {
              name: `{${name}}`,
              hint: t(PLACEHOLDER_HINTS[name] ?? name),
            })}
          >
            {`{${name}}`}
          </button>
        ))}
      </div>
      <div className="message-preview">
        <span>{t("messagePreview")}</span>
        <p>{fillMessage(text, example) || t("messageEmpty")}</p>
      </div>
      {text.trim() !== value.defaultMessages[kind] && (
        <button
          type="button"
          className="quiet"
          onClick={() => setText(value.defaultMessages[kind])}
        >
          {t("restoreDefaultMessage")}
        </button>
      )}
    </div>
  );
}
/**
 * The kinds of notice the Discord channel and the Telegram chat get, one switch each, and the
 * message each kind posts.
 */
function NoticeChoices({ value }: { value: NotificationsConfig }) {
  const { t } = useTranslation();
  const base = useId();
  const [open, setOpen] = useState<string | null>(null);
  const kinds = Object.keys(value.notices);
  const groups = [
    { label: t("noticeGroupRequests"), kinds: kinds.filter((kind) => kind.startsWith("request.")) },
    { label: t("noticeGroupIssues"), kinds: kinds.filter((kind) => kind.startsWith("issue.")) },
  ];
  return (
    <section className="notice-choices" aria-labelledby="notice-choices-title">
      <h2 id="notice-choices-title">{t("noticesTitle")}</h2>
      <p className="muted">{t("noticesHint")}</p>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th scope="col">{t("noticeKind")}</th>
              <th scope="col">Discord</th>
              <th scope="col">Telegram</th>
              <th scope="col">{t("noticeMessage")}</th>
            </tr>
          </thead>
          {groups.map((group) => (
            <tbody key={group.label}>
              <tr className="notice-group">
                <th scope="rowgroup" colSpan={4}>
                  {group.label}
                </th>
              </tr>
              {group.kinds.flatMap((kind) => {
                const label = t(NOTICE_LABELS[kind as keyof typeof NOTICE_LABELS] ?? kind);
                const id = `${base}-${kind.replace(".", "-")}`;
                const expanded = open === kind;
                const changed = value.messages[kind] !== value.defaultMessages[kind];
                return [
                  <tr key={kind} className={expanded ? "is-open" : undefined}>
                    <th scope="row">{label}</th>
                    {(["discord", "telegram"] as const).map((channel) => (
                      <td key={channel}>
                        <input
                          type="checkbox"
                          name={noticeField(kind, channel)}
                          defaultChecked={value.notices[kind][channel]}
                          aria-label={t("noticeOn", {
                            kind: label,
                            channel: channel === "discord" ? "Discord" : "Telegram",
                          })}
                        />
                      </td>
                    ))}
                    <td className="message-toggle">
                      <button
                        type="button"
                        className="quiet"
                        aria-expanded={expanded}
                        aria-controls={id}
                        aria-label={t(expanded ? "hideMessageOf" : "editMessageOf", {
                          kind: label,
                        })}
                        onClick={() => setOpen(expanded ? null : kind)}
                      >
                        {t(expanded ? "hideMessage" : "editMessage")}
                        {changed && <span className="message-changed">{t("messageCustom")}</span>}
                      </button>
                    </td>
                  </tr>,
                  // Every editor stays in the form while closed, so one save keeps them all.
                  <tr key={`${kind}-message`} className="message-row" hidden={!expanded}>
                    <td colSpan={4}>
                      <MessageEditor kind={kind} label={label} value={value} id={id} />
                    </td>
                  </tr>,
                ];
              })}
            </tbody>
          ))}
        </table>
      </div>
    </section>
  );
}
/** The platform's notification settings: the only ones, for every environment. */
const NOTIFICATIONS = "/admin/settings/notifications";
/** Posts a test message with the saved settings, so the administrator sees the channel works. */
function TestMessage({
  channel,
  ready,
  missing,
}: {
  channel: "discord" | "telegram";
  ready: boolean;
  missing: string;
}) {
  const { t } = useTranslation();
  const test = useMutation({
    mutationFn: () => api<{ sent: boolean }>(`${NOTIFICATIONS}/test`, "POST", { channel }),
  });
  const name = channel === "discord" ? "Discord" : "Telegram";
  return (
    <div className="test-message">
      <button
        type="button"
        className="quiet"
        disabled={!ready || test.isPending}
        onClick={() => test.mutate()}
      >
        {t("sendTestMessage")}
      </button>
      <p className="muted">{ready ? t("testMessageHint") : t(missing)}</p>
      {test.isSuccess && (
        <p className="notice" role="status">
          {t("testMessageSent", { channel: name })}
        </p>
      )}
      <ErrorMessage error={test.error} />
    </div>
  );
}
/** The platform administrator's alternative to posting a code: the chat's ID or @username. */
function ChatId({ onLinked }: { onLinked: (value: NotificationsConfig) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [chatId, setChatId] = useState("");
  const save = useMutation({
    mutationFn: () =>
      api<NotificationsConfig>(`${NOTIFICATIONS}/telegram/chat`, "PUT", { chatId: chatId.trim() }),
    onSuccess: (value) => {
      setChatId("");
      onLinked(value);
    },
  });
  const submit = () => {
    if (chatId.trim()) {
      save.mutate();
    }
  };
  return (
    <div className="chat-id">
      <label htmlFor={id}>{t("telegramChatId")}</label>
      <div className="chat-id-row">
        {/* Outside the settings form's fields: it has no name, and Enter links instead of saving. */}
        <input
          id={id}
          value={chatId}
          maxLength={64}
          placeholder="-1001234567890"
          autoComplete="off"
          aria-describedby={`${id}-hint`}
          onChange={(event) => setChatId(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              submit();
            }
          }}
        />
        <button
          type="button"
          className="quiet"
          disabled={!chatId.trim() || save.isPending}
          onClick={submit}
        >
          {t("telegramUseChat")}
        </button>
      </div>
      <p className="muted" id={`${id}-hint`}>
        {t("telegramChatIdHint")}
      </p>
      <ErrorMessage error={save.error} />
    </div>
  );
}
/** Telegram: the platform's bot posts to one group or channel, linked by posting a code there. */
function TelegramSettings({ value, hidden }: { value: NotificationsConfig; hidden: boolean }) {
  const { t } = useTranslation();
  const key = ["notification-settings"];
  const [issued, setIssued] = useState<{ code: string; bot: string } | null>(null);
  // The code stays on screen until the server says it was used or expired.
  const link = value.telegramLinkPending ? issued : null;
  const start = useMutation({
    mutationFn: () => api<{ code: string; bot: string }>(`${NOTIFICATIONS}/telegram/link`, "POST"),
    onSuccess: (code) => {
      client.setQueryData<NotificationsConfig>(key, (old) =>
        old ? { ...old, telegramLinkPending: true } : old,
      );
      setIssued(code);
    },
  });
  const unlink = useMutation({
    mutationFn: () => api<NotificationsConfig>(`${NOTIFICATIONS}/telegram/link`, "DELETE"),
    onSuccess: (updated) => client.setQueryData(key, updated),
  });
  useQuery({
    queryKey: key,
    queryFn: () => api<NotificationsConfig>(NOTIFICATIONS),
    enabled: link !== null,
    refetchInterval: 3000,
  });
  const chat = value.telegramChat;
  const available = Boolean(value.telegramBot);
  return (
    <section
      role="tabpanel"
      id="channel-telegram"
      aria-labelledby="channel-tab-telegram"
      className="channel-panel"
      hidden={hidden}
    >
      {available && (
        <SwitchRow
          name="telegramEnabled"
          checked={value.telegramEnabled}
          hint={t("telegramEnabledHint")}
        />
      )}
      <div className="field-grid">
        <div className="field-with-hint">
          <Field name="telegramToken" type="password" secret />
          <p className="muted">
            {value.telegramBot
              ? t("telegramBotIs", { bot: value.telegramBot })
              : t("telegramTokenHint")}
          </p>
        </div>
        {available && (
          <label>
            {t("telegramLocale")}
            <select name="telegramLocale" defaultValue={value.telegramLocale}>
              <option value="en">English</option>
              <option value="es">Español</option>
            </select>
          </label>
        )}
      </div>
      {available && (
        <section className="linked-chat-section" aria-labelledby="telegram-chat-title">
          <h2 id="telegram-chat-title">{t("telegramChatHeading")}</h2>
          {link ? (
            <div className="telegram-steps" role="status">
              <p>{t("telegramStepAdd", { bot: link.bot })}</p>
              <p>{t("telegramStepPost")}</p>
              <code>/link {link.code}</code>
              <p className="muted">{t("telegramWaiting")}</p>
            </div>
          ) : (
            <div className="linked-chat">
              <span className="linked-chat-icon" aria-hidden="true">
                <svg viewBox="0 0 20 20">
                  <circle cx="7" cy="7" r="3" />
                  <circle cx="14" cy="8" r="2.4" />
                  <path d="M2 16c.6-2.8 2.6-4.3 5-4.3s4.4 1.5 5 4.3M12.5 12c2.2-.3 4.6.8 5.5 3.5" />
                </svg>
              </span>
              <p className="linked-chat-name">
                {chat ? (
                  <>
                    <strong>{chat.title}</strong>
                    <span>{t("telegramLinkedHint")}</span>
                  </>
                ) : (
                  <span>{t("telegramNotLinked")}</span>
                )}
              </p>
              <button
                type="button"
                className="quiet"
                disabled={start.isPending}
                onClick={() => start.mutate()}
              >
                {t(chat ? "telegramRelink" : "telegramLink")}
              </button>
              {chat && (
                <button
                  type="button"
                  className="text-danger"
                  disabled={unlink.isPending}
                  onClick={() => unlink.mutate()}
                >
                  {t("telegramUnlink")}
                </button>
              )}
            </div>
          )}
          <ErrorMessage error={start.error ?? unlink.error} />
          {!link && <ChatId onLinked={(updated) => client.setQueryData(key, updated)} />}
        </section>
      )}
      {available && (
        <TestMessage channel="telegram" ready={Boolean(chat)} missing="testNeedsChat" />
      )}
    </section>
  );
}
/**
 * Email, Discord and Telegram settings, a tab each. The tabs share one form, so switching tabs
 * keeps what was typed and one save covers all three.
 */
export function NotificationSettings() {
  const { t } = useTranslation();
  const [channel, setChannel] = useState<Channel>("email");
  const settings = useQuery({
    queryKey: ["notification-settings"],
    queryFn: () => api<NotificationsConfig>(NOTIFICATIONS),
  });
  const deliveries = useQuery({
    queryKey: ["deliveries"],
    queryFn: () =>
      api<
        {
          id: string;
          channel: string;
          recipient: string;
          status: string;
          attempts: number;
        }[]
      >(`${NOTIFICATIONS}/deliveries`),
  });
  const save = useMutation({
    mutationFn: (body: unknown) => api<NotificationsConfig>(NOTIFICATIONS, "PUT", body),
    onSuccess: (value) => client.setQueryData(["notification-settings"], value),
  });
  if (settings.isPending) {
    return <Loading />;
  }
  if (settings.error) {
    return <ErrorMessage error={settings.error} />;
  }
  const value = settings.data!;
  return (
    <>
      <ChannelTabs
        selected={channel}
        onSelect={setChannel}
        channels={[
          { id: "email", label: t("email"), on: value.emailEnabled },
          { id: "discord", label: "Discord", on: value.discordEnabled },
          {
            id: "telegram",
            label: "Telegram",
            on: value.telegramEnabled && Boolean(value.telegramChat && value.telegramBot),
          },
        ]}
      />
      <p className="muted channel-help">{t("notificationHelp")}</p>
      <form
        className="channel-form"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const data = new FormData(form);
          const body: Record<string, unknown> = Object.fromEntries(data);
          body.emailEnabled = data.has("emailEnabled");
          body.discordEnabled = data.has("discordEnabled");
          body.telegramEnabled = data.has("telegramEnabled");
          body.smtpPort = Number(data.get("smtpPort"));
          if (!body.smtpPassword) {
            delete body.smtpPassword;
          }
          if (!body.discordWebhook) {
            delete body.discordWebhook;
          }
          if (!body.telegramToken) {
            delete body.telegramToken;
          }
          const notices: NotificationsConfig["notices"] = {};
          for (const kind of Object.keys(value.notices)) {
            notices[kind] = {
              discord: data.has(noticeField(kind, "discord")),
              telegram: data.has(noticeField(kind, "telegram")),
            };
            delete body[noticeField(kind, "discord")];
            delete body[noticeField(kind, "telegram")];
          }
          body.notices = notices;
          const messages: Record<string, string> = {};
          for (const kind of Object.keys(value.messages)) {
            messages[kind] = String(data.get(messageField(kind)) ?? "");
            delete body[messageField(kind)];
          }
          body.messages = messages;
          save.mutate(body, {
            onSuccess: () => {
              for (const name of ["smtpPassword", "discordWebhook", "telegramToken"]) {
                const input = form.elements.namedItem(name) as HTMLInputElement | null;
                if (input) {
                  input.value = "";
                }
              }
            },
          });
        }}
      >
        <section
          role="tabpanel"
          id="channel-email"
          aria-labelledby="channel-tab-email"
          className="channel-panel"
          hidden={channel !== "email"}
        >
          <SwitchRow
            name="emailEnabled"
            checked={value.emailEnabled}
            hint={t("emailEnabledHint")}
          />
          <div className="field-grid">
            <Field name="smtpHost" value={value.smtpHost} />
            <Field name="smtpPort" value={value.smtpPort} type="number" required />
            <label>
              {t("smtpSecurity")}
              <select name="smtpSecurity" defaultValue={value.smtpSecurity}>
                {["starttls", "tls", "plain"].map((mode) => (
                  <option key={mode} value={mode}>
                    {t(mode)}
                  </option>
                ))}
              </select>
            </label>
            <Field name="smtpUser" value={value.smtpUser} />
            <Field name="smtpPassword" type="password" secret />
            <Field name="emailFrom" type="email" value={value.emailFrom} />
          </div>
        </section>
        <section
          role="tabpanel"
          id="channel-discord"
          aria-labelledby="channel-tab-discord"
          className="channel-panel"
          hidden={channel !== "discord"}
        >
          <SwitchRow
            name="discordEnabled"
            checked={value.discordEnabled}
            hint={t("discordEnabledHint")}
          />
          <div className="field-grid">
            <Field name="discordWebhook" type="password" secret />
            <label>
              {t("discordLocale")}
              <select name="discordLocale" defaultValue={value.discordLocale}>
                <option value="en">English</option>
                <option value="es">Español</option>
              </select>
            </label>
          </div>
          <TestMessage
            channel="discord"
            ready={value.hasDiscordWebhook}
            missing="testNeedsWebhook"
          />
        </section>
        <TelegramSettings value={value} hidden={channel !== "telegram"} />
        <NoticeChoices value={value} />
        <div className="form-actions">
          <Feedback pending={save.isPending} error={save.error} saved={save.isSuccess} />
          <p className="muted">{t("credentialsHint")}</p>
        </div>
      </form>
      <section className="delivery-list">
        <h2>{t("deliveryHistory")}</h2>
        <ErrorMessage error={deliveries.error} />
        {deliveries.isPending ? (
          <Loading />
        ) : !deliveries.data?.length ? (
          <p className="empty">{t("empty")}</p>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {["channel", "recipient", "status", "attempts"].map((key) => (
                    <th key={key}>{t(key)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {deliveries.data.map((item) => (
                  <tr key={item.id}>
                    <td>
                      {item.channel === "email"
                        ? t("email")
                        : item.channel === "discord"
                          ? "Discord"
                          : "Telegram"}
                    </td>
                    <td>
                      {item.channel === "discord"
                        ? t("discordDestination")
                        : item.channel === "telegram"
                          ? t("telegramDestination")
                          : item.recipient}
                    </td>
                    <td>{t(item.status)}</td>
                    <td>{item.attempts}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
