/** When a ping is news, so its check must not wait for the next look. */

// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { heartbeatIntervalMs } from '../../functions/lib/heartbeat-policy.js';

export interface WakeableHeartbeat {
  type?: string;
  status?: string;
  disabled?: boolean;
  maintenanceMode?: boolean;
  maintenanceExpiresAt?: number | null;
  /** In minutes. */
  checkFrequency?: number;
  nextCheckAt?: number;
}

/** At most one wake per check in this time, and none when a look is this near. */
export const MIN_WAKE_GAP_MS = 30_000;

/** The flag stays on until the first run after the window, so go by the clock. */
function inMaintenance(check: WakeableHeartbeat, now: number): boolean {
  if (!check.maintenanceMode) return false;
  return !(check.maintenanceExpiresAt && check.maintenanceExpiresAt <= now);
}

/**
 * When to look at a check because of the ping at `pingAt`, or null when the
 * ping is no news. It is when it brings a check up that is not up: the first
 * ping of a new or resumed check, or a ping after a DOWN. The next look could
 * be a whole interval away.
 *
 * A ping on a check that is up changes nothing, so a job that pings every
 * second never causes a run. A maintenance window keeps the status as it was,
 * so there every ping would cause a run: not done.
 *
 * A look within MIN_WAKE_GAP_MS is left alone: it sees the ping too. That also
 * keeps the pause after a failed run. A second wake inside the gap comes at its
 * end, so runs that keep ending without a status cannot follow each ping.
 */
export function wakeForPing(
  check: WakeableHeartbeat,
  pingAt: number,
  lastWakeAt: number | undefined,
  now: number,
): number | null {
  if (check.type !== 'heartbeat' || check.disabled || inMaintenance(check, now)) return null;
  if (check.status === 'online' || check.status === 'degraded') return null;
  // No schedule time means the check is not run at all.
  if (check.nextCheckAt == null || check.nextCheckAt <= now + MIN_WAKE_GAP_MS) return null;
  // At boot the last ping can be old: then it is no sign of life.
  if (now - pingAt > (heartbeatIntervalMs(check) as number)) return null;
  return Math.max(now, (lastWakeAt ?? 0) + MIN_WAKE_GAP_MS);
}
