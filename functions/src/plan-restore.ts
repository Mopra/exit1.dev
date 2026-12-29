/**
 * Command: put back what a cut-back changed, now that a better plan is stored.
 * What may be put back is decided in plan-cut-policy.ts.
 *
 * Safe to repeat: an item loses its record in the same commit that restores it.
 * An API key comes back only while it still carries the cut-back's own stamp. A
 * key the user revoked, or one that went with a removed team member, has
 * another reason on it and stays off.
 *
 * Custom status domains are not put back here. Connecting one is a call to
 * Cloudflare and may need the customer's DNS, so it stays `disabled` with the
 * reason `plan_downgrade`, and the status page editor offers Reconnect.
 */
import * as logger from "firebase-functions/logger";
import { firestore, type UserTier } from "./init";
import { CONFIG } from "./config";
import { notifySettingsEdit } from "./check-helpers";
import { addCheckEdit, requireStoredTier, runGuarded, type AccountGuard } from "./plan-batches";
import {
  isPausedByCut, isSwitchedOffByCut, PLAN_CUT_TIER_FIELD, restoreCheck, restorePage, SWITCH_BACK_ON, wasSwitchedOffByCut,
} from "./plan-cut-policy";

const CHUNK = 150;

type Snap = FirebaseFirestore.QueryDocumentSnapshot;

const newestFirst = (a: Snap, b: Snap) => (Number(b.data().createdAt) || 0) - (Number(a.data().createdAt) || 0);

const chunksOf = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));

const ownedBy = (collection: string, userId: string) =>
  firestore.collection(collection).where("userId", "==", userId).get();

async function restoreChecks(userId: string, tier: UserTier, guard: AccountGuard): Promise<{ changed: number; resumed: number; left: boolean }> {
  const limits = CONFIG.getTierLimits(tier);
  const { docs } = await ownedBy("checks", userId);
  const running = docs.filter((d) => d.data().disabled !== true).length;
  const mayResume = new Set(
    docs.filter((d) => isPausedByCut(d.data())).sort(newestFirst)
      .slice(0, Math.max(0, limits.maxChecks - running))
      .map((d) => d.id),
  );

  const total = { changed: 0, resumed: 0, left: false };
  for (const chunk of chunksOf(docs.filter((d) => d.data().planCut), CHUNK)) {
    // Read again inside the transaction: the user may be editing right now.
    const done = await runGuarded(userId, guard, async (tx) => {
      const result = { changed: 0, resumed: 0, left: false };
      for (const doc of await tx.getAll(...chunk.map((d) => d.ref))) {
        const plan = doc.exists ? restoreCheck(doc.data()!, limits, mayResume.has(doc.id), Date.now()) : null;
        if (!plan) continue;
        tx.update(doc.ref, plan.updates as FirebaseFirestore.DocumentData);
        result.left ||= plan.left;
        if (Object.keys(plan.updates).length === 1) continue; // only the record itself
        addCheckEdit(tx, doc.id);
        result.changed++;
        if (plan.updates.disabled === false) result.resumed++;
      }
      return result;
    });
    total.changed += done.changed;
    total.resumed += done.resumed;
    total.left ||= done.left;
  }
  return total;
}

type Doc = Record<string, unknown>;

/**
 * Webhooks, status pages, API keys and SMS settings: back on, newest first, up
 * to the plan's cap. `cutOff` says which ones the cut-back switched off.
 */
async function switchBackOn(
  userId: string,
  docs: Snap[],
  cap: number,
  guard: AccountGuard,
  cutOff: (item: Doc) => boolean = isSwitchedOffByCut,
): Promise<{ on: number; left: boolean }> {
  const paused = docs.filter((d) => cutOff(d.data())).sort(newestFirst);
  const running = docs.filter((d) => d.data().enabled !== false).length;
  const chosen = paused.slice(0, Math.max(0, cap - running));
  if (chosen.length > 0) {
    await runGuarded(userId, guard, async (tx) => {
      const fresh = await tx.getAll(...chosen.map((d) => d.ref));
      for (const doc of fresh) {
        if (doc.exists && cutOff(doc.data()!)) tx.update(doc.ref, SWITCH_BACK_ON as FirebaseFirestore.DocumentData);
      }
    });
  }
  return { on: chosen.length, left: paused.length > chosen.length };
}

/** Branding and custom layouts, on a plan with the status page builder. */
async function restorePages(userId: string, docs: Snap[], hasBuilder: boolean, guard: AccountGuard): Promise<{ left: boolean }> {
  const cut = docs.filter((d) => d.data().planCut);
  if (!hasBuilder) return { left: cut.length > 0 };
  for (const chunk of chunksOf(cut, CHUNK)) {
    await runGuarded(userId, guard, async (tx) => {
      for (const doc of await tx.getAll(...chunk.map((d) => d.ref))) {
        const updates = doc.exists ? restorePage(doc.data()!) : null;
        if (updates) tx.update(doc.ref, updates as FirebaseFirestore.DocumentData);
      }
    });
  }
  return { left: false };
}

/**
 * Bring the account back as far as `tier` allows. The caller has checked that
 * it was cut to a lower tier. Stops with PlanChangedError when another plan is
 * stored meanwhile; the event for that plan takes over.
 */
export async function restorePlanCut(userId: string, tier: UserTier): Promise<void> {
  const guard = requireStoredTier((stored) => stored === tier);
  const limits = CONFIG.getTierLimits(tier);
  const checks = await restoreChecks(userId, tier, guard);

  const [webhookDocs, pageDocs, keyDocs, smsDoc] = await Promise.all([
    ownedBy("webhooks", userId),
    ownedBy("status_pages", userId),
    ownedBy("apiKeys", userId),
    firestore.collection("smsSettings").doc(userId).get(),
  ]);
  const webhooks = await switchBackOn(userId, webhookDocs.docs, limits.maxWebhooks, guard);
  // No switch in the app for these two, so an edit since the cut-back does not count as a choice.
  const pages = await switchBackOn(userId, pageDocs.docs, limits.maxStatusPages, guard, wasSwitchedOffByCut);
  const keys = await switchBackOn(userId, keyDocs.docs, limits.maxApiKeys, guard, wasSwitchedOffByCut);
  const looks = await restorePages(userId, pageDocs.docs, limits.statusPageBuilder, guard);
  const sms = await switchBackOn(userId, smsDoc.exists ? [smsDoc as Snap] : [], limits.smsAlerts ? 1 : 0, guard);

  const left = checks.left || webhooks.left || pages.left || keys.left || looks.left || sms.left;
  await runGuarded(userId, guard, (tx) => {
    tx.update(firestore.collection("users").doc(userId), { [PLAN_CUT_TIER_FIELD]: left ? tier : null });
  });
  if (webhooks.on > 0 || sms.on > 0) await notifySettingsEdit(userId);
  logger.info(`[plan-restore] put back what an earlier cut-back changed for ${userId}`, {
    tier, checksChanged: checks.changed, checksResumed: checks.resumed,
    webhooks: webhooks.on, statusPages: pages.on, apiKeys: keys.on, sms: sms.on, left,
  });
}
