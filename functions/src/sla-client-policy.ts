// ============================================================================
// CLIENT REPORT RULES (pure)
//
// A client report is an SLA report of kind 'client': the same months and the
// same numbers, told to an agency's client in plain words. This file holds the
// rules only that kind has: the agency's monthly note, and the extras of a
// month (response time, certificate and domain expiry).
// ============================================================================

import { getDomain } from "tldts";
import { SlaValidationError } from "./sla-reports-policy";
import type { SlaCheckInput } from "./sla-math";
import { comparePeriods, currentPeriod, isValidPeriod, periodBounds, previousPeriod, utcDayStart } from "./sla-time";
import type { SlaClientExtras } from "./sla-types";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Expiry dates are what we know today. They go into a month that is running or
 * ended at most this long ago; for an older month they would not have been true.
 */
export const EXPIRY_MONTH_GRACE_MS = 3 * DAY_MS;

/** A certificate or domain expiring within this many days is marked in the mail. */
export const EXPIRY_WARN_DAYS = 30;
/**
 * A date near or past expiry needs a lookup this recent. Running monitors look
 * again at least every 7 days (getSslRefreshIntervalMs, calculateNextCheckTime),
 * plus a day for a late run.
 */
export const EXPIRY_RECENT_MS = 8 * DAY_MS;

export const SLA_NOTE_MAX = 1000;
/** A note can be written for the current local month and the 12 before it. */
export const SLA_NOTE_MONTHS = 13;

// ── Sender ──────────────────────────────────────────────────────────────────

/** Characters of the company name kept in the sender. Mail apps show about 30. */
const SENDER_COMPANY_MAX = 50;

/**
 * "Acme Studio via exit1.dev", or undefined when the company name has no letter
 * or digit left once everything unsafe in a mail header is taken out.
 */
export function clientSenderName(companyName: string | null | undefined): string | undefined {
  const clean = (companyName ?? "")
    .normalize("NFC")
    // Control characters, line breaks, quotes, brackets, backslash and at, also in full width.
    .replace(/[\p{Cc}\p{Zl}\p{Zp}"\u201c-\u201f\u00ab\u00bb`<>\\@\uff02\uff1c\uff1e\uff20\ufe6b]/gu, " ")
    // Invisible characters, such as the ones that reverse text. The two joiners some scripts need stay.
    .replace(/(?![\u200c\u200d])[\p{Cf}\p{Cs}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const short = [...clean].slice(0, SENDER_COMPANY_MAX).join("").trim();
  return /[\p{L}\p{N}]/u.test(short) ? `${short} via exit1.dev` : undefined;
}

// ── Notes ───────────────────────────────────────────────────────────────────

/** Plain text, trimmed, line breaks as \n. Empty means: no note. */
export function normalizeNote(raw: unknown): string {
  if (typeof raw !== "string") throw new SlaValidationError("The note must be text.");
  // eslint-disable-next-line no-control-regex
  const note = raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
  if (note.length > SLA_NOTE_MAX) throw new SlaValidationError(`The note can be at most ${SLA_NOTE_MAX} characters.`);
  return note;
}

/**
 * What to write on `notes` when one month's note is set: the month with its
 * text (null removes it), and null for every stored note that has fallen out
 * of the window. Throws SlaValidationError.
 */
export function noteChanges(
  stored: Record<string, string> | undefined,
  period: unknown,
  rawNote: unknown,
  timezone: string,
  nowMs: number,
): Record<string, string | null> {
  if (!isValidPeriod(period)) throw new SlaValidationError("Pick a month for the note.");
  const newest = currentPeriod(nowMs, timezone);
  let oldest = newest;
  for (let i = 1; i < SLA_NOTE_MONTHS; i++) oldest = previousPeriod(oldest);
  if (comparePeriods(period, newest) > 0) throw new SlaValidationError("That month has not started yet.");
  if (comparePeriods(period, oldest) < 0) throw new SlaValidationError(`You can only write notes for the last ${SLA_NOTE_MONTHS} months.`);

  const changes: Record<string, string | null> = {};
  for (const key of Object.keys(stored ?? {})) if (comparePeriods(key, oldest) < 0) changes[key] = null;
  changes[period] = normalizeNote(rawNote) || null;
  return changes;
}

// ── Extras ──────────────────────────────────────────────────────────────────

/**
 * An expiry date we can stand behind, else null. A far date counts as it is. A
 * date inside the warning window needs a recent lookup, and a passed one a
 * lookup after it passed: a paused check, or a domain lookup that keeps
 * failing, would otherwise warn a client about something renewed long ago.
 */
export function knownExpiry(expiresAt: unknown, lastSeenAt: unknown, nowMs: number): number | null {
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
  // A day wider than the window, because the mail measures from a little later.
  if (expiresAt - nowMs > (EXPIRY_WARN_DAYS + 1) * DAY_MS) return expiresAt;
  if (typeof lastSeenAt !== "number" || nowMs - lastSeenAt > EXPIRY_RECENT_MS) return null;
  return expiresAt > nowMs || lastSeenAt > expiresAt ? expiresAt : null;
}

/**
 * The domain expiry of each check. Checks on one registrable domain share the
 * date that was looked up last, so a site whose own domain is not watched still
 * gets one, and two sites never show different dates for the same domain.
 * Private suffixes count as suffixes: two sites on vercel.app are not related.
 */
export function shareDomainExpiry(checks: SlaCheckInput[]): Map<string, number | null> {
  const domainOf = (c: SlaCheckInput) => (c.url ? getDomain(c.url, { allowPrivateDomains: true }) : null);
  const latest = new Map<string, { at: number; seenAt: number }>();
  for (const c of checks) {
    const domain = domainOf(c);
    if (!domain || !c.domainExpiresAt) continue;
    const seenAt = c.domainSeenAt ?? 0;
    const best = latest.get(domain);
    if (!best || seenAt > best.seenAt) latest.set(domain, { at: c.domainExpiresAt, seenAt });
  }
  return new Map(checks.map((c) => [c.checkId, latest.get(domainOf(c) ?? "")?.at ?? c.domainExpiresAt ?? null]));
}

/** One check and UTC day of check_daily_summaries, for a day without a failed result. */
export interface SlaResponseRow {
  checkId: string;
  day: string;
  /** Results behind the day's average, so the weight of the day. */
  samples: number;
  avgResponseMs: number;
}

/**
 * The extras of one month. Response times are stored per UTC day, so a local
 * month takes the days whose middle falls inside it. `rows` may hold other
 * checks and months; null rows means the read failed. Expiry dates are left
 * null for a month that is long over (EXPIRY_MONTH_GRACE_MS).
 */
export function computeClientExtras(
  checks: SlaCheckInput[],
  period: string,
  timezone: string,
  rows: SlaResponseRow[] | null,
  nowMs: number,
): SlaClientExtras {
  const { startMs, endMs } = periodBounds(period, timezone);
  const sums = new Map<string, { ms: number; samples: number }>(checks.map((c) => [c.checkId, { ms: 0, samples: 0 }]));
  const all = { ms: 0, samples: 0 };
  for (const row of rows ?? []) {
    const sum = sums.get(row.checkId);
    const midday = utcDayStart(row.day) + 12 * HOUR_MS;
    if (!sum || midday < startMs || midday >= endMs) continue;
    if (!(row.samples > 0) || !(row.avgResponseMs > 0)) continue;
    for (const s of [sum, all]) {
      s.ms += row.avgResponseMs * row.samples;
      s.samples += row.samples;
    }
  }
  const domains = shareDomainExpiry(checks);
  const expiryHolds = nowMs <= endMs + EXPIRY_MONTH_GRACE_MS;
  const avg = (s: { ms: number; samples: number }) => (s.samples > 0 ? Math.round(s.ms / s.samples) : null);
  return {
    avgResponseMs: avg(all),
    checks: Object.fromEntries(checks.map((c) => [c.checkId, {
      avgResponseMs: avg(sums.get(c.checkId)!),
      sslExpiresAt: expiryHolds ? c.sslExpiresAt ?? null : null,
      domainExpiresAt: expiryHolds ? domains.get(c.checkId) ?? null : null,
    }])),
  };
}
