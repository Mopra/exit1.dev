// Helpers the check callables share: the runner notice, a rule's refusal as a
// callable error, the region lock and the admin test. Split out of checks.ts.
import { HttpsError } from "firebase-functions/v2/https";
import { firestore, getUserTierDetailed, type UserTier } from "./init";
import { TIER_LIMITS } from "./config";
import { syncAdminStatus } from "./deploy-mode";
import { type Refusal } from "./check-field-rules";

// ── Check Edit Notifications ──────────────────────────────────────────────
// Writes a lightweight doc to `check_edits` so the VPS in-memory schedule
// can pick up user-initiated changes via onSnapshot on this small collection
// (instead of listening on the full `checks` collection, which causes a
// feedback loop with status buffer writes).
// TTL policy on `expiresAt` auto-cleans docs after 24 hours.
type CheckEditAction = 'added' | 'modified' | 'removed';
export const notifyCheckEdit = (checkId: string, action: CheckEditAction): Promise<FirebaseFirestore.DocumentReference> =>
  firestore.collection('check_edits').add({
    checkId,
    action,
    timestamp: Date.now(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });

/** A rule's refusal as the error a callable throws: the same code and words. */
export const refused = (rule: Refusal): HttpsError => new HttpsError(rule.code, rule.reason);

/**
 * Whether this account's checks belong in the default region. A plan without
 * region choice is only held to that when we are sure of the plan: during a
 * Clerk outage the tier is a guess, and moving a check on it would stick.
 * `regions` are the ones at stake; when all are the default there is nothing to
 * be sure about, and no extra read.
 */
export const regionLockedFor = async (uid: string, tier: UserTier, regions: unknown[]): Promise<boolean> => {
  if (TIER_LIMITS[tier].regionChoice) return false;
  if (regions.every((region) => !region || region === "vps-eu-1")) return true;
  const sure = await getUserTierDetailed(uid);
  return sure.confirmed && !TIER_LIMITS[sure.tier].regionChoice;
};

/**
 * True when the person making this call is a verified admin. Admin gates must
 * test the caller: `resolveAccountId` returns the account owner, so testing
 * that would hand an admin's powers to every member of the admin's team.
 */
export async function callerIsVerifiedAdmin(request: { auth?: { uid?: string } | null }): Promise<boolean> {
  const callerUid = request.auth?.uid;
  if (!callerUid) return false;
  return syncAdminStatus(callerUid);
}
