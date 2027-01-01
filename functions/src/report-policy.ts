// ============================================================================
// REPORT RULES (pure)
//
// What the Reports page says about one check over any range: uptime, outages,
// downtime and response time, as totals and per hour or local day.
//
// The uptime rules are those of SLA reporting (sla-math.ts), which badges and
// status pages follow too: uptime = up / (up + down). Maintenance, blocked and
// no-data time are in neither, and are reported beside it. Nothing measured is
// null, never 0.
// ============================================================================

import { aggregateCheck, type SlaDailyRow, type SlaSegment, type SlaTotals } from "./sla-math";
import { localMsOf, utcDay, utcDayStart, zonedMidnightToUtc, zoneOffsetMs } from "./sla-time";
import { uptimePercentage, type UptimeSpan } from "./time-weighted-uptime-sql";
import type { RawResponseRead } from "./report-sql";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Ranges up to this long are shown per hour, longer ones per local day. */
const HOURLY_MAX_MS = 36 * HOUR_MS;

/**
 * Days with failures are read again from raw history, about 6 MB each. Half of
 * all checks have at most 4 in 90 days and 94% at most 31 (2027-01-01). This
 * covers a 90 day range whole; past it the oldest ones go without a response time.
 */
export const MAX_REREAD_DAYS = 92;

/** A range that ends this close to now ends now: the browser's clock is not ours. */
const NOW_MARGIN_MS = 10 * 60 * 1000;

// ── Range ───────────────────────────────────────────────────────────────────

export interface ReportWindow {
  startMs: number;
  /** Equal to startMs when nothing of the range can be read. */
  endMs: number;
  /** What moved the start: the plan's history length, or the check's creation. */
  limitedBy: "plan" | "created" | null;
}

/**
 * The part of the asked range an account may read. The UTC day the plan's limit
 * falls in counts whole, as the nightly purge keeps it whole.
 */
export function resolveReportWindow(input: {
  startDate: number;
  endDate: number;
  nowMs: number;
  planFloorMs: number;
  createdAtMs: number | null;
}): ReportWindow {
  const planStart = utcDayStart(utcDay(input.planFloorMs));
  const created = input.createdAtMs ?? -Infinity;
  const startMs = Math.max(input.startDate, planStart, created);
  return {
    startMs,
    endMs: Math.max(startMs, Math.min(input.endDate, input.nowMs)),
    limitedBy: startMs <= input.startDate ? null : created >= planStart ? "created" : "plan",
  };
}

/** How wide a bar of the chart is. Tabs from before `report` also cut their bars by it. */
export function reportBucketSizeMs(startMs: number, endMs: number): number {
  const spanMs = endMs - startMs;
  if (spanMs <= HOURLY_MAX_MS) return HOUR_MS;
  if (spanMs <= 14 * DAY_MS) return DAY_MS;
  if (spanMs <= 180 * DAY_MS) return 7 * DAY_MS;
  return 30 * DAY_MS;
}

export type ReportUnit = "hour" | "day";

export const reportUnit = ({ startMs, endMs }: ReportWindow): ReportUnit =>
  endMs - startMs <= HOURLY_MAX_MS ? "hour" : "day";

/** One hour or local day of the range. */
export interface SliceBounds {
  /** Local day, 'YYYY-MM-DD'. */
  day: string;
  /** The whole hour or day, also where the range covers only a part of it. */
  fullStartMs: number;
  fullEndMs: number;
}

/** The hours or local days a range touches, in order. A day is 23 or 25 hours when the clocks change. */
export function sliceBounds(window: ReportWindow, unit: ReportUnit, timeZone: string): SliceBounds[] {
  const { startMs, endMs } = window;
  const out: SliceBounds[] = [];
  if (endMs <= startMs) return out;

  if (unit === "hour") {
    // Local hours: some zones are 30 or 45 minutes off UTC.
    const offset = zoneOffsetMs(startMs, timeZone);
    for (let t = Math.floor((startMs + offset) / HOUR_MS) * HOUR_MS - offset; t < endMs; t += HOUR_MS) {
      out.push({ day: utcDay(localMsOf(t, timeZone)), fullStartMs: t, fullEndMs: t + HOUR_MS });
    }
    return out;
  }

  const midnight = (localDayMs: number) => {
    const d = new Date(localDayMs);
    return zonedMidnightToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), timeZone);
  };
  let local = utcDayStart(utcDay(localMsOf(startMs, timeZone)));
  for (let from = midnight(local); from < endMs; local += DAY_MS) {
    const to = midnight(local + DAY_MS);
    // A zone that skipped a whole date gives an empty day.
    if (to > from) out.push({ day: utcDay(local), fullStartMs: from, fullEndMs: to });
    from = to;
  }
  return out;
}

// ── Response time ───────────────────────────────────────────────────────────

/** The checks of one hour, or of one UTC day. */
export interface ResponsePoint {
  startMs: number;
  totalChecks: number;
  onlineChecks: number;
  offlineChecks: number;
  /** Answers behind avgMs. */
  samples: number;
  avgMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  /** The day had failures and was not read again, so its average is unknown. */
  unread?: true;
}

const positive = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function toPoint(row: Record<string, unknown>, startMs: number, samples: number): ResponsePoint {
  const avgMs = samples > 0 ? positive(row.avg_response_time) : null;
  return {
    startMs,
    totalChecks: Number(row.total_checks) || 0,
    onlineChecks: Number(row.online_checks) || 0,
    offlineChecks: Number(row.offline_checks) || 0,
    samples: avgMs === null ? 0 : samples,
    avgMs,
    minMs: avgMs === null ? null : positive(row.min_response_time),
    maxMs: avgMs === null ? null : positive(row.max_response_time),
  };
}

/** A row of buildRawResponseSql. */
export const rawResponsePoint = (row: Record<string, unknown>, read: RawResponseRead): ResponsePoint =>
  toPoint(row, read.anchorMs + Number(row.slot) * read.slotMs, Number(row.samples) || 0);

/**
 * Splits the daily summaries into days whose average can be used and days that
 * must be read again. A summary averages failed probes too, so it holds only
 * for a day on which every check was online.
 */
export function splitSummaryDays(rows: Array<Record<string, unknown>>): { points: ResponsePoint[]; reread: string[] } {
  const points: ResponsePoint[] = [];
  const mixed: string[] = [];
  for (const row of rows) {
    const day = String(row.day);
    const online = Number(row.online_checks) || 0;
    const clean = online === Number(row.total_checks);
    const unread = !clean && online > 0;
    points.push({ ...toPoint(row, utcDayStart(day), clean ? online : 0), ...(unread ? { unread } : {}) });
    if (unread) mixed.push(day);
  }
  return { points, reread: mixed.sort().slice(-MAX_REREAD_DAYS) };
}

/**
 * Where the response times of a daily report come from: the summaries for the
 * days the rollup has closed, raw history for the open ones after them.
 */
export function planResponseRead(
  window: ReportWindow,
  rawUptime: UptimeSpan | null,
): { summaries: UptimeSpan | null; openDays: string[] } {
  const firstDayMs = utcDayStart(utcDay(window.startMs));
  const closedEndMs = Math.min(rawUptime?.startMs ?? Infinity, window.endMs);
  return {
    summaries: firstDayMs < closedEndMs ? { startMs: firstDayMs, endMs: closedEndMs } : null,
    openDays: rawUptime ? utcDaysIn(rawUptime.startMs, window.endMs) : [],
  };
}

/** UTC days that [startMs, endMs) touches. */
export function utcDaysIn(startMs: number, endMs: number): string[] {
  const out: string[] = [];
  for (let d = utcDayStart(utcDay(startMs)); d < endMs; d += DAY_MS) out.push(utcDay(d));
  return out;
}

interface ResponseSum {
  samples: number;
  sumMs: number;
  minMs: number | null;
  maxMs: number | null;
}

function sumResponses(points: ResponsePoint[]): ResponseSum {
  const total: ResponseSum = { samples: 0, sumMs: 0, minMs: null, maxMs: null };
  for (const p of points) {
    if (p.avgMs === null) continue;
    total.samples += p.samples;
    total.sumMs += p.avgMs * p.samples;
    if (p.minMs !== null) total.minMs = Math.min(total.minMs ?? Infinity, p.minMs);
    if (p.maxMs !== null) total.maxMs = Math.max(total.maxMs ?? 0, p.maxMs);
  }
  return total;
}

/**
 * Gives every point to at most one slice.
 *
 * Response times are stored per UTC day, so a local day takes the UTC day whose
 * middle falls inside it, as client reports do. A UTC day whose middle lies
 * outside the range mostly belongs to a local day that was not asked for, and is
 * left out. Two such days have nothing outside the range, so they stay:
 * - today, when the range ends now: its checks so far are all in the past;
 * - the day the check was created, when the range starts there.
 */
function placePoints(
  points: ResponsePoint[],
  bounds: SliceBounds[],
  unit: ReportUnit,
  range: { startsWithCheck: boolean; endsNow: boolean },
): Map<SliceBounds, ResponsePoint[]> {
  const out = new Map<SliceBounds, ResponsePoint[]>();
  const first = bounds[0];
  const last = bounds[bounds.length - 1];
  for (const p of points) {
    const t = p.startMs + (unit === "day" ? DAY_MS / 2 : 0);
    const slice = bounds.find((s) => t >= s.fullStartMs && t < s.fullEndMs)
      ?? (range.endsNow && last && t >= last.fullEndMs ? last : undefined)
      ?? (range.startsWithCheck && first && t < first.fullStartMs ? first : undefined);
    if (slice) out.set(slice, [...(out.get(slice) ?? []), p]);
  }
  return out;
}

const averageMs = (s: ResponseSum): number | null => (s.samples > 0 ? s.sumMs / s.samples : null);

// ── Report ──────────────────────────────────────────────────────────────────

export interface ReportSlice extends SlaTotals {
  /** Local day, 'YYYY-MM-DD'. */
  day: string;
  /** Cut to the range. */
  startMs: number;
  endMs: number;
  /** Outages that began in this slice. One already running at the range start counts in the first. */
  outages: number;
  avgResponseMs: number | null;
  responseSamples: number;
}

export interface ReportOutage {
  startMs: number;
  endMs: number;
  ongoing: boolean;
}

export interface Report {
  timeZone: string;
  startMs: number;
  endMs: number;
  limitedBy: ReportWindow["limitedBy"];
  /** First moment in the range the check was watched. Null when there is none. */
  dataStartMs: number | null;
  totals: SlaTotals;
  /** 0 to 100. Null when no up or down time was measured. */
  uptimePercentage: number | null;
  outages: ReportOutage[];
  /** Measured time per outage. Null without an outage. */
  mtbiMs: number | null;
  response: {
    avgMs: number | null;
    minMs: number | null;
    maxMs: number | null;
    samples: number;
    /** Days with answers whose response time was not read (MAX_REREAD_DAYS). */
    skippedDays: number;
  };
  checks: { total: number; online: number; offline: number };
  unit: ReportUnit;
  slices: ReportSlice[];
}

/** End of the unwatched time at the start of the range. Null when it fills the range. */
function dataStart(window: ReportWindow, segments: SlaSegment[]): number | null {
  const gap = segments.find((s) => s.state === "no_data" && s.startMs <= window.startMs);
  const from = gap ? gap.endMs : window.startMs;
  return from < window.endMs ? from : null;
}

export function buildReport(input: {
  window: ReportWindow;
  timeZone: string;
  nowMs: number;
  rows: SlaDailyRow[];
  /** One per hour for an hourly report, one per UTC day for a daily one. */
  points: ResponsePoint[];
}): Report {
  const { window, timeZone } = input;
  const unit = reportUnit(window);
  const byDay = new Map(input.rows.map((row) => [row.day, row]));
  const measure = (a: number, b: number) => aggregateCheck(byDay, a, b, { countBlockedAsDown: false, dataThroughMs: window.endMs });

  const whole = measure(window.startMs, window.endMs);
  const outages: ReportOutage[] = whole.segments.filter((s) => s.state === "down").map((s) => ({
    startMs: s.startMs,
    endMs: s.endMs,
    ongoing: s.endMs >= window.endMs && window.endMs >= input.nowMs - NOW_MARGIN_MS,
  }));

  const bounds = sliceBounds(window, unit, timeZone);
  const pointsOf = placePoints(input.points, bounds, unit, {
    startsWithCheck: window.limitedBy === "created",
    endsNow: window.endMs >= input.nowMs - NOW_MARGIN_MS,
  });
  const used = [...pointsOf.values()].flat();
  const slices = bounds.map((s): ReportSlice => {
    const startMs = Math.max(s.fullStartMs, window.startMs);
    const endMs = Math.min(s.fullEndMs, window.endMs);
    const { upMs, downMs, maintenanceMs, blockedMs, noDataMs } = measure(startMs, endMs);
    const response = sumResponses(pointsOf.get(s) ?? []);
    return {
      day: s.day, startMs, endMs, upMs, downMs, maintenanceMs, blockedMs, noDataMs,
      outages: outages.filter((o) => o.startMs >= startMs && o.startMs < endMs).length,
      avgResponseMs: averageMs(response),
      responseSamples: response.samples,
    };
  });

  const response = sumResponses(used);
  const sum = (pick: (p: ResponsePoint) => number) => used.reduce((n, p) => n + pick(p), 0);
  const measuredMs = whole.upMs + whole.downMs;
  return {
    timeZone,
    startMs: window.startMs,
    endMs: window.endMs,
    limitedBy: window.limitedBy,
    dataStartMs: dataStart(window, whole.segments),
    totals: {
      upMs: whole.upMs, downMs: whole.downMs, maintenanceMs: whole.maintenanceMs,
      blockedMs: whole.blockedMs, noDataMs: whole.noDataMs,
    },
    uptimePercentage: uptimePercentage(whole.upMs, whole.downMs),
    outages,
    mtbiMs: outages.length > 0 ? measuredMs / outages.length : null,
    response: {
      avgMs: averageMs(response), minMs: response.minMs, maxMs: response.maxMs, samples: response.samples,
      skippedDays: used.filter((p) => p.unread).length,
    },
    checks: { total: sum((p) => p.totalChecks), online: sum((p) => p.onlineChecks), offline: sum((p) => p.offlineChecks) },
    unit,
    slices,
  };
}

// ── Older tabs ──────────────────────────────────────────────────────────────

/**
 * The fields getCheckReportMetrics answered with before `report` existed. Open
 * tabs divide onlineDurationMs by totalDurationMs, so the total is measured time
 * only. They cannot show "no data": with nothing measured they print 0.00%.
 */
export function legacyReportFields(report: Report) {
  const { totals, response } = report;
  const bucketSizeMs = reportBucketSizeMs(report.startMs, report.endMs);
  const buckets = new Map<number, { sumMs: number; samples: number }>();
  for (const s of report.slices) {
    if (s.avgResponseMs === null) continue;
    // Their bars start at multiples of the size since 1970.
    const middle = (s.startMs + s.endMs) / 2;
    const bucketStart = Math.floor(middle / bucketSizeMs) * bucketSizeMs;
    const b = buckets.get(bucketStart) ?? { sumMs: 0, samples: 0 };
    b.sumMs += s.avgResponseMs * s.responseSamples;
    b.samples += s.responseSamples;
    buckets.set(bucketStart, b);
  }
  return {
    stats: {
      totalChecks: report.checks.total,
      onlineChecks: report.checks.online,
      offlineChecks: report.checks.offline,
      uptimePercentage: report.uptimePercentage ?? 0,
      totalDurationMs: totals.upMs + totals.downMs,
      onlineDurationMs: totals.upMs,
      offlineDurationMs: totals.downMs,
      responseSampleCount: response.samples,
      avgResponseTime: response.avgMs ?? 0,
      minResponseTime: response.minMs ?? 0,
      maxResponseTime: response.maxMs ?? 0,
    },
    incidents: report.outages.map((o) => ({ startedAt: o.startMs, endedAt: o.endMs })),
    responseTimeBuckets: [...buckets]
      .sort(([a], [b]) => a - b)
      .map(([bucketStart, b]) => ({ bucketStart, avgResponseTime: b.sumMs / b.samples, sampleCount: b.samples })),
    bucketSizeMs,
  };
}
