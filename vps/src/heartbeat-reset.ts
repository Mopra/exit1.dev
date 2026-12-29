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
 * memory is from before that, so it must go: it would read as a missed ping.
 *
 * A ping that never reached the check, still has to, or came in after the edit
 * is a real one and stays. Dropping it would delay the DOWN of a job that stops.
 */
export function pingWasReset(check: { lastPingAt?: unknown; updatedAt?: unknown }, held: HeldPing): boolean {
  if (check.lastPingAt != null || held.heldAt === undefined || held.storedAt === undefined || held.pending) return false;
  return held.heldAt < Number(check.updatedAt || 0);
}
