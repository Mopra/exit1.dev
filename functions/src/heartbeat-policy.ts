/**
 * When a heartbeat is late, and when to look at it again. Pure: pass in the
 * clock. Used by processOneCheck, by "check now" and by the VPS runner.
 *
 * A look used to come once per interval, give or take 20%, whatever the pings
 * did, so an alert came 1 to 2.2 intervals after the last ping. Now the look
 * comes at the moment the next ping is overdue.
 */

const MINUTE_MS = 60_000;
const DEFAULT_INTERVAL_MINUTES = 60;

/**
 * How much later than its interval a ping may come, as a part of the interval.
 *
 * Many jobs run exactly once per interval and drift a little, and some take
 * longer on some days. Every look is now aimed at the late moment, so without
 * slack each such day would be an alert. A fifth leaves a daily job almost five
 * hours, and is still earlier than most alerts were before.
 */
export const HEARTBEAT_GRACE_RATIO = 0.2;
const MIN_GRACE_MS = 5_000;

/** How often a heartbeat expects a ping. The one place for the default of an hour. */
export function heartbeatIntervalMs(check: { checkFrequency?: unknown }): number {
  return (Number(check.checkFrequency) || DEFAULT_INTERVAL_MINUTES) * MINUTE_MS;
}

export function heartbeatGraceMs(intervalMs: number): number {
  return Math.max(MIN_GRACE_MS, Math.round(intervalMs * HEARTBEAT_GRACE_RATIO));
}

/** The moment a heartbeat counts as late when no ping comes after `lastPingAt`. */
export function heartbeatLateAt(lastPingAt: number, intervalMs: number): number {
  return lastPingAt + intervalMs + heartbeatGraceMs(intervalMs);
}

export function isHeartbeatLate(lastPingAt: number, intervalMs: number, now: number): boolean {
  return now >= heartbeatLateAt(lastPingAt, intervalMs);
}

/**
 * When to look again after a look at `now`. On time: when the next ping is
 * overdue. Late, or never pinged: one interval from now, because a new ping
 * makes the check due by itself (vps/src/heartbeat-wake.ts). Quick rechecks
 * that confirm a DOWN are not decided here.
 *
 * No jitter. With quick rechecks off, the second look decides, and one
 * interval later puts it a grace period after the ping that follows a single
 * skipped run.
 */
export function nextHeartbeatLookAt(lastPingAt: number | null | undefined, intervalMs: number, now: number): number {
  if (lastPingAt == null || isHeartbeatLate(lastPingAt, intervalMs, now)) return now + intervalMs;
  // A ping stamped ahead of our clock must not push the look out of reach.
  return Math.min(heartbeatLateAt(lastPingAt, intervalMs), heartbeatLateAt(now, intervalMs));
}

/**
 * The answer to "check now" when nobody can say how the job is doing: it has not
 * pinged since it was created or resumed, or the runner that holds the pings did
 * not answer. manualCheck then keeps the stored status and alerts nobody. The
 * status is for a caller that does not know `noVerdict` yet.
 */
export function heartbeatNoVerdict(error: string) {
  return {
    noVerdict: true,
    status: "offline" as const,
    detailedStatus: "DOWN" as const,
    responseTime: 0,
    statusCode: 0,
    error,
  };
}
