// ============================================================================
// QUIET DAYS (pure rules)
//
// Which days of a history window need no scan of check_history_new, because
// the daily tables already say all there is to know about them.
//
// check_history_new bills a whole day partition per day read, whatever the
// filters. Most checks are up all day on most days, so:
//
// - ?status=offline needs only the days that hold a row that is not online.
//   total_checks counts EVERY row of the day and online_checks the online ones,
//   so equal numbers mean there is no other row: no confirmed or unconfirmed
//   failure, none in maintenance, no blocked probe.
// - stats need, for a day like that, its counts and its response times.
//
// A day without a usable fact is scanned, so a gap in a daily table costs
// bytes, never a wrong answer. Queries are in bigquery-quiet-days.ts.
// ============================================================================

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * A daily fact is final when it was computed this long after its day STARTED:
 * the day plus 2 hours, the margin of the rollups. The insert buffer drops a
 * row it could not store within 10 minutes, so nothing lands later than that.
 */
export const QUIET_DAY_CLOSED_AFTER_MS = 26 * HOUR_MS;

/** How far back a stats window looks for the state it opens with, as in getCheckStats. */
export const STATS_SEED_LOOKBACK_MS = 7 * DAY_MS;

/** With fewer whole days than this, the facts cost about what they save. */
const MIN_WHOLE_DAYS = 3;

/** One closed UTC day of one check. A day that is not closed must not be passed in. */
export interface ClosedDay {
  /** 'YYYY-MM-DD' */
  day: string;
  /** Every stored row of the day. */
  total: number;
  /** Rows with an online status. */
  online: number;
  /** Good answers with a response time, from check_report_daily. Null when that table has no closed row. */
  samples: number | null;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

/** Half open, UTC ms: [startMs, endMs). */
export interface ScanRange {
  startMs: number;
  endMs: number;
}

export interface StatsScanPlan {
  ranges: ScanRange[];
  /** Days taken from the facts instead of a scan. */
  skipped: ClosedDay[];
  /** Moments the check is known to be online at: where a skipped stretch of time begins. */
  onlineAtMs: number[];
}

const dayStartOf = (ms: number): number => Math.floor(ms / DAY_MS) * DAY_MS;
const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** True when the window is long enough for the facts to be worth a query. */
export function worthReadingFacts(startMs: number, endMs: number): boolean {
  const firstWhole = Math.ceil(startMs / DAY_MS) * DAY_MS;
  return dayStartOf(endMs) - firstWhole >= MIN_WHOLE_DAYS * DAY_MS;
}

/** Every row of the day is online, and there is at least one. */
const isQuiet = (d: ClosedDay | undefined): boolean => d !== undefined && d.total > 0 && d.total === d.online;

const byDay = (facts: ClosedDay[]): Map<string, ClosedDay> => new Map(facts.map((f) => [f.day, f]));

/** Adjacent ranges become one, so the query stays short. */
function addRange(ranges: ScanRange[], startMs: number, endMs: number): void {
  const last = ranges[ranges.length - 1];
  if (last && last.endMs >= startMs) last.endMs = Math.max(last.endMs, endMs);
  else ranges.push({ startMs, endMs });
}

/** The parts of [startMs, endMs] that can hold an offline row. Never empty for a valid window. */
export function planOfflineScan(startMs: number, endMs: number, facts: ClosedDay[]): ScanRange[] {
  const known = byDay(facts);
  const ranges: ScanRange[] = [];
  for (let d = dayStartOf(startMs); d <= endMs; d += DAY_MS) {
    if (!isQuiet(known.get(dayKey(d)))) addRange(ranges, Math.max(d, startMs), d + DAY_MS);
  }
  return ranges;
}

/**
 * The sum of the response times of a quiet day, or null when the facts do not
 * give it exactly.
 *
 * - samples counts a part of the rows with a response time, so samples equal to
 *   total means every row has one, and avg * total is their sum.
 * - Response times are whole milliseconds except for ping. Only a whole sum is
 *   taken: it is exact after rounding, where a fraction would carry float noise.
 */
export function exactResponseSum(d: ClosedDay): number | null {
  if (d.samples !== d.total || d.avgMs === null || d.minMs === null || d.maxMs === null) return null;
  const sum = d.avgMs * d.total;
  const whole = Math.round(sum);
  return Math.abs(sum - whole) < 1e-6 ? whole : null;
}

/**
 * What a stats query must scan for [startMs, endMs], or null when the facts
 * save nothing.
 *
 * A day is skipped only when the day before it is quiet too. Time belongs to
 * the row before it, so an outage that is open at midnight runs until the first
 * row of the next day, and only a scan knows when that was.
 *
 * `wholeFromMs`: raw rows before this moment may have been purged, while the
 * daily tables still count them. Facts of those days are not used.
 */
export function planStatsScan(
  startMs: number,
  endMs: number,
  facts: ClosedDay[],
  wholeFromMs: number,
): StatsScanPlan | null {
  const known = byDay(facts.filter((f) => Date.parse(f.day) >= wholeFromMs));
  const at = (d: number): ClosedDay | undefined => known.get(dayKey(d));

  const firstDay = dayStartOf(startMs);
  const lastDay = dayStartOf(endMs);
  const ranges: ScanRange[] = [];
  const skipped: ClosedDay[] = [];
  const onlineAtMs: number[] = [];

  // The state the window opens with is that of the last row before it. The rest
  // of the first day is in the same partition, so it is always read.
  const dayBefore = at(firstDay - DAY_MS);
  if (isQuiet(dayBefore)) {
    onlineAtMs.push(firstDay);
    addRange(ranges, firstDay, firstDay + DAY_MS);
  } else if (dayBefore && dayBefore.total > 0) {
    addRange(ranges, firstDay - DAY_MS, firstDay + DAY_MS);
  } else {
    addRange(ranges, startMs - STATS_SEED_LOOKBACK_MS, firstDay + DAY_MS);
  }

  for (let d = firstDay + DAY_MS; d <= lastDay; d += DAY_MS) {
    const fact = at(d);
    // The day the window ends in is never whole.
    if (fact && d < lastDay && isQuiet(fact) && isQuiet(at(d - DAY_MS)) && exactResponseSum(fact) !== null) {
      skipped.push(fact);
      onlineAtMs.push(d);
    } else {
      addRange(ranges, d, d + DAY_MS);
    }
  }
  return skipped.length > 0 ? { ranges, skipped, onlineAtMs } : null;
}

/** What a stats scan returns for the ranges of a plan. Durations cover the whole window. */
export interface ScannedStats {
  totalChecks: number;
  onlineChecks: number;
  offlineChecks: number;
  responseSampleCount: number;
  responseSum: number;
  minResponseTime: number | null;
  maxResponseTime: number | null;
  totalDurationMs: number;
  offlineDurationMs: number;
}

/** Scan plus skipped days, in the shape of getCheckStats. No data reads as 0. */
export function combineStats(scan: ScannedStats, skipped: ClosedDay[]) {
  let { totalChecks, onlineChecks, responseSampleCount, responseSum } = scan;
  let min = scan.minResponseTime ?? Infinity;
  let max = scan.maxResponseTime ?? 0;
  for (const d of skipped) {
    totalChecks += d.total;
    onlineChecks += d.online;
    responseSampleCount += d.total;
    responseSum += exactResponseSum(d) ?? 0;
    min = Math.min(min, d.minMs ?? Infinity);
    max = Math.max(max, d.maxMs ?? 0);
  }
  const onlineDurationMs = scan.totalDurationMs - scan.offlineDurationMs;
  return {
    totalChecks,
    onlineChecks,
    offlineChecks: scan.offlineChecks,
    uptimePercentage: scan.totalDurationMs > 0 ? (onlineDurationMs / scan.totalDurationMs) * 100 : 0,
    totalDurationMs: scan.totalDurationMs,
    onlineDurationMs,
    offlineDurationMs: scan.offlineDurationMs,
    responseSampleCount,
    avgResponseTime: responseSampleCount > 0 ? responseSum / responseSampleCount : 0,
    minResponseTime: Number.isFinite(min) ? min : 0,
    maxResponseTime: max,
  };
}

/**
 * The ranges as a WHERE condition. Each bound is its own parameter: BigQuery
 * prunes partitions on those, and does not on DATE(timestamp) IN UNNEST(@days).
 */
export function rangeCondition(ranges: ScanRange[]): { sql: string; params: Record<string, Date> } {
  const params: Record<string, Date> = {};
  const parts = ranges.map((r, i) => {
    params[`from${i}`] = new Date(r.startMs);
    params[`until${i}`] = new Date(r.endMs);
    return `(timestamp >= @from${i} AND timestamp < @until${i})`;
  });
  return { sql: `(${parts.join(' OR ')})`, params };
}
