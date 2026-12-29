/**
 * Command: store an account's tier, but only over the state the decision was
 * based on. `tierUpdatedAt` is the version. A slower process holding an older
 * Clerk answer finds another version and stores nothing.
 */
import type { Firestore } from "firebase-admin/firestore";

/** Somebody else stored a tier, or the account was deleted, since we read it. */
export class TierConflictError extends Error {
  constructor() {
    super("The account changed since it was read");
    this.name = "TierConflictError";
  }
}

export const tierVersion = (userDoc: Record<string, unknown> | undefined): number =>
  Number(userDoc?.tierUpdatedAt) || 0;

export interface StoreTierOptions {
  /** tierVersion() of the doc the decision was based on. */
  version: number;
  /** Only when the account had no doc. Otherwise a missing doc means it was deleted meanwhile, and stays so. */
  createDoc: boolean;
}

export async function storeTierIfUnchanged(
  db: Firestore,
  uid: string,
  fields: Record<string, unknown>,
  { version, createDoc }: StoreTierOptions,
): Promise<void> {
  const ref = db.collection("users").doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if ((!snap.exists && !createDoc) || tierVersion(snap.data()) !== version) throw new TierConflictError();
    // Always a new version, also twice within one millisecond.
    tx.set(ref, { ...fields, tierUpdatedAt: Math.max(Date.now(), version + 1) }, { merge: true });
  });
}
