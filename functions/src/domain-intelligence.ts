/**
 * Domain Intelligence (DI) - Domain Expiry Monitoring
 *
 * Uses RDAP to monitor domain registration expiration dates and alert users
 * before their domains expire. Available to any tier whose
 * `TIER_LIMITS.<tier>.domainIntel` flag is true (currently nano, pro).
 */

import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldValue } from "firebase-admin/firestore";
import { firestore, getUserTierDetailed, getUserTierLive } from "./init";
import { Website, DomainExpiry } from "./types";
import { 
  queryRdap, 
  extractDomain, 
  validateDomainForRdap, 
  calculateNextCheckTime,
  RdapDomainInfo
} from "./rdap-client";
import { triggerDomainAlert, triggerDomainRenewalAlert } from "./alert-domain";
import { daysUntil, domainStatus, nextLookAt, planDomainNotice, registryStage } from "./domain-expiry-policy";
import { storeDomainLookup } from "./domain-expiry-repo";
import {
  CLERK_SECRET_KEY_PROD,
  CLERK_SECRET_KEY_DEV,
  DAY3_API_KEY,
  DAY3_FROM,
  RESEND_API_KEY,
  RESEND_FROM,
  TELEGRAM_BOT_TOKEN,
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER,
  TWILIO_MESSAGING_SERVICE_SID,
} from "./env";
import { TIER_LIMITS } from "./config";
import { resolveAccountId } from "./team-access";
import {
  findCheckByMonitoredDomain,
  getCheckById,
  getChecksByIds,
  listChecksDueForDomainExpiry,
  listChecksWithDomainExpiryForAccount,
  newCheckBatch,
  updateCheckFields,
} from "./checks-repo";
import { recordCut } from "./plan-cut-policy";

// Configuration
const DI_MAX_BATCH_SIZE = 400; // Firestore batch limit is 500
const DI_TIME_BUDGET_MS = 500 * 1000; // per run; the rest waits for the next run
const DI_UNCONFIRMED_RETRY_MS = 6 * 60 * 60 * 1000; // an owner whose tier is not confirmed: look again this much later
const DI_MANUAL_REFRESH_RATE_LIMIT_COLLECTION = 'domainRefreshRateLimits';
const DI_MANUAL_REFRESH_LIMIT_PER_DAY = 50;
const DI_BULK_ENABLE_MAX = TIER_LIMITS.pro.maxChecks; // every check of the largest plan in one call
const DI_BULK_READ_CHUNK = 300; // checks per round trip
const DI_BULK_PARALLEL = 25; // domains enabled at a time

// Default alert thresholds (days before expiry)
export const DEFAULT_ALERT_THRESHOLDS = [30, 14, 7, 1];

/**
 * Scheduled function to check domain expiry for all enabled domains
 * Runs every 6 hours, processing only domains that are due for checking
 */
export async function runDomainExpiryCheck(): Promise<void> {
  const now = Date.now();
  const startTime = now;
  
  logger.debug('Domain Intelligence scheduler starting', { now });
  
  // Query checks with domain expiry enabled and due for checking
  // With the id: the domain alerts key their per-check filters on check.id
  // (see check-doc.ts).
  const dueChecks = await listChecksDueForDomainExpiry(now, 500);
  
  if (dueChecks.length === 0) {
    logger.debug('No domains due for checking');
    return;
  }
  
  logger.info(`Processing ${dueChecks.length} domains due for checking`);
  
  // Cache user tiers to minimize Clerk API calls
  const userTierCache = new Map<string, Awaited<ReturnType<typeof getUserTierDetailed>>>();

  // DI is available on any tier where TIER_LIMITS.<tier>.domainIntel is true.
  // Null when the plan seems not to cover it but that could not be confirmed.
  async function verifyDomainIntelTier(userId: string): Promise<boolean | null> {
    let lookup = userTierCache.get(userId);
    if (!lookup) {
      lookup = await getUserTierDetailed(userId);
      userTierCache.set(userId, lookup);
    }
    if (TIER_LIMITS[lookup.tier].domainIntel) return true;
    // Not confirmed covers an account on hold (plan-hold-policy.ts).
    return lookup.confirmed && !lookup.unsettled ? false : null;
  }
  
  // Batch writes for efficiency
  let batch = newCheckBatch();
  let batchCount = 0;
  let processedCount = 0;
  let errorCount = 0;
  
  for (const check of dueChecks) {
    // Check time budget
    if (Date.now() - startTime > DI_TIME_BUDGET_MS) {
      logger.warn('Time budget exceeded, stopping', { processed: processedCount });
      break;
    }
    
    // Skip disabled checks (including domain-only checks the user paused).
    // We still keep the row, but pause RDAP refreshes until it's re-enabled.
    if (check.disabled) {
      continue;
    }

    // Verify user's tier still has Domain Intelligence enabled
    const hasDomainIntel = await verifyDomainIntelTier(check.userId);
    // Switching it off is for good, so not on a guess. The check stays on and
    // a later run looks again. It moves back in the queue, though: the run
    // takes the 500 oldest, and enough of these would keep everybody else out.
    // update(), not set(): only update() reads a dotted key as a path.
    if (hasDomainIntel === null) {
      logger.warn(`Tier of ${check.userId} not confirmed, leaving domain check ${check.id} for a later run`);
      updateCheckFields(check.id, { 'domainExpiry.nextCheckAt': now + DI_UNCONFIRMED_RETRY_MS }, batch);
      batchCount++;
      continue;
    }
    if (!hasDomainIntel) {
      // User downgraded - disable domain expiry
      logger.debug(`User ${check.userId} no longer has Domain Intelligence access, disabling DI for check ${check.id}`);
      // With a record, as a cut-back leaves one, so the plan can bring it back.
      // recordCut reads only the stored `planCut`; the id the repo adds is not written.
      updateCheckFields(check.id, { 'domainExpiry.enabled': false, planCut: recordCut({ ...check }, { domainIntel: true }) }, batch);
      batchCount++;
      continue;
    }
    
    const domainExpiry = check.domainExpiry!;
    
    try {
      // Stored on its own, not in the batch: a manual refresh may look at the
      // same domain during this run, and only one of the two may tell the owner.
      await lookUpDomain(check);
      processedCount++;
      
    } catch (error) {
      // Handle errors with exponential backoff
      const errorUpdate = handleCheckError(domainExpiry, error as Error, now);
      updateCheckFields(check.id, prefixKeys('domainExpiry', errorUpdate), batch);
      batchCount++;
      errorCount++;
      
      logger.warn(`RDAP query failed for ${domainExpiry.domain}`, { 
        error: (error as Error).message,
        checkId: check.id 
      });
    }
    
    // Commit batch if approaching limit
    if (batchCount >= DI_MAX_BATCH_SIZE) {
      await batch.commit();
      batch = newCheckBatch();
      batchCount = 0;
    }
  }
  
  // Commit remaining
  if (batchCount > 0) {
    await batch.commit();
  }
  
  logger.debug('Domain Intelligence scheduler completed', {
    processed: processedCount,
    errors: errorCount,
    durationMs: Date.now() - startTime,
  });
}

/**
 * Look a domain up, store the answer and tell the owner what it means. The one
 * path for the schedule and the manual refresh, so a renewal found by either
 * clears the used thresholds and is told once.
 *
 * What was told is stored before it is sent: a message can get lost when the
 * process dies in between, but it never goes out twice. Throws when the lookup
 * fails. One read and one write, plus the sending when there is something to say.
 */
async function lookUpDomain(check: Website): Promise<RdapDomainInfo> {
  const { domain } = check.domainExpiry!;
  const startedAt = Date.now();
  const rdapData = await queryRdap(domain);

  const told = await storeDomainLookup(check.id, (stored) => {
    const current = stored.domainExpiry;
    // Switched off or moved to another domain meanwhile, or a later lookup was faster.
    if (!current?.enabled || current.domain !== domain || (current.lastCheckedAt ?? 0) > startedAt) return null;

    const now = Date.now();
    const update = processRdapResult(current, rdapData, now);
    const { notice, alertsSent } = planDomainNotice({
      previous: current,
      lookup: rdapData,
      thresholds: current.alertThresholds || DEFAULT_ALERT_THRESHOLDS,
      now,
      // Held for an unclaimed agent account: the warning still goes out once
      // the owner claims it. A paused check is as silent as it is elsewhere.
      muted: !!stored.agentUnclaimed || !!stored.disabled,
    });
    return {
      fields: prefixKeys('domainExpiry', { ...update, alertsSent }),
      result: notice && { notice, check: { ...stored, domainExpiry: { ...current, ...update, alertsSent } } },
    };
  });

  if (told) {
    try {
      if (told.notice.kind === 'renewed') await triggerDomainRenewalAlert(told.check, told.notice);
      else await triggerDomainAlert(told.check, told.notice);
    } catch (error) {
      logger.error(`Domain alert failed for check ${check.id}`, { error: (error as Error).message });
    }
  }
  return rdapData;
}

/**
 * Process RDAP result and compute update data
 */
function processRdapResult(
  current: DomainExpiry,
  rdapData: RdapDomainInfo,
  now: number
) {
  const daysUntilExpiry = daysUntil(rdapData.expiryDate, now);
  const stage = registryStage(rdapData.registryStatus);
  const planned = calculateNextCheckTime(daysUntilExpiry, now, current.alertThresholds || DEFAULT_ALERT_THRESHOLDS);

  return {
    registrar: rdapData.registrar,
    registrarUrl: rdapData.registrarUrl,
    createdDate: rdapData.createdDate,
    updatedDate: rdapData.updatedDate,
    expiryDate: rdapData.expiryDate,
    nameservers: rdapData.nameservers,
    registryStatus: rdapData.registryStatus,
    status: domainStatus(daysUntilExpiry, stage),
    daysUntilExpiry,
    lastCheckedAt: now,
    nextCheckAt: nextLookAt(planned, stage, now),
    consecutiveErrors: 0,
    lastError: undefined, // Clear any previous error
  };
}

/**
 * Handle check errors with exponential backoff
 */
function handleCheckError(
  domain: DomainExpiry, 
  error: Error, 
  now: number
): Partial<DomainExpiry> {
  const consecutiveErrors = (domain.consecutiveErrors || 0) + 1;
  
  // Exponential backoff: 1h, 4h, 12h, 24h, 48h max
  const backoffHours = Math.min(Math.pow(2, consecutiveErrors - 1), 48);
  const nextCheckAt = now + backoffHours * 60 * 60 * 1000;
  
  return {
    lastCheckedAt: now,
    nextCheckAt,
    consecutiveErrors,
    lastError: error.message.slice(0, 500), // Truncate for storage
    status: consecutiveErrors >= 5 ? 'error' : domain.status,
  };
}

/**
 * Helper to update nested fields with dot notation
 */
function prefixKeys(prefix: string, obj: Record<string, unknown>): FirebaseFirestore.UpdateData<FirebaseFirestore.DocumentData> {
  const result: Record<string, FieldValue | unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) {
      result[`${prefix}.${key}`] = FieldValue.delete();
    } else {
      result[`${prefix}.${key}`] = value;
    }
  }
  return result;
}

const alreadyMonitored = (domain: string, checkName: string): string =>
  `Domain "${domain}" is already monitored on check "${checkName}"`;

/** Monitoring that was just switched on, due at the next scheduled run. */
const freshDomainExpiry = (domain: string, alertThresholds: number[]): DomainExpiry => ({
  enabled: true,
  domain,
  status: 'unknown',
  lastCheckedAt: 0,
  nextCheckAt: Date.now(),
  consecutiveErrors: 0,
  alertThresholds,
  alertsSent: [],
});

// ============================================================================
// API ENDPOINTS
// ============================================================================

/**
 * Enable domain expiry monitoring for a check.
 * Gated by `TIER_LIMITS[tier].domainIntel`.
 */
export const enableDomainExpiry = onCall(
  { secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV] },
  async (request) => {
  const uid = await resolveAccountId(request, 'write');
  
  // Verify the user's tier has Domain Intelligence enabled (live check).
  const tier = await getUserTierLive(uid);
  if (!TIER_LIMITS[tier].domainIntel) {
    throw new HttpsError(
      'permission-denied',
      'Domain Intelligence requires a Nano or Pro subscription'
    );
  }

  const { checkId, alertThresholds } = request.data as {
    checkId: string;
    alertThresholds?: number[];
  };
  
  if (!checkId) {
    throw new HttpsError('invalid-argument', 'checkId is required');
  }
  
  // Get the existing check
  const check = await getCheckById(checkId);
  
  if (!check || check.userId !== uid) {
    throw new HttpsError('not-found', 'Check not found');
  }
  
  // Check if already enabled
  if (check.domainExpiry?.enabled) {
    return { success: true, data: { checkId, domainExpiry: check.domainExpiry } };
  }
  
  // Extract domain from check URL
  const domain = extractDomain(check.url);
  if (!domain) {
    throw new HttpsError('invalid-argument', 'Could not extract domain from URL');
  }
  
  // Validate domain supports RDAP
  const validation = validateDomainForRdap(domain);
  if (!validation.valid) {
    throw new HttpsError('invalid-argument', validation.error || 'Domain not supported');
  }

  // Check for duplicate domain monitoring (deduplication per user)
  const existingCheck = await findCheckByMonitoredDomain(uid, domain);

  if (existingCheck) {
    throw new HttpsError('already-exists', alreadyMonitored(domain, existingCheck.name));
  }

  // Enable DI immediately without RDAP query
  // The scheduled job will fetch RDAP data shortly
  const domainExpiry = freshDomainExpiry(domain, alertThresholds || DEFAULT_ALERT_THRESHOLDS);

  await updateCheckFields(checkId, { domainExpiry });

  logger.info(`Domain Intelligence enabled for check ${checkId}`, { domain });
  
  return { success: true, data: { checkId, domainExpiry } };
});

/**
 * Disable domain expiry monitoring for a check
 */
export const disableDomainExpiry = onCall(
  { secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV] },
  async (request) => {
  const uid = await resolveAccountId(request, 'write');
  
  const { checkId } = request.data as { checkId: string };
  
  if (!checkId) {
    throw new HttpsError('invalid-argument', 'checkId is required');
  }
  
  const check = await getCheckById(checkId);

  if (!check || check.userId !== uid) {
    throw new HttpsError('not-found', 'Check not found');
  }

  // Domain-only checks have nothing left to do without DI — disabling it
  // would leave a dead row. Force users to delete the check instead.
  if (check.type === 'domain') {
    throw new HttpsError(
      'failed-precondition',
      'This is a domain-only check. Delete the check to stop monitoring its expiry.'
    );
  }

  await updateCheckFields(checkId, { 'domainExpiry.enabled': false });

  logger.info(`Domain Intelligence disabled for check ${checkId}`);

  return { success: true };
});

/**
 * Update domain expiry settings for a check
 */
export const updateDomainExpiry = onCall(
  { secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV] },
  async (request) => {
  const uid = await resolveAccountId(request, 'write');
  
  const { checkId, alertThresholds } = request.data as {
    checkId: string;
    alertThresholds?: number[];
  };
  
  if (!checkId) {
    throw new HttpsError('invalid-argument', 'checkId is required');
  }
  
  const check = await getCheckById(checkId);
  
  if (!check || check.userId !== uid) {
    throw new HttpsError('not-found', 'Check not found');
  }
  
  if (!check.domainExpiry?.enabled) {
    throw new HttpsError('failed-precondition', 'Domain expiry monitoring not enabled');
  }
  
  const updates: Record<string, unknown> = {};
  
  if (alertThresholds) {
    // Validate thresholds (1-365 days)
    const validThresholds = alertThresholds.filter(t => 
      Number.isInteger(t) && t >= 1 && t <= 365
    ).sort((a, b) => b - a); // Sort descending
    
    updates['domainExpiry.alertThresholds'] = validThresholds;
  }
  
  if (Object.keys(updates).length > 0) {
    await updateCheckFields(checkId, updates);
    logger.info(`Domain expiry settings updated for check ${checkId}`, updates);
  }
  
  return { success: true };
});

/**
 * Manual refresh of domain expiry data
 */
export const refreshDomainExpiry = onCall(
  {
    // A lookup can find something to tell, so it needs what the alerts send with.
    secrets: [
      CLERK_SECRET_KEY_PROD,
      CLERK_SECRET_KEY_DEV,
      RESEND_API_KEY,
      RESEND_FROM,
      DAY3_API_KEY,
      DAY3_FROM,
      TELEGRAM_BOT_TOKEN,
      TWILIO_ACCOUNT_SID,
      TWILIO_AUTH_TOKEN,
      TWILIO_FROM_NUMBER,
      TWILIO_MESSAGING_SERVICE_SID,
    ],
    timeoutSeconds: 120,
  },
  async (request) => {
  const uid = await resolveAccountId(request, 'write');
  
  const { checkId } = request.data as { checkId: string };
  
  if (!checkId) {
    throw new HttpsError('invalid-argument', 'checkId is required');
  }
  
  const check = await getCheckById(checkId);
  
  if (!check || check.userId !== uid) {
    throw new HttpsError('not-found', 'Check not found');
  }
  
  if (!check.domainExpiry?.enabled) {
    throw new HttpsError('failed-precondition', 'Domain expiry monitoring not enabled');
  }
  
  // Rate limit manual refreshes (50/day per domain)
  await enforceRefreshRateLimit(uid, checkId);
  
  let rdapData: RdapDomainInfo;
  try {
    rdapData = await lookUpDomain(check);
  } catch (error) {
    throw new HttpsError('unavailable', `RDAP query failed: ${(error as Error).message}`);
  }
  
  logger.info(`Domain expiry manually refreshed for check ${checkId}`, { 
    domain: check.domainExpiry.domain,
    daysUntilExpiry: rdapData.daysUntilExpiry
  });
  
  return { 
    success: true, 
    data: { 
      checkId, 
      ...rdapData 
    } 
  };
});

/**
 * Bulk enable domain expiry for multiple checks.
 * Gated by `TIER_LIMITS[tier].domainIntel`.
 */
export const bulkEnableDomainExpiry = onCall(
  {
    secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
    timeoutSeconds: 120, // no RDAP here, only Firestore
  },
  async (request) => {
  const uid = await resolveAccountId(request, 'write');
  
  // Verify the user's tier has Domain Intelligence enabled (live check).
  const tier = await getUserTierLive(uid);
  if (!TIER_LIMITS[tier].domainIntel) {
    throw new HttpsError(
      'permission-denied',
      'Domain Intelligence requires a Nano or Pro subscription'
    );
  }

  const { checkIds } = request.data as { checkIds: string[] };
  
  if (!checkIds || !Array.isArray(checkIds) || checkIds.length === 0) {
    throw new HttpsError('invalid-argument', 'checkIds array is required');
  }
  
  if (checkIds.length > DI_BULK_ENABLE_MAX) {
    throw new HttpsError('invalid-argument', `Maximum ${DI_BULK_ENABLE_MAX} checks per bulk operation`);
  }

  type BulkResult = { checkId: string; success: boolean; error?: string; domain?: string };
  const byId = new Map<string, BulkResult>();
  const toEnable: Array<{ check: Website; domain: string }> = [];
  // The first check of this call on each domain. A domain is watched once.
  const firstOnDomain = new Map<string, Website>();
  const sameDomain: Array<{ checkId: string; domain: string; first: Website }> = [];

  const ids = [...new Set(checkIds)].filter((checkId) => typeof checkId === 'string' && checkId && !checkId.includes('/'));
  for (let i = 0; i < ids.length; i += DI_BULK_READ_CHUNK) {
    const chunk = ids.slice(i, i + DI_BULK_READ_CHUNK);
    let checks: Array<Website | null>;
    try {
      checks = await getChecksByIds(chunk);
    } catch (error) {
      logger.warn('Bulk enable: reading checks failed', { error: (error as Error).message });
      chunk.forEach((checkId) => byId.set(checkId, { checkId, success: false, error: 'Could not read the check. Try again.' }));
      continue;
    }

    chunk.forEach((checkId, n) => {
      const check = checks[n];
      const fail = (error?: string) => byId.set(checkId, { checkId, success: false, error });
      if (!check || check.userId !== uid) return fail('Check not found');
      if (check.domainExpiry?.enabled) {
        return byId.set(checkId, { checkId, success: true, domain: check.domainExpiry.domain });
      }
      const domain = extractDomain(check.url);
      if (!domain) return fail('Could not extract domain');
      const validation = validateDomainForRdap(domain);
      if (!validation.valid) return fail(validation.error);

      const first = firstOnDomain.get(domain);
      if (first) return sameDomain.push({ checkId, domain, first });
      firstOnDomain.set(domain, check);
      return toEnable.push({ check, domain });
    });
  }

  const enableOne = async ({ check, domain }: { check: Website; domain: string }): Promise<BulkResult> => {
    try {
      const existingCheck = await findCheckByMonitoredDomain(uid, domain);
      if (existingCheck) return { checkId: check.id, success: false, error: alreadyMonitored(domain, existingCheck.name) };
      // No lookup here: the scheduled job fetches the registration data shortly.
      await updateCheckFields(check.id, { domainExpiry: freshDomainExpiry(domain, DEFAULT_ALERT_THRESHOLDS) });
      return { checkId: check.id, success: true, domain };
    } catch (error) {
      const errorMessage = (error as Error).message;
      logger.warn(`Bulk enable: Failed for check ${check.id}`, { error: errorMessage });
      return { checkId: check.id, success: false, error: errorMessage };
    }
  };
  for (let i = 0; i < toEnable.length; i += DI_BULK_PARALLEL) {
    for (const result of await Promise.all(toEnable.slice(i, i + DI_BULK_PARALLEL).map(enableOne))) {
      byId.set(result.checkId, result);
    }
  }
  for (const { checkId, domain, first } of sameDomain) {
    const outcome = byId.get(first.id);
    byId.set(checkId, {
      checkId,
      success: false,
      error: outcome?.success ? alreadyMonitored(domain, first.name) : outcome?.error,
    });
  }

  const results = checkIds.map((checkId) => byId.get(checkId) ?? { checkId, success: false, error: 'Check not found' });
  const successCount = results.filter(r => r.success).length;
  logger.info(`Bulk domain expiry enable completed`, { 
    requested: checkIds.length, 
    succeeded: successCount 
  });
  
  return { success: true, data: { results } };
});

/**
 * Get all domain intelligence data for user's checks
 */
export const getDomainIntelligence = onCall(
  { secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV] },
  async (request) => {
  const uid = await resolveAccountId(request, 'read');
  
  // Query all checks with domain expiry enabled for this user
  const checks = await listChecksWithDomainExpiryForAccount(uid);
  
  const domains = checks.map(check => {
    return {
      checkId: check.id,
      checkName: check.name,
      checkUrl: check.url,
      folder: check.folder,
      ...check.domainExpiry,
    };
  });
  
  // Sort by days until expiry (soonest first)
  domains.sort((a, b) => {
    const aDays = a.daysUntilExpiry ?? Infinity;
    const bDays = b.daysUntilExpiry ?? Infinity;
    return aDays - bDays;
  });
  
  return { 
    success: true, 
    data: { 
      domains,
      count: domains.length,
    } 
  };
});

/**
 * Rate limit manual refreshes
 */
async function enforceRefreshRateLimit(userId: string, checkId: string): Promise<void> {
  const now = Date.now();
  const dayStart = now - (now % (24 * 60 * 60 * 1000));
  const docId = `${userId}__${checkId}__${dayStart}`;
  
  const docRef = firestore.collection(DI_MANUAL_REFRESH_RATE_LIMIT_COLLECTION).doc(docId);
  
  try {
    await firestore.runTransaction(async (tx) => {
      const doc = await tx.get(docRef);
      
      if (doc.exists) {
        const count = doc.data()!.count || 0;
        if (count >= DI_MANUAL_REFRESH_LIMIT_PER_DAY) {
          throw new HttpsError('resource-exhausted', 'Daily refresh limit reached (50/day)');
        }
        tx.update(docRef, { count: count + 1 });
      } else {
        tx.set(docRef, {
          userId,
          checkId,
          count: 1,
          dayStart,
          createdAt: now,
        });
      }
    });
  } catch (error) {
    if ((error as HttpsError).code === 'resource-exhausted') {
      throw error;
    }
    // Log but don't block on rate limit failures
    logger.warn('Rate limit check failed', { error });
  }
}
