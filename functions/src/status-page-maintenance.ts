// ============================================================================
// MAINTENANCE ON STATUS PAGES AND BADGES (pure, no Firebase)
//
// Turns the maintenance fields of a check into what a status page visitor may
// see: whether the check is in maintenance now, until when, and its next
// window. The badge uses the same rule. The windows are set and run by checks.ts.
//
// The reason is deliberately never read here. The app calls it an optional
// reason and writes it to the owner's logs. It never said that visitors would
// read it, so old reasons may hold private notes.
// ============================================================================

import { localMsOf, zonedLocalToUtc } from "./sla-time";

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * How far ahead the next recurring window is announced. A one-off window is
 * announced from the moment it is scheduled.
 */
export const RECURRING_NOTICE_MS = DAY_MS;

export type MaintenanceWindow = { startsAt: number; endsAt: number };

export type PublicMaintenance = {
  /** Set while the check is in maintenance. `endsAt` is null when it has no end time. */
  current: { endsAt: number | null } | null;
  /** The next window that has not started. */
  upcoming: MaintenanceWindow | null;
};

type RecurringRule = {
  daysOfWeek: number[];
  startTimeMinutes: number;
  durationMinutes: number;
  timezone: string;
};

const NONE: PublicMaintenance = { current: null, upcoming: null };

const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

function readRecurring(value: unknown): RecurringRule | null {
  if (!value || typeof value !== "object") return null;
  const rule = value as Partial<RecurringRule>;
  if (!Array.isArray(rule.daysOfWeek) || typeof rule.timezone !== "string") return null;
  if (typeof rule.startTimeMinutes !== "number" || positive(rule.durationMinutes) === null) return null;
  return rule as RecurringRule;
}

/** The recurring windows around `now`, oldest first: yesterday's to the one 8 days ahead. */
function recurringWindows(rule: RecurringRule, now: number): MaintenanceWindow[] {
  try {
    const localToday = Math.floor(localMsOf(now, rule.timezone) / DAY_MS) * DAY_MS;
    const windows: MaintenanceWindow[] = [];
    for (let offset = -1; offset <= 8; offset++) {
      const localDay = localToday + offset * DAY_MS;
      if (!rule.daysOfWeek.includes(new Date(localDay).getUTCDay())) continue;
      const startsAt = zonedLocalToUtc(localDay + rule.startTimeMinutes * MINUTE_MS, rule.timezone);
      windows.push({ startsAt, endsAt: startsAt + rule.durationMinutes * MINUTE_MS });
    }
    return windows;
  } catch {
    return []; // unknown time zone
  }
}

/**
 * What a visitor sees about a check's maintenance, decided from the windows'
 * own times.
 *
 * `maintenanceMode` alone is not enough. checks.ts switches it on and off only
 * when the check runs, so on a check that runs once a day it can stay on for
 * hours after the window, or miss the window completely. A window that is open
 * by the clock is maintenance, one that is over is not. The exceptions:
 * maintenance without an end time lasts until the flag is cleared, and a
 * recurring window the owner ended early stays ended.
 */
export function publicMaintenance(check: Record<string, unknown>, now: number): PublicMaintenance {
  if (check.disabled === true) return NONE;

  const scheduledStart = positive(check.maintenanceScheduledStart);
  const scheduledDuration = positive(check.maintenanceScheduledDuration);
  const oneOff = scheduledStart !== null && scheduledDuration !== null
    ? [{ startsAt: scheduledStart, endsAt: scheduledStart + scheduledDuration }]
    : [];
  const rule = readRecurring(check.maintenanceRecurring);
  const recurring = rule ? recurringWindows(rule, now) : [];

  const upcoming = [
    ...oneOff.filter((w) => w.startsAt > now),
    ...recurring.filter((w) => w.startsAt > now && w.startsAt - now <= RECURRING_NOTICE_MS),
  ].sort((a, b) => a.startsAt - b.startsAt)[0] ?? null;

  const flagEnd = positive(check.maintenanceExpiresAt);
  if (check.maintenanceMode === true && flagEnd === null) return { current: { endsAt: null }, upcoming };

  // Set when a recurring window was switched on, kept when the owner ends it
  // early. From then on maintenanceMode speaks for that window.
  const handledUntil = positive(check.maintenanceRecurringActiveUntil) ?? 0;
  const ends = [
    ...(check.maintenanceMode === true && flagEnd !== null ? [flagEnd] : []),
    ...[...oneOff, ...(handledUntil > now ? [] : recurring)].filter((w) => w.startsAt <= now).map((w) => w.endsAt),
  ].filter((end) => end > now);
  return { current: ends.length > 0 ? { endsAt: Math.max(...ends) } : null, upcoming };
}
