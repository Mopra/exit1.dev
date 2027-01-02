/**
 * Erase the email contact (Resend and Day3) of a deleted account.
 *
 * The addresses wait in `pendingContactErasures/{uid}` until every one of them
 * is settled, and then that document goes too. So a provider that is down, or
 * a function that stops halfway, only means that the nightly job
 * (deleted-account-purge.ts) does it again. The collection is closed for
 * clients by the last rule in firestore.rules.
 *
 * Nothing is erased before both Clerk instances answered that the user does
 * not exist. Which addresses are theirs: contact-erasure-policy.ts.
 */
import * as logger from "firebase-functions/logger";
import { isAddressInClerk, isGoneFromClerk } from "./clerk-entitlement";
import {
  IN_USE_WAIT_MS,
  collectErasureAddresses,
  decideErasure,
  type ErasureAddress,
  type ProviderContact,
} from "./contact-erasure-policy";
import { deleteContactFromProviders } from "./contact-sync";
import { getDay3Contact } from "./day3-sync";
import { getActiveSuppressions, recordEmailBounce } from "./email-suppression";
import { RESEND_API_KEY, getDay3ApiKey } from "./env";
import { firestore } from "./init";
import { getResendContact } from "./resend-sync";

export const PENDING_ERASURES_COLLECTION = "pendingContactErasures";

/** Accounts per nightly run. The rest waits a day. */
const MAX_PER_RUN = 200;

const OPT_OUT_REASON = "Unsubscribed before the account was deleted";

interface PendingErasure {
  addresses: ErasureAddress[];
  signupDay: string | null;
  createdAt: number;
}

export interface ErasureOutcome {
  erased: number;
  dropped: number;
  waiting: number;
  /** What went wrong, without addresses. Those stay pending. */
  errors: string[];
}

const pendingRef = (uid: string) => firestore.collection(PENDING_ERASURES_COLLECTION).doc(uid);

const messageOf = (error: unknown): string => (error as Error)?.message ?? String(error);

const readResendApiKey = (): string | undefined => {
  try { return RESEND_API_KEY.value()?.trim(); }
  catch { return process.env.RESEND_API_KEY?.trim(); }
};

/**
 * Command: note the addresses before anything of the account is deleted. They
 * are added to what is noted already, so a repeated event never loses one.
 */
export async function savePendingErasure(
  uid: string,
  addresses: ErasureAddress[],
  signupDay: string | null,
  now: number = Date.now(),
): Promise<void> {
  if (addresses.length === 0) return;
  await firestore.runTransaction(async (tx) => {
    const ref = pendingRef(uid);
    const before = (await tx.get(ref)).data() as PendingErasure | undefined;
    const all = [...addresses, ...(before?.addresses ?? [])];
    const emails = (own: boolean) => all.filter((a) => a.own === own).map((a) => a.email);
    const pending: PendingErasure = {
      addresses: collectErasureAddresses(emails(true), emails(false)),
      signupDay: signupDay ?? before?.signupDay ?? null,
      createdAt: now,
    };
    tx.set(ref, pending);
  });
}

/** What both providers hold. Throws when one could not be asked: an opt-out could be missed. */
async function readContacts(email: string, resendApiKey: string, day3ApiKey: string): Promise<Array<ProviderContact | null>> {
  const [resend, day3] = await Promise.all([getResendContact(resendApiKey, email), getDay3Contact(day3ApiKey, email)]);
  if (!resend.ok) throw new Error(`Resend lookup failed: ${resend.error}`);
  const code = String(day3.error ?? "").toLowerCase();
  if (!day3.ok && !code.includes("not_found") && code !== "http_404") throw new Error(`Day3 lookup failed: ${code}`);
  const { contact } = day3;
  return [
    resend.contact,
    contact && { unsubscribed: contact.status === "unsubscribed", signupDay: contact.attributes?.signup_date || null },
  ];
}

/** Put an opt-out on our own list. A block that is there for good already is not counted twice. */
async function keepOptOut(email: string): Promise<void> {
  if ((await getActiveSuppressions([email])).some((s) => s.permanent)) return;
  await recordEmailBounce(email, "permanent", OPT_OUT_REASON);
}

async function settleAddress(
  uid: string,
  address: ErasureAddress,
  pending: PendingErasure,
  now: number,
): Promise<"erased" | "dropped" | "waiting"> {
  const { email } = address;
  const resendApiKey = readResendApiKey();
  const day3ApiKey = getDay3ApiKey();
  if (!resendApiKey || !day3ApiKey) throw new Error("No key for Resend or Day3");

  const inUse = await isAddressInClerk(email);
  const decision = decideErasure({
    address,
    inUse,
    signupDay: pending.signupDay,
    contacts: inUse ? [] : await readContacts(email, resendApiKey, day3ApiKey),
    ageMs: now - pending.createdAt,
  });
  if (decision.action === "wait") return "waiting";
  if (decision.action === "drop") {
    logger.info("Left an email contact alone after an account deletion", { uid, reason: decision.reason });
    return "dropped";
  }
  // First the opt-out, then the contact: once the contact is gone nobody can tell.
  if (decision.keepOptOut) await keepOptOut(email);
  const { resend, day3 } = await deleteContactFromProviders({ email, resendApiKey, day3ApiKey, userId: uid });
  if (!resend.success) throw new Error(`Resend delete failed: ${resend.error}`);
  if (!day3.success) throw new Error(`Day3 delete failed: ${day3.error}`);
  // The old sign-in note, keyed by the address.
  if (!email.includes("/")) await firestore.collection("userMigrations").doc(email).delete();
  return "erased";
}

/** Command: settle what is pending for one account. Never throws; what failed stays pending. */
export async function erasePendingContacts(uid: string, now: number = Date.now()): Promise<ErasureOutcome> {
  const outcome: ErasureOutcome = { erased: 0, dropped: 0, waiting: 0, errors: [] };
  try {
    const ref = pendingRef(uid);
    const pending = (await ref.get()).data() as PendingErasure | undefined;
    if (!pending) return outcome;

    if (!(await isGoneFromClerk(uid))) {
      // The login could not be deleted. They are a user, and their contact stays.
      if (now - pending.createdAt < IN_USE_WAIT_MS) {
        outcome.waiting = pending.addresses.length;
      } else {
        outcome.dropped = pending.addresses.length;
        await ref.delete();
      }
      return outcome;
    }

    const left: ErasureAddress[] = [];
    for (const address of pending.addresses) {
      try {
        const result = await settleAddress(uid, address, pending, now);
        outcome[result]++;
        if (result === "waiting") left.push(address);
      } catch (error) {
        outcome.errors.push(messageOf(error));
        left.push(address);
      }
    }
    if (left.length === 0) await ref.delete();
    else if (left.length < pending.addresses.length) await ref.update({ addresses: left });
  } catch (error) {
    outcome.errors.push(messageOf(error));
  }
  if (outcome.errors.length > 0) {
    logger.error("The email contact of a deleted account is still there, it is tried again tonight", { uid, errors: outcome.errors });
  }
  return outcome;
}

/** Command, nightly: everything that is still pending. One read per account that waits. */
export async function retryPendingErasures(now: number = Date.now()): Promise<ErasureOutcome> {
  const total: ErasureOutcome = { erased: 0, dropped: 0, waiting: 0, errors: [] };
  const snap = await firestore.collection(PENDING_ERASURES_COLLECTION).limit(MAX_PER_RUN).get();
  for (const doc of snap.docs) {
    const one = await erasePendingContacts(doc.id, now);
    total.erased += one.erased;
    total.dropped += one.dropped;
    total.waiting += one.waiting;
    total.errors.push(...one.errors);
  }
  if (snap.docs.length > 0) logger.info("Pending contact erasures", { accounts: snap.docs.length, ...total });
  return total;
}
