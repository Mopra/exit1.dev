// ============================================================================
// CHECK OWNERSHIP
//
// "May this account touch this check document?" for callables that work on
// one check. An account is identified by its owner's uid (see team-access.ts),
// so pass the uid that resolveAccount / resolveAccountId returned: team
// members then pass or fail exactly as the owner would.
// ============================================================================

import { HttpsError } from "firebase-functions/v2/https";
import { getCheckById } from "./checks-repo";
import { decideCheckOwnership } from "./check-ownership-policy";

/**
 * Load the check and throw HttpsError unless `accountId` owns it.
 * One Firestore read per call.
 */
export async function assertCheckOwnership(accountId: string, checkId: string): Promise<void> {
  // A check that exists always comes back as an object (an empty document is
  // just its id), so the policy's "no-data" answer cannot come up here.
  const check = await getCheckById(checkId);
  const decision = decideCheckOwnership({
    accountId,
    exists: check !== null,
    data: check ?? undefined,
  });
  if (decision.ok) return;

  throw new HttpsError(decision.code, decision.message);
}
