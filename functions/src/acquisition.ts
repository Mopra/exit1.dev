import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { firestore, auth } from "./init";
import { ACQUISITION_MAX_ACCOUNT_AGE_MS, sanitizeAcquisition } from "./acquisition-policy";
import { userRef } from "./users-repo";

/**
 * Stores where a new signup came from on users/{uid}.acquisition.
 *
 * The app calls this once, on the first signed-in load of a new account, with
 * the first and last touch it read from the .exit1.dev cookies (see
 * src/lib/acquisition.ts). Written once: an existing value is never replaced.
 * `acquisitionOrigin` (mcp, agent_signup) is a separate field and is left alone.
 *
 * Cost: 1 Firestore read + 1 write per signup, about 10 signups a week.
 */
export const recordAcquisition = onCall({ cors: true, maxInstances: 5 }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");

  const now = Date.now();

  // The Firebase user is created by the first app session, so its age is the
  // account's age. Without this an old account could file itself as a signup
  // of today and skew the per-channel report.
  let signedUpAt: number | null = null;
  try {
    const created = Date.parse((await auth.getUser(uid)).metadata.creationTime);
    signedUpAt = Number.isFinite(created) ? created : null;
  } catch (error) {
    logger.warn("recordAcquisition: could not read account age", { uid, error });
  }
  if (signedUpAt === null || now - signedUpAt > ACQUISITION_MAX_ACCOUNT_AGE_MS) {
    return { stored: false, reason: "not_new" };
  }

  const record = sanitizeAcquisition(request.data, now);
  const ref = userRef(uid);

  const stored = await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists && snap.data()?.acquisition) return false;
    tx.set(ref, { acquisition: { ...record, signedUpAt, recordedAt: now, v: 1 } }, { merge: true });
    return true;
  });

  return { stored, reason: stored ? "ok" : "exists" };
});
