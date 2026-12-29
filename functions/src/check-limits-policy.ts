/**
 * The rules for how many checks an account may hold, enable and add.
 *
 * Pure: no Firestore, no HTTP. The commands in check-helpers.ts run these
 * inside their transactions, and each entry point (app, bulk import, API and
 * MCP) words the refusal in its own way.
 */
import { CONFIG, TIER_LIMITS, type Tier } from "./config";
import { getDefaultHttpMethod } from "./check-defaults";
import type { CheckType } from "./check-helpers";
import type { CheckRegion } from "./check-region";

export interface UserCheckStats {
  checkCount: number;
  maxOrderIndex: number;
  lastCheckAddedAt: number;
  checksAddedLastMinute: number;
  checksAddedLastHour: number;
  checksAddedLastDay: number;
  lastMinuteWindowStart: number;
  lastHourWindowStart: number;
  lastDayWindowStart: number;
  // URL hash index for O(1) duplicate detection - maps hash -> checkId
  urlHashes?: Record<string, string>;
}

const REQUIRED_NUMBERS = [
  "checkCount",
  "maxOrderIndex",
  "checksAddedLastMinute",
  "checksAddedLastHour",
  "checksAddedLastDay",
  "lastMinuteWindowStart",
  "lastHourWindowStart",
  "lastDayWindowStart",
] as const;

/**
 * Whether a stored stats doc can be trusted for limits. A merge write on a
 * missing doc leaves a partial one, and comparing a limit with undefined is
 * always false, so a partial doc would switch every limit off.
 */
export const isCompleteStats = (data: unknown): data is UserCheckStats => {
  if (!data || typeof data !== "object") return false;
  const stats = data as Record<string, unknown>;
  return REQUIRED_NUMBERS.every((key) => Number.isFinite(stats[key])) && (stats.checkCount as number) >= 0;
};

export const refreshRateLimitWindows = (stats: UserCheckStats, now: number): UserCheckStats => {
  const currentMinuteWindow = Math.floor(now / 60000) * 60000;
  const currentHourWindow = Math.floor(now / 3600000) * 3600000;
  const currentDayWindow = Math.floor(now / 86400000) * 86400000;

  if (currentMinuteWindow > stats.lastMinuteWindowStart) {
    stats.checksAddedLastMinute = 0;
    stats.lastMinuteWindowStart = currentMinuteWindow;
  }
  if (currentHourWindow > stats.lastHourWindowStart) {
    stats.checksAddedLastHour = 0;
    stats.lastHourWindowStart = currentHourWindow;
  }
  if (currentDayWindow > stats.lastDayWindowStart) {
    stats.checksAddedLastDay = 0;
    stats.lastDayWindowStart = currentDayWindow;
  }

  return stats;
};

// ── Adding checks ───────────────────────────────────────────────────────────

export interface AddLimits {
  maxChecks: number;
  /** Left out for bulk import: a customer moving in adds hundreds in an hour. */
  perMinute?: number;
  perHour?: number;
  perDay: number;
}

/** Limits for adding checks one at a time (app, API and MCP). */
export const singleAddLimits = (maxChecks: number): AddLimits => ({
  maxChecks,
  perMinute: CONFIG.RATE_LIMIT_CHECKS_PER_MINUTE,
  perHour: CONFIG.RATE_LIMIT_CHECKS_PER_HOUR,
  perDay: CONFIG.RATE_LIMIT_CHECKS_PER_DAY,
});

/** Limits for bulk import: the plan's cap and the daily limit only. */
export const bulkAddLimits = (maxChecks: number): AddLimits => ({
  maxChecks,
  perDay: CONFIG.RATE_LIMIT_CHECKS_PER_DAY,
});

export type AddRefusal = "cap" | "minute" | "hour" | "day";

/** Why `count` more checks can't be added, or null. Expects refreshed windows. */
export const refuseAdd = (stats: UserCheckStats, count: number, limits: AddLimits): AddRefusal | null => {
  if (stats.checkCount + count > limits.maxChecks) return "cap";
  if (limits.perMinute !== undefined && stats.checksAddedLastMinute + count > limits.perMinute) return "minute";
  if (limits.perHour !== undefined && stats.checksAddedLastHour + count > limits.perHour) return "hour";
  if (stats.checksAddedLastDay + count > limits.perDay) return "day";
  return null;
};

/** The counters after `count` checks were added. Leaves the URL index out. */
export const statsAfterAdd = (
  stats: UserCheckStats,
  count: number,
  maxOrderIndex: number,
  now: number,
): Omit<UserCheckStats, "urlHashes"> => ({
  checkCount: stats.checkCount + count,
  maxOrderIndex,
  lastCheckAddedAt: now,
  checksAddedLastMinute: stats.checksAddedLastMinute + count,
  checksAddedLastHour: stats.checksAddedLastHour + count,
  checksAddedLastDay: stats.checksAddedLastDay + count,
  lastMinuteWindowStart: stats.lastMinuteWindowStart,
  lastHourWindowStart: stats.lastHourWindowStart,
  lastDayWindowStart: stats.lastDayWindowStart,
});

// ── What a new check may be ─────────────────────────────────────────────────

const REST_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
const BODY_METHODS = ["POST", "PUT", "PATCH"];
const CHECK_REGIONS: readonly CheckRegion[] = ["vps-eu-1", "vps-us-1"];
const DNS_RECORD_TYPES = ["A", "AAAA", "CNAME", "MX", "TXT", "NS", "SOA"];

/** The record types to watch, in a fixed order, or null when none asked for is known. None given means A records. */
export const readDnsRecordTypes = (requested: unknown): string[] | null => {
  if (!Array.isArray(requested) || requested.length === 0) return ["A"];
  const known = DNS_RECORD_TYPES.filter((recordType) => requested.includes(recordType));
  return known.length > 0 ? known : null;
};
export const NO_KNOWN_DNS_RECORD_TYPE =
  `At least one valid DNS record type is required (${DNS_RECORD_TYPES.join(", ")})`;

/** The settings of a requested check as the client sent them. */
export interface NewCheckRequest {
  url?: unknown;
  checkFrequency?: unknown;
  httpMethod?: unknown;
  requestBody?: unknown;
  responseTimeLimit?: unknown;
  downConfirmationAttempts?: unknown;
  checkRegionOverride?: unknown;
  dnsRecordTypes?: unknown;
}

export type NewCheckDecision =
  | { ok: false; code: "permission-denied" | "invalid-argument"; reason: string }
  | {
    ok: true;
    checkFrequency: number;
    checkRegion: CheckRegion;
    /** Set when the check is pinned to its region. */
    checkRegionOverride: CheckRegion | null;
    /** Only used by DNS checks. */
    dnsRecordTypes: string[];
  };

const DNS_NEEDS_PAID_PLAN = "DNS monitoring requires a paid plan.";

/** Why an interval is too short for this plan, or null. DNS has its own floor on top. */
const refuseInterval = (checkFrequency: number, type: CheckType, tier: Tier): string | null => {
  const frequency = CONFIG.validateCheckFrequencyForTier(checkFrequency, tier);
  if (!frequency.valid) return frequency.reason || "Check frequency not allowed for your plan";
  if (type === "dns") {
    const minDnsInterval = CONFIG.getMinDnsCheckIntervalMinutesForTier(tier);
    if (checkFrequency < minDnsInterval) {
      return `DNS check interval too short. Minimum for your plan: ${minDnsInterval} minutes.`;
    }
  }
  return null;
};

/**
 * Whether this account may create this check, and the interval, region and
 * record types it gets. Every callable that creates checks goes through here.
 */
export const decideNewCheck = (
  request: NewCheckRequest,
  /** `regionLocked`: the plan is known for certain to have no region choice. */
  context: { type: CheckType; tier: Tier; callerIsAdmin: boolean; regionLocked?: boolean },
): NewCheckDecision => {
  const { type, tier, callerIsAdmin, regionLocked = !TIER_LIMITS[tier].regionChoice } = context;
  const denied = (reason: string): NewCheckDecision => ({ ok: false, code: "permission-denied", reason });
  const invalid = (reason: string): NewCheckDecision => ({ ok: false, code: "invalid-argument", reason });

  // Type
  if (type === "llm" && !callerIsAdmin) return denied("LLM checks are currently in admin-only preview.");
  if (type === "dns" && tier === "free") return denied(DNS_NEEDS_PAID_PLAN);
  if (type === "domain" && !TIER_LIMITS[tier].domainIntel) {
    return denied("Domain Intelligence requires a Nano or Pro subscription");
  }

  // URL. Heartbeat and domain checks get theirs from the backend.
  if (type !== "heartbeat" && type !== "domain") {
    if (typeof request.url !== "string") return invalid("URL is required");
    const url = CONFIG.validateUrl(request.url, type);
    if (!url.valid) return invalid(`URL validation failed: ${url.reason}`);
  }

  // Interval
  const checkFrequency = request.checkFrequency || CONFIG.DEFAULT_CHECK_FREQUENCY_MINUTES;
  if (typeof checkFrequency !== "number" || !Number.isFinite(checkFrequency)) {
    return invalid("Check interval must be a number of minutes");
  }
  const intervalRefusal = refuseInterval(checkFrequency, type, tier);
  if (intervalRefusal) return invalid(intervalRefusal);

  // Region. Plans without region choice are pinned to vps-eu-1 whatever is sent.
  const requestedRegion = regionLocked ? "vps-eu-1" : request.checkRegionOverride ?? null;
  if (requestedRegion !== null && !CHECK_REGIONS.includes(requestedRegion as CheckRegion)) {
    return invalid(`Invalid region. Must be one of: ${CHECK_REGIONS.join(", ")}`);
  }
  const checkRegionOverride = requestedRegion as CheckRegion | null;

  // Request settings
  if (type === "rest_endpoint" || type === "llm") {
    const method = request.httpMethod || getDefaultHttpMethod(type === "llm" ? "llm" : "rest");
    if (typeof method !== "string" || !REST_METHODS.includes(method)) {
      return invalid(`Invalid HTTP method. Must be one of: ${REST_METHODS.join(", ")}`);
    }
    if (BODY_METHODS.includes(method) && request.requestBody) {
      try {
        JSON.parse(request.requestBody as string);
      } catch {
        return invalid("Request body must be valid JSON");
      }
    }
  }

  const { responseTimeLimit, downConfirmationAttempts } = request;
  if (responseTimeLimit !== undefined && responseTimeLimit !== null) {
    if (typeof responseTimeLimit !== "number" || !Number.isFinite(responseTimeLimit) || responseTimeLimit <= 0) {
      return invalid("Response time limit must be a positive number in milliseconds");
    }
    if (responseTimeLimit > CONFIG.RESPONSE_TIME_LIMIT_MAX_MS) {
      return invalid(`Response time limit cannot exceed ${CONFIG.RESPONSE_TIME_LIMIT_MAX_MS}ms`);
    }
  }
  if (downConfirmationAttempts !== undefined && downConfirmationAttempts !== null) {
    if (typeof downConfirmationAttempts !== "number" || !Number.isFinite(downConfirmationAttempts)) {
      return invalid("Down confirmation attempts must be a number");
    }
    if (downConfirmationAttempts < 1 || downConfirmationAttempts > 99) {
      return invalid("Down confirmation attempts must be between 1 and 99");
    }
  }

  // DNS record types. None given means A records.
  const dnsRecordTypes = type === "dns" ? readDnsRecordTypes(request.dnsRecordTypes) : ["A"];
  if (!dnsRecordTypes) return invalid(NO_KNOWN_DNS_RECORD_TYPE);

  return { ok: true, checkFrequency, checkRegion: checkRegionOverride ?? "vps-eu-1", checkRegionOverride, dnsRecordTypes };
};

/**
 * Why an update to a stored check is refused, or null. Only what the update
 * changes is held to the plan: a DNS check that already exists stays editable
 * on every plan, and an interval the client sends back unchanged is left alone.
 */
export const refuseCheckUpdate = (
  stored: { type: CheckType; checkFrequency?: unknown },
  update: { type: CheckType; checkFrequency?: unknown },
  tier: Tier,
): { code: "permission-denied" | "invalid-argument"; reason: string } | null => {
  const becomesDns = update.type === "dns" && stored.type !== "dns";
  if (becomesDns && tier === "free") return { code: "permission-denied", reason: DNS_NEEDS_PAID_PLAN };

  const intervalChanges = update.checkFrequency !== undefined && update.checkFrequency !== stored.checkFrequency;
  if (!intervalChanges && !becomesDns) return null;

  // A check that becomes DNS keeps its interval unless the update names one.
  const checkFrequency = intervalChanges
    ? update.checkFrequency
    : stored.checkFrequency ?? CONFIG.DEFAULT_CHECK_FREQUENCY_MINUTES;
  if (typeof checkFrequency !== "number" || !Number.isFinite(checkFrequency)) {
    return { code: "invalid-argument", reason: "Check interval must be a number of minutes" };
  }
  const reason = refuseInterval(checkFrequency, update.type, tier);
  return reason ? { code: "invalid-argument", reason } : null;
};

/** Why a type can't be bulk imported at all, or null. Both need setup of their own. */
export const refuseBulkType = (type: CheckType): string | null => {
  if (type === "domain") {
    return "Domain-only checks aren't supported via bulk import. Add them from the Domain Intelligence page.";
  }
  if (type === "heartbeat") {
    return "Heartbeat checks aren't supported via bulk import. Add them one at a time to get their ping URL.";
  }
  return null;
};

// ── Unclaimed agent accounts ────────────────────────────────────────────────

// An account made by POST /oauth/agent-signup that nobody has claimed yet has
// no proven owner. It can probe from our IPs, so it gets a small allowance
// until a person signs in: a handful of checks, at a slower pace. Both lift
// the moment the account is claimed (the principal stops carrying the flag).
export const UNCLAIMED_MAX_CHECKS = 5;
export const UNCLAIMED_MIN_INTERVAL_MINUTES = 15;

export const accountMaxChecks = (planMaxChecks: number, unclaimed: boolean): number =>
  unclaimed ? Math.min(planMaxChecks, UNCLAIMED_MAX_CHECKS) : planMaxChecks;

export const accountMinIntervalMinutes = (planMinInterval: number, unclaimed: boolean): number =>
  unclaimed ? Math.max(planMinInterval, UNCLAIMED_MIN_INTERVAL_MINUTES) : planMinInterval;

// ── Enabling a check ────────────────────────────────────────────────────────

export type EnableDecision =
  | { action: "refuse" }
  // raisedInterval is set when the stored interval is shorter than allowed.
  | { action: "enable"; raisedInterval: number | null };

/**
 * Whether one more check may be enabled. The interval is raised to the floor
 * rather than refused, so a check from a faster plan can still be resumed.
 */
export const decideEnable = (input: {
  enabledCount: number;
  maxChecks: number;
  checkFrequency: unknown;
  minIntervalMinutes: number;
}): EnableDecision => {
  if (input.enabledCount >= input.maxChecks) return { action: "refuse" };
  const current = Number(input.checkFrequency) || CONFIG.DEFAULT_CHECK_FREQUENCY_MINUTES;
  return {
    action: "enable",
    raisedInterval: current < input.minIntervalMinutes ? input.minIntervalMinutes : null,
  };
};
