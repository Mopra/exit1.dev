/**
 * What happens to a heartbeat's last ping when the check is switched on again.
 * Pure: pass in the check as it is stored and the clock.
 *
 * One rule for every path that resumes a check (check-helpers.ts for the app,
 * the public API and MCP, plan-cut-policy.ts, agent-signup.ts), and for the
 * ping the runner holds in memory (vps/src/heartbeat-reset.ts).
 */
import { heartbeatIntervalMs } from "./heartbeat-policy";

/**
 * True when the next ping was due before `at`. `checkFrequency` is in minutes.
 *
 * One plain interval, without the grace period of isHeartbeatLate, on purpose.
 * That rule asks when to raise an alert. This one asks whether a ping from
 * before the pause may still be judged after it, and keeping one that is in its
 * grace period would alert minutes after the resume.
 */
export function pingIsOverdue(lastPingAt: unknown, checkFrequency: unknown, at: number): boolean {
  return at - Number(lastPingAt ?? 0) > heartbeatIntervalMs({ checkFrequency });
}

/**
 * The fields to write next to `disabled: false`. An overdue ping goes, or the
 * pause would read as a missed ping before the job had a chance to report. One
 * still inside its interval stays, so a job that stops after a short pause
 * still raises an alert.
 *
 * `updatedAt` is the moment of the resume. The runner needs it to judge its own
 * ping, which can be newer than the stored one.
 */
export function resumedPingFields(
  check: { type?: unknown; lastPingAt?: unknown; checkFrequency?: unknown },
  now: number,
): { lastPingAt?: null; updatedAt?: number } {
  if (check.type !== "heartbeat" || !pingIsOverdue(check.lastPingAt, check.checkFrequency, now)) return {};
  return { lastPingAt: null, updatedAt: now };
}
