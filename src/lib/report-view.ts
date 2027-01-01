// What the Reports page shows, worked out from one server answer. Pure.
// The numbers come from functions/src/report-policy.ts; this only picks, folds
// into bars and words them.

import type { CheckReport, ReportMetrics, ReportSlice } from '../api/types';
import { floorUptime, formatDowntime, formatUptimePercent } from './uptime-format.ts';

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

export const NO_DATA = 'No data';

/** The range presets, in days. */
export const REPORT_RANGE_DAYS: Record<string, number> = {
  '1h': 1 / 24,
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '60d': 60,
  '90d': 90,
};

export interface ReportRange {
  start: number;
  end: number;
}

/** The asked range. Picked days are local days and count whole, also when the clocks change. */
export function reportRange(
  preset: string,
  picked: { from?: Date; to?: Date } | undefined,
  nowMs: number,
): ReportRange {
  if (picked?.from || picked?.to) {
    const start = new Date(picked.from ?? nowMs - DAY_MS);
    const end = new Date(picked.to ?? nowMs);
    start.setHours(0, 0, 0, 0);
    end.setHours(0, 0, 0, 0);
    end.setDate(end.getDate() + 1);
    return { start: start.getTime(), end: end.getTime() };
  }
  return { start: nowMs - (REPORT_RANGE_DAYS[preset] ?? 1) * DAY_MS, end: nowMs };
}

const CACHE_SLOT_MS = 5 * MIN_MS;

/**
 * Cache key of a range. A preset ends now, so its key moves on every five
 * minutes, not every millisecond. The request itself still asks for the exact range.
 */
export const reportCacheKey = (start: number, end: number, timeZone: string): string =>
  [Math.floor(start / CACHE_SLOT_MS), Math.floor(end / CACHE_SLOT_MS), timeZone].join('_');

/** "850ms", "1.4s", "12.0s". */
export function formatResponseMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return NO_DATA;
  const whole = Math.round(ms);
  return whole < 1000 ? `${whole}ms` : `${(whole / 1000).toFixed(1)}s`;
}

/** "0m" for none, as on client reports. */
const duration = (ms: number) => (ms > 0 ? formatDowntime(ms) : '0m');

/** The longest wait the page sits out. The server's short window is a minute. */
const MAX_RETRY_WAIT_S = 60;

/** How long to wait before asking once more, or null to show the error. A second over, so the window has passed. */
export const retryDelayMs = (retryAfterSeconds: number | undefined, retried: boolean): number | null =>
  !retried && retryAfterSeconds !== undefined && retryAfterSeconds > 0 && retryAfterSeconds <= MAX_RETRY_WAIT_S
    ? (retryAfterSeconds + 1) * 1000
    : null;

export interface ReportFigures {
  uptime: string;
  incidents: string;
  downtime: string;
  mtbi: string;
  response: string;
}

/** The five cards. Nothing measured is "No data", never 0. */
export function reportFigures(report: CheckReport): ReportFigures {
  const measured = report.uptimePercentage !== null;
  return {
    uptime: formatUptimePercent(report.uptimePercentage) ?? NO_DATA,
    incidents: measured ? String(report.outages.length) : NO_DATA,
    downtime: measured ? duration(report.totals.downMs) : NO_DATA,
    mtbi: report.mtbiMs === null ? '-' : duration(report.mtbiMs),
    response: formatResponseMs(report.response.avgMs),
  };
}

/**
 * What a reader must know about the range: where the data starts when that is
 * later than asked, and the time that counts neither as up nor as down.
 */
export function reportNotes(report: CheckReport, askedStart: number, locale?: string): string[] {
  const { totals, startMs, endMs, dataStartMs, limitedBy, timeZone } = report;
  if (dataStartMs === null) {
    if (endMs <= startMs && limitedBy === 'plan') return ['This range is older than the history your plan keeps.'];
    if (endMs <= startMs && limitedBy === 'created') return ['This check did not exist yet in this range.'];
    return ['We have no data for this check in this range.'];
  }

  const notes: string[] = [];
  if (dataStartMs - askedStart >= (report.unit === 'hour' ? HOUR_MS : DAY_MS)) {
    const when = new Date(dataStartMs).toLocaleString(locale, {
      timeZone,
      month: 'short', day: 'numeric', year: 'numeric',
      ...(report.unit === 'hour' ? { hour: '2-digit', minute: '2-digit' } : {}),
    });
    notes.push(`Data starts ${when}.`);
  }

  const gapsMs = totals.noDataMs - (dataStartMs - startMs);
  const excluded = [
    { ms: totals.maintenanceMs, text: 'maintenance' },
    { ms: totals.blockedMs, text: 'blocked by a firewall' },
    { ms: gapsMs, text: 'without data' },
  ].filter((e) => e.ms >= MIN_MS);
  if (excluded.length > 0) {
    notes.push(`Not counted in uptime: ${excluded.map((e) => `${formatDowntime(e.ms)} ${e.text}`).join(', ')}.`);
  }
  return notes;
}

/** One point of the chart. Null is a gap in the line: not measured. */
export interface ReportBar {
  label: string;
  incidents: number | null;
  downtimeMin: number | null;
  uptimePct: number | null;
  avgResponseTime: number | null;
}

/** The server's local day as a label. Never through an instant, which would shift it in another zone. */
function dayLabel(day: string, locale?: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date)).toLocaleDateString(locale, { timeZone: 'UTC', month: 'short', day: 'numeric' });
}

function toBar(slices: ReportSlice[], label: string): ReportBar {
  const sum = (pick: (s: ReportSlice) => number) => slices.reduce((total, s) => total + pick(s), 0);
  const up = sum((s) => s.upMs);
  const down = sum((s) => s.downMs);
  const samples = sum((s) => s.responseSamples);
  const measured = up + down > 0;
  return {
    label,
    incidents: measured ? sum((s) => s.outages) : null,
    downtimeMin: measured ? Math.round(down / (MIN_MS / 10)) / 10 : null,
    uptimePct: measured ? floorUptime((100 * up) / (up + down)) : null,
    avgResponseTime: samples > 0 ? Math.round(sum((s) => (s.avgResponseMs ?? 0) * s.responseSamples) / samples) : null,
  };
}

/** The bars: hours, local days, or groups of 7 or 30 local days. Empty when nothing was measured. */
export function reportBars(
  { report, bucketSizeMs }: Pick<ReportMetrics, 'report' | 'bucketSizeMs'>,
  opts: { shortHours?: boolean; locale?: string } = {},
): ReportBar[] {
  const { slices, unit, timeZone } = report;
  const perBar = unit === 'hour' ? 1 : Math.max(1, Math.round(bucketSizeMs / DAY_MS));
  const label = (s: ReportSlice) => unit === 'hour'
    ? new Date(s.startMs).toLocaleTimeString(opts.locale, { timeZone, hour: opts.shortHours ? 'numeric' : '2-digit' })
    : dayLabel(s.day, opts.locale);
  const bars: ReportBar[] = [];
  for (let i = 0; i < slices.length; i += perBar) bars.push(toBar(slices.slice(i, i + perBar), label(slices[i])));
  return bars.some((b) => b.uptimePct !== null || b.avgResponseTime !== null) ? bars : [];
}

/** A value with a gap on both sides. A line cannot show it, so the chart draws a dot. */
export const isLonePoint = (bars: readonly ReportBar[], index: number, key: keyof Omit<ReportBar, 'label'>): boolean =>
  bars[index]?.[key] != null && bars[index - 1]?.[key] == null && bars[index + 1]?.[key] == null;
