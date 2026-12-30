/** What the runner does with the pings it still has to store on the checks. */
export interface PingWrites<Ping> {
  /** The ping to store now, undefined when the check holds none any more. */
  pingOf(checkId: string): Ping | undefined;
  store(checkId: string, ping: Ping): Promise<unknown>;
  onStored(checkId: string, ping: Ping): void;
  /** The check no longer exists: forget it and its ping address. */
  onGone(checkId: string): void;
}

/** Firestore's answer to an update of a document that does not exist. */
const isNotFound = (err: unknown) => (err as { code?: unknown } | null)?.code === 5;

/**
 * Stores the waiting pings, each on its own. In one batch a single deleted check
 * failed all of them, every time, until the runner restarted.
 *
 * A check that is gone is dropped. After any other error the check waits for the
 * next flush. Never rejects: returns how many failed, and one of the errors.
 */
export async function flushPings<Ping>(pending: Set<string>, writes: PingWrites<Ping>): Promise<{ failed: number; error?: unknown }> {
  const checkIds = [...pending];
  // Emptied before the writes: a ping that comes in meanwhile waits for the next flush.
  pending.clear();
  let failed = 0;
  let error: unknown;
  await Promise.all(checkIds.map(async (checkId) => {
    const ping = writes.pingOf(checkId);
    if (ping === undefined) return;
    try {
      await writes.store(checkId, ping);
    } catch (err) {
      if (isNotFound(err)) return writes.onGone(checkId);
      pending.add(checkId);
      failed++;
      error = err;
      return;
    }
    writes.onStored(checkId, ping);
  }));
  return { failed, error };
}
