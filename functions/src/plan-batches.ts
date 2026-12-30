/**
 * Writes that belong to a plan. Every batch is a transaction that first reads
 * the account again, so work for the old plan stops the moment a new plan is
 * stored: the two can never interleave.
 */
import * as logger from "firebase-functions/logger";
import { firestore, normalizeTier, type UserTier } from "./init";
import { userRef } from "./users-repo";

/** The stored plan is no longer the one this work was started for. */
export class PlanChangedError extends Error {
  constructor(readonly stored: UserTier | null) {
    super(`Stopped: the stored plan is now ${stored ?? "unknown"}`);
    this.name = "PlanChangedError";
  }
}

type Doc = FirebaseFirestore.DocumentData;

/** Throws when the account, as stored now, must not get these writes. */
export type AccountGuard = (userDoc: Doc | undefined) => void;

/** Goes on only while the stored tier is one `accepts` agrees with. A tier we cannot read stops it too. */
export const requireStoredTier = (accepts: (stored: UserTier) => boolean): AccountGuard => (userDoc) => {
  const stored = normalizeTier(userDoc?.tier);
  if (!stored || !accepts(stored)) throw new PlanChangedError(stored);
};

export function runGuarded<T>(
  userId: string,
  guard: AccountGuard,
  work: (tx: FirebaseFirestore.Transaction, userDoc: Doc | undefined) => Promise<T> | T,
): Promise<T> {
  return firestore.runTransaction(async (tx) => {
    const userDoc = (await tx.get(userRef(userId))).data();
    guard(userDoc);
    return work(tx, userDoc);
  });
}

/** Tell the runners to reload one check (see notifyCheckEdit in checks.ts), as part of the same commit. */
export function addCheckEdit(tx: FirebaseFirestore.Transaction, checkId: string): void {
  const now = Date.now();
  tx.set(firestore.collection("check_edits").doc(), {
    checkId, action: "modified", timestamp: now, expiresAt: new Date(now + 60 * 60 * 1000),
  });
}

const MAX_OPS = 400;

/** Collects updates and commits them in guarded transactions, one after the other. */
export function createGuardedBatcher(guard: AccountGuard) {
  type Op = (tx: FirebaseFirestore.Transaction) => void;
  const batches: Op[][] = [[]];

  function push(ops: Op[]): void {
    if (batches[batches.length - 1].length + ops.length > MAX_OPS) batches.push([]);
    batches[batches.length - 1].push(...ops);
  }

  return {
    add(ref: FirebaseFirestore.DocumentReference, data: Doc): void {
      push([(tx) => { tx.update(ref, data); }]);
    },
    /** An update of a check that the runners must see at once. */
    addCheck(ref: FirebaseFirestore.DocumentReference, data: Doc): void {
      push([(tx) => { tx.update(ref, data); }, (tx) => addCheckEdit(tx, ref.id)]);
    },
    async commit(label: string, userId: string): Promise<number> {
      const filled = batches.filter((ops) => ops.length > 0);
      for (const [i, ops] of filled.entries()) {
        try {
          await runGuarded(userId, guard, (tx) => ops.forEach((op) => op(tx)));
        } catch (e) {
          logger.error(`[plan-enforcement] ${label} batch ${i + 1}/${filled.length} failed for ${userId}`, {
            error: e instanceof Error ? e.message : "Unknown error",
          });
          throw e;
        }
      }
      return filled.length;
    },
  };
}
