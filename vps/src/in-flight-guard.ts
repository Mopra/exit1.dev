/**
 * The dispatcher's "this check is already claimed" guard, with an owner.
 *
 * The guard used to be a bare Set<string> of check ids, and the status hook
 * deleted a check's entry whenever any status update carried a nextCheckAt.
 * That let one invocation drop the guard of another:
 *
 *   t=0     invocation A of check X starts.
 *   t=120s  A exceeds CHECK_INVOCATION_TIMEOUT_MS and is abandoned. Its slot
 *           and guard are released, X is rescheduled for t=150s.
 *   t=150s  the dispatcher claims X for invocation B. The pool is saturated,
 *           so B waits for a semaphore permit. It is not in `executing` yet.
 *   t=151s  A settles late. It had announced an alert, so it publishes that
 *           state with nextCheckAt = now (toAlertedStateUpdate in functions).
 *           The hook deleted X from the set: B's guard, not A's.
 *   t=151.5 next tick: X is due, not guarded, not executing. B2 is claimed.
 *   later   B and B2 both get a permit and probe X at once. Two UP mails or
 *           two webhooks for one recovery.
 *
 * The rule now: every claim gets a token, and only the holder of that token
 * can release the claim. An abandoned invocation holds a token that no longer
 * owns anything, so its late publish cannot touch a newer claim. The publish
 * still moves the schedule (nextCheckAt = now), so when no newer invocation
 * exists the check is probed again on the next tick, and when one is waiting
 * it runs from the published state as soon as it gets its permit.
 *
 * No imports, so it can be unit-tested (same pattern as check-schedule.ts).
 */
export class InFlightGuard {
  private readonly owners = new Map<string, number>();
  private nextToken = 1;

  /** Checks currently claimed. */
  get size(): number {
    return this.owners.size;
  }

  has(checkId: string): boolean {
    return this.owners.has(checkId);
  }

  /**
   * Claim a check for a new invocation and return the token that owns the
   * claim. The caller has made sure the check is not claimed (has()).
   * Claiming a claimed check hands ownership to the new token, so the older
   * holder can no longer release it.
   */
  claim(checkId: string): number {
    const token = this.nextToken++;
    this.owners.set(checkId, token);
    return token;
  }

  /**
   * Release a claim, but only for its owner. Returns true when this call
   * released it. False when the check is not claimed, or is claimed by a
   * different (newer) invocation: nothing changes then.
   */
  release(checkId: string, token: number | undefined): boolean {
    if (token === undefined || this.owners.get(checkId) !== token) return false;
    this.owners.delete(checkId);
    return true;
  }
}
