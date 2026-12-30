// ============================================================================
// SYSTEM COUNTERS REPOSITORY
//
// The place for reading and writing the counters behind the rate limits that
// must hold across instances and restarts (collection `system_counters`):
// agent signup and the OAuth endpoints. A document is one counter for one
// window, and its id carries the window ("agent_signup_signups_2026-12-23"),
// so a new window is a new document and nothing is ever reset.
//
// No rules live here. The caller hands in a plan function that turns what is
// stored into a result and a list of writes; this module runs it inside one
// transaction, so two callers can never both take the last place.
//
// Every document written gets `expiresAt`, three days out. The TTL policy on
// that field (firestore.indexes.json) removes old windows.
//
// Every function says what it costs. Must not import handler code.
// ============================================================================

import { firestore } from "./init";

export const SYSTEM_COUNTERS_COLLECTION = "system_counters";

const COUNTER_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/** A counter document as stored: `count`, plus whatever its owner keeps beside it. */
export type CounterDoc = FirebaseFirestore.DocumentData;

export interface CounterWrite {
  id: string;
  fields: Record<string, unknown>;
}

export interface CounterPlan<T> {
  result: T;
  /** Merged into the documents. Empty when nothing is to change. */
  writes: CounterWrite[];
}

// Looked up on every call, never held: the tests swap the client's methods.
const counterRef = (id: string) => firestore.collection(SYSTEM_COUNTERS_COLLECTION).doc(id);

/**
 * Read counters, decide, and store the outcome in one transaction. `plan` may
 * run more than once: Firestore runs it again when another writer got in
 * between, so it must not do anything but compute.
 *
 * Costs one read per id and one write per planned write, per run.
 */
export async function transactSystemCounters<T>(
  ids: readonly string[],
  plan: (stored: ReadonlyMap<string, CounterDoc>) => CounterPlan<T>,
  now: number
): Promise<T> {
  const refs = ids.map(counterRef);
  return firestore.runTransaction(async (tx) => {
    const snaps = await tx.getAll(...refs);
    const stored = new Map<string, CounterDoc>();
    snaps.forEach((snap, index) => {
      const data = snap.exists ? snap.data() : undefined;
      if (data) stored.set(ids[index], data);
    });
    const { result, writes } = plan(stored);
    const expiresAt = new Date(now + COUNTER_TTL_MS);
    for (const write of writes) tx.set(counterRef(write.id), { ...write.fields, expiresAt }, { merge: true });
    return result;
  });
}

/** Merge fields into one counter document, outside any transaction. Costs one write. */
export async function mergeSystemCounterFields(id: string, fields: Record<string, unknown>): Promise<void> {
  await counterRef(id).set(fields, { merge: true });
}

/**
 * Read counters as they are right now, outside any transaction. Good for
 * turning a caller away early. Never decide to count on it: count through
 * transactSystemCounters.
 *
 * Costs one read per id.
 */
export async function readSystemCounters(ids: readonly string[]): Promise<Map<string, CounterDoc>> {
  const stored = new Map<string, CounterDoc>();
  if (ids.length === 0) return stored;
  const snaps = await firestore.getAll(...ids.map(counterRef));
  snaps.forEach((snap, index) => {
    const data = snap.exists ? snap.data() : undefined;
    if (data) stored.set(ids[index], data);
  });
  return stored;
}

/**
 * Take one off each counter, for places that were counted and then not used.
 * A counter never goes below zero, and one that does not exist stays away.
 *
 * Costs one read per id and one write per counter that holds something.
 */
export async function giveBackSystemCounters(ids: readonly string[], now: number): Promise<void> {
  if (ids.length === 0) return;
  await transactSystemCounters(
    ids,
    (stored) => ({
      result: undefined,
      writes: ids.flatMap((id) => {
        const count = Math.floor(Number(stored.get(id)?.count)) || 0;
        return count > 0 ? [{ id, fields: { count: count - 1 } }] : [];
      }),
    }),
    now
  );
}
