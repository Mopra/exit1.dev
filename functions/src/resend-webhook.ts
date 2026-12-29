// ============================================================================
// RESEND WEBHOOK — bounce/complaint ingestion
//
// Resend signs webhooks with Svix (same as Clerk). We subscribe to
// email.bounced and email.complained, fold each event into the address's
// durable suppression state (emailSuppressions), and — the first time an
// address flips to suppressed — notify the owning user(s) on their account
// email plus an in-app notification, so they can fix or remove the recipient.
//
// Setup: Resend dashboard → Webhooks → add endpoint pointing at this
// function's URL, events: email.bounced, email.complained. Store the signing
// secret via `firebase functions:secrets:set RESEND_WEBHOOK_SECRET`.
// ============================================================================

import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { Webhook } from "svix";
import { Timestamp } from "firebase-admin/firestore";
import { firestore } from "./init";
import {
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
  RESEND_WEBHOOK_SECRET,
  CLERK_SECRET_KEY_PROD,
} from "./env";
import { recordEmailBounce } from "./email-suppression";
import { normalizeEmail, type BounceKind } from "./email-suppression-policy";
import { notifyOwnersOfSuppression } from "./email-suppression-notice";

interface ResendWebhookPayload {
  type: string;
  created_at?: string;
  data?: {
    email_id?: string;
    to?: string[] | string;
    subject?: string;
    bounce?: {
      message?: string;
      subType?: string;
      type?: string; // 'Permanent' | 'Transient' | 'Undetermined'
    };
  };
}

const bounceKindFromPayload = (payload: ResendWebhookPayload): BounceKind => {
  if (payload.type === "email.complained") return "complaint";
  const bounceType = payload.data?.bounce?.type?.toLowerCase();
  if (bounceType === "permanent") return "permanent";
  // Transient and Undetermined both get the soft (self-expiring) treatment.
  return "transient";
};

const getRecipients = (payload: ResendWebhookPayload): string[] => {
  const to = payload.data?.to;
  if (Array.isArray(to)) return to.filter((t): t is string => typeof t === "string");
  if (typeof to === "string") return [to];
  return [];
};

// ----------------------------------------------------------------------------
// Endpoint
// ----------------------------------------------------------------------------

const WEBHOOK_EVENTS_COLLECTION = "resend_webhook_events";
// Svix stops retrying after about a day; keep the claim a week.
const WEBHOOK_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * True when this delivery is the first with its svix-id. A Firestore failure
 * other than "already exists" lets the event through: counting a bounce twice
 * is better than losing it.
 */
async function claimWebhookEvent(svixId: string, type: string): Promise<boolean> {
  const docId = svixId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 200);
  if (!docId) return true;
  const now = Date.now();
  try {
    await firestore.collection(WEBHOOK_EVENTS_COLLECTION).doc(docId).create({
      type,
      receivedAt: now,
      expireAt: Timestamp.fromMillis(now + WEBHOOK_EVENT_TTL_MS),
    });
    return true;
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === 6 || code === "already-exists") {
      logger.info("Duplicate Resend webhook delivery ignored", { svixId: docId, type });
      return false;
    }
    logger.warn("Could not record Resend webhook event id, processing anyway", { error });
    return true;
  }
}

export const resendWebhook = onRequest({
  secrets: [RESEND_WEBHOOK_SECRET, RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM, CLERK_SECRET_KEY_PROD],
  cors: false,
}, async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  let webhookSecret: string | undefined;
  try {
    webhookSecret = RESEND_WEBHOOK_SECRET.value()?.trim();
  } catch {
    webhookSecret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  }
  if (!webhookSecret) {
    logger.error("Resend webhook secret not configured");
    res.status(500).json({ error: "Webhook secret not configured" });
    return;
  }

  const svixId = req.headers["svix-id"] as string;
  const svixTimestamp = req.headers["svix-timestamp"] as string;
  const svixSignature = req.headers["svix-signature"] as string;
  if (!svixId || !svixTimestamp || !svixSignature) {
    logger.warn("Missing Svix headers in Resend webhook");
    res.status(400).json({ error: "Missing webhook signature headers" });
    return;
  }

  let payload: ResendWebhookPayload;
  try {
    const wh = new Webhook(webhookSecret);
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody?.toString() || JSON.stringify(req.body);
    payload = wh.verify(rawBody, {
      "svix-id": svixId,
      "svix-timestamp": svixTimestamp,
      "svix-signature": svixSignature,
    }) as ResendWebhookPayload;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Verification failed";
    logger.error("Resend webhook signature verification failed", { error: message });
    res.status(401).json({ error: "Invalid webhook signature" });
    return;
  }

  if (payload.type !== "email.bounced" && payload.type !== "email.complained") {
    res.status(200).json({ received: true, processed: false, reason: "unhandled_type" });
    return;
  }

  // Svix retries and replays inside its tolerance window carry the same
  // svix-id. Claim the id with a create-only write so one bounce is counted
  // once. Cost: 1 write per bounce or complaint event (a handful a day).
  if (!(await claimWebhookEvent(svixId, payload.type))) {
    res.status(200).json({ received: true, processed: false, reason: "duplicate" });
    return;
  }

  const kind = bounceKindFromPayload(payload);
  const reason = payload.data?.bounce?.message || (kind === "complaint" ? "Marked as spam" : null);
  const recipients = getRecipients(payload);

  if (recipients.length === 0) {
    logger.warn("Resend bounce webhook without recipients", { type: payload.type });
    res.status(200).json({ received: true, processed: false, reason: "no_recipients" });
    return;
  }

  for (const recipient of recipients) {
    try {
      const { state, becameSuppressed } = await recordEmailBounce(recipient, kind, reason);
      logger.info("Recorded email bounce", {
        email: normalizeEmail(recipient),
        kind,
        totalBounces: state.totalBounces,
        transientCount: state.transientCount,
        permanent: state.permanent,
        suppressedUntil: state.suppressedUntil,
        becameSuppressed,
      });

      if (becameSuppressed) {
        await notifyOwnersOfSuppression(recipient, state);
      }
    } catch (error) {
      // Log and continue — never 500 back to Resend for a single bad recipient,
      // or the whole event gets retried and double-counts the others.
      logger.error("Failed to process bounce for recipient", { recipient, error });
    }
  }

  res.status(200).json({ received: true, processed: true });
});
