// The callables that delete, enable and disable checks, one or many. Split
// out of checks.ts.
import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { firestore, getUserTier, getMaxChecksForUser } from "./init";
import { CONFIG } from "./config";
import { Website } from "./types";
import {
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
  CLERK_SECRET_KEY_DEV,
  CLERK_SECRET_KEY_PROD,
} from "./env";
import { flushBigQueryInserts } from "./bigquery";
import { handleCheckDisabled } from "./check-events";
import {
  withFirestoreRetry,
  deleteCheckAndCount,
  deleteChecksAndCount,
  enableCheckWithinLimits,
  enableChecksWithinLimits,
  type DeleteCheckResult,
} from "./check-helpers";
import { resolveAccountId } from "./team-access";
import { enforceCallableRateLimit } from "./callable-rate-limit";
import { getCheckById, getChecksByIds, updateCheckFields } from "./checks-repo";
import { notifyCheckEdit } from "./check-callable-shared";

/**
 * Take checks off every status page of the account that shows them. One check
 * is looked up by itself. For several, the account's pages are read once.
 */
const removeChecksFromStatusPages = async (uid: string, checkIds: string[]): Promise<void> => {
  if (checkIds.length === 0) return;
  const pages = firestore.collection("status_pages").where("userId", "==", uid);
  const snapshot = checkIds.length === 1
    ? await pages.where("checkIds", "array-contains", checkIds[0]).get()
    : await pages.get();
  const wanted = new Set(checkIds);
  const changes = snapshot.docs.flatMap((doc) => {
    const shown: unknown = doc.data().checkIds;
    const onPage = Array.isArray(shown) ? shown.filter((id): id is string => typeof id === "string" && wanted.has(id)) : [];
    return onPage.length > 0 ? [{ ref: doc.ref, onPage }] : [];
  });
  if (changes.length === 0) return;

  const { FieldValue } = await import("firebase-admin/firestore");
  const BATCH_SIZE = 400;
  for (let i = 0; i < changes.length; i += BATCH_SIZE) {
    const batch = firestore.batch();
    changes.slice(i, i + BATCH_SIZE).forEach(({ ref, onPage }) => {
      batch.update(ref, {
        checkIds: FieldValue.arrayRemove(...onPage),
        updatedAt: Date.now(),
      });
    });
    await batch.commit();
  }
  logger.info(`Removed ${checkIds.length} check(s) from ${changes.length} status page(s) of ${uid}`);
};

// Callable function to delete a website
export const deleteWebsite = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const { id } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  if (!id) {
    throw new HttpsError("invalid-argument", "Website ID required");
  }
  // Check if website exists and belongs to user
  const website = await getCheckById(id);
  if (!website) {
    throw new HttpsError("not-found", "Website not found");
  }
  if (website.userId !== uid) {
    throw new HttpsError("permission-denied", "Insufficient permissions");
  }

  // Remove check from all status pages that reference it
  await removeChecksFromStatusPages(uid, [id]);

  // Delete the check and give its slot back in one transaction
  await deleteCheckAndCount(uid, id);
  await notifyCheckEdit(id, 'removed');

  return { success: true };
});

/** A list of check ids from a callable's data, or an invalid-argument error. */
const readBulkIds = (ids: unknown, max: number): string[] => {
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => typeof id === "string" && id && !id.includes("/"))) {
    throw new HttpsError("invalid-argument", "ids must be a list of check IDs");
  }
  if (ids.length > max) {
    throw new HttpsError("invalid-argument", `Maximum ${max} checks at once`);
  }
  return [...new Set<string>(ids)];
};

// A bulk call may name 1,000 checks, so the limit counts checks, not calls: a
// caller in a loop can't make us read or write more than this a minute, while
// selecting every check of the largest plan a few times in a row still works.
const BULK_CHECKS_PER_MINUTE = 5000;
// What a call counts for at least, so a loop of one-check calls (each one a
// limiter write) stops at 200 a minute instead of 5,000.
const BULK_MIN_COST = 25;

/**
 * Tell the runner about these checks. Never throws: the checks are changed
 * whatever happens here, and the runner's resync finds what a notice missed.
 */
const notifyBulkEdit = async (uid: string, ids: string[], action: 'modified' | 'removed'): Promise<void> => {
  const notified = await Promise.allSettled(ids.map((id) => withFirestoreRetry(() => notifyCheckEdit(id, action))));
  const missed = notified.filter((n) => n.status === "rejected").length;
  if (missed > 0) logger.warn(`Bulk ${action}: ${missed} check edit notices failed for user ${uid}`);
};

const enforceBulkRateLimit = (action: string, uid: string, checkCount: number): Promise<void> =>
  enforceCallableRateLimit({
    action,
    key: uid,
    limit: BULK_CHECKS_PER_MINUTE,
    windowMs: 60_000,
    cost: Math.max(checkCount, BULK_MIN_COST),
    message: "Too many checks changed at once. Please wait a minute and try again.",
  });

const MAX_BULK_DELETE = 1000;

/**
 * Delete many checks in one call, with everything deleteWebsite does for one:
 * off the account's status pages, deleted and counted, and the runner told.
 * Every id gets its own result.
 */
export const bulkDeleteChecks = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const uid = await resolveAccountId(request, "write");
  const ids = readBulkIds(request.data?.ids, MAX_BULK_DELETE);
  await enforceBulkRateLimit("bulkDeleteChecks", uid, ids.length);

  // As in deleteWebsite, only the account's own checks go any further.
  const found = await getChecksByIds(ids);
  const owned = found.flatMap((check) => (check?.userId === uid ? [check.id] : []));

  await removeChecksFromStatusPages(uid, owned);
  // The account's check a moment ago and not there when its part was written:
  // an earlier attempt of the same write deleted it and lost the reply. That
  // is still deleted, so it gets its notice and its success like the others.
  // Notices go out part by part, so a call that dies midway leaves few behind.
  const outcome = owned.length > 0
    ? await deleteChecksAndCount(uid, owned, firestore, (part) => notifyBulkEdit(uid, part, 'removed'))
    : new Map<string, DeleteCheckResult>();

  return {
    results: ids.map((id) => {
      const result = outcome.get(id) ?? "never_owned";
      if (result === "deleted" || result === "not_found") return { id, success: true };
      return {
        id,
        success: false,
        error: result === "failed" ? "Could not delete this check right now. Try again." : "Check not found",
      };
    }),
  };
});

/**
 * What an account may enable. Must use the *effective* cap: a grandfathered
 * Free user whose checks were all disabled (e.g. by handlePlanDowngrade) would
 * otherwise be stranded with no way to recover the slots they already owned.
 */
const enableLimitsFor = async (uid: string) => {
  const userTier = await getUserTier(uid);
  return {
    maxChecks: await getMaxChecksForUser(uid, userTier),
    minIntervalMinutes: CONFIG.getMinCheckIntervalMinutesForTier(userTier),
  };
};

// The same words the public API uses. The top plan is not told to upgrade.
const enableRefusedMessage = (enabledCount: number, maxChecks: number): string => {
  const proMax = CONFIG.getMaxChecksForTier('pro');
  return `Plan limit reached: ${enabledCount} checks are enabled and your plan allows ${maxChecks}. ` +
    'Disable or delete another check first' +
    (maxChecks < proMax ? `, or upgrade for up to ${proMax} checks.` : '.');
};

const MAX_BULK_ENABLE = 1000;

/**
 * Enable many checks in one call. As many as fit the plan are enabled, in the
 * order given, and every id gets its own result.
 */
export const bulkEnableChecks = onCall({
  cors: true,
  maxInstances: 10,
  // Same as toggleCheckStatus: the cap needs a real tier.
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "write");
  const ids = readBulkIds(request.data?.ids, MAX_BULK_ENABLE);
  await enforceBulkRateLimit("bulkEnableChecks", uid, ids.length);

  const limits = await enableLimitsFor(uid);
  // As in the single toggle, a check that was on already gets its notice only
  // while it is unprobed: the reply or the notices of an earlier call may have
  // been lost, and the runner would not probe it until its resync. One the
  // runner has probed is left alone: a notice makes the runner reload it from
  // its doc, which can be an hour behind what the runner holds, and that can
  // repeat or drop an alert. Notices go out part by part, so a call that dies
  // midway leaves few checks enabled but unannounced.
  const outcome = await enableChecksWithinLimits(uid, ids, limits, Date.now(), firestore, (part) =>
    notifyBulkEdit(uid, [...part].filter(([, r]) => r.status === "enabled" || (r.status === "already_enabled" && r.unprobed)).map(([id]) => id), 'modified'));

  return {
    results: [...outcome].map(([id, result]) => {
      switch (result.status) {
        case "enabled":
        case "already_enabled":
          return { id, success: true };
        case "refused":
          return { id, success: false, error: enableRefusedMessage(result.enabledCount, limits.maxChecks) };
        case "not_found":
          return { id, success: false, error: "Check not found" };
        case "failed":
          return { id, success: false, error: "Could not enable this check right now. Try again." };
      }
    }),
  };
});

// Function to enable/disable a check manually
export const toggleCheckStatus = onCall({
  cors: true,
  maxInstances: 10,
  // RESEND_*/DAY3_*: handleCheckDisabled email notifications. Both providers
  // are bound because system_settings/email_provider decides at send time
  // which one carries the message.
  // CLERK_*: the re-enable gate compares against the user's tier cap, so
  // getUserTier() must be able to fall back to a live Clerk lookup. Without
  // these bound it silently serves a stale cached tier and can 429 a user who
  // is entitled to the slot.
  secrets: [RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM, CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const { id, disabled, reason } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  if (!id) {
    throw new HttpsError("invalid-argument", "Check ID required");
  }

  // Check if check exists and belongs to user
  const checkData = await getCheckById(id);
  if (!checkData) {
    throw new HttpsError("not-found", "Check not found");
  }
  if (checkData.userId !== uid) {
    throw new HttpsError("permission-denied", "Insufficient permissions");
  }

  const now = Date.now();
  const disabledReason = reason || "Manually disabled by user";

  if (disabled) {
    await withFirestoreRetry(() => updateCheckFields(id, {
      disabled,
      updatedAt: now,
      disabledAt: now,
      disabledReason,
    }));
    await notifyCheckEdit(id, 'modified');
  } else {
    const limits = await enableLimitsFor(uid);
    const result = await enableCheckWithinLimits(uid, id, limits, now);
    if (result.status === "not_found") {
      throw new HttpsError("not-found", "Check not found");
    }
    if (result.status === "refused") {
      throw new HttpsError("resource-exhausted", enableRefusedMessage(result.enabledCount, limits.maxChecks));
    }
    // Also when it was enabled already but never probed since: the reply or
    // the notice of an earlier call may have been lost, and the runner would
    // not probe it until its resync. One the runner has probed gets no notice:
    // it would make the runner reload the check from a doc that can be an hour
    // behind, which can repeat or drop an alert.
    if (result.status === "enabled" || result.unprobed) await notifyCheckEdit(id, 'modified');
  }

  // If disabling, record history to BigQuery and send notification email
  // (replaces the old logCheckDisabled Firestore trigger)
  if (disabled) {
    const website: Website = { ...checkData, id };
    await handleCheckDisabled(website, disabledReason, now);
    await flushBigQueryInserts(); // Ensure history is persisted immediately
  }

  return {
    success: true,
    disabled,
    message: disabled ? "Check disabled" : "Check enabled"
  };
});
