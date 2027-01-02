/**
 * Addresses that asked for no marketing mail, kept after the account and its
 * email contact are deleted. Firestore: `marketingOptOuts`, closed for clients
 * by the last rule in firestore.rules.
 *
 * Kept apart from emailSuppressions on purpose: that list blocks ALERT mail. A
 * person who signs up again must get their alerts, so this list is only read
 * when a contact is made for a new account (syncSignupToEmailProviders).
 *
 * Cost: 1 read per signup, and 1 read and 1 write per deleted account that had
 * opted out. Both only a few a day.
 */
import { suppressionDocId } from "./email-suppression";
import { normalizeEmail } from "./email-suppression-policy";
import { firestore } from "./init";

const COLLECTION = "marketingOptOuts";

const optOutRef = (email: string) => firestore.collection(COLLECTION).doc(suppressionDocId(email));

/** Command: safe to repeat, the first date stays. */
export async function keepMarketingOptOut(email: string, now: number = Date.now()): Promise<void> {
  await firestore.runTransaction(async (tx) => {
    const ref = optOutRef(email);
    if ((await tx.get(ref)).exists) return;
    tx.set(ref, { email: normalizeEmail(email), createdAt: now });
  });
}

/** Query. Throws when the list can't be read. */
export async function hasMarketingOptOut(email: string): Promise<boolean> {
  return (await optOutRef(email).get()).exists;
}
