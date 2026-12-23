import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldPath } from "firebase-admin/firestore";
import { firestore, getUserEmailFromClerk, getUserTier } from "./init";
import {
  CLERK_SECRET_KEY_DEV,
  CLERK_SECRET_KEY_PROD,
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
  getDay3ApiKey,
} from "./env";
import { createClerkClient } from '@clerk/backend';
import { CONFIG } from "./config";
import { triggerResendEvent } from "./resend-sync";
import { deleteContactFromDay3 } from "./contact-sync";
import { requireAdmin } from "./require-admin";
import { sendFeedbackMail } from "./feedback";
import {
  BillingNotEndedError,
  cleanReason,
  endPaidItems,
  runAccountDeletion,
} from "./account-deletion-policy";

// Simple in-memory cache for user data
const userCache = new Map<string, { data: Record<string, unknown>; timestamp: number }>();
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes in milliseconds

// Helper function to invalidate user cache
const invalidateUserCache = () => {
  userCache.clear();
  logger.info('User cache invalidated');
};

// Firestore batch limit
const BATCH_MAX = 500;

/**
 * Delete all Firestore data associated with a user.
 * Shared by self-service deleteUserAccount and admin deleteUser/bulkDeleteUsers.
 */
export async function deleteAllUserData(userId: string): Promise<{
  checks: number;
  webhooks: number;
  apiKeys: number;
  statusPages: number;
  notifications: number;
}> {
  // 1. Query all user-owned collections in parallel
  const [
    checksSnap,
    webhooksSnap,
    apiKeysSnap,
    statusPagesSnap,
    notificationsSnap,
    manualLogsSnap,
    logNotesSnap,
    teamOwnedSnap,
    teamJoinedSnap,
    teamInvitesSnap,
    guestsSnap,
    guestOfSnap,
    guestInvitesSnap,
    oauthTokensSnap,
    oauthCodesSnap,
  ] = await Promise.all([
    firestore.collection("checks").where("userId", "==", userId).get(),
    firestore.collection("webhooks").where("userId", "==", userId).get(),
    firestore.collection("apiKeys").where("userId", "==", userId).get(),
    firestore.collection("status_pages").where("userId", "==", userId).get(),
    firestore.collection("user_notifications").where("userId", "==", userId).get(),
    firestore.collection("users").doc(userId).collection("manualLogs").get(),
    firestore.collection("users").doc(userId).collection("logNotes").get(),
    // Team: the user's own team, the teams they joined, and invites they sent.
    // Keys a member minted elsewhere stop working once the membership is gone.
    firestore.collection("teamMembers").where("ownerUid", "==", userId).get(),
    firestore.collection("teamMembers").where("memberUid", "==", userId).get(),
    firestore.collection("teamInvites").where("ownerUid", "==", userId).get(),
    // The same three for view-only folder guests (folder-access.ts).
    firestore.collection("teamFolderMembers").where("ownerUid", "==", userId).get(),
    firestore.collection("teamFolderMembers").where("memberUid", "==", userId).get(),
    firestore.collection("teamFolderInvites").where("ownerUid", "==", userId).get(),
    // Agent (MCP OAuth) credentials. Without these a deleted account's agent
    // tokens survived the deletion.
    firestore.collection("mcp_oauth_tokens").where("userId", "==", userId).get(),
    firestore.collection("mcp_oauth_codes").where("userId", "==", userId).get(),
  ]);

  // 2. Collect all document refs to delete
  const allRefs: FirebaseFirestore.DocumentReference[] = [];

  // User-owned query results
  checksSnap.docs.forEach(doc => allRefs.push(doc.ref));
  webhooksSnap.docs.forEach(doc => allRefs.push(doc.ref));
  apiKeysSnap.docs.forEach(doc => allRefs.push(doc.ref));
  oauthTokensSnap.docs.forEach(doc => allRefs.push(doc.ref));
  oauthCodesSnap.docs.forEach(doc => allRefs.push(doc.ref));
  statusPagesSnap.docs.forEach(doc => allRefs.push(doc.ref));
  notificationsSnap.docs.forEach(doc => allRefs.push(doc.ref));
  manualLogsSnap.docs.forEach(doc => allRefs.push(doc.ref));
  logNotesSnap.docs.forEach(doc => allRefs.push(doc.ref));
  teamOwnedSnap.docs.forEach(doc => allRefs.push(doc.ref));
  teamJoinedSnap.docs.forEach(doc => allRefs.push(doc.ref));
  teamInvitesSnap.docs.forEach(doc => allRefs.push(doc.ref));
  [guestsSnap, guestOfSnap, guestInvitesSnap].forEach(snap => snap.docs.forEach(doc => allRefs.push(doc.ref)));

  // Single-doc collections keyed by userId
  allRefs.push(firestore.collection("emailSettings").doc(userId));
  allRefs.push(firestore.collection("smsSettings").doc(userId));
  allRefs.push(firestore.collection("user_check_stats").doc(userId));
  allRefs.push(firestore.collection("users").doc(userId));

  // 3. Delete rate-limit / budget docs tied to this user

  // Rate-limit docs for checks owned by this user (keyed by checkId)
  const checkIds = checksSnap.docs.map(doc => doc.id);
  if (checkIds.length > 0) {
    // emailRateLimits and smsRateLimits are keyed by `checkId:eventType`
    // Query them by checking doc IDs that start with each checkId
    for (const throttleCollection of [CONFIG.EMAIL_THROTTLE_COLLECTION, CONFIG.SMS_THROTTLE_COLLECTION]) {
      for (const checkId of checkIds) {
        const throttleSnap = await firestore.collection(throttleCollection)
          .where(FieldPath.documentId(), '>=', checkId + ':')
          .where(FieldPath.documentId(), '<=', checkId + ':\uf8ff')
          .get();
        throttleSnap.docs.forEach(doc => allRefs.push(doc.ref));
      }
    }
  }

  // Budget docs keyed as `uid__windowStart`
  for (const col of [
    CONFIG.EMAIL_USER_BUDGET_COLLECTION,
    CONFIG.EMAIL_USER_MONTHLY_BUDGET_COLLECTION,
    CONFIG.SMS_USER_BUDGET_COLLECTION,
    CONFIG.SMS_USER_MONTHLY_BUDGET_COLLECTION,
  ]) {
    const budgetSnap = await firestore.collection(col)
      .where(FieldPath.documentId(), '>=', userId + '__')
      .where(FieldPath.documentId(), '<=', userId + '__\uf8ff')
      .get();
    budgetSnap.docs.forEach(doc => allRefs.push(doc.ref));
  }

  // 4. Delete status page cache docs for user's status pages
  for (const spDoc of statusPagesSnap.docs) {
    allRefs.push(firestore.collection("status_page_cache").doc(spDoc.id));
  }

  // 5. Delete stats cache docs keyed by userId prefix
  const statsCacheSnap = await firestore.collection("stats_cache")
    .where(FieldPath.documentId(), '>=', userId + '_')
    .where(FieldPath.documentId(), '<=', userId + '_\uf8ff')
    .get();
  statsCacheSnap.docs.forEach(doc => allRefs.push(doc.ref));

  // 6. Batch-delete everything (Firestore limit: 500 ops per batch)
  for (let i = 0; i < allRefs.length; i += BATCH_MAX) {
    const batch = firestore.batch();
    allRefs.slice(i, i + BATCH_MAX).forEach(ref => batch.delete(ref));
    await batch.commit();
  }

  return {
    checks: checksSnap.size,
    webhooks: webhooksSnap.size,
    apiKeys: apiKeysSnap.size,
    statusPages: statusPagesSnap.size,
    notifications: notificationsSnap.size,
  };
}

const isClerkNotFound = (e: unknown): boolean => {
  const err = e as { status?: number; errors?: Array<{ code?: string }> };
  return err?.status === 404 || err?.errors?.[0]?.code === 'resource_not_found';
};

/**
 * The Clerk instance this user lives in, prod before dev, or null when they are
 * in neither. Throws when Clerk did not answer: "gone" and "no answer" must
 * never look the same to a deletion.
 */
async function findClerkInstance(uid: string) {
  const keys = [
    { key: CLERK_SECRET_KEY_PROD.value(), label: 'prod' },
    { key: CLERK_SECRET_KEY_DEV.value(), label: 'dev' },
  ].filter((k) => !!k.key);
  if (keys.length === 0) throw new Error('No Clerk secret key available');

  for (const { key, label } of keys) {
    const client = createClerkClient({ secretKey: key });
    try {
      await client.users.getUser(uid);
      return { client, label };
    } catch (e) {
      if (!isClerkNotFound(e)) throw e;
    }
  }
  return null;
}

type ClerkInstance = Awaited<ReturnType<typeof findClerkInstance>>;

/**
 * End the user's paid items at once. Ending at the period's end would leave a
 * running item on a payer that no longer exists.
 */
async function endClerkBilling(uid: string, clerk: ClerkInstance): Promise<string[]> {
  if (!clerk) return [];
  const { billing } = clerk.client;
  return endPaidItems({
    readItems: async () => {
      try {
        return (await billing.getUserBillingSubscription(uid)).subscriptionItems;
      } catch (e) {
        if (isClerkNotFound(e)) return []; // never had a subscription
        throw e;
      }
    },
    endItem: async (id) => {
      await billing.cancelSubscriptionItem(id, { endNow: true });
      logger.info(`Ended subscription item ${id} for user ${uid} before account deletion`);
    },
    pause: () => new Promise((resolve) => setTimeout(resolve, 1000)),
  });
}

/** Tell the owner about a lost customer, or pass on why somebody left. */
async function mailAccountDeleted(params: {
  uid: string;
  email: string | null;
  endedPlans: string[];
  reason: string;
}): Promise<void> {
  const { uid, email, endedPlans, reason } = params;
  if (endedPlans.length === 0 && !reason) return;
  const plans = endedPlans.join(', ') || 'none';
  try {
    await sendFeedbackMail({
      uid,
      subject: endedPlans.length > 0
        ? `Customer deleting their account: ${plans}`
        : `User deleting their account: ${email || uid}`,
      heading: endedPlans.length > 0 ? 'A customer is deleting their account' : 'A user is deleting their account',
      message: reason || 'No reason given.',
      metaRows: [
        ['Email', email || 'none'],
        ['User ID', uid],
        ['Paid plan ended', plans],
      ],
      replyTo: email ?? undefined,
    });
  } catch (e) {
    logger.error('Failed to send the account deletion mail', { uid, plans, error: e });
  }
}

/**
 * Delete the Clerk user through the admin API, which also works where billing
 * restrictions block the frontend's user.delete() with a 403.
 */
async function deleteClerkUser(uid: string, clerk: ClerkInstance): Promise<boolean> {
  if (!clerk) {
    logger.warn(`Could not find Clerk user ${uid} in any instance, Firestore data deleted`);
    return false;
  }
  try {
    await clerk.client.users.deleteUser(uid);
    logger.info(`Clerk user ${uid} deleted via ${clerk.label} admin API`);
    return true;
  } catch (clerkError) {
    // Don't throw: the data is already deleted, the frontend can sign out.
    logger.error(`Failed to delete Clerk user ${uid}:`, clerkError);
    return false;
  }
}

/**
 * Fire the user.deleted Resend automation event. Runs before the Clerk delete
 * so that any automation that wants to reach the contact still can.
 */
async function sendUserDeletedEvent(uid: string, userEmail: string | null): Promise<void> {
  if (!userEmail) {
    logger.info("Skipped user.deleted event, email not resolvable", { uid });
    return;
  }
  const resendApiKey = (() => {
    try { return RESEND_API_KEY.value()?.trim(); }
    catch { return process.env.RESEND_API_KEY?.trim(); }
  })();
  if (!resendApiKey) return;
  const eventResult = await triggerResendEvent(resendApiKey, userEmail, "user.deleted", { userId: uid });
  if (!eventResult.success) {
    logger.warn("Failed to trigger Resend user.deleted event", {
      uid,
      email: userEmail,
      error: eventResult.error,
    });
  }
}

// Callable function to delete user account and all associated data.
// The order and what a failure means are in account-deletion-policy.ts.
export const deleteUserAccount = onCall({
  secrets: [CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD, RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM],
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) {
    throw new Error("Authentication required");
  }
  const reason = cleanReason(request.data?.reason);

  try {
    logger.info(`Starting account deletion for user ${uid}`);

    const clerk = await findClerkInstance(uid).catch((e) => {
      throw new BillingNotEndedError('read', e);
    });

    // Resolve the user's email BEFORE we delete them from Clerk: the lookup
    // would otherwise return null and the user.deleted event would silently
    // fail to fire. Best-effort: a missing email skips the event but does not
    // block the deletion.
    const userEmail = await getUserEmailFromClerk(uid).catch(() => null);

    const { data: counts, loginDeleted: clerkDeleted } = await runAccountDeletion({
      endBilling: () => endClerkBilling(uid, clerk),
      tellOwner: (endedPlans) => mailAccountDeleted({ uid, email: userEmail, endedPlans, reason }),
      deleteData: async () => {
        const deleted = await deleteAllUserData(uid);
        logger.info(`Deleted data for user ${uid}:`, deleted);
        await sendUserDeletedEvent(uid, userEmail);
        return deleted;
      },
      deleteLogin: () => deleteClerkUser(uid, clerk),
    });

    // Erase the Day3 contact so a deleted user can't receive marketing
    // campaigns. Day3-only on purpose: Resend's existing behaviour leaves the
    // contact in place, and this migration doesn't change that. Runs after the
    // Clerk delete: ending a plan makes clerkWebhook upsert the contact with
    // the new tier, and it can no longer look up the email once the user is gone.
    if (userEmail) {
      await deleteContactFromDay3(getDay3ApiKey(), userEmail, uid);
    }

    return {
      success: true,
      clerkDeleted,
      deletedCounts: counts,
      message: 'Account and all associated data have been deleted.'
    };
  } catch (error) {
    if (error instanceof BillingNotEndedError) {
      logger.error(`Account deletion stopped for ${uid}, nothing was deleted: ${error.message}`, error.reason);
      throw new HttpsError('unavailable', error.step === 'read'
        ? 'We could not check your account for a paid plan, so nothing was deleted. Please try again in a few minutes. If it keeps failing, write to connect@exit1.dev.'
        : 'We could not end your paid plan, so nothing was deleted. Please try again in a few minutes. If it keeps failing, cancel the plan on the Billing page or write to connect@exit1.dev.');
    }
    logger.error(`Failed to delete user account for ${uid}:`, error);
    throw new HttpsError('internal', 'Your account was not fully deleted. Please try again. If it keeps failing, write to connect@exit1.dev.');
  }
});

// Get all users (admin only) - OPTIMIZED VERSION
export const getAllUsers = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_DEV, CLERK_SECRET_KEY_PROD],
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new Error("Authentication required");
  await requireAdmin(uid);

  logger.info('getAllUsers called by user:', uid);

  try {
    // Get pagination parameters from request
    const { page = 1, limit = 50, offset = 0, instance, sortBy = 'createdAt' } = request.data || {};
    logger.info('getAllUsers called with sortBy:', sortBy);
    const pageSize = Math.min(limit, 100); // Max 100 users per page
    const skip = offset || (page - 1) * pageSize;

    // OPTIMIZATION 4: Check cache first (cache key includes page, limit, and sortBy for proper pagination)
    const cacheKey = `all_users_${page}_${pageSize}_${sortBy}_${instance || 'prod'}`;
    const cached = userCache.get(cacheKey);
    const now = Date.now();
    
    if (cached && (now - cached.timestamp) < CACHE_TTL) {
      logger.info('Returning cached user data for sortBy:', sortBy);
      return cached.data;
    }
    
    logger.info('Cache miss or expired, fetching fresh data for sortBy:', sortBy);

    // Determine which instance to query
    // IMPORTANT: Always use explicit secret keys to avoid confusion
    let client;
    if (instance === 'dev') {
      const devSecretKey = CLERK_SECRET_KEY_DEV.value();
      if (!devSecretKey) {
        throw new Error('Clerk dev secret key (CLERK_SECRET_KEY_DEV) not found. Please ensure it is set.');
      }
      client = createClerkClient({ secretKey: devSecretKey });
      logger.info('Using Clerk dev client (explicitly initialized from CLERK_SECRET_KEY_DEV)');
    } else {
      // Default to prod - explicitly use CLERK_SECRET_KEY_PROD
      const prodSecretKey = CLERK_SECRET_KEY_PROD.value();
      if (!prodSecretKey) {
        throw new Error('Clerk prod secret key (CLERK_SECRET_KEY_PROD) not found. Please ensure it is set.');
      }
      client = createClerkClient({ secretKey: prodSecretKey });
      logger.info('Using Clerk prod client (explicitly initialized from CLERK_SECRET_KEY_PROD)');
    }

    // When sorting by checksCount, we need to fetch ALL users to sort properly
    // For other sorts, we can use Clerk's pagination
    const needsFullSort = sortBy === 'checksCount';
    const instanceType = instance === 'dev' ? 'dev' : 'prod';
    
    let clerkUsers;
    if (needsFullSort) {
      // Fetch ALL users in batches when sorting by checksCount
      logger.info(`Fetching all users for ${instanceType} instance to sort by checksCount`);
      const allUsers = [];
      let fetchOffset = 0;
      const batchSize = 200; // Clerk's max per request is 200
      let hasMore = true;
      
      while (hasMore) {
        const batch = await client.users.getUserList({
          limit: batchSize,
          offset: fetchOffset
        });

        if (batch.data.length === 0) {
          hasMore = false;
          break;
        }

        allUsers.push(...batch.data);
        fetchOffset += batch.data.length;
        
        // If we got fewer than batchSize, we've reached the end
        if (batch.data.length < batchSize) {
          hasMore = false;
        }
      }
      
      clerkUsers = {
        data: allUsers,
        totalCount: allUsers.length
      };
      logger.info(`Fetched ${allUsers.length} total users for sorting by checksCount`);
    } else {
      // Use Clerk's pagination for other sorts
      const fetchLimit = Math.min(pageSize, 500);
      const fetchOffset = skip;
      logger.info(`Calling Clerk ${instanceType} API with params:`, { limit: fetchLimit, offset: fetchOffset, sortBy });
      clerkUsers = await client.users.getUserList({
        limit: fetchLimit,
        offset: fetchOffset
      });
      logger.info(`Clerk ${instanceType} API response received, user count:`, clerkUsers.data.length);
    }

    if (clerkUsers.data.length === 0) {
      return {
        success: true,
        data: [],
        count: 0,
        pagination: {
          page,
          pageSize,
          total: 0,
          hasNext: false,
          hasPrev: page > 1
        }
      };
    }

    // OPTIMIZATION 1: Batch fetch all checks and webhooks in parallel
    const userIds = clerkUsers.data.map(user => user.id);
    
    // Helper function to chunk array into smaller arrays
    const chunkArray = <T>(array: T[], chunkSize: number): T[][] => {
      const chunks: T[][] = [];
      for (let i = 0; i < array.length; i += chunkSize) {
        chunks.push(array.slice(i, i + chunkSize));
      }
      return chunks;
    };

    // Firestore IN queries are limited to 30 values, so chunk the userIds
    const userIdChunks = chunkArray(userIds, 30);
    
    // Create batch queries for all users at once, handling the 30-item limit
    const [checksSnapshots, webhooksSnapshots] = await Promise.all([
      // Get all checks for all users in multiple queries (chunked)
      Promise.all(userIdChunks.map(chunk => 
        firestore
          .collection('checks')
          .where('userId', 'in', chunk)
          .get()
      )),
      // Get all webhooks for all users in multiple queries (chunked)
      Promise.all(userIdChunks.map(chunk => 
        firestore
          .collection('webhooks')
          .where('userId', 'in', chunk)
          .get()
      ))
    ]);

    // Combine all snapshots into single snapshots
    const checksSnapshot = { docs: checksSnapshots.flatMap(snapshot => snapshot.docs) };
    const webhooksSnapshot = { docs: webhooksSnapshots.flatMap(snapshot => snapshot.docs) };
    // OPTIMIZATION 2: Pre-process data into maps for O(1) lookup
    const checksByUser = new Map<string, Array<Record<string, unknown> & { createdAt?: number; updatedAt?: number }>>();
    const webhooksByUser = new Map<string, Array<Record<string, unknown> & { createdAt?: number; updatedAt?: number }>>();
    
    // Group checks by userId
    checksSnapshot.docs.forEach(doc => {
      const data = doc.data();
      const userId = data.userId;
      if (!checksByUser.has(userId)) {
        checksByUser.set(userId, []);
      }
      checksByUser.get(userId)!.push(data);
    });
    
    // Group webhooks by userId
    webhooksSnapshot.docs.forEach(doc => {
      const data = doc.data();
      const userId = data.userId;
      if (!webhooksByUser.has(userId)) {
        webhooksByUser.set(userId, []);
      }
      webhooksByUser.get(userId)!.push(data);
    });

    // OPTIMIZATION 3: Process users in parallel
    const users = await Promise.all(
      clerkUsers.data.map(async (clerkUser) => {
        const userChecks = checksByUser.get(clerkUser.id) || [];
        const userWebhooks = webhooksByUser.get(clerkUser.id) || [];

        // Get earliest check creation time as user creation time
        let createdAt = 0;
        if (userChecks.length > 0) {
          const sortedChecks = userChecks.sort((a, b) => 
            (a.createdAt || 0) - (b.createdAt || 0)
          );
          createdAt = sortedChecks[0].createdAt || 0;
        }

        // Get latest check update time as user update time
        let updatedAt = 0;
        if (userChecks.length > 0) {
          const latestCheck = userChecks.reduce((latest, current) => {
            const latestTime = latest.updatedAt || 0;
            const currentTime = current.updatedAt || 0;
            return currentTime > latestTime ? current : latest;
          });
          updatedAt = latestCheck.updatedAt || 0;
        }

        // Use Clerk's creation time if no checks exist
        if (createdAt === 0) {
          createdAt = clerkUser.createdAt;
        }

        // Use Clerk's last sign in time if no checks exist
        if (updatedAt === 0) {
          updatedAt = clerkUser.lastSignInAt || clerkUser.createdAt;
        }

        // Get user tier - use cached lookup to avoid N+1 API calls when fetching many users
        // The 2-hour cache is acceptable for admin overview; live lookup would timeout with many users
        let tier: 'free' | 'indie' | 'nano' | 'pro' = 'free';
        try {
          tier = await getUserTier(clerkUser.id);
        } catch (error) {
          logger.warn(`Failed to get tier for user ${clerkUser.id}:`, error);
        }

        return {
          id: clerkUser.id,
          email: clerkUser.emailAddresses[0]?.emailAddress || 'No email',
          displayName: clerkUser.fullName || clerkUser.firstName || clerkUser.lastName || 'No name',
          createdAt: createdAt,
          updatedAt: updatedAt,
          isAdmin: clerkUser.publicMetadata?.admin === true,
          lastSignIn: clerkUser.lastSignInAt,
          emailVerified: clerkUser.emailAddresses[0]?.verification?.status === 'verified',
          checksCount: userChecks.length,
          webhooksCount: userWebhooks.length,
          tier: tier
        };
      })
    );

    // Sort users based on sortBy parameter
    switch (sortBy) {
      case 'checksCount':
        users.sort((a, b) => (b.checksCount || 0) - (a.checksCount || 0));
        break;
      case 'name-asc':
        users.sort((a, b) => (a.displayName || a.email).localeCompare(b.displayName || b.email));
        break;
      case 'name-desc':
        users.sort((a, b) => (b.displayName || b.email).localeCompare(a.displayName || a.email));
        break;
      case 'email-asc':
        users.sort((a, b) => a.email.localeCompare(b.email));
        break;
      case 'email-desc':
        users.sort((a, b) => b.email.localeCompare(a.email));
        break;
      case 'lastSignIn':
        users.sort((a, b) => (b.lastSignIn || 0) - (a.lastSignIn || 0));
        break;
      case 'admin':
        users.sort((a, b) => {
          if (a.isAdmin && !b.isAdmin) return -1;
          if (!a.isAdmin && b.isAdmin) return 1;
          return 0;
        });
        break;
      case 'createdAt':
      default:
        users.sort((a, b) => b.createdAt - a.createdAt);
        break;
    }

    // CRITICAL: When sorting by checksCount, we've sorted all fetched users, so paginate after sorting
    // For other sorts, we can use the already-paginated results from Clerk
    const limitedUsers = needsFullSort 
      ? users.slice(skip, skip + pageSize) // Paginate after sorting
      : users.slice(0, pageSize); // Already paginated from Clerk

    // Calculate pagination metadata
    const totalUsers = needsFullSort ? users.length : (clerkUsers.totalCount || users.length);
    const hasNext = needsFullSort 
      ? (skip + pageSize < users.length) // For full sort, check if there are more users after current page
      : (skip + limitedUsers.length < totalUsers); // For paginated sort, use Clerk's total
    const hasPrev = page > 1;

    const result = {
      success: true,
      data: limitedUsers,
      count: limitedUsers.length,
      pagination: {
        page,
        pageSize,
        total: totalUsers,
        hasNext,
        hasPrev
      }
    };

    // OPTIMIZATION 4: Cache the result
    userCache.set(cacheKey, { data: result, timestamp: now });
    
    // Clean up old cache entries (keep cache size manageable)
    if (userCache.size > 10) {
      const oldestKey = userCache.keys().next().value;
      if (oldestKey) {
        userCache.delete(oldestKey);
      }
    }

    return result;
  } catch (error) {
    logger.error('Error getting all users:', error);
    logger.error('Error stack:', error instanceof Error ? error.stack : 'No stack trace');
    throw new Error(`Failed to get users: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
});

// Delete user (admin only)
export const deleteUser = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new Error("Authentication required");
  await requireAdmin(uid);

  try {
    const { userId } = request.data;
    if (!userId || typeof userId !== 'string') {
      throw new Error("User ID is required");
    }

    // Prevent admin from deleting themselves
    if (userId === uid) {
      throw new Error("Cannot delete your own account");
    }

    const counts = await deleteAllUserData(userId);

    logger.info(`Admin ${uid} deleted user ${userId} and all associated data:`, counts);

    // Invalidate user cache since user data has changed
    invalidateUserCache();

    return {
      success: true,
      message: "User and all associated data deleted successfully",
      deletedCounts: counts
    };
  } catch (error) {
    logger.error('Error deleting user:', error);
    throw new Error(`Failed to delete user: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
});

// Bulk delete users (admin only)

export const bulkDeleteUsers = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new Error("Authentication required");
  await requireAdmin(uid);

  try {
    const { userIds } = request.data;
    if (!Array.isArray(userIds) || userIds.length === 0) {
      throw new Error("User IDs array is required");
    }

    // Prevent admin from deleting themselves
    if (userIds.includes(uid)) {
      throw new Error("Cannot delete your own account");
    }

    const results: Array<{ userId: string; success: boolean; deletedCounts?: Awaited<ReturnType<typeof deleteAllUserData>>; error?: string }> = [];
    const errors: Array<{ userId: string; error: string }> = [];

    // Delete each user using the shared helper
    for (const userId of userIds) {
      try {
        const counts = await deleteAllUserData(userId);
        results.push({ userId, success: true, deletedCounts: counts });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Unknown error';
        errors.push({ userId, error: msg });
        results.push({ userId, success: false, error: msg });
      }
    }

    logger.info(`Admin ${uid} bulk deleted ${results.filter(r => r.success).length} users`);

    // Invalidate user cache since user data has changed
    invalidateUserCache();

    return {
      success: true,
      message: `Successfully deleted ${results.length} users`,
      results,
      errors: errors.length > 0 ? errors : undefined
    };
  } catch (error) {
    logger.error('Error bulk deleting users:', error);
    throw new Error(`Failed to bulk delete users: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
});


