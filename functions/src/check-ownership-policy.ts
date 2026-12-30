// ============================================================================
// CHECK OWNERSHIP: pure policy
//
// The ownership rule over an already-loaded check document. No Firestore, no
// firebase-functions: check-ownership.ts does the read and throws.
// ============================================================================

export type CheckOwnershipDecision =
  | { ok: true }
  | {
      ok: false;
      code: "not-found" | "permission-denied";
      message: string;
      reason: "missing" | "no-data" | "not-owner";
    };

/**
 * Pure ownership rule over an already-loaded check document.
 *
 * `exists` and `data` are the snapshot's `exists` and `data()`. A document
 * that exists without data is reported apart from a missing one, because the
 * caller logs it.
 */
export function decideCheckOwnership(input: {
  accountId: string;
  exists: boolean;
  data: { userId?: unknown } | null | undefined;
}): CheckOwnershipDecision {
  const { accountId, exists, data } = input;

  if (!exists) {
    return { ok: false, code: "not-found", message: "Website not found", reason: "missing" };
  }
  if (!data) {
    return { ok: false, code: "not-found", message: "Website data not found", reason: "no-data" };
  }
  if (data.userId !== accountId) {
    return { ok: false, code: "permission-denied", message: "Access denied", reason: "not-owner" };
  }
  return { ok: true };
}
