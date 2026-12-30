// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { pingIsOverdue } from '../../functions/lib/heartbeat-resume-policy.js';

/** A ping the runner holds in memory for one heartbeat check. */
interface HeldPing {
  /** When the ping in memory came in, undefined when there is none. */
  heldAt: number | undefined;
  /** When the last ping we stored on the check came in, undefined when we stored none. */
  storedAt: number | undefined;
  /** The ping in memory still has to be stored. */
  pending: boolean;
}

/**
 * A resumed heartbeat starts with an empty `lastPingAt`. True when the ping in
 * memory was overdue at that moment too, so it must go: it would read as a missed
 * ping. A fresh one stays, also when the check does not have it yet: writes are
 * throttled to one a minute, and a write under way is no longer `pending`.
 *
 * A ping that never reached the check, still has to, or came in after the edit
 * is a real one and stays. Dropping it would delay the DOWN of a job that stops.
 */
export function pingWasReset(
  check: { lastPingAt?: unknown; updatedAt?: unknown; checkFrequency?: unknown },
  held: HeldPing,
): boolean {
  if (check.lastPingAt != null || held.heldAt === undefined || held.storedAt === undefined || held.pending) return false;
  return pingIsOverdue(held.heldAt, check.checkFrequency, Number(check.updatedAt || 0));
}

/**
 * True when a ping that stays after an edit has to be written to the check. The
 * resume cleared the stored one, and only this runner knows the ping. Without the
 * write a restart, or a later edit, would forget it: a job that then stops would
 * count as never started and raise no alert.
 */
export function mustStoreHeldPing(check: Parameters<typeof pingWasReset>[0], held: HeldPing): boolean {
  return check.lastPingAt == null && held.heldAt !== undefined && !pingWasReset(check, held);
}
