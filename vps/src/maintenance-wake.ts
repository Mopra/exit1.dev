/**
 * When a check has to run because of its maintenance windows. Pure, no
 * Firestore, no timers.
 *
 * checks.ts switches `maintenanceMode` on and off only while the check runs.
 * On a check that runs once a day the flag therefore came hours late, or never
 * when the whole window fell between two runs. So the schedule also wakes a
 * check at the moment a window opens or closes, and that run flips the flag.
 *
 * What counts as "in a window" comes from functions/src/status-page-maintenance.ts,
 * the rule status pages and badges use. That module and sla-time.ts import no
 * Firebase, so loading them before .env is safe. The build of functions/ must
 * exist, as for the runner itself.
 */

// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { publicMaintenance, RECURRING_NOTICE_MS } from '../../functions/lib/status-page-maintenance.js';
// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { localMsOf } from '../../functions/lib/sla-time.js';

type Check = Record<string, unknown>;
type Maintenance = {
  current: { endsAt: number | null } | null;
  upcoming: { startsAt: number; endsAt: number } | null;
};
type RecurringRule = { startTimeMinutes: number; durationMinutes: number; timezone: string };

const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;

/**
 * How long after a run the check comes back when that run left the flag wrong,
 * for example because the window opened while its probe was under way. A repeat
 * run is a real probe, so this must never be zero.
 */
export const MISSED_BOUNDARY_RETRY_MS = MINUTE_MS;

/**
 * Wakes are spread over this long after a boundary. One customer can have the
 * same window on a hundred checks, and probing them all in one second loads
 * the resolver here and their servers there, which looks like an outage.
 * Shorter than the shortest window (5 minutes).
 */
export const BOUNDARY_SPREAD_MS = MINUTE_MS;

/** How long after a boundary this check wakes. The same for every boundary of the check. */
export function boundarySpreadMs(checkId: unknown): number {
  if (typeof checkId !== 'string') return 0;
  let hash = 0;
  for (const char of checkId) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  // The low bits of this hash follow the last characters only, so mix once more.
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
  return hash % BOUNDARY_SPREAD_MS;
}

/** A window further ahead than this is found by a later run of the check. */
const LOOK_AHEAD_MS = 8 * DAY_MINUTES * MINUTE_MS;

const maintenanceAt = publicMaintenance as (check: Check, now: number) => Maintenance;
const localTime = localMsOf as (utcMs: number, timezone: string) => number;

/** True when the check is in maintenance by the clock, whatever its flag says. */
export function inMaintenance(check: object, now: number): boolean {
  return maintenanceAt(check as Check, now).current !== null;
}

/**
 * Whether checks.ts will switch maintenance on in a run at `at`, a time the
 * clock rule calls maintenance.
 *
 * They differ in the night clocks go forward. checks.ts compares wall clock
 * minutes, so a window of 02:00 to 03:00 does not exist when 02:00 jumps to
 * 03:00. Waking the check then would be a normal probe that can alert.
 */
function runTurnsItOn(check: Check, at: number): boolean {
  const start = check.maintenanceScheduledStart;
  const duration = check.maintenanceScheduledDuration;
  if (typeof start === 'number' && typeof duration === 'number' && at >= start && at < start + duration) return true;
  const rule = check.maintenanceRecurring as RecurringRule | null | undefined;
  if (!rule) return false;
  const localMinute = Math.floor(localTime(at, rule.timezone) / MINUTE_MS) % DAY_MINUTES;
  return (localMinute - rule.startTimeMinutes + DAY_MINUTES) % DAY_MINUTES < rule.durationMinutes;
}

/**
 * When to run a check whose next regular run is at `nextCheckAt`: then, or
 * earlier when a window opens or closes before it. The wake comes up to
 * BOUNDARY_SPREAD_MS after the boundary.
 *
 * Only wakes after `now` count, or a check would come due again as soon
 * as it had run. A boundary that passed without the flag following it gives
 * `now + retryMs`: 0 when a check is loaded or edited, and
 * MISSED_BOUNDARY_RETRY_MS after a run.
 *
 * Never throws: it runs for every check at boot and after every run, so one
 * odd document must not stop a whole region. Such a check keeps its interval.
 */
export function maintenanceWakeAt(check: object, nextCheckAt: number, now: number, retryMs: number): number {
  try {
    return wakeAtFor(check as Check, nextCheckAt, now, retryMs);
  } catch (err) {
    console.error(`[maintenance] could not read the windows of check ${(check as { id?: string }).id}:`, err);
    return nextCheckAt;
  }
}

function wakeAtFor(c: Check, nextCheckAt: number, now: number, retryMs: number): number {
  const flagged = c.maintenanceMode === true;
  if (!flagged && !c.maintenanceScheduledStart && !c.maintenanceRecurring) return nextCheckAt;
  if (nextCheckAt <= now || c.disabled === true) return nextCheckAt;
  // checks.ts returns early for domain checks and reschedules nothing.
  // A heartbeat is not woken for a window: its next look is aimed at the moment
  // its next ping is late (functions/src/heartbeat-policy.ts), and a ping wakes
  // it when it is not up (heartbeat-wake.ts).
  if (c.type === 'domain' || c.type === 'heartbeat') return nextCheckAt;

  if (flagged) {
    const end = c.maintenanceExpiresAt;
    if (typeof end !== 'number' || end <= 0) return nextCheckAt; // no end time
    // A recurring window ends as many seconds into the minute as the run that
    // opened it, so those ends are spread already.
    const wakeAt = end === c.maintenanceRecurringActiveUntil ? end : end + boundarySpreadMs(c.id);
    return Math.min(nextCheckAt, wakeAt > now ? wakeAt : now + retryMs);
  }

  if (inMaintenance(c, now) && runTurnsItOn(c, now)) return Math.min(nextCheckAt, now + retryMs);

  // A recurring window is announced only RECURRING_NOTICE_MS ahead, and a
  // daily check with jitter can be due later than that, so look in steps.
  let wakeAt = nextCheckAt;
  const horizon = now + LOOK_AHEAD_MS;
  for (let from = now; from < Math.min(wakeAt, horizon); from += RECURRING_NOTICE_MS as number) {
    const start = maintenanceAt(c, from).upcoming?.startsAt;
    if (start === undefined) continue;
    const at = start + boundarySpreadMs(c.id);
    if (at < wakeAt && runTurnsItOn(c, at)) wakeAt = at;
  }
  return wakeAt;
}
