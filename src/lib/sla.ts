// Client and SLA report helpers for the app: calendar months in a report's IANA zone and
// display formatting. The month math is a trimmed copy of
// functions/src/sla-time.ts so the page picks the same "current month" as the
// backend; keep the two in step.

import type { SlaCheckExtras, SlaPeriod, SlaReport, SlaReportKind, SlaStatus } from '@/types';
import { formatUptimePercent } from './uptime-format.ts';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PERIOD_RE = /^(\d{4})-(\d{2})$/;

/** Presets offered in the editor; any value from 90 to 99.999 is allowed. */
export const SLA_TARGET_PRESETS = [99, 99.5, 99.9, 99.95, 99.99] as const;
export const SLA_TARGET_DEFAULT = 99.9;
export const SLA_TARGET_MIN = 90;
export const SLA_TARGET_MAX = 99.999;
export const SLA_MAX_RECIPIENTS = 10;
export const SLA_NOTE_MAX_LENGTH = 1000;
/** Certificates and domains that expire sooner than this are marked. */
export const SLA_EXPIRY_SOON_DAYS = 30;
export const SLA_MAX_CHECKS = 250;
/** Check types with no availability; the backend skips them too. */
export const SLA_EXCLUDED_CHECK_TYPES = ['dns', 'domain'];
/** Months offered in the period picker: the current one plus 12 back (the backfill depth). */
export const SLA_HISTORY_MONTHS = 13;

/** A month is final, and its email due, this long after it ends. Same as the backend. */
const SLA_FINALIZE_MARGIN_MS = 2 * HOUR_MS;

const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function offsetFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = offsetFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    offsetFormatters.set(tz, fmt);
  }
  return fmt;
}

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz.trim() || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function zoneOffsetMs(utcMs: number, tz: string): number {
  const whole = Math.floor(utcMs / 1000) * 1000;
  const parts = offsetFormatter(tz).formatToParts(new Date(whole));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return asUtc - whole;
}

function localMsOf(utcMs: number, tz: string): number {
  return utcMs + zoneOffsetMs(utcMs, tz);
}

function zonedLocalToUtc(localMs: number, tz: string): number {
  const offsets = new Set([
    zoneOffsetMs(localMs - DAY_MS, tz),
    zoneOffsetMs(localMs, tz),
    zoneOffsetMs(localMs + DAY_MS, tz),
  ]);
  const candidates = [...offsets].map((o) => localMs - o);
  const valid = candidates.filter((t) => localMsOf(t, tz) === localMs);
  if (valid.length > 0) return Math.min(...valid);
  let lo = Math.min(...candidates) - HOUR_MS;
  let hi = Math.max(...candidates) + HOUR_MS;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (localMsOf(mid, tz) >= localMs) hi = mid;
    else lo = mid;
  }
  return hi;
}

function parsePeriod(period: string): { year: number; month: number } {
  const m = PERIOD_RE.exec(period);
  if (!m) throw new Error(`Invalid period: ${period}`);
  return { year: Number(m[1]), month: Number(m[2]) };
}

function formatPeriod(year: number, month: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

export function isValidPeriod(period: unknown): period is string {
  if (typeof period !== 'string') return false;
  const m = PERIOD_RE.exec(period);
  if (!m) return false;
  const month = Number(m[2]);
  return month >= 1 && month <= 12;
}

export function nextPeriod(period: string): string {
  const { year, month } = parsePeriod(period);
  return month === 12 ? formatPeriod(year + 1, 1) : formatPeriod(year, month + 1);
}

export function previousPeriod(period: string): string {
  const { year, month } = parsePeriod(period);
  return month === 1 ? formatPeriod(year - 1, 12) : formatPeriod(year, month - 1);
}

/** UTC bounds [startMs, endMs) of a local calendar month. DST-correct. */
export function periodBounds(period: string, tz: string): { startMs: number; endMs: number } {
  const { year, month } = parsePeriod(period);
  const next = parsePeriod(nextPeriod(period));
  return {
    startMs: zonedLocalToUtc(Date.UTC(year, month - 1, 1), tz),
    endMs: zonedLocalToUtc(Date.UTC(next.year, next.month - 1, 1), tz),
  };
}

/** The local month ('YYYY-MM') containing `nowMs` in `tz`. */
export function currentPeriod(nowMs: number, tz: string): string {
  const local = new Date(localMsOf(nowMs, tz));
  const period = formatPeriod(local.getUTCFullYear(), local.getUTCMonth() + 1);
  const { startMs, endMs } = periodBounds(period, tz);
  if (nowMs < startMs) return previousPeriod(period);
  if (nowMs >= endMs) return nextPeriod(period);
  return period;
}

/** The current month and the ones before it, newest first. */
export function recentPeriods(nowMs: number, tz: string, count = SLA_HISTORY_MONTHS): string[] {
  const out = [currentPeriod(nowMs, tz)];
  while (out.length < count) out.push(previousPeriod(out[out.length - 1]));
  return out;
}

/** "November 2026". */
export function periodLabel(period: string): string {
  const { year, month } = parsePeriod(period);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' })
    .format(new Date(Date.UTC(year, month - 1, 1)));
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function cachedFormatter(key: string, tz: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const id = `${key}|${tz}`;
  let fmt = formatterCache.get(id);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...options });
    formatterCache.set(id, fmt);
  }
  return fmt;
}

/** "Nov 14, 03:12 CET" in the report's zone. */
export function formatDateTimeInZone(ms: number, tz: string): string {
  return cachedFormatter('dt', tz, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).format(new Date(ms));
}

/** "Nov 14" in the report's zone. */
export function formatDayInZone(ms: number, tz: string): string {
  return cachedFormatter('d', tz, { month: 'short', day: 'numeric' }).format(new Date(ms));
}

/** "14:10 CET" in the report's zone. */
export function formatTimeInZone(ms: number, tz: string): string {
  return cachedFormatter('t', tz, {
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
  }).format(new Date(ms));
}

/** "2026-11-14 02:12 UTC", for tooltips. */
export function formatUtc(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** "Nov 14" for a local 'YYYY-MM-DD' day key. */
export function formatDayKey(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

/** 0.99953 -> "99.953%". Three decimals so a 99.99% target stays readable. */
export function formatAvailability(value: number | null | undefined, decimals = 3): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'No data';
  const pct = value * 100;
  // Never round a miss up to the target: floor to the shown precision.
  const factor = 10 ** decimals;
  const floored = Math.floor(pct * factor) / factor;
  return `${floored.toFixed(decimals)}%`;
}

/** A client report's percent: two decimals, cut. The same rule as the mail, clientPercent in functions/src/sla-client-email-html.ts. */
export const formatClientPercent = (value: number | null | undefined): string =>
  (typeof value === 'number' ? formatUptimePercent(value * 100) : null) ?? 'No data';

/** 99.9 -> "99.9%". */
export function formatTarget(target: number): string {
  return `${Number(target.toFixed(3))}%`;
}

/** "1h 12m", "45s", "0m" only for a true 0. Seconds matter for tight budgets. */
export function formatSlaDuration(ms: number): string {
  if (!ms || ms <= 0) return '0m';
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  if (minutes > 0) return seconds > 0 && minutes < 10 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  return `${seconds}s`;
}

export const SLA_STATUS_LABEL: Record<SlaStatus, string> = {
  met: 'Met',
  breached: 'Breached',
  at_risk: 'At risk',
  on_track: 'On track',
  no_data: 'No data',
};

export const SLA_EXCLUSION_LABEL: Record<string, string> = {
  maintenance: 'Maintenance',
  blocked: 'Blocked probe',
  no_data: 'No data',
};

/**
 * Local day on which an open month's down time passed the full-month budget,
 * or null. Walks the daily chart, which is in the report's zone already.
 */
export function budgetExhaustedDay(period: SlaPeriod): string | null {
  const budget = period.overall.projectedBudgetMs;
  if (!(budget > 0) || period.overall.downMs <= budget) return null;
  let down = 0;
  for (const d of period.daily ?? []) {
    down += d.downMs;
    if (down > budget) return d.day;
  }
  return null;
}

/** Excluded time of a check or report, in ms. */
export function excludedMs(t: { maintenanceMs: number; blockedMs: number; noDataMs: number }): number {
  return (t.maintenanceMs || 0) + (t.blockedMs || 0) + (t.noDataMs || 0);
}

// ---- Client reports ----

/** Reports saved before client reports existed carry no kind: they are SLA reports. */
export function reportKind(report: Pick<SlaReport, 'kind'> | null | undefined): SlaReportKind {
  return report?.kind === 'client' ? 'client' : 'sla';
}

/** Why a typed target cannot be used, or null. A client report shows no target field, so nothing to check. */
export function targetError(kind: SlaReportKind, raw: string): string | null {
  if (kind !== 'sla') return null;
  const target = Number(raw);
  if (!raw.trim() || !Number.isFinite(target)) return 'Enter a percentage.';
  if (target < SLA_TARGET_MIN || target > SLA_TARGET_MAX) return `Between ${SLA_TARGET_MIN} and ${SLA_TARGET_MAX}.`;
  if (Math.abs(target * 1000 - Math.round(target * 1000)) > 1e-6) return 'At most 3 decimals.';
  return null;
}

/**
 * The target to save. An SLA report always has one: the value in the field. A
 * client report keeps the one it had, so switching back to SLA finds it again.
 */
export function targetToSave(kind: SlaReportKind, raw: string, stored: number | null | undefined): number | undefined {
  return kind === 'sla' ? Math.round(Number(raw) * 1000) / 1000 : stored ?? undefined;
}

/** What the target field starts with: the stored target, else 99.9. */
export function initialTarget(stored: number | null | undefined): string {
  return String(stored ?? SLA_TARGET_DEFAULT);
}

/** 312.4 -> "312ms", 1240 -> "1.2s", null -> "-". */
export function formatAvgResponse(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '-';
  const rounded = Math.round(ms);
  return rounded < 1000 ? `${rounded}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** "Mar 14, 2027" in the report's zone. */
export function formatDateInZone(ms: number, tz: string): string {
  return cachedFormatter('dy', tz, { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(ms));
}

/** "1 February" in the report's zone. */
function formatLongDayInZone(ms: number, tz: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'long' }).format(new Date(ms));
}

export type ExpiryState = 'expired' | 'soon' | 'ok';

export function expiryState(expiresAt: number, refMs: number): ExpiryState {
  if (expiresAt <= refMs) return 'expired';
  return expiresAt - refMs <= SLA_EXPIRY_SOON_DAYS * DAY_MS ? 'soon' : 'ok';
}

/** "Expired", "Today", "1 day left", "12 days left". Null when there is nothing to mark. */
export function expiryMark(expiresAt: number, refMs: number): string | null {
  const state = expiryState(expiresAt, refMs);
  if (state === 'ok') return null;
  if (state === 'expired') return 'Expired';
  const days = Math.floor((expiresAt - refMs) / DAY_MS);
  if (days === 0) return 'Under a day left';
  return `${days} ${days === 1 ? 'day' : 'days'} left`;
}

export interface ExtraColumns {
  response: boolean;
  ssl: boolean;
  domain: boolean;
}

/** Which per-website columns have at least one value. The others are left out. */
export function visibleExtraColumns(period: Pick<SlaPeriod, 'checks' | 'extras'>): ExtraColumns {
  const has = (key: keyof SlaCheckExtras) =>
    period.checks.some((c) => typeof period.extras?.checks?.[c.checkId]?.[key] === 'number');
  return { response: has('avgResponseMs'), ssl: has('sslExpiresAt'), domain: has('domainExpiresAt') };
}

/** How many certificates and domains have expired or expire within 30 days. */
export function countExpiringSoon(period: Pick<SlaPeriod, 'checks' | 'extras'>, refMs: number): number {
  let n = 0;
  for (const c of period.checks) {
    const e = period.extras?.checks?.[c.checkId];
    for (const at of [e?.sslExpiresAt, e?.domainExpiresAt]) {
      if (typeof at === 'number' && expiryState(at, refMs) !== 'ok') n++;
    }
  }
  return n;
}

/** Months with typed text that is not saved, oldest first. `submitted` holds saves the live report does not show yet. */
export function unsavedNoteMonths(
  drafts: Record<string, string>,
  notes: Record<string, string> | undefined,
  submitted: Record<string, string>,
): string[] {
  return Object.keys(drafts)
    .filter((p) => {
      const text = drafts[p].trim();
      return text !== (notes?.[p] ?? '').trim() && text !== submitted[p];
    })
    .sort();
}

/** Whether closing the tab should ask first: only while the note can still be saved. */
export function warnsAboutNotes(
  report: Pick<SlaReport, 'kind'> | null | undefined,
  unsaved: string[],
  canSave: boolean,
): boolean {
  return canSave && !!report && reportKind(report) === 'client' && unsaved.length > 0;
}

export type NoteDelivery =
  | { kind: 'sent'; at: number }
  | { kind: 'missed' }
  | { kind: 'off' }
  | { kind: 'no_recipients' }
  | { kind: 'due' }
  | { kind: 'scheduled'; at: number };

/**
 * What happens to a note written for `period`. Follows the send job
 * (functions/src/sla-email-policy.ts): one mail per month, due two hours after
 * the month ends, never sent twice and never sent for a month it moved past.
 */
export function noteDelivery(
  report: Pick<SlaReport, 'timezone' | 'schedule' | 'unsubscribed' | 'nextSendAfter' | 'lastSentPeriod'>,
  period: string,
  sentAt: number | null | undefined,
  nowMs: number,
): NoteDelivery {
  const tz = report.timezone;
  if (sentAt) return { kind: 'sent', at: sentAt };

  const sendAt = periodBounds(period, tz).endMs + SLA_FINALIZE_MARGIN_MS;
  const nextDue = report.nextSendAfter
    ? currentPeriod(report.nextSendAfter - SLA_FINALIZE_MARGIN_MS - 1, tz)
    : currentPeriod(nowMs, tz);
  // 'YYYY-MM' sorts as text.
  // The send job also closes a month when it skipped every address. Then
  // lastSentPeriod is set without a sent record: no mail went, and none will.
  if (period < nextDue || report.lastSentPeriod === period) return { kind: 'missed' };

  if (!report.schedule?.enabled) return { kind: 'off' };
  const unsubscribed = new Set((report.unsubscribed ?? []).map((r) => r.toLowerCase()));
  if (!report.schedule.recipients?.some((r) => !unsubscribed.has(r.toLowerCase()))) return { kind: 'no_recipients' };
  return sendAt <= nowMs ? { kind: 'due' } : { kind: 'scheduled', at: sendAt };
}

/** The line under the note field. */
export function noteDeliveryText(d: NoteDelivery, period: string, tz: string, canEdit = true): string {
  const month = periodLabel(period);
  switch (d.kind) {
    case 'sent':
      return `The mail for ${month} went out on ${formatLongDayInZone(d.at, tz)}. It will not be sent again${canEdit ? ', so changes here only show on this page' : ''}.`;
    case 'missed':
      return `No mail will be sent for ${month} any more. The note only shows on this page.`;
    case 'off':
      return 'The monthly email is off for this report, so the note is not sent.';
    case 'no_recipients':
      return 'This report has no one to mail, so the note is not sent.';
    case 'due':
      return `Goes in the mail for ${month}, which is about to be sent.`;
    case 'scheduled':
      return `Goes in the mail on ${formatLongDayInZone(d.at, tz)}.`;
  }
}
