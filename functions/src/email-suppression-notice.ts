// ============================================================================
// EMAIL SUPPRESSION NOTICE
//
// Tells the owning user(s) that an alert recipient is now blocked. Shared by
// both feeds into emailSuppressions: resend-webhook.ts (Cloud Function) and
// day3-webhook-queue.ts (drained on the VPS runner). It must stay free of
// Cloud Function definitions because the runner imports it.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { createClerkClient } from "@clerk/backend";
import { firestore } from "./init";
import { CLERK_SECRET_KEY_PROD } from "./env";
import { sendTransactionalEmail, isTransactionalEmailConfigured } from "./email-send";
import { isEmailSuppressedCached } from "./email-suppression";
import { normalizeEmail, type EmailSuppressionState } from "./email-suppression-policy";

/**
 * Find users whose global email-alert recipient list contains this address.
 * Recipients may be stored either bare or as "Display Name <addr>", so match
 * both the raw webhook string and the normalized bare address.
 * Per-check/per-folder-only recipients live inside map fields and cannot be
 * queried; those owners are not notified (the suppression itself still
 * applies). We log so admins can follow up if it ever matters.
 */
const findOwnersOfRecipient = async (email: string): Promise<string[]> => {
  const candidates = new Set<string>([email.trim(), normalizeEmail(email)]);
  const owners = new Set<string>();

  for (const candidate of candidates) {
    const snap = await firestore
      .collection("emailSettings")
      .where("recipients", "array-contains", candidate)
      .limit(20)
      .get();
    snap.docs.forEach((d) => owners.add(d.id));
  }

  return [...owners];
};

const formatPauseDescription = (state: EmailSuppressionState): string => {
  if (state.permanent) {
    return state.lastBounceKind === "complaint"
      ? "The recipient marked our email as spam, so alerts to this address are paused until you resume them."
      : "The address hard-bounced (it likely doesn't exist), so alerts to it are paused until you resume them.";
  }
  const hours = state.suppressedUntil
    ? Math.max(1, Math.round((state.suppressedUntil - Date.now()) / (60 * 60 * 1000)))
    : 0;
  return `The address bounced. It may be mistyped, so please fix or remove it. Alerts to it are paused for about ${hours} hour${hours === 1 ? "" : "s"}; if it keeps bouncing, each pause gets longer.`;
};

/**
 * Tell every owner who has this address in their alert recipients that it is
 * now blocked: an in-app notification, plus a mail to their account address
 * unless that is the blocked address itself or is blocked too.
 *
 * Call it only when `recordEmailBounce` returned `becameSuppressed`. That flag
 * comes out of a transaction, so one block gives one notice, also when Day3
 * and Resend report the same address at the same time.
 *
 * Cost per call: 1 to 2 queries (about 3 reads), 1 write and 1 mail per owner.
 */
export const notifyOwnersOfSuppression = async (
  rawRecipient: string,
  state: EmailSuppressionState
): Promise<void> => {
  const suppressedEmail = normalizeEmail(rawRecipient);
  const owners = await findOwnersOfRecipient(rawRecipient);
  if (owners.length === 0) {
    logger.info("Suppressed address has no queryable owner (per-check/per-folder recipient?)", {
      email: suppressedEmail,
    });
    return;
  }

  const clerkSecretKey = CLERK_SECRET_KEY_PROD.value();
  const clerkClient = clerkSecretKey ? createClerkClient({ secretKey: clerkSecretKey }) : null;
  const canSendEmail = isTransactionalEmailConfigured();

  const baseUrl = process.env.FRONTEND_URL || "https://app.exit1.dev";
  const emailsUrl = `${baseUrl}/emails`;
  const description = formatPauseDescription(state);
  const title = `Alert emails to ${suppressedEmail} are bouncing`;

  for (const userId of owners) {
    // In-app notification (users read user_notifications live).
    try {
      await firestore.collection("user_notifications").add({
        userId,
        title,
        message: `${description} Manage recipients on the Emails page.`,
        type: "warning",
        createdAt: Date.now(),
        read: false,
        link: "/emails",
      });
    } catch (error) {
      logger.error("Failed to create suppression in-app notification", { userId, error });
    }

    // Email notice to the account's primary (Clerk) address, a known-good
    // mailbox, unless it is itself the suppressed address.
    if (!clerkClient || !canSendEmail) continue;
    try {
      const user = await clerkClient.users.getUser(userId);
      const accountEmail =
        user.primaryEmailAddress?.emailAddress || user.emailAddresses[0]?.emailAddress;
      if (!accountEmail) continue;
      if (normalizeEmail(accountEmail) === normalizeEmail(suppressedEmail)) continue;
      if (await isEmailSuppressedCached(accountEmail)) continue;

      const html = `
        <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
          <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
            <h2 style="margin:0 0 8px 0">Alert delivery problem</h2>
            <div style="margin:12px 0;padding:12px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.2)">
              <p style="margin:0;color:#e2e8f0">Alert emails to <strong>${suppressedEmail}</strong> are bouncing.</p>
            </div>
            <p style="margin:0 0 12px 0;color:#94a3b8">${description}</p>
            <p style="margin:0 0 12px 0;color:#94a3b8">Your checks keep running as normal, and alerts to your other recipients and channels are unaffected.</p>
            <div style="margin:16px 0 0 0;text-align:center">
              <a href="${emailsUrl}" style="display:inline-block;padding:10px 16px;background:#0ea5e9;color:#fff;text-decoration:none;border-radius:12px;font-weight:500">Manage email recipients</a>
            </div>
          </div>
        </div>`;

      await sendTransactionalEmail({
        to: accountEmail,
        subject: title,
        html,
        category: 'account',
        meta: { userId, suppressedEmail },
      });
    } catch (error) {
      logger.error("Failed to send suppression notice email", { userId, error });
    }
  }
};
