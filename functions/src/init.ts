import * as logger from "firebase-functions/logger";
import { initializeApp, applicationDefault } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { onCall } from "firebase-functions/v2/https";
import { createClerkClient } from '@clerk/backend';
import { CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD } from "./env";
import { CONFIG } from "./config";
import {
  applyReverseTrial,
  cachedPaidTier,
  readReverseTrial,
  shouldStampConversion,
  trialCacheExpired,
  type ReverseTrialState,
} from "./reverse-trial-policy";
import { fetchEntitlement, isClerkOutage } from "./clerk-entitlement";
import { PLAN_CUT_TIER_FIELD } from "./plan-cut-policy";
import { LookupCooldown } from "./lookup-cooldown";
import { storeTierIfUnchanged, TierConflictError, tierVersion } from "./tier-store";
import { losesPlanUnsettled, type PlanRules } from "./subscription-tier-policy";
import { planHoldUntil } from "./plan-hold-policy";

// Initialize Firebase Admin
initializeApp({
  credential: applicationDefault(),
});

// Initialize Firestore
export const firestore = getFirestore();
// Avoid failing updates due to undefined fields in partial updates
firestore.settings({ ignoreUndefinedProperties: true });

// Singleton Auth instance — shared with the VPS runner so WS connections
// verify ID tokens against the same initialized admin app. Exposed here so
// callers don't have to call initializeApp themselves (which would mint a
// second app instance and burn one credential lookup per call site).
export const auth = getAuth();

// Initialize Clerk clients for dual-instance support (dev and prod)
// Environment variables:
// - CLERK_SECRET_KEY_PROD: Production instance secret key (explicit)
// - CLERK_SECRET_KEY_DEV: Development instance secret key
// 
// To set these via Firebase CLI:
// firebase functions:config:set clerk.secret_key_prod="your_prod_key"
// firebase functions:config:set clerk.secret_key_dev="your_dev_key"
// Then redeploy functions

let clerkClient: ReturnType<typeof createClerkClient> | null = null;
let clerkClientDev: ReturnType<typeof createClerkClient> | null = null;
let clerkClientProd: ReturnType<typeof createClerkClient> | null = null;

try {
  // Initialize production client
  // Firebase Functions v2 automatically makes secrets available as environment variables
  // Secrets set via 'firebase functions:secrets:set' are accessible via process.env
  const secretKey = process.env.CLERK_SECRET_KEY_PROD;

  if (secretKey) {
    clerkClientProd = createClerkClient({
      secretKey: secretKey,
    });
    clerkClient = clerkClientProd; // Default to prod for backward compatibility
    logger.info('Clerk production client initialized successfully');
  }

  // Initialize development client
  const devSecretKey = process.env.CLERK_SECRET_KEY_DEV;

  if (devSecretKey) {
    clerkClientDev = createClerkClient({
      secretKey: devSecretKey,
    });
    logger.info('Clerk development client initialized successfully');
  }

  if (!secretKey && !devSecretKey) {
    logger.warn('No Clerk secret keys found. User management features will be limited.');
    logger.warn('Available env vars:', Object.keys(process.env).filter(key => key.includes('CLERK')));
  }
} catch (error) {
  logger.error('Failed to initialize Clerk clients:', error);
}

// Helper function to get the appropriate Clerk client based on instance type
export function getClerkClient(instance: 'dev' | 'prod'): ReturnType<typeof createClerkClient> | null {
  if (instance === 'dev') {
    return clerkClientDev;
  } else {
    return clerkClientProd || clerkClient; // Fallback to default client
  }
}

/**
 * Resolve a user's primary email from Clerk, trying prod then dev. Returns
 * null if the user can't be found in either instance or no Clerk client is
 * configured. Used by Resend automation triggers that have a uid but need
 * an email to address the event.
 */
export async function getUserEmailFromClerk(uid: string): Promise<string | null> {
  const candidates = [
    getClerkClient('prod'),
    getClerkClient('dev'),
  ].filter((c): c is ReturnType<typeof createClerkClient> => c !== null);

  for (const client of candidates) {
    try {
      const user = await client.users.getUser(uid);
      const primary = user.emailAddresses?.find((e) => e.id === user.primaryEmailAddressId)
        ?? user.emailAddresses?.[0];
      if (primary?.emailAddress) return primary.emailAddress;
    } catch {
      // 404 in this instance — try the next one.
    }
  }
  return null;
}

export type UserTier = 'free' | 'indie' | 'nano' | 'pro';

// OPTIMIZATION: Extended from 1 hour to 2 hours to reduce Clerk API calls
// Trade-off: Tier changes take longer to reflect (acceptable since subscription changes are rare)
const USER_TIER_CACHE_MS = 2 * 60 * 60 * 1000; // 2 hours

export function normalizeTier(value: unknown): UserTier | null {
  // Back-compat: migrate values stored by older deploys.
  if (value === 'premium') return 'nano';
  // Agency was retired; Pro absorbed its entitlements, so both legacy values
  // land on 'pro' with no loss of capability.
  if (value === 'scale' || value === 'agency') return 'pro';
  if (value === 'free' || value === 'indie' || value === 'nano' || value === 'pro') return value;
  return null;
}

// Exact plan-key → tier mapping. Keys match Clerk plan.slug verbatim.
// Unknown keys fall back to 'free'.
export const PLAN_KEY_TO_TIER: Record<string, UserTier> = {
  free_user: 'free',
  indie: 'indie',    // new Indie tier
  nano: 'pro',       // Founders — grandfathered onto Pro entitlements
  nanov2: 'nano',    // new Nano
  pro: 'pro',
  agency: 'pro',     // retired tier — Pro now carries every Agency entitlement
  scale: 'pro',      // legacy, no subscribers
  starter: 'nano',   // legacy
};

// Tier ranking. Used to pick the strongest active subscription when a user has
// several, and to order upgrade/downgrade decisions. Every limit follows the
// same order (tier-ladder.test.ts checks it): a higher tier is never slower.
export const TIER_RANK: Record<UserTier, number> = { free: 0, indie: 1, nano: 2, pro: 3 };

export const PLAN_RULES: PlanRules = { planTiers: PLAN_KEY_TO_TIER, rank: TIER_RANK };

export function tierFromPlanKey(planKey: string | null | undefined): UserTier {
  if (!planKey) return 'free';
  return PLAN_KEY_TO_TIER[planKey] ?? 'free';
}

const lookupCooldown = new LookupCooldown();

/**
 * What Clerk says this user pays for. Null when Clerk does not know them.
 *
 * Throws on anything short of a real answer: a failed or slow read, a missing
 * key, a running plan we have no tier for. It must never answer "free" then:
 * that would be stored as real, and other code acts on a stored Free. Callers
 * use the last known tier instead.
 *
 * After a failure the next calls throw at once for a few seconds, so an outage
 * slows nobody down and does not flood Clerk.
 */
async function fetchTierFromClerk(
  uid: string,
  { retryUser = false }: { retryUser?: boolean } = {},
): Promise<{ tier: UserTier; planKey: string | null; settled: boolean } | null> {
  const now = Date.now();
  if (retryUser ? lookupCooldown.outage(now) : lookupCooldown.blocked(uid, now)) {
    throw new Error('Clerk lookup skipped: it failed a moment ago');
  }
  try {
    const found = await fetchEntitlement(uid, PLAN_RULES, Date.now(), { noSubscriptionIsFree: true });
    if (found?.kind === 'unknown_plan') {
      throw new Error(`No tier for running Clerk plan ${found.slugs.join(', ')}`);
    }
    lookupCooldown.succeeded(uid);
    return found && { tier: found.tier, planKey: found.planKey, settled: found.settled };
  } catch (e) {
    lookupCooldown.failed(uid, isClerkOutage(e), Date.now());
    throw e;
  }
}

/**
 * The Clerk tier with no fallbacks: throws unless Clerk answered for a user it
 * knows. Used where a wrong 'free' would take something away from someone. Has
 * no last known tier to offer, so a user who tries again gets a new lookup.
 */
export const fetchTierFromClerkStrict = async (uid: string): Promise<{ tier: UserTier; planKey: string | null }> => {
  const paid = await fetchTierFromClerk(uid, { retryUser: true });
  if (!paid) throw new Error(`Clerk does not know ${uid}`);
  return { tier: paid.tier, planKey: paid.planKey };
};

type FreshTier = {
  tier: UserTier;
  planKey: string | null;
  /** What Clerk alone says, before the reverse trial is laid on top. */
  paidTier: UserTier;
  source: 'reverse_trial' | 'clerk';
  /** False when Clerk's answer is not one to switch anything off on (KnownEntitlement.settled). */
  settled: boolean;
};

/** The parts of a user doc that tier resolution works on. */
interface TierCache {
  exists: boolean;
  tier: UserTier | null;
  planKey: string | null;
  updatedAt: number;
  /** Tier the resources were last cut to by plan enforcement, null when nothing is left to put back. */
  cutTo: UserTier | null;
  /** The stored tier came from an answer that was not settled. */
  unsettled: boolean;
  /** When a hold on plan enforcement ends, 0 without one (plan-hold-policy.ts). */
  holdUntil: number;
  trial: ReverseTrialState;
}

function readTierCache(snap: FirebaseFirestore.DocumentSnapshot): TierCache {
  const data = snap.data();
  return {
    exists: snap.exists,
    tier: normalizeTier(data?.tier),
    planKey: typeof data?.subscribedPlanKey === 'string' ? data.subscribedPlanKey || null : null,
    updatedAt: tierVersion(data),
    cutTo: normalizeTier(data?.[PLAN_CUT_TIER_FIELD]),
    unsettled: data?.[TIER_UNSETTLED_FIELD] === true,
    holdUntil: planHoldUntil(data),
    trial: readReverseTrial(data),
  };
}

/**
 * On the user doc, true while the stored tier comes from an answer that was not
 * settled: Clerk listed nothing that runs, or a charge was still going through.
 * Good enough to serve, never grounds for switching something off.
 */
const TIER_UNSETTLED_FIELD = 'tierUnsettled';

/** An account on hold loses nothing because of its plan, so its tier is never confirmed. */
const notOnHold = (cache: TierCache): boolean => Date.now() >= cache.holdUntil;

/** The part of a lookup result that says the tier comes from an answer that was not settled. Absent when it was. */
const unsettledMark = (settled: boolean): { unsettled?: true } => (settled ? {} : { unsettled: true });

/** A tier cached from a trial that has since ended is stale however new it is. */
const isFresh = (cache: TierCache): boolean =>
  cache.tier !== null && cache.updatedAt > Date.now() - USER_TIER_CACHE_MS && !trialCacheExpired(cache.trial, Date.now());

/**
 * What to serve when Clerk does not answer: the last known tier. Without one,
 * Free, or the trial's tier while a trial runs. That guess is never stored.
 */
const lastKnownTier = (cache: TierCache): UserTier =>
  cache.tier ? effectiveCachedTier(cache.tier, cache.trial) : applyReverseTrial('free', cache.trial, Date.now()).tier;

/**
 * Clerk's tier with the reverse trial laid on top. Every tier resolution goes
 * through here, so the trial is honoured wherever tier matters and only ever
 * lifts Free (see reverse-trial-policy.ts).
 */
async function resolveFreshTier(uid: string, cache: TierCache): Promise<FreshTier | null> {
  const paid = await fetchTierFromClerk(uid);
  if (!paid) return null;
  // Throws, so every caller falls back to the last known tier and stores
  // nothing. Clerk is asked again after the cool-down, until it is clear.
  if (losesPlanUnsettled(paid, cache.tier && cachedPaidTier(cache.tier, cache.trial), PLAN_RULES)) {
    lookupCooldown.failed(uid, false, Date.now());
    throw new Error(`Clerk's answer for ${uid} is not settled; the last known tier stands`);
  }
  const eff = applyReverseTrial(paid.tier, cache.trial, Date.now());
  return { tier: eff.tier, planKey: paid.planKey, paidTier: paid.tier, source: eff.source, settled: paid.settled };
}

/** A cached tier as it should be served now: the trial applied, or taken off once it is over. */
function effectiveCachedTier(cachedTier: UserTier, trial: ReverseTrialState): UserTier {
  return applyReverseTrial(cachedPaidTier(cachedTier, trial), trial, Date.now()).tier;
}

/**
 * Persist a freshly-resolved tier to the user doc AND re-denormalise it onto the
 * user's check docs whenever it actually changed.
 *
 * This is the single choke point every tier resolution passes through, which is
 * why the check-doc sync belongs here rather than only in the Clerk webhook.
 * `clerkWebhook` backfills on subscription events — but a Pro grant made through
 * Clerk publicMetadata (`lifetimeNano`, `admin` — see fetchTierFromClerk above)
 * produces NO subscription event, so nothing backfilled and check docs kept the
 * user's previous tier indefinitely. That silently disabled SMS (the only
 * Pro-exclusive feature gated off `check.userTier`) for every affected check
 * while email, which has no tier gate, kept firing.
 *
 * Anchoring the sync to the resolved tier covers every grant path —
 * subscription, metadata, admin flag, manual edit — including any future one,
 * rather than enumerating them.
 *
 * Deliberately UPGRADE-ONLY: downgrades have a dedicated path (clerkWebhook →
 * enforceTierCeiling / handlePlanDowngrade), which does far more than stamp a
 * tier. Duplicating just the stamp here would fight that.
 *
 * It also finishes a restore after a cut-back (plan-restore.ts) that a better
 * plan has made due, whichever path found the better plan.
 *
 * The backfill is awaited rather than fire-and-forget: a floating promise can be
 * frozen with the instance before it lands. It only runs on an actual upgrade,
 * so the hot path is unaffected, and a failure is swallowed: tier resolution
 * must never fail because a cache sync did.
 *
 * Returns the tier to serve. Somebody else may have stored one while we asked
 * Clerk (the webhook, right after a purchase); theirs then stands.
 */
const persistTierAndSyncChecks = async (
  userRef: FirebaseFirestore.DocumentReference,
  uid: string,
  fresh: FreshTier,
  cache: TierCache,
): Promise<UserTier> => {
  try {
    await storeTierIfUnchanged(firestore, uid, {
      tier: fresh.tier,
      subscribedPlanKey: fresh.planKey,
      tierSource: fresh.source,
      // Written only when it is set or has to be cleared, so most docs never get the field.
      ...(fresh.settled === cache.unsettled ? { [TIER_UNSETTLED_FIELD]: !fresh.settled } : {}),
      // A paid plan seen on a trial account ends the trial for good.
      ...(shouldStampConversion(fresh.paidTier, cache.trial) ? { reverseTrialConvertedAt: Date.now() } : {}),
    }, { version: cache.updatedAt, createDoc: !cache.exists });
  } catch (e) {
    if (!(e instanceof TierConflictError)) {
      // Clerk's answer is real, also when we fail to write it down.
      logger.warn(`Storing the tier of ${uid} failed`, e);
      return fresh.tier;
    }
    const stored = readTierCache(await userRef.get());
    return stored.tier ? effectiveCachedTier(stored.tier, stored.trial) : fresh.tier;
  }

  // Unknown previous tier is not treated as an upgrade: we cannot tell a real
  // grant from a failed read, and guessing wrong writes the wrong tier fleet-wide.
  const upgraded = cache.tier !== null && TIER_RANK[fresh.tier] > TIER_RANK[cache.tier];
  const restoreDue = cache.cutTo !== null && TIER_RANK[fresh.tier] > TIER_RANK[cache.cutTo];
  if (!upgraded && !restoreDue) return fresh.tier;

  try {
    // Dynamic import: plan-enforcement imports from this module, so a static
    // import here would be a cycle.
    const { backfillCheckUserTier } = await import('./plan-enforcement.js');
    const updated = await backfillCheckUserTier(uid, fresh.tier);
    if (updated > 0) {
      logger.info(
        `Tier upgrade for ${uid}: ${cache.tier} → ${fresh.tier}, ` +
        `re-denormalised userTier onto ${updated} check(s)`,
      );
    }
  } catch (e) {
    logger.warn(`Failed to sync userTier onto checks for ${uid} after tier change`, e);
  }
  return fresh.tier;
};

// Helper function to get user tier (cached in Firestore, falls back safely to free)
export const getUserTier = async (uid: string): Promise<UserTier> =>
  (await getUserTierDetailed(uid)).tier;

/**
 * getUserTier plus whether the answer is real. `failedOpen` is true when
 * Firestore failed, or Clerk failed for a user with no tier on record, and the
 * tier is only a safe default. Callers must not act on it: keep it briefly (the
 * VPS runner) and take nothing away because of it.
 *
 * `confirmed` is false for that guess and also for a last known tier we could
 * not refresh, which may be hours old, and for an account on hold
 * (`planHoldUntil`). The hold costs no read: it sits on the user doc this
 * reads anyway.
 *
 * `unsettled` is set when Clerk answered, but with nothing clear: no item that
 * runs, or a charge still going through. Such a tier is fine for limits on
 * what a user may create. Code that switches something off needs a tier that
 * is confirmed and not unsettled. It is its own flag because the VPS runner
 * asks again within minutes after `confirmed: false`, which would be a wasted
 * users-doc read here: the stored answer stays the same until its next refresh.
 */
export const getUserTierDetailed = async (
  uid: string,
): Promise<{ tier: UserTier; failedOpen: boolean; confirmed: boolean; unsettled?: true }> => {
  const userRef = firestore.collection('users').doc(uid);
  let cache: TierCache;
  try {
    cache = readTierCache(await userRef.get());
  } catch (error) {
    logger.warn(`Reading the tier of ${uid} failed, defaulting to free:`, error);
    return { tier: 'free', failedOpen: true, confirmed: false };
  }
  if (cache.tier && isFresh(cache)) {
    return {
      tier: effectiveCachedTier(cache.tier, cache.trial),
      failedOpen: false,
      confirmed: notOnHold(cache),
      ...unsettledMark(!cache.unsettled),
    };
  }

  try {
    const fresh = await resolveFreshTier(uid, cache);
    // Deleted from Clerk: Free is true, but storing it would bring a deleted account's doc back.
    if (!fresh) return { tier: 'free', failedOpen: false, confirmed: true };
    return {
      tier: await persistTierAndSyncChecks(userRef, uid, fresh, cache),
      failedOpen: false,
      confirmed: notOnHold(cache),
      ...unsettledMark(fresh.settled),
    };
  } catch (e) {
    const tier = lastKnownTier(cache);
    logger.warn(`Tier refresh failed for ${uid}, using ${cache.tier ? 'the last known tier' : 'a default'}: ${tier}`, e);
    return { tier, failedOpen: cache.tier === null, confirmed: false };
  }
};

// Force a live lookup against Clerk and refresh cache.
// Used for user-initiated tier-gated actions to match billing page behavior.
export const getUserTierLive = async (uid: string): Promise<UserTier> => {
  const userRef = firestore.collection('users').doc(uid);
  let cache: TierCache;
  try {
    cache = readTierCache(await userRef.get());
  } catch (error) {
    // Without the doc we can neither store an answer nor see a trial.
    logger.warn(`Live tier lookup for ${uid}: reading the user doc failed`, error);
    return fetchTierFromClerk(uid).then((paid) => paid?.tier ?? 'free', () => 'free' as const);
  }

  try {
    const fresh = await resolveFreshTier(uid, cache);
    return fresh ? await persistTierAndSyncChecks(userRef, uid, fresh, cache) : 'free';
  } catch (error) {
    logger.warn(`Live tier lookup failed for ${uid}, falling back to the last known tier`, error);
    return lastKnownTier(cache);
  }
};

/**
 * Resolve a user's effective check ceiling.
 *
 * Kept as an async helper (rather than folding every call site back onto
 * `CONFIG.getMaxChecksForTier`) because it is the single seam where a per-user
 * entitlement override would land. It used to resolve the retired
 * `legacyFreeChecks` grandfathering — see the note in config.ts for why that
 * mechanism is gone.
 */
export const getMaxChecksForUser = async (_uid: string, tier: UserTier): Promise<number> => {
  return CONFIG.getMaxChecksForTier(tier);
};

/**
 * Get the full plan-info record for a user: resolved tier, the raw Clerk plan
 * key, and a derived `isFounders` flag (true iff subscribed to the legacy
 * `nano` plan which maps to Pro entitlements). Uses the cached Firestore row
 * first; falls back to a live Clerk lookup when the cache is stale or empty.
 */
export const getUserPlanInfo = async (
  uid: string,
): Promise<{ tier: UserTier; subscribedPlanKey: string | null; isFounders: boolean }> => {
  const userRef = firestore.collection('users').doc(uid);
  let tier: UserTier = 'free';
  let subscribedPlanKey: string | null = null;

  try {
    const cache = readTierCache(await userRef.get());
    tier = lastKnownTier(cache);
    subscribedPlanKey = cache.planKey;
    if (!isFresh(cache)) {
      try {
        const fresh = await resolveFreshTier(uid, cache);
        tier = fresh ? await persistTierAndSyncChecks(userRef, uid, fresh, cache) : 'free';
        subscribedPlanKey = fresh?.planKey ?? null;
      } catch (e) {
        logger.warn(`getUserPlanInfo: Clerk lookup failed for ${uid}, using the last known tier`, e);
      }
    }
  } catch (error) {
    logger.warn(`getUserPlanInfo: Firestore read failed for ${uid}`, error);
  }

  return {
    tier,
    subscribedPlanKey,
    isFounders: subscribedPlanKey === 'nano',
  };
};

/**
 * Callable function that lets the frontend force-sync a user's tier from Clerk to Firestore.
 * This closes the gap where Firestore caches 'free' but Clerk has already processed payment.
 * The frontend calls this when it detects a mismatch between client-side Clerk tier and
 * backend-reported quotas.
 */
export const syncMyTier = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    return { success: false, tier: 'free' as UserTier, subscribedPlanKey: null, isFounders: false };
  }

  // getUserTierLive writes tier + subscribedPlanKey on the user doc.
  await getUserTierLive(uid);
  const info = await getUserPlanInfo(uid);
  logger.info(`syncMyTier: refreshed tier for ${uid} → ${info.tier}`, {
    subscribedPlanKey: info.subscribedPlanKey,
    isFounders: info.isFounders,
  });
  return {
    success: true,
    tier: info.tier,
    subscribedPlanKey: info.subscribedPlanKey,
    isFounders: info.isFounders,
  };
});
