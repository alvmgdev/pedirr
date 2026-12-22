import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";

/** Release version from apps/server/package.json, present in source runs and in the image. */
export const appVersion: string = JSON.parse(
  readFileSync(join(__dirname, "..", "package.json"), "utf8"),
).version;

export function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

/** Calls a minute Pedirr allows itself to Sportarr Hub, shared by the whole installation. */
export function hubBudget(raw = process.env.HUB_REQUESTS_PER_MINUTE): number {
  const value = Number(raw === undefined || raw === "" ? 60 : raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000) {
    throw new Error("Invalid HUB_REQUESTS_PER_MINUTE");
  }
  return value;
}

/**
 * Calls an hour Pedirr allows itself, whatever the budget per minute: Hub documents 2,000 an hour
 * for each address, so this leaves some room.
 */
export const HUB_REQUESTS_PER_HOUR = 1500;
/** The part of both budgets background work may use; the rest is always there for people. */
export const HUB_BACKGROUND_SHARE = 0.5;

/**
 * How long a Hub call may take before Pedirr gives up, and the two times tied to it: the lock
 * that lets one of several identical reads call Hub must outlast the call, or the others would
 * call too and spend the budget; and those others wait for its result a little longer than it.
 */
export function hubTimings(raw = process.env.HUB_TIMEOUT_SECONDS) {
  const seconds = Number(raw === undefined || raw === "" ? 20 : raw);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 120) {
    throw new Error("Invalid HUB_TIMEOUT_SECONDS");
  }
  return { timeoutMs: seconds * 1000, lockSeconds: seconds + 5, waitMs: (seconds + 1) * 1000 };
}

/** Days before and after today whose events are copied from Hub, for search and the schedule. */
export function copyWindow(env = process.env) {
  const days = (name: string, fallback: number, least: number) => {
    const raw = env[name];
    const value = Number(raw === undefined || raw === "" ? fallback : raw);
    if (!Number.isSafeInteger(value) || value < least || value > 365) {
      throw new Error(`Invalid ${name}`);
    }
    return value;
  };
  return {
    pastDays: days("CATALOG_PAST_DAYS", 30, 7),
    // The schedule shows a week, from a copy that may be a week old.
    futureDays: days("CATALOG_FUTURE_DAYS", 90, 14),
  };
}

export function port(): number {
  const value = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error("Invalid PORT");
  }
  return value;
}

export type TrustProxy = false | number | string[];

const NAMED_SUBNETS = new Set(["loopback", "linklocal", "uniquelocal"]);

/**
 * Parse TRUST_PROXY for Express. Unset or "false" keeps the direct peer as the
 * client address. A hop count (1-10) or a comma-separated list of IP
 * addresses, CIDR ranges or Express subnet names trusts X-Forwarded-For only
 * from those reverse proxies. "true" (trust every peer) is refused because any
 * client could then choose the address used for rate limiting.
 */
export function trustProxy(raw: string | undefined = process.env.TRUST_PROXY): TrustProxy {
  const value = (raw ?? "").trim();
  if (value === "" || value === "false") {
    return false;
  }
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops < 1 || hops > 10) {
      throw new Error("TRUST_PROXY hop count must be between 1 and 10");
    }
    return hops;
  }
  if (value === "true") {
    throw new Error("TRUST_PROXY=true is not allowed; set a hop count or the proxy addresses");
  }
  const entries = value.split(",").map((entry) => entry.trim());
  for (const entry of entries) {
    if (!NAMED_SUBNETS.has(entry) && !isAddressOrRange(entry)) {
      throw new Error("Invalid TRUST_PROXY entry");
    }
  }
  return entries;
}

function isAddressOrRange(entry: string): boolean {
  const [address, prefix, ...rest] = entry.split("/");
  const family = isIP(address ?? "");
  if (!family || rest.length > 0) {
    return false;
  }
  if (prefix === undefined) {
    return true;
  }
  if (!/^\d+$/.test(prefix)) {
    return false;
  }
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * Minutes before Pedirr repeats an automatic search that has not produced a
 * file (SEARCH_RETRY_MINUTES, default 60, 15-10080). Each missing event part
 * has its own interval, so parts of one event are searched together.
 */
export function searchRetrySeconds(
  raw: string | undefined = process.env.SEARCH_RETRY_MINUTES,
): number {
  const value = (raw ?? "").trim();
  if (value === "") {
    return 3600;
  }
  if (!/^\d+$/.test(value) || Number(value) < 15 || Number(value) > 10080) {
    throw new Error("SEARCH_RETRY_MINUTES must be a whole number between 15 and 10080");
  }
  return Number(value) * 60;
}
