// ============================================================================
// CHECK OWNERSHIP
//
// "May this account touch this check document?" for callables that work on
// one check. An account is identified by its owner's uid (see team-access.ts),
// so pass the uid that resolveAccount / resolveAccountId returned: team
// members then pass or fail exactly as the owner would.
// ============================================================================

import { HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { firestore } from "./init";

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

/**
 * Load the check and throw HttpsError unless `accountId` owns it.
 * One Firestore read per call.
 */
export async function assertCheckOwnership(accountId: string, checkId: string): Promise<void> {
  // TODO: move this read to checks-repo.ts once it exists.
  const checkDoc = await firestore.collection("checks").doc(checkId).get();
  const decision = decideCheckOwnership({
    accountId,
    exists: checkDoc.exists,
    data: checkDoc.data() as { userId?: unknown } | undefined,
  });
  if (decision.ok) return;

  if (decision.reason === "no-data") {
    logger.error(`Website document exists but data is null for ${checkId}`);
  }
  throw new HttpsError(decision.code, decision.message);
}
