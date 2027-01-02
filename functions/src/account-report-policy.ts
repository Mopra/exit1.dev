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
//
// The daily facts (why, held back, how fast) are extra. Days and whole checks can
// be missing from them, so a check without facts has no such field at all: that
// is "we do not know", never "there were none".
// ============================================================================

import type { AccountReport, AccountReportRequest, CauseCode, OutageFacts, ReportCheckData, ReportSpan, SpanState } from "./account-report-types";
import { httpStatus } from "./report-cause";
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

/**
 * End of the days that none of the rollups writes again, a UTC midnight. Each run
 * rewrites every day after its own completeThrough. Null while one has none.
 */
export function closedEnd(rollups: Array<{ completeThrough?: string | null }>): number | null {
  const ends = rollups.map(({ completeThrough }) => (completeThrough ? utcDayStart(completeThrough) + DAY_MS : NaN));
  const end = Math.min(...ends);
  return Number.isFinite(end) ? end : null;
}

// ── Rows to spans ───────────────────────────────────────────────────────────

/** One check's rows of check_sla_daily. Days count from 1970-01-01. */
export interface ReportRow {
  checkId: string;
  /** Null when only check_report_daily has rows: such a check is no part of the report. */
  firstDay: number | null;
  lastDay: number | null;
  /** Empty when no day between the first and the last is missing. */
  daysWithRows: number[];
  /** Days covered only up to a moment before midnight. */
  partialDays: Array<{ day: number; coveredToMs: number }>;
  segments: SlaSegment[];
  // From check_report_daily. All empty without it.
  outages: StoredOutage[];
  /** When each held alarm began. */
  held: number[];
  speedDays: Array<{ day: number; typicalMs: number; slowMs: number | null; firstBytePercent: number | null }>;
}

/** An outage as check_report_daily stores it. */
export interface StoredOutage {
  startMs: number;
  firstFailureMs: number | null;
  cause: CauseCode;
  statusCode: number | null;
  region: string | null;
  peerRegion: string | null;
  peerStatus: string | null;
  peerCheckedMs: number | null;
  alertSent: boolean | null;
  ips: string[];
  org: string | null;
  cdn: string | null;
}

/** One entry per UTC day of the history, null where it was not measured. */
interface SpeedHistory {
  typicalMs: (number | null)[];
  slowMs: (number | null)[];
  firstBytePercent: (number | null)[];
}

export interface CheckHistory extends Omit<ReportCheckData, "speed"> {
  speed?: SpeedHistory;
}

/** What is cached: times in ms after startMs, free of any time zone. */
export interface ReportHistory extends ReportRange {
  checks: Record<string, CheckHistory>;
  /** How far the daily facts go. Null: they were not read. */
  factsThroughMs: number | null;
}

const STATE_CODES: Record<SlaSegmentState, SpanState> = { down: "d", maintenance: "m", blocked: "b", no_data: "n" };

/** The days that have a row, in order. */
function daysOf({ firstDay, lastDay, daysWithRows }: ReportRow): number[] {
  if (firstDay === null || lastDay === null) return [];
  if (daysWithRows.length > 0) return [...daysWithRows].sort((a, b) => a - b);
  return Array.from({ length: lastDay - firstDay + 1 }, (_, i) => firstDay + i);
}

/**
 * The closed and the open days of each check as one row, as if one query had read
 * the whole range. Closed rows can begin before the range, from when the day before
 * was the first: those days are left out.
 */
export function joinReportRows(closed: ReportRow[], open: ReportRow[], range: ReportRange): ReportRow[] {
  const firstDay = range.startMs / DAY_MS;
  const parts = new Map<string, ReportRow[]>();
  for (const row of [...closed, ...open]) parts.set(row.checkId, [...(parts.get(row.checkId) ?? []), row]);
  return [...parts].map(([checkId, rows]): ReportRow => {
    const days = [...new Set(rows.flatMap(daysOf))].filter((day) => day >= firstDay).sort((a, b) => a - b);
    return {
      checkId,
      firstDay: days[0] ?? null,
      lastDay: days.at(-1) ?? null,
      daysWithRows: days,
      partialDays: rows.flatMap((r) => r.partialDays),
      segments: rows.flatMap((r) => r.segments),
      outages: rows.flatMap((r) => r.outages),
      held: rows.flatMap((r) => r.held).filter((ms) => ms >= range.startMs),
      speedDays: rows.flatMap((r) => r.speedDays).filter((s) => s.day >= firstDay),
    };
  });
}

/** The time in the range that no row covers. */
function uncovered(row: ReportRow, range: ReportRange): SlaSegment[] {
  const coveredTo = new Map(row.partialDays.map((p) => [p.day, p.coveredToMs]));
  const days = daysOf(row);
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
export function keepNewest(spans: ReportSpan[], limit: number, lengthMs: number): Pick<ReportCheckData, "spans" | "truncatedBefore"> {
  if (spans.length <= limit) return { spans };
  const kept = spans.slice(spans.length - (limit - 1));
  let cut = kept.length > 0 ? kept[0][1] : lengthMs;
  if (kept.length > 0 && kept[0][0] === "n") cut = kept.shift()![2];
  return { spans: [["n", 0, cut], ...kept], truncatedBefore: cut };
}

function toFacts(o: StoredOutage, startMs: number): OutageFacts {
  const asked = o.peerRegion !== null && (o.peerStatus === "online" || o.peerStatus === "offline");
  return {
    start: o.startMs - startMs,
    firstFailure: o.firstFailureMs === null ? null : o.firstFailureMs - startMs,
    cause: o.cause,
    statusCode: httpStatus(o.statusCode),
    region: o.region,
    peer: asked
      ? { region: o.peerRegion!, agreed: o.peerStatus === "offline", at: o.peerCheckedMs === null ? null : o.peerCheckedMs - startMs }
      : null,
    alertSent: o.alertSent,
    ips: o.ips,
    org: o.org,
    cdn: o.cdn,
  };
}

/** Facts belong to a down span that starts at the same ms. Any other outage is one the page does not show. */
function factsOf(row: ReportRow, spans: ReportSpan[], startMs: number): OutageFacts[] {
  const byStart = new Map(row.outages.map((o) => [o.startMs - startMs, o]));
  return spans.flatMap(([state, start]) => {
    const outage = state === "d" ? byStart.get(start) : undefined;
    return outage ? [toFacts(outage, startMs)] : [];
  });
}

function speedOf(row: ReportRow, range: ReportRange): SpeedHistory | undefined {
  if (row.speedDays.length === 0) return undefined;
  const firstDay = range.startMs / DAY_MS;
  const length = Math.ceil((range.endMs - range.startMs) / DAY_MS);
  const byDay = new Map(row.speedDays.map((s) => [s.day - firstDay, s]));
  const column = (pick: (s: ReportRow["speedDays"][number]) => number | null) =>
    Array.from({ length }, (_, i) => { const s = byDay.get(i); return s ? pick(s) : null; });
  // An answer within half a millisecond is stored as 0, which would read as "not measured".
  const shown = (ms: number | null) => (ms === null ? null : Math.max(1, ms));
  return {
    typicalMs: column((s) => shown(s.typicalMs)),
    slowMs: column((s) => shown(s.slowMs)),
    firstBytePercent: column((s) => s.firstBytePercent),
  };
}

export function toReportHistory(all: ReportRow[], range: ReportRange, factsThroughMs: number | null): ReportHistory {
  const rows = all.filter((row) => row.firstDay !== null);
  const allSpans = rows.map((row) => toSpans(row, range));
  const limit = spanLimit(allSpans.map((s) => s.length));
  const toCheck = (row: ReportRow, i: number): CheckHistory => {
    const check = keepNewest(allSpans[i], limit, range.endMs - range.startMs);
    const outages = factsOf(row, check.spans, range.startMs);
    const held = [...new Set(row.held)].sort((a, b) => a - b).map((ms) => ms - range.startMs);
    const speed = speedOf(row, range);
    return {
      ...check,
      ...(outages.length > 0 ? { outages } : {}),
      ...(held.length > 0 ? { held } : {}),
      ...(speed ? { speed } : {}),
    };
  };
  return { ...range, factsThroughMs, checks: Object.fromEntries(rows.map((row, i) => [row.checkId, toCheck(row, i)])) };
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

/** A median of a few days says little. */
const MIN_SHARE_DAYS = 4;

/** The middle share of the newest `days` entries, 0 to 1. Null when they reach past the history, or too few are measured. */
function medianShare(percents: (number | null)[], days: number): number | null {
  if (percents.length < days) return null;
  const sorted = percents.slice(-days).filter((p): p is number => p !== null).sort((a, b) => a - b);
  if (sorted.length < MIN_SHARE_DAYS) return null;
  return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 200;
}

/** The UTC days whose noon lies in the cut, as the browser places them on local days. */
function cutSpeed(speed: SpeedHistory, history: ReportRange, fromMs: number, toMs: number): ReportCheckData["speed"] {
  const first = Math.ceil((fromMs - DAY_MS / 2) / DAY_MS);
  // Today counts before its noon too.
  const end = Math.ceil(toMs / DAY_MS);
  const typicalMs = speed.typicalMs.slice(first, end);
  if (typicalMs.every((ms) => ms === null)) return undefined;
  const shares = speed.firstBytePercent.slice(first, end);
  return {
    firstUtcDay: utcDay(history.startMs + first * DAY_MS),
    typicalMs,
    slowMs: speed.slowMs.slice(first, end),
    firstByte: { d7: medianShare(shares, 7), d30: medianShare(shares, 30), d90: medianShare(shares, 90) },
  };
}

/** Cuts a check to [fromMs, toMs) of the history and counts from fromMs. */
function cutCheck(check: CheckHistory, history: ReportRange, fromMs: number, toMs: number): ReportCheckData {
  const spans: ReportSpan[] = [];
  for (const [state, start, end] of check.spans) {
    const a = Math.max(start, fromMs);
    const b = Math.min(end, toMs);
    if (b > a) spans.push([state, a - fromMs, b - fromMs]);
  }
  const truncatedBefore = Math.min(check.truncatedBefore ?? 0, toMs) - fromMs;
  // Times before fromMs: an outage that runs in has lost its start, and an alarm belongs to an earlier report.
  const inside = (ms: number) => ms >= fromMs && ms < toMs;
  const back = (ms: number | null) => (ms === null ? null : ms - fromMs);
  const outages = check.outages?.filter((o) => inside(o.start)).map((o): OutageFacts => ({
    ...o,
    start: o.start - fromMs,
    firstFailure: back(o.firstFailure),
    peer: o.peer && { ...o.peer, at: back(o.peer.at) },
  }));
  const held = check.held?.filter(inside).map((ms) => ms - fromMs);
  const speed = check.speed && cutSpeed(check.speed, history, fromMs, toMs);
  return {
    spans,
    ...(truncatedBefore > 0 ? { truncatedBefore } : {}),
    ...(outages?.length ? { outages } : {}),
    ...(held?.length ? { held } : {}),
    ...(speed ? { speed } : {}),
  };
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
    for (const [id, check] of Object.entries(history.checks)) checks[id] = cutCheck(check, history, fromMs, toMs);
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
    ...(history && history.factsThroughMs !== null ? { factsThroughMs: history.factsThroughMs } : {}),
  };
}
