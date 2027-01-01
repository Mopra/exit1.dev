// ============================================================================
// ACCOUNT REPORT (callable, read only)
//
// Everything the Reports page needs about an account's history in one answer:
// the spans in which each check was not up, and the reader's local days. No
// names: the browser has them.
// ============================================================================

import { HttpsError, onCall } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { getUserTierDetailed } from "./init";
import { CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD } from "./env";
import { planHistoryFloorMs } from "./history-retention";
import { FixedWindowRateLimiter } from "./rate-limit";
import { readRollupSettings } from "./sla-snapshot";
import { isValidTimeZone } from "./sla-time";
import { resolveAccountId } from "./team-access";
import { HISTORY_DAYS, buildAccountReport, isPastOrCurrentDay, readRange, type ReportScope } from "./account-report-policy";
import { readReportHistory } from "./account-report-repo";
import type { AccountReport, AccountReportRequest, AccountReportResponse } from "./account-report-types";

const DAY_MS = 24 * 60 * 60 * 1000;

const CALLS_PER_MINUTE = 20;
const limiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 10_000 });

function enforceRateLimit(actorUid: string): void {
  const { allowed, resetAfterSeconds } = limiter.consume(actorUid, CALLS_PER_MINUTE);
  if (allowed) return;
  const retryAfterSeconds = Math.max(1, resetAfterSeconds);
  throw new HttpsError("resource-exhausted", `Too many requests. Try again in ${retryAfterSeconds}s.`, { retryAfterSeconds });
}

// Only calls that run a query count here, and a team shares its account's budget.
// An account needs 2 queries per rollup, 8 a day; the rest is room for custom ranges.
// Cost: a query reads 49 MB, in time about 100 MB, so one account reads at most
// 20 GB a day. Counted per instance, like the other report limits (history.ts).
const QUERY_LIMITS = { perMinute: 30, perHour: 120, perDay: 200 };
const minuteQueries = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 10_000 });
const hourQueries = new FixedWindowRateLimiter({ windowMs: 60 * 60_000, maxKeys: 10_000 });
const dayQueries = new FixedWindowRateLimiter({ windowMs: DAY_MS, maxKeys: 10_000 });

function enforceQueryLimit(accountId: string): void {
  const now = Date.now();
  const minute = minuteQueries.consume(accountId, QUERY_LIMITS.perMinute, now);
  if (!minute.allowed) {
    const retryAfterSeconds = Math.max(1, minute.resetAfterSeconds);
    throw new HttpsError("resource-exhausted", `Too many requests. Try again in ${retryAfterSeconds}s.`, { retryAfterSeconds });
  }
  // A refused query does not count against the longer windows.
  const hour = hourQueries.consume(accountId, QUERY_LIMITS.perHour, now);
  const long = hour.allowed ? dayQueries.consume(accountId, QUERY_LIMITS.perDay, now) : hour;
  if (!long.allowed) {
    // No retryAfterSeconds: this wait is too long for the page to sit out.
    const minutes = Math.max(1, Math.ceil(long.resetAfterSeconds / 60));
    const wait = minutes < 120 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${Math.ceil(minutes / 60)} hours`;
    throw new HttpsError("resource-exhausted", `This account has loaded too many reports. Try again in ${wait}.`);
  }
}

/**
 * An error meant for the caller passes. Anything else is logged by its text only
 * (a raw Google error can hold an access token) and becomes "try again".
 */
function toCallerError(error: unknown, context: Record<string, unknown>): HttpsError {
  if (error instanceof HttpsError) return error;
  logger.error("[account-report] failed", {
    ...context,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  return new HttpsError("unavailable", "We could not load your report. Please try again in a moment.");
}

type ReportInput = Pick<ReportScope, "history" | "endDay"> & { timeZone: string };

function parseInput(data: unknown, nowMs: number): ReportInput {
  const { history, endDay, timeZone } = (data ?? {}) as Partial<Record<keyof AccountReportRequest, unknown>>;
  if (typeof history !== "string" || !Object.hasOwn(HISTORY_DAYS, history)) {
    throw new HttpsError("invalid-argument", "history must be \"short\" or \"long\"");
  }
  const zone = isValidTimeZone(timeZone) ? timeZone : "UTC";
  const hasEndDay = endDay !== undefined && endDay !== null;
  if (hasEndDay && !isPastOrCurrentDay(endDay, zone, nowMs)) {
    throw new HttpsError("invalid-argument", "endDay must be a day that has begun, as YYYY-MM-DD");
  }
  return { history: history as ReportInput["history"], endDay: hasEndDay ? endDay as string : null, timeZone: zone };
}

/** Throws when the rollup state or the history cannot be read: never partial numbers. */
async function loadReport(accountId: string, input: ReportInput, nowMs: number): Promise<AccountReport> {
  const [rollup, plan] = await Promise.all([readRollupSettings(), getUserTierDetailed(accountId)]);
  if (!rollup) throw new Error("The rollup has no state");

  const planDays = Math.round((nowMs - planHistoryFloorMs(plan, nowMs)) / DAY_MS);
  const scope: ReportScope = { history: input.history, endDay: input.endDay, dataThroughMs: rollup.dataThrough, nowMs, planDays };
  const range = readRange(scope);
  const history = range && await readReportHistory({
    ...range,
    accountId,
    history: input.history,
    memoryOnly: input.endDay !== null || plan.failedOpen,
    dataThroughMs: rollup.dataThrough,
    beforeQuery: () => enforceQueryLimit(accountId),
  });
  return buildAccountReport(history, scope, input.timeZone);
}

/**
 * Owner, editor or viewer of the account. Guests of a shared folder are refused:
 * the answer covers every check of the account.
 */
export const getAccountReport = onCall({
  cors: true,
  maxInstances: 10,
  memory: "512MiB",
  timeoutSeconds: 60,
  // The plan lookup refreshes a stale tier from Clerk.
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request): Promise<AccountReportResponse> => {
  // Per signed in person, and before the access reads.
  if (request.auth) enforceRateLimit(request.auth.uid);
  const accountId = await resolveAccountId(request, "read").catch((error) => {
    throw toCallerError(error, { step: "access", actorUid: request.auth?.uid });
  });
  const nowMs = Date.now();
  const input = parseInput(request.data, nowMs);
  try {
    return { success: true, data: await loadReport(accountId, input, nowMs) };
  } catch (error) {
    throw toCallerError(error, { accountId, history: input.history, endDay: input.endDay });
  }
});
