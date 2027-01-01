// ============================================================================
// ACCOUNT REPORT RULES (pure)
//
// What the Reports page gets for a whole account: per check, the spans in which
// it was not up, and the local days they are shown on. Names, folders, periods
// and wording belong to the browser.
//
// Two steps, because the time zone comes last:
// 1. toReportHistory: rows of check_sla_daily to spans. Knows no time zone, so
//    colleagues in different zones share one cached answer.
// 2. buildAccountReport: cuts those spans to the reader's local days and to the
//    account's plan. It runs on every call, also on a cached answer, so a
//    downgrade counts at once.
//
// The states are those of SLA reporting (sla-math.ts). A missing day, the time
// before the first row and the time after a row's covered_to_ms are no data.
// ============================================================================

import type { AccountReport, AccountReportRequest, ReportCheckData, ReportSpan, SpanState } from "./account-report-types";
import { sliceBounds, type SliceBounds } from "./report-policy";
import { stitchSegments, type SlaSegment, type SlaSegmentState } from "./sla-math";
import { localMsOf, utcDay, utcDayStart } from "./sla-time";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Local days per answer, today included. */
export const HISTORY_DAYS: Record<AccountReportRequest["history"], number> = { short: 62, long: 181 };

/** The largest account on 2027-01-01 has 701 checks and 10,216 spans. */
export const MAX_SPANS_PER_CHECK = 5_000;
export const MAX_SPANS_PER_ACCOUNT = 30_000;

// ── Request ─────────────────────────────────────────────────────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day that has begun in the reader's zone. */
export function isPastOrCurrentDay(day: unknown, timeZone: string, nowMs: number): day is string {
  if (typeof day !== "string" || !DAY_RE.test(day)) return false;
  const ms = utcDayStart(day);
  return Number.isFinite(ms) && utcDay(ms) === day && day <= utcDay(localMsOf(nowMs, timeZone));
}

// ── Range ───────────────────────────────────────────────────────────────────

export interface ReportScope {
  history: AccountReportRequest["history"];
  /** Last local day. Null: the one the data ends in. */
  endDay: string | null;
  dataThroughMs: number;
  nowMs: number;
  /** How many days the plan of the account's OWNER keeps. */
  planDays: number;
}

/** UTC time to read. startMs is a UTC midnight. */
export interface ReportRange {
  startMs: number;
  endMs: number;
}

/** The UTC day the plan's limit falls in counts whole. */
const planStartMs = (scope: ReportScope): number => utcDayStart(utcDay(scope.nowMs - scope.planDays * DAY_MS));

/**
 * The oldest local day the plan shows: today and `planDays` whole days before
 * it, in every zone. Counted from the reader's today, not from the end of the
 * data, so a late rollup never shows older days.
 */
const firstPlanDay = (scope: ReportScope, timeZone: string): string =>
  utcDay(utcDayStart(utcDay(localMsOf(scope.nowMs, timeZone))) - scope.planDays * DAY_MS);

/**
 * The time to read so that the local days of every time zone fit in it, cut to
 * the plan. Null when the plan keeps nothing of it.
 *
 * The plan gets one UTC day of slack here, because firstPlanDay can begin up to
 * a day before planStartMs. The slack is only read: localDays leaves it out.
 */
export function readRange(scope: ReportScope): ReportRange | null {
  const { endDay, dataThroughMs } = scope;
  // A local day ends 10 (UTC+14) to 36 (UTC-12) hours after its date begins in UTC.
  const dayEnd = (hours: number) => (endDay === null ? dataThroughMs : Math.min(dataThroughMs, utcDayStart(endDay) + hours * HOUR_MS));
  // Two hours of room: both ends of the range can lie in a day of 25 hours.
  const firstMs = dayEnd(10) - HISTORY_DAYS[scope.history] * DAY_MS - 2 * HOUR_MS;
  const startMs = Math.max(utcDayStart(utcDay(firstMs)), planStartMs(scope) - DAY_MS);
  const endMs = dayEnd(36);
  return startMs < endMs ? { startMs, endMs } : null;
}

// ── Rows to spans ───────────────────────────────────────────────────────────

/** One check's rows of check_sla_daily. Days count from 1970-01-01. */
export interface ReportRow {
  checkId: string;
  firstDay: number;
  lastDay: number;
  /** Empty when no day between the first and the last is missing. */
  daysWithRows: number[];
  /** Days covered only up to a moment before midnight. */
  partialDays: Array<{ day: number; coveredToMs: number }>;
  segments: SlaSegment[];
}

/** What is cached: spans in ms after startMs, free of any time zone. */
export interface ReportHistory extends ReportRange {
  checks: Record<string, ReportCheckData>;
}

const STATE_CODES: Record<SlaSegmentState, SpanState> = { down: "d", maintenance: "m", blocked: "b", no_data: "n" };

/** The time in the range that no row covers. */
function uncovered(row: ReportRow, range: ReportRange): SlaSegment[] {
  const coveredTo = new Map(row.partialDays.map((p) => [p.day, p.coveredToMs]));
  const days = row.daysWithRows.length > 0
    ? [...row.daysWithRows].sort((a, b) => a - b)
    : Array.from({ length: row.lastDay - row.firstDay + 1 }, (_, i) => row.firstDay + i);
  const out: SlaSegment[] = [];
  let from = range.startMs;
  for (const day of days) {
    const dayStart = day * DAY_MS;
    if (dayStart > from) out.push({ state: "no_data", startMs: from, endMs: dayStart });
    from = Math.max(from, Math.min(coveredTo.get(day) ?? Infinity, dayStart + DAY_MS));
  }
  out.push({ state: "no_data", startMs: from, endMs: range.endMs });
  return out;
}

function toSpans(row: ReportRow, range: ReportRange): ReportSpan[] {
  const clipped = [...row.segments, ...uncovered(row, range)]
    .map((s) => ({ ...s, startMs: Math.max(s.startMs, range.startMs), endMs: Math.min(s.endMs, range.endMs) }))
    .filter((s) => s.endMs > s.startMs);
  const out: ReportSpan[] = [];
  let from = range.startMs;
  for (const s of stitchSegments(clipped)) {
    // The rollup never writes overlapping segments. If it did, time must still count once.
    const startMs = Math.max(s.startMs, from);
    if (s.endMs <= startMs) continue;
    out.push([STATE_CODES[s.state] ?? "n", startMs - range.startMs, s.endMs - range.startMs]);
    from = s.endMs;
  }
  return out;
}

/**
 * How many spans each check may keep. Over the account's cap only the checks
 * with the most spans lose some, so a check that flaps hides no other check.
 */
export function spanLimit(counts: number[]): number {
  const fits = (limit: number) => counts.reduce((sum, n) => sum + Math.min(n, limit), 0) <= MAX_SPANS_PER_ACCOUNT;
  if (fits(MAX_SPANS_PER_CHECK)) return MAX_SPANS_PER_CHECK;
  let low = 1;
  let high = MAX_SPANS_PER_CHECK;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return low;
}

/** Keeps the newest spans. Everything before them becomes one span without data. */
export function keepNewest(spans: ReportSpan[], limit: number, lengthMs: number): ReportCheckData {
  if (spans.length <= limit) return { spans };
  const kept = spans.slice(spans.length - (limit - 1));
  let cut = kept.length > 0 ? kept[0][1] : lengthMs;
  if (kept.length > 0 && kept[0][0] === "n") cut = kept.shift()![2];
  return { spans: [["n", 0, cut], ...kept], truncatedBefore: cut };
}

export function toReportHistory(rows: ReportRow[], range: ReportRange): ReportHistory {
  const spans = rows.map((row) => toSpans(row, range));
  const limit = spanLimit(spans.map((s) => s.length));
  return {
    ...range,
    checks: Object.fromEntries(rows.map((row, i) => [row.checkId, keepNewest(spans[i], limit, range.endMs - range.startMs)])),
  };
}

// ── Answer ──────────────────────────────────────────────────────────────────

/** The reader's local days, oldest first, none older than the plan shows. */
function localDays(scope: ReportScope, timeZone: string): SliceBounds[] {
  const count = HISTORY_DAYS[scope.history];
  const range = readRange(scope);
  if (!range) return [];
  const first = firstPlanDay(scope, timeZone);
  return sliceBounds({ startMs: range.endMs - (count + 3) * DAY_MS, endMs: range.endMs, limitedBy: null }, "day", timeZone)
    .filter((d) => scope.endDay === null || d.day <= scope.endDay)
    .slice(-count)
    .filter((d) => d.day >= first);
}

/** Cuts a check to [fromMs, toMs) of the history and counts from fromMs. */
function cutCheck(check: ReportCheckData, fromMs: number, toMs: number): ReportCheckData {
  const spans: ReportSpan[] = [];
  for (const [state, start, end] of check.spans) {
    const a = Math.max(start, fromMs);
    const b = Math.min(end, toMs);
    if (b > a) spans.push([state, a - fromMs, b - fromMs]);
  }
  const truncatedBefore = Math.min(check.truncatedBefore ?? 0, toMs) - fromMs;
  return { spans, ...(truncatedBefore > 0 ? { truncatedBefore } : {}) };
}

/**
 * The answer of getAccountReport. `history` is null when nothing was read
 * because the plan keeps nothing of the range; the answer then has no days.
 */
export function buildAccountReport(
  history: ReportHistory | null,
  scope: ReportScope,
  timeZone: string,
): AccountReport {
  const days = localDays(scope, timeZone);
  const startMs = days.length > 0 ? days[0].fullStartMs : planStartMs(scope);
  const lastEndMs = days.length > 0 ? days[days.length - 1].fullEndMs : startMs;
  const checks: Record<string, ReportCheckData> = {};
  if (history && days.length > 0) {
    const fromMs = startMs - history.startMs;
    const toMs = Math.min(lastEndMs, scope.dataThroughMs) - history.startMs;
    for (const [id, check] of Object.entries(history.checks)) checks[id] = cutCheck(check, fromMs, toMs);
  }
  return {
    v: 1,
    timeZone,
    historyStartMs: startMs,
    dataThroughMs: scope.dataThroughMs,
    days: days.map((d) => d.day),
    dayStartsMs: [...days.map((d) => d.fullStartMs), lastEndMs],
    planDays: scope.planDays,
    limitedByPlan: days.length < HISTORY_DAYS[scope.history],
    checks,
  };
}
