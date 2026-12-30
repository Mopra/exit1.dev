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
import { decideCheckOwnership } from "./check-ownership-policy";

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
