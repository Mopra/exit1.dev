import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import * as crypto from "crypto";
import { firestore, getUserTier, getUserTierDetailed, getUserTierLive, getMaxChecksForUser, type UserTier } from "./init";
import { CONFIG, TIER_LIMITS } from "./config";
import { syncAdminStatus } from "./deploy-mode";
import { Website, DomainExpiry } from "./types";
import { extractDomain, validateDomainForRdap } from "./rdap-client";
import { DEFAULT_ALERT_THRESHOLDS } from "./domain-intelligence";
import {
  RESEND_API_KEY,
  RESEND_FROM,
  DAY3_API_KEY,
  DAY3_FROM,
  CLERK_SECRET_KEY_DEV,
  CLERK_SECRET_KEY_PROD,
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER,
  TWILIO_MESSAGING_SERVICE_SID,
  VPS_MANUAL_CHECK_SECRET,
} from "./env";
import { statusFlushInterval, initializeStatusFlush, flushStatusUpdates, addStatusUpdate, StatusUpdateData, statusUpdateBuffer } from "./status-buffer";
import { checkRestEndpoint, checkTcpEndpoint, checkUdpEndpoint, checkPingEndpoint, checkWebSocketEndpoint, checkDnsEndpoint, checkTcpQuick, storeCheckHistory, createCheckHistoryRecord } from "./check-utils";
import { getDefaultExpectedStatusCodes, getDefaultHttpMethod } from "./check-defaults";
import { compareDnsResults } from "./dns-normalize";
import { triggerAlert, triggerSSLAlert, triggerDownReminderEmail, AlertSettingsCache, AlertContext, drainQueuedWebhookRetries, enableDeferredBudgetWrites, disableDeferredBudgetWrites, flushDeferredBudgetWrites } from "./alert";
import { applyPendingRetryFlags } from "./alert-retry-flags";
import { abandonedAction, alertAnnounced, isBaselineSuperseded, toAlertedStateUpdate } from "./abandoned-invocation";
import { INTERNAL_CHECK_FAILURE_TAG, announcedExceptionAction, endsInternalFailureStreak, internalFailureLogLine, type InternalFailureRecord, internalFailures, internalRecoveredLogLine, internalStuckLogLine, planCheckException, type CheckStage } from "./check-exception";
import { isPostDeployBaseline as isPostDeployBaselineProbe } from "./deploy-baseline";
import { attemptsForDown, isOldRecovery, pingMayBeLost, restartedStreak, serverResume, type ResumeRun } from "./server-resume";
import { DOWN_REMINDER_INTERVALS_MINUTES, clearDownReminder, getLastDownEmail, isDownReminderDue, noteDownEmail, noteRemindersOff, normalizeDownReminderInterval, remindersKnownOff, resolveDownSince } from "./down-reminder";
import { triggerDnsRecordAlert } from "./alert-dns";
import { EmailSettings, SmsSettings, WebhookSettings } from "./types";
import { insertCheckHistory, BigQueryCheckHistory, flushBigQueryInserts } from "./bigquery";
import { CheckRegion, pickNearestRegion, peerRegionFor } from "./check-region";
import { callPeerConfirm, isPeerEnabledForCheck, type PeerConfirmResult } from "./peer-confirm";
import { clearUnconfirmedDown, evaluateUnconfirmedDown } from "./self-connectivity";
import { describeHostBlock, hostBlockTracker, isPossibleHostBlock } from "./host-block";
import { sendPeerDisagreementEmail } from "./peer-disagreement-notify";
import { handleCheckDisabled } from "./check-events";
import { hasResponseValidation as hasResponseValidationConfig } from "./response-validation";
import {
  normalizeCheckType,
  getCanonicalUrlKey,
  getCanonicalUrlKeySafe,
  hashCanonicalUrl,
  withFirestoreRetry,
  retryWithBackoff,
  getUserCheckStats,
  findDuplicateCheckId,
  initializeUserCheckStats,
  refreshRateLimitWindows,
  createChecksWithinLimits,
  createChecksBulk,
  deleteCheckAndCount,
  deleteChecksAndCount,
  enableCheckWithinLimits,
  enableChecksWithinLimits,
  heartbeatUrlOf,
  type CheckType,
  type DeleteCheckResult,
  type NewCheck,
} from "./check-helpers";
import { NO_KNOWN_DNS_RECORD_TYPE, bulkAddLimits, decideNewCheck, readDnsRecordTypes, refuseAdd, refuseBulkType, refuseCheckUpdate, singleAddLimits, type AddRefusal } from "./check-limits-policy";
import { resolveAccountId } from "./team-access";
import { enforceCallableRateLimit } from "./callable-rate-limit";
import { FixedWindowRateLimiter } from "./rate-limit";
import { validateCheckName } from "./check-name";

// AlertReason, shouldRetryAlert and applyPendingRetryFlags are pure and live in
// ./alert-retry-flags so they can be unit-tested in isolation.

const CHECK_RUN_LOCK_COLLECTION = "runtimeLocks";
const CHECK_RUN_LOCK_DOC_PREFIX = "checkAllChecks";
const CHECK_RUN_LOCK_TTL_MS = 25 * 60 * 1000;
const CHECK_RUN_LOCK_HEARTBEAT_MS = 60 * 1000;
// OPTIMIZATION: Reduced from 5 to 3 pages to reduce memory from document loading
// 3 pages x 2000 = 6000 max checks per run (still plenty for typical loads)
const MAX_CHECK_QUERY_PAGES = 3;
const DEFAULT_FUNCTION_TIMEOUT_MS = 9 * 60 * 1000;
const EXECUTION_TIME_BUFFER_MS = 30 * 1000;
const MIN_TIME_FOR_NEW_BATCH_MS = 45 * 1000;

// sleep is internal to check-helpers.ts (used by retryWithBackoff)

/** Build a clean SSL data object with no undefined values, for Firestore writes. */
const buildCleanSslData = (
  cert: NonNullable<Website['sslCertificate']>,
  lastChecked: number
) => ({
  valid: cert.valid,
  lastChecked,
  ...(cert.issuer ? { issuer: cert.issuer } : {}),
  ...(cert.subject ? { subject: cert.subject } : {}),
  ...(cert.validFrom ? { validFrom: cert.validFrom } : {}),
  ...(cert.validTo ? { validTo: cert.validTo } : {}),
  ...(cert.daysUntilExpiry !== undefined ? { daysUntilExpiry: cert.daysUntilExpiry } : {}),
  ...(cert.error ? { error: cert.error } : {}),
});

// getCanonicalUrlKey, getCanonicalUrlKeySafe, hashCanonicalUrl imported from check-helpers.ts

// withFirestoreRetry imported from check-helpers.ts

let schedulerShutdownHandlersRegistered = false;
let schedulerShutdownRequested = false;
let schedulerCleanupFn: (() => Promise<void>) | null = null;
let schedulerCleanupInFlight: Promise<void> | null = null;
let schedulerActiveLockId: string | null = null;
let schedulerActiveLockDoc: string | null = null;
let schedulerSignalCleanupTriggered = false;

const triggerSchedulerCleanup = (): Promise<void> | null => {
  if (!schedulerCleanupFn) {
    return null;
  }
  if (schedulerCleanupInFlight) {
    return schedulerCleanupInFlight;
  }
  schedulerCleanupInFlight = (async () => {
    try {
      await schedulerCleanupFn!();
    } catch (error) {
      logger.error("Error while draining check scheduler buffers during shutdown", error);
    } finally {
      schedulerCleanupFn = null;
      schedulerCleanupInFlight = null;
    }
  })();
  return schedulerCleanupInFlight;
};

const releaseSchedulerLockOnShutdown = (): Promise<void> | null => {
  if (!schedulerActiveLockId) {
    return null;
  }
  const lockId = schedulerActiveLockId;
  const lockDoc = schedulerActiveLockDoc;
  schedulerActiveLockId = null;
  schedulerActiveLockDoc = null;
  if (!lockDoc) return null;
  return releaseCheckRunLock(lockId, lockDoc).catch(error =>
    logger.error("Failed to release check run lock during shutdown", error)
  );
};

const initiateSchedulerCleanupSequence = (): boolean => {
  if (schedulerSignalCleanupTriggered) {
    return true;
  }
  if (!schedulerCleanupFn) {
    return false;
  }

  const cleanupPromise = triggerSchedulerCleanup();
  schedulerSignalCleanupTriggered = true;

  if (cleanupPromise) {
    cleanupPromise.finally(() => {
      const releasePromise = releaseSchedulerLockOnShutdown();
      if (releasePromise) {
        releasePromise.catch(err => logger.error("Error releasing lock after cleanup", err));
      }
    });
  } else {
    const releasePromise = releaseSchedulerLockOnShutdown();
    if (releasePromise) {
      releasePromise.catch(err => logger.error("Error releasing lock after cleanup", err));
    }
  }

  return true;
};

const handleSchedulerSignal = (signal: NodeJS.Signals) => {
  if (!schedulerCleanupFn && !schedulerActiveLockId) {
    return;
  }
  if (schedulerShutdownRequested) {
    return;
  }
  schedulerShutdownRequested = true;
  logger.warn(`Received ${signal}; draining scheduler buffers before shutdown`);
  const started = initiateSchedulerCleanupSequence();
  if (!started) {
    logger.warn("Scheduler cleanup not ready; will trigger once initialization completes");
  }
};

const ensureSchedulerShutdownHandlers = () => {
  if (schedulerShutdownHandlersRegistered) {
    return;
  }
  process.on("SIGTERM", handleSchedulerSignal);
  process.on("SIGINT", handleSchedulerSignal);
  schedulerShutdownHandlersRegistered = true;
};

const createRunLockId = () =>
  `${process.env.K_SERVICE ?? "scheduler"}-${process.pid ?? ""}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

const acquireCheckRunLock = async (lockId: string, lockDoc: string): Promise<boolean> => {
  const lockRef = firestore.collection(CHECK_RUN_LOCK_COLLECTION).doc(lockDoc);
  const now = Date.now();
  const expiresAt = now + CHECK_RUN_LOCK_TTL_MS;

  try {
    await firestore.runTransaction(async tx => {
      const snapshot = await tx.get(lockRef);
      if (snapshot.exists) {
        const data = snapshot.data() as { owner?: string; expiresAt?: number } | undefined;
        if (data?.expiresAt && data.expiresAt > now && data.owner !== lockId) {
          throw new Error("lock-active");
        }
      }
      tx.set(lockRef, { owner: lockId, expiresAt }, { merge: true });
    });
    return true;
  } catch (error) {
    if ((error as Error).message === "lock-active") {
      return false;
    }
    throw error;
  }
};

const releaseCheckRunLock = async (lockId: string, lockDoc: string): Promise<void> => {
  const lockRef = firestore.collection(CHECK_RUN_LOCK_COLLECTION).doc(lockDoc);
  await retryWithBackoff(
    async () => {
      await firestore.runTransaction(async tx => {
        const snapshot = await tx.get(lockRef);
        if (!snapshot.exists) return;
        const data = snapshot.data() as { owner?: string } | undefined;
        if (data?.owner !== lockId) return;
        tx.delete(lockRef);
      });
    },
    { attempts: 3, initialDelayMs: 500, maxDelayMs: 2_000 }
  ).catch(error => logger.error("Failed to release check run lock", error));
};

const extendCheckRunLock = async (lockId: string, lockDoc: string): Promise<void> => {
  const lockRef = firestore.collection(CHECK_RUN_LOCK_COLLECTION).doc(lockDoc);
  await firestore.runTransaction(async tx => {
    const snapshot = await tx.get(lockRef);
    if (!snapshot.exists) {
      throw new Error("lock-missing");
    }
    const data = snapshot.data() as { owner?: string } | undefined;
    if (data?.owner !== lockId) {
      throw new Error("lock-stolen");
    }
    tx.update(lockRef, { expiresAt: Date.now() + CHECK_RUN_LOCK_TTL_MS });
  });
};

interface DueCheckPage {
  checks: Website[];
  truncated: boolean;
}

const paginateDueChecks = async function* (
  now: number,
  region: CheckRegion,
  opts?: { includeUnassigned?: boolean }
): AsyncGenerator<DueCheckPage> {
  let lastDoc: FirebaseFirestore.QueryDocumentSnapshot | null = null;

  for (let page = 0; page < MAX_CHECK_QUERY_PAGES; page++) {
    let query = firestore
      .collection("checks")
      .where("nextCheckAt", "<=", now)
      .where("disabled", "==", false)
      .orderBy("nextCheckAt")
      .limit(CONFIG.MAX_WEBSITES_PER_RUN);

    // For US scheduler only: include legacy checks that don't yet have checkRegion set.
    // We then filter in-memory by region ownership.
    if (!opts?.includeUnassigned) {
      query = query.where("checkRegion", "==", region);
    }

    if (lastDoc) {
      query = query.startAfter(lastDoc);
    }

    const snapshot = await query.get();
    if (snapshot.empty) {
      break;
    }

    const checks = snapshot.docs.map(doc => {
      const data = doc.data() as Website;
      return { ...data, id: doc.id };
    });

    const truncated = page === MAX_CHECK_QUERY_PAGES - 1 && snapshot.size === CONFIG.MAX_WEBSITES_PER_RUN;
    yield { checks, truncated };

    if (truncated || snapshot.size < CONFIG.MAX_WEBSITES_PER_RUN) {
      break;
    }

    lastDoc = snapshot.docs[snapshot.docs.length - 1];
  }
};

interface TimeBudget {
  remaining(): number;
  exceeded(): boolean;
  shouldStartWork(): boolean;
}

const createTimeBudget = (): TimeBudget => {
  const start = Date.now();
  const configuredTimeoutMs =
    Number(process.env.FUNCTION_TIMEOUT_SEC ? Number(process.env.FUNCTION_TIMEOUT_SEC) * 1000 : DEFAULT_FUNCTION_TIMEOUT_MS);
  const maxDuration = Math.max(EXECUTION_TIME_BUFFER_MS * 2, configuredTimeoutMs - EXECUTION_TIME_BUFFER_MS);

  const remaining = () => Math.max(0, maxDuration - (Date.now() - start));
  return {
    remaining,
    exceeded: () => remaining() <= 0,
    shouldStartWork: () => remaining() >= MIN_TIME_FOR_NEW_BATCH_MS,
  };
};

const createLockHeartbeat = (lockId: string, lockDoc: string) => {
  let lastBeat = Date.now();
  return async () => {
    const now = Date.now();
    if (now - lastBeat < CHECK_RUN_LOCK_HEARTBEAT_MS) {
      return;
    }
    lastBeat = now;
    try {
      await extendCheckRunLock(lockId, lockDoc);
    } catch (error) {
      logger.warn("Failed to refresh check run lock heartbeat", error);
    }
  };
};

// NOTE: `getUserTier` returns 'free' | 'indie' | 'nano' | 'pro'. Legacy values
// ('premium'/'scale'/'agency') may still be cached on older check docs — treat
// them as Nano-or-better for gating.
// Gates maintenance mode, scheduled maintenance and recurring maintenance, i.e.
// TIER_LIMITS.<tier>.maintenanceMode. Indie is deliberately EXCLUDED — it sits
// below Nano on features despite probing faster.
const isNanoTier = (tier: unknown): boolean =>
  tier === "nano" || tier === "pro" || tier === "agency" || tier === "scale" || tier === "premium";

const lockDocForRegion = (region: CheckRegion) => `${CHECK_RUN_LOCK_DOC_PREFIX}-${region}`;

// Helper: create a maintenance log entry in the user's manualLogs collection
const createMaintenanceLog = async (
  check: Website,
  type: "maintenance_start" | "maintenance_end" | "maintenance_scheduled" | "maintenance_schedule_cancelled",
  duration?: number
) => {
  const now = Date.now();
  const messageMap: Record<string, string> = {
    maintenance_start: check.maintenanceReason || "Maintenance mode enabled",
    maintenance_end: "Maintenance mode disabled",
    maintenance_scheduled: check.maintenanceReason || "Maintenance window scheduled",
    maintenance_schedule_cancelled: "Scheduled maintenance cancelled",
  };
  const message = messageMap[type] || "Maintenance event";
  const logsRef = firestore.collection("users").doc(check.userId).collection("manualLogs");
  await logsRef.doc().set({
    userId: check.userId,
    websiteId: check.id,
    message,
    status: "maintenance",
    type,
    timestamp: now,
    createdAt: now,
    updatedAt: now,
    ...(type === "maintenance_end" && typeof duration === "number" ? { duration } : {}),
  });
};

// Helper: check if current UTC time falls within a recurring maintenance window
const isInRecurringWindow = (
  nowMs: number,
  rec: NonNullable<Website["maintenanceRecurring"]>
): { windowEnd: number } | null => {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: rec.timezone,
    weekday: "short",
    hour: "numeric",
    minute: "numeric",
    hour12: false,
  });
  const parts = formatter.formatToParts(new Date(nowMs));
  const hourStr = parts.find((p) => p.type === "hour")?.value || "0";
  const minuteStr = parts.find((p) => p.type === "minute")?.value || "0";
  const dayStr = parts.find((p) => p.type === "weekday")?.value || "";

  const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const currentDay = dayMap[dayStr];
  const currentMinutes = parseInt(hourStr, 10) * 60 + parseInt(minuteStr, 10);

  if (currentDay === undefined) return null;

  const windowStartMinutes = rec.startTimeMinutes;
  const windowEndMinutes = windowStartMinutes + rec.durationMinutes;

  // Check if today is a scheduled day and we're within the window
  if (windowEndMinutes <= 1440) {
    // Window does not cross midnight
    if (rec.daysOfWeek.includes(currentDay) && currentMinutes >= windowStartMinutes && currentMinutes < windowEndMinutes) {
      const minutesUntilEnd = windowEndMinutes - currentMinutes;
      return { windowEnd: nowMs + minutesUntilEnd * 60 * 1000 };
    }
  } else {
    // Window crosses midnight
    if (rec.daysOfWeek.includes(currentDay) && currentMinutes >= windowStartMinutes) {
      const minutesUntilEnd = windowEndMinutes - currentMinutes;
      return { windowEnd: nowMs + minutesUntilEnd * 60 * 1000 };
    }
    // Check after-midnight portion from previous day's window
    const overflowMinutes = windowEndMinutes - 1440;
    if (currentMinutes < overflowMinutes) {
      const prevDay = (currentDay + 6) % 7;
      if (rec.daysOfWeek.includes(prevDay)) {
        const minutesUntilEnd = overflowMinutes - currentMinutes;
        return { windowEnd: nowMs + minutesUntilEnd * 60 * 1000 };
      }
    }
  }

  return null;
};

// Evaluate scheduled and recurring maintenance windows before the main maintenance guard.
// If a window should be active NOW, promote it into the standard maintenance fields.
const evaluateMaintenanceSchedules = async (check: Website, now: number): Promise<void> => {
  // ── 1. One-time scheduled window ──
  if (check.maintenanceScheduledStart && check.maintenanceScheduledDuration && !check.maintenanceMode) {
    const expiresAt = check.maintenanceScheduledStart + check.maintenanceScheduledDuration;
    if (now >= check.maintenanceScheduledStart && now < expiresAt) {
      // Window is active — promote into live maintenance fields
      await addStatusUpdate(check.id, {
        maintenanceMode: true,
        maintenanceStartedAt: check.maintenanceScheduledStart,
        maintenanceExpiresAt: expiresAt,
        maintenanceDuration: check.maintenanceScheduledDuration,
        maintenanceReason: check.maintenanceScheduledReason || "Scheduled maintenance",
        maintenanceScheduledStart: null,
        maintenanceScheduledDuration: null,
        maintenanceScheduledReason: null,
        lastChecked: now,
        updatedAt: now,
      } as StatusUpdateData);
      // Mutate local check so existing guard picks it up
      check.maintenanceMode = true;
      check.maintenanceStartedAt = check.maintenanceScheduledStart;
      check.maintenanceExpiresAt = expiresAt;
      check.maintenanceDuration = check.maintenanceScheduledDuration;
      check.maintenanceReason = check.maintenanceScheduledReason || "Scheduled maintenance";
      check.maintenanceScheduledStart = undefined;
      check.maintenanceScheduledDuration = undefined;
      check.maintenanceScheduledReason = undefined;
      try { await createMaintenanceLog(check, "maintenance_start"); } catch { /* best-effort */ }
      return;
    } else if (now >= expiresAt) {
      // Window already passed — clear stale scheduled fields
      await addStatusUpdate(check.id, {
        maintenanceScheduledStart: null,
        maintenanceScheduledDuration: null,
        maintenanceScheduledReason: null,
        lastChecked: now,
        updatedAt: now,
      } as StatusUpdateData);
      check.maintenanceScheduledStart = undefined;
      check.maintenanceScheduledDuration = undefined;
      check.maintenanceScheduledReason = undefined;
    }
  }

  // ── 2. Recurring window ──
  if (check.maintenanceRecurring && !check.maintenanceMode) {
    // If we already activated this window instance, don't re-enter
    if (check.maintenanceRecurringActiveUntil && now < check.maintenanceRecurringActiveUntil) {
      return;
    }

    const inWindow = isInRecurringWindow(now, check.maintenanceRecurring);
    if (inWindow) {
      const { windowEnd } = inWindow;
      await addStatusUpdate(check.id, {
        maintenanceMode: true,
        maintenanceStartedAt: now,
        maintenanceExpiresAt: windowEnd,
        maintenanceDuration: check.maintenanceRecurring.durationMinutes * 60 * 1000,
        maintenanceReason: check.maintenanceRecurring.reason || "Recurring maintenance",
        maintenanceRecurringActiveUntil: windowEnd,
        lastChecked: now,
        updatedAt: now,
      } as StatusUpdateData);
      check.maintenanceMode = true;
      check.maintenanceStartedAt = now;
      check.maintenanceExpiresAt = windowEnd;
      check.maintenanceDuration = check.maintenanceRecurring.durationMinutes * 60 * 1000;
      check.maintenanceReason = check.maintenanceRecurring.reason || "Recurring maintenance";
      check.maintenanceRecurringActiveUntil = windowEnd;
      try { await createMaintenanceLog(check, "maintenance_start"); } catch { /* best-effort */ }
      return;
    }

    // Clear expired activeUntil tracker
    if (check.maintenanceRecurringActiveUntil && now >= check.maintenanceRecurringActiveUntil) {
      await addStatusUpdate(check.id, {
        maintenanceRecurringActiveUntil: null,
        lastChecked: now,
        updatedAt: now,
      } as StatusUpdateData);
      check.maintenanceRecurringActiveUntil = undefined;
    }
  }
};

// NOTE: We intentionally avoid Firestore queries for "missing fields" (not supported reliably).
// Legacy checks without `checkRegion` are handled by the US scheduler using an unfiltered due-query
// and then written back as part of the normal status update flow.

export const runCheckScheduler = async (region: CheckRegion, opts?: { backfillMissing?: boolean; preloadedChecks?: Website[]; skipLock?: boolean }) => {
  // ── Deploy Mode guard (global kill switch) ──────────────────────────
  // Single Firestore read per scheduler invocation. If active, skip
  // everything — no lock, no queries, no checks, no alerts.
  let deployModeDisabledAt = 0;
  try {
    const deployModeDoc = await firestore.doc("system_settings/deploy_mode").get();
    if (deployModeDoc.exists) {
      const dm = deployModeDoc.data();
      if (dm?.enabled && dm?.expiresAt > Date.now()) {
        logger.info(`Deploy mode active (expires ${new Date(dm.expiresAt).toISOString()}), skipping all checks for ${region}`);
        return;
      }
      // Auto-expire: if enabled but past expiresAt, mark disabled and continue
      if (dm?.enabled && dm?.expiresAt <= Date.now()) {
        deployModeDisabledAt = Date.now();
        await firestore.doc("system_settings/deploy_mode").update({
          enabled: false,
          disabledAt: deployModeDisabledAt,
          disabledBy: "system_auto_expire",
        });
        logger.info(`Deploy mode auto-expired for region ${region}, resuming normal checks`);
      } else if (typeof dm?.disabledAt === 'number') {
        deployModeDisabledAt = dm.disabledAt;
      }
    }
  } catch (err) {
    // Fail-open: if we can't read deploy mode, proceed with checks.
    // A Firestore hiccup should never suppress monitoring.
    logger.warn("Failed to read deploy mode status, proceeding with checks", err);
  }
  // ── End Deploy Mode guard ──────────────────────────────────────────

  ensureSchedulerShutdownHandlers();
  schedulerShutdownRequested = false;

  const lockId = createRunLockId();
  const lockDoc = lockDocForRegion(region);
  if (!opts?.skipLock) {
    const lockAcquired = await acquireCheckRunLock(lockId, lockDoc);
    if (!lockAcquired) {
      logger.warn(`Skipping check run (${region}) because another instance is already processing checks`);
      return;
    }
    schedulerActiveLockId = lockId;
    schedulerActiveLockDoc = lockDoc;
  }

  // Ensure SIGTERM/SIGINT can always flush buffers + release the lock.
  // We'll expand this cleanup function later once local helpers are defined.
  schedulerCleanupFn = async () => {
    await flushBigQueryInserts();
    await flushStatusUpdates();
    await flushDeferredBudgetWrites();
    disableDeferredBudgetWrites();
  };
  if (schedulerShutdownRequested && !schedulerSignalCleanupTriggered) {
    initiateSchedulerCleanupSequence();
  }

  // OPTIMIZATION: Enable deferred budget writes to batch Firestore writes
  enableDeferredBudgetWrites();

  try {
    await drainQueuedWebhookRetries();
  } catch (error) {
    logger.warn("Failed to drain webhook retries at start of run", error);
  }

  const includeUnassigned = Boolean(opts?.backfillMissing && region === "us-central1");

  const timeBudget = createTimeBudget();
  const heartbeat = opts?.skipLock ? async () => {} : createLockHeartbeat(lockId, lockDoc);

  try {
    // Per-run memoization for tier lookups (avoid per-check Firestore reads).
    const tierByUserId = new Map<string, Promise<Awaited<ReturnType<typeof getUserTier>>>>();
    const getEffectiveTierForUser = (uid: string) => {
      const existing = tierByUserId.get(uid);
      if (existing) return existing;
      const p = getUserTier(uid);
      tierByUserId.set(uid, p);
      return p;
    };

    const historyInsertTasks: Promise<void>[] = [];
    const HISTORY_PROMISE_BATCH_SIZE = 100;

    const flushPendingHistoryTasks = async () => {
      if (historyInsertTasks.length === 0) return;
      const pending = historyInsertTasks.splice(0, historyInsertTasks.length);
      const results = await Promise.allSettled(pending);
      results.forEach(result => {
        if (result.status === "rejected") {
          logger.error("History enqueue task failed", result.reason);
        }
      });
    };

    // Now that we have history tasks in scope, expand cleanup to flush everything.
    schedulerCleanupFn = async () => {
      await flushPendingHistoryTasks();
      await flushBigQueryInserts();
      await flushStatusUpdates();
      await flushDeferredBudgetWrites();
      disableDeferredBudgetWrites();
    };
    if ((schedulerShutdownRequested) && !schedulerSignalCleanupTriggered) {
      initiateSchedulerCleanupSequence();
    }

    // Stream history rows into BigQuery buffer as they are produced without blocking checks
    const enqueueHistoryRecord = async (record: BigQueryCheckHistory) => {
      const task = insertCheckHistory(record).catch((error) => {
        // Best-effort: checks should not fail because history enqueue failed.
        logger.error(`Failed to enqueue history record for ${record.website_id}`, {
          websiteId: record.website_id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      historyInsertTasks.push(task);

      if (historyInsertTasks.length >= HISTORY_PROMISE_BATCH_SIZE) {
        await flushPendingHistoryTasks();
      }
    };

    // CACHE: Store user settings to avoid redundant reads
    const userSettingsCache = new Map<string, Promise<AlertSettingsCache>>();
    // In-memory throttle/budget caches for this run
    const throttleCache = new Set<string>();
    const budgetCache = new Map<string, number>();
    const emailMonthlyBudgetCache = new Map<string, number>();
    const smsThrottleCache = new Set<string>();
    const smsBudgetCache = new Map<string, number>();
    const smsMonthlyBudgetCache = new Map<string, number>();

    const getUserSettings = (userId: string): Promise<AlertSettingsCache> => {
      if (userSettingsCache.has(userId)) {
        return userSettingsCache.get(userId)!;
      }

      const promise = (async () => {
        try {
          // Run queries in parallel
          const [emailDoc, smsDoc, webhooksSnapshot] = await Promise.all([
            firestore.collection('emailSettings').doc(userId).get(),
            firestore.collection('smsSettings').doc(userId).get(),
            firestore.collection('webhooks').where("userId", "==", userId).where("enabled", "==", true).get()
          ]);

          const email = emailDoc.exists ? (emailDoc.data() as EmailSettings) : null;
          const sms = smsDoc.exists ? (smsDoc.data() as SmsSettings) : null;
          const webhooks = webhooksSnapshot.docs.map(d => d.data() as WebhookSettings);

          return { email, sms, webhooks };
        } catch (err) {
          logger.error(`Failed to load settings for user ${userId}`, err);
          return { email: null, sms: null, webhooks: [] };
        }
      })();

      userSettingsCache.set(userId, promise);
      return promise;
    };

    // Initialize status flush interval if not already running
    if (!statusFlushInterval) {
      initializeStatusFlush();
    }

    // Circuit breaker: Check if we're in a failure state
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const failureCount = (global as any).__failureCount || 0;
    if (failureCount > 0) {
      logger.warn(`Scheduler starting in failure state: ${failureCount} failures recorded`);
    }

    const stats: CheckRunStats = {
      totalChecked: 0,
      totalUpdated: 0,
      totalFailed: 0,
      totalSkipped: 0,
      totalNoChanges: 0,
      totalAutoDisabled: 0,
      totalTcpLight: 0,
      totalOnline: 0,
      totalOffline: 0,
    };

    const now = Date.now();
    let processedPages = 0;
    let scheduledChecks = 0;
    let backlogDetected = false;
    let shutdownTriggeredDuringRun = false;
    let lastBatchSize = CONFIG.getOptimalBatchSize(0);
    let lastMaxConcurrentChecks = CONFIG.getDynamicConcurrency(0);

    if (opts?.preloadedChecks) {
      // VPS path: checks already loaded from in-memory schedule, skip Firestore query
      const ownedChecks = opts.preloadedChecks;
      if (ownedChecks.length > 0) {
        processedPages = 1;
        scheduledChecks = ownedChecks.length;
        lastBatchSize = CONFIG.getOptimalBatchSize(scheduledChecks);
        lastMaxConcurrentChecks = CONFIG.getDynamicConcurrency(scheduledChecks);

        const { aborted } = await processCheckBatches({
          checks: ownedChecks,
          batchSize: lastBatchSize,
          maxConcurrentChecks: lastMaxConcurrentChecks,
          timeBudget,
          getEffectiveTierForUser,
          getUserSettings,
          enqueueHistoryRecord,
          throttleCache,
          budgetCache,
          emailMonthlyBudgetCache,
          smsThrottleCache,
          smsBudgetCache,
          smsMonthlyBudgetCache,
          stats,
          region,
          heartbeat,
          deployModeDisabledAt,
        });

        if (aborted) {
          backlogDetected = true;
          if (schedulerShutdownRequested) {
            shutdownTriggeredDuringRun = true;
          }
        }
      }
    } else {
      // Original Firestore query path
      for await (const { checks: pageChecks, truncated } of paginateDueChecks(now, region, { includeUnassigned })) {
        if (schedulerShutdownRequested) {
          backlogDetected = true;
          shutdownTriggeredDuringRun = true;
          logger.warn("Scheduler shutdown requested; deferring remaining due checks to next run");
          break;
        }
        if (timeBudget.exceeded()) {
          backlogDetected = true;
          logger.warn("Exceeded time budget before processing all due checks; deferring remainder");
          break;
        }

        // If we included unassigned checks (US only), filter to only the checks owned by this region.
        const ownedChecks = includeUnassigned
          ? pageChecks.filter((c) => ((c.checkRegion as CheckRegion | undefined) ?? "vps-eu-1") === region)
          : pageChecks;

        if (ownedChecks.length === 0) {
          continue;
        }

        processedPages += 1;
        backlogDetected ||= truncated;
        scheduledChecks += ownedChecks.length;

        if (!timeBudget.shouldStartWork()) {
          backlogDetected = true;
          logger.warn(`Only ${timeBudget.remaining()}ms remaining; deferring ${pageChecks.length} queued checks`);
          break;
        }

        lastBatchSize = CONFIG.getOptimalBatchSize(scheduledChecks);
        lastMaxConcurrentChecks = CONFIG.getDynamicConcurrency(scheduledChecks);

        const { aborted } = await processCheckBatches({
          checks: ownedChecks,
          batchSize: lastBatchSize,
          maxConcurrentChecks: lastMaxConcurrentChecks,
          timeBudget,
          getEffectiveTierForUser,
          getUserSettings,
          enqueueHistoryRecord,
          throttleCache,
          budgetCache,
          emailMonthlyBudgetCache,
          smsThrottleCache,
          smsBudgetCache,
          smsMonthlyBudgetCache,
          stats,
          region,
          heartbeat,
          deployModeDisabledAt,
        });

        if (aborted) {
          backlogDetected = true;
          if (schedulerShutdownRequested) {
            shutdownTriggeredDuringRun = true;
          }
          break;
        }
      }
    }

    if (scheduledChecks === 0) {
      logger.debug(`No checks need checking (${region})`);
      return;
    }

    logger.info(`Starting check (${region}): ${scheduledChecks} checks across ${processedPages} page(s)`);
    if (backlogDetected) {
      logger.warn(
        `Due check backlog exceeds ${CONFIG.MAX_WEBSITES_PER_RUN * MAX_CHECK_QUERY_PAGES} documents or hit time budget; remaining work will run on the next tick`
      );
    }

    logger.debug(`Performance settings (${region}): batchSize=${lastBatchSize} maxConcurrentChecks=${lastMaxConcurrentChecks}`);

    await flushPendingHistoryTasks();
    await flushBigQueryInserts();
    await flushStatusUpdates();
    await flushDeferredBudgetWrites();

    if (stats.totalChecked > 0) {
      logger.info(`Done (${region}): ${stats.totalChecked} checked, ${stats.totalUpdated} updated, ${stats.totalNoChanges} no-change, ${stats.totalTcpLight} tcp-light, ${stats.totalAutoDisabled} disabled, ${stats.totalFailed} failed`);
    }

    if (shutdownTriggeredDuringRun) {
      logger.warn(`Scheduler shutdown triggered during run (${region}); completed partial work`);
    }
  } finally {
    // Always disable deferred writes and release lock
    disableDeferredBudgetWrites();
    if (!opts?.skipLock && schedulerActiveLockId === lockId && schedulerActiveLockDoc === lockDoc) {
      await releaseCheckRunLock(lockId, lockDoc);
    }
    schedulerActiveLockId = null;
    schedulerActiveLockDoc = null;
    schedulerShutdownRequested = false;
    schedulerSignalCleanupTriggered = false;
    schedulerCleanupFn = null;
    schedulerCleanupInFlight = null;
  }
};

interface CheckRunStats {
  totalChecked: number;
  totalUpdated: number;
  totalFailed: number;
  totalSkipped: number;
  totalNoChanges: number;
  totalAutoDisabled: number;
  totalTcpLight: number;
  totalOnline: number;
  totalOffline: number;
}

interface ProcessChecksOptions {
  checks: Website[];
  batchSize: number;
  maxConcurrentChecks: number;
  timeBudget: TimeBudget;
  getEffectiveTierForUser: (uid: string) => Promise<Awaited<ReturnType<typeof getUserTier>>>;
  getUserSettings: (userId: string) => Promise<AlertSettingsCache>;
  enqueueHistoryRecord: (record: BigQueryCheckHistory) => Promise<void>;
  throttleCache: Set<string>;
  budgetCache: Map<string, number>;
  emailMonthlyBudgetCache: Map<string, number>;
  smsThrottleCache: Set<string>;
  smsBudgetCache: Map<string, number>;
  smsMonthlyBudgetCache: Map<string, number>;
  stats: CheckRunStats;
  heartbeat: () => Promise<void>;
  region: CheckRegion;
  deployModeDisabledAt: number;
}

const processCheckBatches = async ({
  checks,
  batchSize,
  maxConcurrentChecks,
  timeBudget,
  getEffectiveTierForUser,
  getUserSettings,
  enqueueHistoryRecord,
  throttleCache,
  budgetCache,
  emailMonthlyBudgetCache,
  smsThrottleCache,
  smsBudgetCache,
  smsMonthlyBudgetCache,
  stats,
  heartbeat,
  region,
  deployModeDisabledAt,
}: ProcessChecksOptions): Promise<{ aborted: boolean }> => {
  if (checks.length === 0) {
    return { aborted: false };
  }
  if (schedulerShutdownRequested) {
    logger.warn("Scheduler shutdown requested; skipping batch processing");
    return { aborted: true };
  }

  const allBatches: Website[][] = [];
  for (let i = 0; i < checks.length; i += batchSize) {
    const batch = checks.slice(i, i + batchSize);
    allBatches.push(batch);
  }

  const maxParallelBatches = Math.max(1, Math.ceil(maxConcurrentChecks / 50));
  let abortedForTime = false;

  const checkCtx: ProcessOneCheckContext = {
    getEffectiveTierForUser, getUserSettings, enqueueHistoryRecord,
    throttleCache, budgetCache, emailMonthlyBudgetCache,
    smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache,
    region, deployModeDisabledAt,
  };

  for (let batchGroup = 0; batchGroup < allBatches.length; batchGroup += maxParallelBatches) {
    if (schedulerShutdownRequested) {
      logger.warn("Scheduler shutdown requested; aborting remaining batch groups");
      return { aborted: true };
    }
    if (!timeBudget.shouldStartWork()) {
      logger.warn(`Time budget nearly exhausted (${timeBudget.remaining()}ms remaining); deferring remaining batches`);
      return { aborted: true };
    }

    const parallelBatches = allBatches.slice(batchGroup, batchGroup + maxParallelBatches);

    const batchResults = await Promise.allSettled(
      parallelBatches.map(async (batch) => {
        const batchPromises: PromiseSettledResult<
          { id: string; status: string; responseTime?: number | null; skipped?: boolean; reason?: string }
        >[] = [];

        for (let j = 0; j < batch.length; j += maxConcurrentChecks) {
          if (schedulerShutdownRequested) {
            logger.warn("Scheduler shutdown requested; aborting in-flight batch work");
            abortedForTime = true;
            return batchPromises;
          }
          if (!timeBudget.shouldStartWork()) {
            logger.warn(`Time budget nearly exhausted (${timeBudget.remaining()}ms remaining); deferring remaining checks`);
            abortedForTime = true;
            return batchPromises;
          }

          const concurrentBatch = batch.slice(j, j + maxConcurrentChecks);
          const promises = concurrentBatch.map(async (check) => {
            if (schedulerShutdownRequested) {
              return { id: check.id, skipped: true, reason: "shutdown", status: check.status ?? "unknown" };
            }
            return processOneCheck(check, checkCtx);
          });

          const results = await Promise.allSettled(promises);
          batchPromises.push(...results);

          if (j + maxConcurrentChecks < batch.length && CONFIG.CONCURRENT_BATCH_DELAY_MS > 0) {
            await new Promise(resolve => setTimeout(resolve, CONFIG.CONCURRENT_BATCH_DELAY_MS));
          }
        }

        return batchPromises;
      })
    );

    if (abortedForTime) {
      return { aborted: true };
    }

    let batchGroupRejected = false;
    batchResults.forEach((batchResult, batchIndex) => {
      if (batchResult.status === "fulfilled") {
        const batchPromises = batchResult.value;
        const results = batchPromises
          .map(r => (r.status === "fulfilled" ? r.value : null))
          .filter((r): r is NonNullable<typeof r> => r !== null);
        const batchUpdated = results.filter(r => !r.skipped).length;
        const batchFailed = batchPromises.filter(r => r.status === "rejected").length;
        const batchSkipped = results.filter(r => r.skipped).length;
        const batchNoChanges = results.filter(r => r.skipped && r.reason === "no-changes").length;
        const batchAutoDisabled = results.filter(
          r => r.skipped && r.reason === "auto-disabled"
        ).length;
        const batchTcpLight = results.filter(
          r => r.skipped && r.reason === "tcp-light-check"
        ).length;
        const batchOnline = results.filter(r => !r.skipped && r.status === "online").length;
        const batchOffline = results.filter(r => !r.skipped && r.status === "offline").length;

        stats.totalChecked += results.length + batchFailed;
        stats.totalUpdated += batchUpdated;
        stats.totalFailed += batchFailed;
        stats.totalSkipped += batchSkipped;
        stats.totalNoChanges += batchNoChanges;
        stats.totalAutoDisabled += batchAutoDisabled;
        stats.totalTcpLight += batchTcpLight;
        stats.totalOnline += batchOnline;
        stats.totalOffline += batchOffline;
      } else {
        batchGroupRejected = true;
        logger.error(`Batch group ${batchGroup + batchIndex} execution failed; aborting pending checks`, batchResult.reason);
      }
    });

    if (batchGroupRejected) {
      throw new Error("Aborting check run after batch execution failure");
    }

    if (batchGroup + maxParallelBatches < allBatches.length && CONFIG.BATCH_DELAY_MS > 0) {
      await new Promise(resolve => setTimeout(resolve, CONFIG.BATCH_DELAY_MS));
    }

    await heartbeat();
  }

  return { aborted: false };
};

// ── Exported per-check processor ─────────────────────────────────────────
// Extracted from the inline lambda in processCheckBatches so the VPS worker
// pool can call it directly without the batch/lock/flush wrapper.

export interface ProcessOneCheckContext {
  getEffectiveTierForUser: (uid: string) => Promise<Awaited<ReturnType<typeof getUserTier>>>;
  getUserSettings: (userId: string) => Promise<AlertSettingsCache>;
  /**
   * `force` asks the caller to store the row even though it has abandoned the
   * invocation: the row belongs to a transition whose alert was delivered and
   * whose status is being published after all (see abandoned-invocation.ts).
   */
  enqueueHistoryRecord: (record: BigQueryCheckHistory, opts?: { force?: boolean }) => Promise<void>;
  throttleCache: Set<string>;
  budgetCache: Map<string, number>;
  emailMonthlyBudgetCache: Map<string, number>;
  smsThrottleCache: Set<string>;
  smsBudgetCache: Map<string, number>;
  smsMonthlyBudgetCache: Map<string, number>;
  region: CheckRegion;
  /**
   * Timestamp (ms) when deploy_mode was last disabled, or 0 if never.
   * A new value means the runner resumed after a pause. Changes found by the
   * first run after it are alerted like any other (see server-resume.ts). The
   * value also starts the DNS grace period.
   */
  deployModeDisabledAt: number;
  /**
   * Aborted when the caller has given up on this invocation — currently the
   * VPS runner's per-check timeout (CHECK_INVOCATION_TIMEOUT_MS) and its
   * watchdog eviction. Undefined in the Cloud Functions scheduler path.
   *
   * An abandoned invocation has already been rescheduled by its caller, so
   * anything it writes afterwards is stale by definition — a status update
   * landing minutes late would overwrite the backoff and republish a
   * long-superseded probe result. Checked immediately before the status
   * writes; the probe itself is bounded separately.
   *
   * One exception, because an alert and the stored status must agree: an
   * abandoned invocation that DID announce an alert (a channel delivered, or
   * a webhook went to the retry queue) publishes the state it announced and
   * asks for an immediate recheck. The signal is also handed to
   * triggerAlert so an abandoned invocation starts no new alert channel.
   * See abandoned-invocation.ts.
   */
  signal?: AbortSignal;
}

export interface ProcessOneCheckResult {
  id: string;
  status: string;
  responseTime?: number | null;
  skipped?: boolean;
  reason?: string;
  error?: string;
}

/**
 * Optional "still down" reminder email for a check that stays confirmed
 * offline (see down-reminder.ts). Called from the steady-state offline paths
 * of processOneCheck, so it rides the existing probe cycle. Everything before
 * the send is in-memory (the settings come from the caller's cache); only a
 * due reminder touches Firestore.
 */
async function maybeSendDownReminder(args: {
  check: Website;
  website: Website;
  now: number;
  deployModeDisabledAt: number;
  getUserSettings: (userId: string) => Promise<AlertSettingsCache>;
  context: AlertContext;
}): Promise<void> {
  const { check, website, now, deployModeDisabledAt, getUserSettings, context } = args;
  // The original DOWN email is still owed (budget, throttle, gate): the retry
  // path delivers that first. A reminder before it would be confusing.
  if ((check as Website & { pendingDownEmail?: boolean }).pendingDownEmail === true) return;
  if (check.disabled || check.maintenanceMode) return;
  if (isPostDeployBaselineProbe(check.lastChecked, deployModeDisabledAt)) return;
  const lastReminderAt = getLastDownEmail(check.id);
  // Cheap in-memory gates first, so a down check costs no settings lookup
  // until even the shortest interval could be due.
  if (!isDownReminderDue({
    now,
    intervalMinutes: DOWN_REMINDER_INTERVALS_MINUTES[0],
    lastStatusChange: check.lastStatusChange,
    lastReminderAt,
  })) return;
  if (remindersKnownOff(check.userId, now)) return;
  try {
    const settings = await getUserSettings(check.userId);
    const intervalMinutes = normalizeDownReminderInterval(settings.email?.downReminderIntervalMinutes);
    if (!intervalMinutes) {
      noteRemindersOff(check.userId, now);
      return;
    }
    if (!isDownReminderDue({
      now,
      intervalMinutes,
      lastStatusChange: check.lastStatusChange,
      lastReminderAt,
    })) return;
    // Advance the clock before sending: a reminder blocked by a budget or a
    // send error waits a full interval instead of retrying on every probe.
    noteDownEmail(check.id, now);
    await triggerDownReminderEmail(website, resolveDownSince(check, now), { ...context, settings });
  } catch (error) {
    logger.warn(`Down reminder failed for ${check.id}`, error);
  }
}

export async function processOneCheck(
  check: Website,
  ctx: ProcessOneCheckContext,
): Promise<ProcessOneCheckResult> {
  const resumeRun = serverResume.begin(check.id, ctx.deployModeDisabledAt, Date.now());
  const result = await runOneCheck(check, ctx, resumeRun);
  serverResume.finish(check.id, result);
  // The first run that completes without an internal failure ends the
  // check's internal failure streak (check-exception.ts). Memory only.
  if (endsInternalFailureStreak(result)) {
    const endedStreak = internalFailures.recordCompleted(check.id);
    if (internalFailures.wasStuck(endedStreak)) {
      logger.info(internalRecoveredLogLine(check.id, endedStreak));
    }
  }
  return result;
}

async function runOneCheck(
  check: Website,
  ctx: ProcessOneCheckContext,
  resumeRun: ResumeRun,
): Promise<ProcessOneCheckResult> {
  const {
    getEffectiveTierForUser, getUserSettings, enqueueHistoryRecord,
    throttleCache, budgetCache, emailMonthlyBudgetCache,
    smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache,
    region, deployModeDisabledAt, signal,
  } = ctx;

  if (check.disabled) {
    return { id: check.id, skipped: true, reason: "disabled", status: check.status ?? "unknown" };
  }

  // Domain-only checks are RDAP-tracked by the DI scheduler — they should never
  // enter the uptime probe path. They're created with `nextCheckAt: null` so
  // `paginateDueChecks` won't pick them up; this is a defensive guard for any
  // legacy row that somehow has a numeric `nextCheckAt`.
  if (normalizeCheckType(check.type) === 'domain') {
    return { id: check.id, skipped: true, reason: "domain-only", status: check.status ?? "unknown" };
  }

  // ── Scheduled / Recurring maintenance evaluation ──
  if (!check.maintenanceMode && (check.maintenanceScheduledStart || check.maintenanceRecurring)) {
    try {
      await evaluateMaintenanceSchedules(check, Date.now());
    } catch (schedErr) {
      logger.error("Failed to evaluate maintenance schedules", {
        checkId: check.id,
        error: schedErr instanceof Error ? schedErr.message : String(schedErr),
      });
    }
  }

  // ── Maintenance mode guard ──
  if (check.maintenanceMode) {
    const maintNow = Date.now();
    if (check.maintenanceExpiresAt && maintNow >= check.maintenanceExpiresAt) {
      const maintDuration = maintNow - (check.maintenanceStartedAt || maintNow);
      // Failures counted before the window say nothing about now. Left in place,
      // one failed probe would confirm a DOWN without the usual rechecks.
      const freshStart = check.status === "offline" ? {} : { consecutiveFailures: 0, lastFailureTime: null };
      await addStatusUpdate(check.id, {
        ...freshStart,
        maintenanceMode: false,
        maintenanceStartedAt: null,
        maintenanceExpiresAt: null,
        maintenanceDuration: null,
        maintenanceReason: null,
        lastChecked: maintNow,
        updatedAt: maintNow,
        nextCheckAt: maintNow,
      } as StatusUpdateData);
      try {
        await createMaintenanceLog(check, "maintenance_end", maintDuration);
      } catch (logErr) {
        logger.error("Failed to create maintenance_end log", { checkId: check.id, error: logErr instanceof Error ? logErr.message : String(logErr) });
      }
      check.maintenanceMode = false;
      check.maintenanceStartedAt = undefined;
      check.maintenanceExpiresAt = undefined;
      check.maintenanceDuration = undefined;
      check.maintenanceReason = undefined;
      Object.assign(check, freshStart);
      // Fall through to normal check processing
    } else {
      // Still in maintenance window — run check but suppress state changes
      try {
        const checkType = normalizeCheckType(check.type);
        const checkResult =
          checkType === "dns" ? await checkDnsEndpoint(check)
            : checkType === "tcp" ? await checkTcpEndpoint(check)
              : checkType === "udp" ? await checkUdpEndpoint(check)
                : checkType === "ping" ? await checkPingEndpoint(check)
                  : checkType === "websocket" ? await checkWebSocketEndpoint(check)
                    : await checkRestEndpoint(check);
        const maintNextCheckAt = CONFIG.getNextCheckAtMs(
          check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, maintNow
        );
        await addStatusUpdate(check.id, {
          responseTime: checkResult.responseTime,
          lastStatusCode: checkResult.statusCode,
          lastChecked: maintNow,
          updatedAt: maintNow,
          nextCheckAt: maintNextCheckAt,
        } as StatusUpdateData);
        const maintRecord = createCheckHistoryRecord(check, checkResult, true, { region: region as CheckRegion });
        await enqueueHistoryRecord(maintRecord);
      } catch {
        const maintNextCheckAt = CONFIG.getNextCheckAtMs(
          check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, maintNow
        );
        await addStatusUpdate(check.id, {
          lastChecked: maintNow,
          updatedAt: maintNow,
          nextCheckAt: maintNextCheckAt,
        } as StatusUpdateData);
      }
      return { id: check.id, status: check.status ?? "unknown", skipped: true, reason: "maintenance" };
    }
  }
  // ── End maintenance mode guard ──

  // First run after a restart or pause: failures from long before it do not
  // help confirm a DOWN now.
  Object.assign(check, restartedStreak(resumeRun, check, Date.now(), CONFIG.DOWN_CONFIRMATION_WINDOW_MS));

  if (CONFIG.shouldDisableWebsite(check)) {
    const disabledAt = Date.now();
    const disabledReason = "Auto-disabled after extended downtime";
    await addStatusUpdate(check.id, {
      disabled: true,
      disabledAt,
      disabledReason,
      updatedAt: disabledAt,
      lastChecked: disabledAt,
    });
    await handleCheckDisabled(check, disabledReason, disabledAt);
    return { id: check.id, skipped: true, reason: "auto-disabled", status: check.status ?? "unknown" };
  }

  // Where the invocation is, for the catch block below: only an exception
  // from the probe function is an observation about the customer's target.
  // Everything else (settings read, tier lookup, peer plumbing, status
  // buffer, history, alert dispatch) is our own failure and must never be
  // booked as the target being down. See check-exception.ts.
  let stage: CheckStage = "internal";
  const probing = async <T>(run: () => Promise<T>): Promise<T> => {
    stage = "probe";
    const result = await run();
    stage = "internal";
    return result;
  };

  // Declared out here so the catch block can see them. True once any
  // triggerAlert call in this invocation delivered on any channel, or left a
  // webhook in the retry queue (which delivers it later on its own). From
  // then on the status update MUST be published, even if the caller has
  // abandoned the invocation or a later step throws: a customer who was told
  // DOWN (or UP) and a stored status that says otherwise can never be paired
  // again.
  let alertDelivered = false;
  // The status update this invocation has built so far and the history row
  // that goes with it. A holder object rather than two `let`s: the fields are
  // set deep inside the try and read in the catch.
  const built: {
    update: (StatusUpdateData & Record<string, unknown>) | null;
    finalizeHistory: ((opts?: { force?: boolean }) => Promise<void>) | null;
  } = { update: null, finalizeHistory: null };

  try {
    const now = Date.now();
    const isRecheckAttempt =
      Number(check.consecutiveFailures || 0) > 0 &&
      typeof check.lastFailureTime === "number" &&
      now - check.lastFailureTime <= CONFIG.DOWN_CONFIRMATION_WINDOW_MS;
    const checkType = normalizeCheckType(check.type);

    // ── Alternating TCP light checks (free tier, non-VPS only) ──
    const fullCheckEveryN = CONFIG.FULL_CHECK_EVERY_N;
    const prevSuccesses = Number(
      (check as Website & { consecutiveSuccesses?: number }).consecutiveSuccesses || 0
    );
    const isFullCheckCycle =
      fullCheckEveryN <= 1 || (prevSuccesses % fullCheckEveryN) === 0;

    const historySampleMs = CONFIG.HISTORY_SAMPLE_INTERVAL_MS;
    const histBucket = historySampleMs > 0
      ? Math.floor(now / historySampleMs) : 0;
    const lastHistBucket = historySampleMs > 0 && typeof check.lastHistoryAt === 'number'
      ? Math.floor(check.lastHistoryAt / historySampleMs) : 0;
    const isHistorySampleDue = histBucket > lastHistBucket;

    const hasResponseValidation = hasResponseValidationConfig(check.responseValidation);
    const hasRequestHeaders = check.requestHeaders && Object.keys(check.requestHeaders).length > 0;

    const isVpsRegion = region.startsWith('vps-');
    const isEligibleForTcpLight =
      !isVpsRegion &&
      !isFullCheckCycle &&
      !isHistorySampleDue &&
      !isRecheckAttempt &&
      checkType === 'website' &&
      !isNanoTier(check.userTier) &&
      !hasResponseValidation &&
      !hasRequestHeaders &&
      !check.requestBody &&
      !check.responseTimeLimit &&
      (!check.httpMethod || check.httpMethod === 'GET');

    if (isEligibleForTcpLight) {
      const tcpResult = await probing(() => checkTcpQuick(check.url));
      if (tcpResult.status === 'online') {
        const nextSuccesses = Math.min(prevSuccesses + 1, 100);
        const tcpNextCheckAt = CONFIG.getNextCheckAtMs(
          check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now
        );
        await addStatusUpdate(check.id, {
          lastChecked: now,
          updatedAt: now,
          nextCheckAt: tcpNextCheckAt,
          consecutiveFailures: 0,
          consecutiveSuccesses: nextSuccesses,
        } as StatusUpdateData);
        return { id: check.id, status: 'online', responseTime: tcpResult.responseTime, skipped: true, reason: 'tcp-light-check' };
      }
    }

    // Heartbeat checks: evaluate lastPingAt instead of making an outbound request
    let checkResult;
    if (checkType === "heartbeat") {
      const lastPingAt = check.lastPingAt as number | null | undefined;
      const checkFreqMs = (check.checkFrequency ?? 60) * 60 * 1000;

      if (lastPingAt == null) {
        // Never pinged or post-restart: hold current status, don't change anything
        const hbNextCheckAt = now + checkFreqMs;
        await addStatusUpdate(check.id, {
          lastChecked: now,
          updatedAt: now,
          nextCheckAt: hbNextCheckAt,
        } as StatusUpdateData);
        return { id: check.id, status: check.status ?? "unknown", skipped: true, reason: "heartbeat-no-ping-yet" };
      }

      const elapsed = now - lastPingAt;
      if (elapsed <= checkFreqMs) {
        checkResult = {
          status: "online" as const,
          detailedStatus: "UP" as const,
          responseTime: 0,
          statusCode: 0,
        };
      } else if (pingMayBeLost(resumeRun, { status: check.status, lastPingAt, intervalMs: checkFreqMs })) {
        await addStatusUpdate(check.id, {
          lastChecked: now,
          updatedAt: now,
          nextCheckAt: now + checkFreqMs,
        } as StatusUpdateData);
        return { id: check.id, status: check.status ?? "unknown", skipped: true, reason: "heartbeat-ping-maybe-lost" };
      } else {
        checkResult = {
          status: "offline" as const,
          detailedStatus: "DOWN" as const,
          responseTime: 0,
          statusCode: 0,
          error: `No heartbeat ping received in ${Math.round(elapsed / 1000)}s (expected every ${Math.round(checkFreqMs / 1000)}s)`,
        };
      }
    } else {
      checkResult = await probing(async () =>
        checkType === "dns" ? await checkDnsEndpoint(check)
          : checkType === "tcp" ? await checkTcpEndpoint(check)
            : checkType === "udp" ? await checkUdpEndpoint(check)
              : checkType === "ping" ? await checkPingEndpoint(check)
                : checkType === "websocket" ? await checkWebSocketEndpoint(check)
                  : await checkRestEndpoint(check, { disableRange: isRecheckAttempt }));
    }

    // Response time limit enforcement
    const responseTimeLimitMs = check.responseTimeLimit;
    const responseTimeLimitExceeded =
      checkResult.status === 'online' &&
      typeof responseTimeLimitMs === 'number' &&
      responseTimeLimitMs > 0 &&
      checkResult.responseTime > responseTimeLimitMs;
    if (responseTimeLimitExceeded) {
      checkResult.status = 'offline';
      checkResult.detailedStatus = 'DOWN';
      checkResult.error = `Response time ${checkResult.responseTime}ms exceeded limit of ${responseTimeLimitMs}ms`;
    }

    // ── Post-deploy DNS grace ──
    // Within DNS_GRACE_AFTER_DEPLOY_MS of deploy_mode lifting, treat
    // DNS-resolver errors as no-op probes — the dispatcher resume burst
    // saturates the local resolver and produces 30s timeouts on healthy
    // targets. Counting these toward consecutiveFailures creates false
    // DOWN alerts. Only DNS-resolver failures are filtered; HTTP errors,
    // status-code failures, body-validation failures, etc. still count.
    // Real DNS issues with the user's domain still alert once the
    // grace window expires.
    if (
      checkResult.status === 'offline' &&
      typeof checkResult.error === 'string' &&
      /^DNS\s+(timeout|resolution|query)/i.test(checkResult.error) &&
      deployModeDisabledAt > 0 &&
      (Date.now() - deployModeDisabledAt) < CONFIG.DNS_GRACE_AFTER_DEPLOY_MS
    ) {
      const dnsGraceNow = Date.now();
      const dnsGraceNextCheckAt = CONFIG.getNextCheckAtMs(
        check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, dnsGraceNow
      );
      logger.info(`Post-deploy DNS grace: ignoring "${checkResult.error}" for check ${check.id} (${check.name || check.url})`);
      await addStatusUpdate(check.id, {
        lastChecked: dnsGraceNow,
        updatedAt: dnsGraceNow,
        nextCheckAt: dnsGraceNextCheckAt,
      } as StatusUpdateData);
      return { id: check.id, skipped: true, reason: 'dns_grace', status: check.status ?? 'unknown' };
    }

    // ── Probe blocked by the target's network ──
    // The host is on the known-blocker list (probe-blockers.ts) and this probe
    // never got a TCP connection, even on the fallback route. That is our
    // reachability problem, not downtime: record that we tried and leave
    // status, counters, history and alerts alone. Sits before the peer gate
    // because the peer VPS is blocked the same way and would confirm DOWN.
    if ((checkResult as { probeBlocked?: boolean }).probeBlocked === true) {
      const blockedNow = Date.now();
      logger.warn(`Probe blocked: ignoring "${checkResult.error}" for check ${check.id} (${check.name || check.url})`);
      await addStatusUpdate(check.id, {
        lastChecked: blockedNow,
        updatedAt: blockedNow,
        nextCheckAt: CONFIG.getNextCheckAtMs(check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, blockedNow),
      } as StatusUpdateData);
      return { id: check.id, skipped: true, reason: 'probe_blocked', status: check.status ?? 'unknown' };
    }

    // Widen to include "unknown" so peer-suppression can fall back to the
    // previous check.status value (which may itself be "unknown" on a
    // brand-new check). All downstream consumers (Firestore status field,
    // alert plumbing) already accept the wider union.
    let status: 'online' | 'offline' | 'degraded' | 'unknown' = checkResult.status;
    const responseTime = checkResult.responseTime;
    const prevConsecutiveFailures = Number(check.consecutiveFailures || 0);
    const prevConsecutiveSuccesses = Number((check as Website & { consecutiveSuccesses?: number }).consecutiveSuccesses || 0);

    const observedStatus = status;
    const observedIsDown = observedStatus === "offline";

    // ── Peer confirmation gate (Phase 2) ──
    // The single load-bearing safety invariant: peer confirmation can ONLY
    // suppress failures, never invent them. Hard precondition — only
    // entered when the primary observed offline. Any future refactor that
    // moves this gate must preserve this invariant. The defensive assert
    // exists so an invariant violation throws loudly rather than silently
    // shifting alerting behavior.
    const primaryRegion = (region as CheckRegion);
    let peerResult: PeerConfirmResult | null = null;
    if (observedIsDown && (await isPeerEnabledForCheck(check, primaryRegion))) {
      if (observedStatus !== "offline") {
        throw new Error("peer-confirm gate entered with non-offline status — invariant violated");
      }
      const peerRegion = peerRegionFor(primaryRegion);
      if (peerRegion) {
        const checkTypeForPeer = normalizeCheckType(check.type);
        peerResult = await callPeerConfirm(check, peerRegion, checkTypeForPeer, primaryRegion);
      }
    }
    // peerSuppressed: peer is reachable AND saw the target as online.
    // Any other peer outcome (unreachable, 429, 503, 4xx, returned offline)
    // does NOT suppress — falls back to today's temporal-only behavior.
    const peerSuppressed =
      peerResult !== null && peerResult.reachable === true && peerResult.status === "online";

    // Self-connectivity guard (self-connectivity.ts). When the peer call
    // itself failed (timeout, transport error, open circuit) nobody confirmed
    // this DOWN, and the likeliest shared cause is that this runner lost its
    // own network. Defer the verdict unless the runner can show its network
    // works. Same invariant as the peer gate: this can only suppress a
    // failure, never invent one. Bounded inside the guard, and it returns
    // null (old behaviour: alert alone) on any internal error, and always
    // outside the VPS runner (the guard is armed only there).
    // The grace part is tracked per check: only a real peer verdict for this
    // check, or a successful probe of it, ends its grace.
    if (!observedIsDown) clearUnconfirmedDown(check.id);
    const selfDeferReason = peerResult !== null
      ? await evaluateUnconfirmedDown(check.id, peerResult)
      : null;
    // Known host whose firewall resets both our regions for minutes at a time
    // (host-block.ts). The peer agreeing proves nothing there. The history row
    // is still written, unconfirmed, and says that the host blocked us.
    const blockingHost = hostBlockTracker.evaluate({
      checkId: check.id,
      address: checkResult.targetIp,
      reading: checkResult,
      peer: peerResult,
      now,
    });
    if (blockingHost !== null) {
      checkResult.error = describeHostBlock(blockingHost, checkResult);
    }
    // failureSuppressed: this offline probe must not count. Either the peer
    // saw the target online, or we cannot trust our own observation.
    const failureSuppressed = peerSuppressed || selfDeferReason !== null || blockingHost !== null;

    const failureStartTime =
      observedIsDown && !failureSuppressed
        ? (prevConsecutiveFailures > 0 && check.lastFailureTime ? check.lastFailureTime : now)
        : null;
    const withinConfirmationWindow =
      observedIsDown && !failureSuppressed && failureStartTime
        ? now - failureStartTime <= CONFIG.DOWN_CONFIRMATION_WINDOW_MS
        : false;

    // Immediate re-check logic
    const immediateRecheckEnabled = check.immediateRecheckEnabled !== false;
    const lastCheckedTime = check.lastChecked || 0;
    const timeSinceLastCheck = lastCheckedTime > 0 && lastCheckedTime <= now
      ? now - lastCheckedTime
      : Infinity;
    const isRecentCheck = timeSinceLastCheck < CONFIG.IMMEDIATE_RECHECK_WINDOW_MS;

    // On peer suppression: hold counters flat (treat the probe as "did not
    // happen" — same semantics as DNS-grace probes). The streak isn't
    // advanced (no false alert) and isn't reset (a real ongoing outage
    // isn't forgotten). On non-suppressed paths, behavior is unchanged.
    const nextConsecutiveFailures =
      failureSuppressed ? prevConsecutiveFailures
      : observedIsDown ? prevConsecutiveFailures + 1
      : 0;
    const nextConsecutiveSuccesses =
      failureSuppressed ? prevConsecutiveSuccesses
      : observedIsDown ? 0
      : Math.min(prevConsecutiveSuccesses + 1, 100);

    if (failureSuppressed) {
      // Status stays as previous — no transition, no alert.
      status = check.status ?? "unknown";
    }

    // Down confirmation
    const requiredAttempts = attemptsForDown(
      resumeRun,
      check.downConfirmationAttempts ?? CONFIG.DOWN_CONFIRMATION_ATTEMPTS,
      {
        peerConfirmedDown: peerResult?.reachable === true && peerResult.status === "offline",
        immediateRecheck: immediateRecheckEnabled && check.status !== "offline",
      },
    );
    const shouldConfirmDown =
      observedIsDown && !failureSuppressed &&
      withinConfirmationWindow &&
      nextConsecutiveFailures < requiredAttempts;
    if (shouldConfirmDown) {
      status = "online";
    }

    // previousStatus must reflect the same view of "what came before" that
    // the alert path uses (`oldStatus` below). That path prefers the
    // statusUpdateBuffer (more recent than Firestore) when present.
    // Computing previousStatus from check.status alone caused alert_sent to
    // miss real transitions whenever a buffered status update hadn't yet
    // flushed — the alert fired but the history row was tagged as
    // non-transition. Use one buffer-aware value for both decisions.
    //
    // Important: when both the buffer and the DB carry no useful status, we
    // KEEP the value as "unknown" rather than collapsing it to the current
    // probe's status. That preserves two invariants:
    //   • the first-ever probe of a check always writes a history row
    //     (because "unknown" !== status), and
    //   • the alert gate's `oldStatus !== "unknown"` clause continues to
    //     suppress a meaningless first-probe alert.
    const previousStatusBufferedUpdate = statusUpdateBuffer.get(check.id);
    const previousStatusFromBuffer =
      previousStatusBufferedUpdate?.status && previousStatusBufferedUpdate.status.trim().length > 0
        ? previousStatusBufferedUpdate.status
        : null;
    const previousStatusFromDb = check.status || "unknown";
    const previousStatus = previousStatusFromBuffer ?? previousStatusFromDb;
    // The status every decision below is made against. On the VPS `check` is
    // the schedule's own object, so another writer's status hook can change it
    // while this invocation awaits; compared again right before the write.
    const statusAtDecision = check.status;
    const historySampleIntervalMs = CONFIG.HISTORY_SAMPLE_INTERVAL_MS;
    const historyBucket =
      historySampleIntervalMs > 0 ? Math.floor(now / historySampleIntervalMs) : 0;
    const lastHistoryBucket =
      historySampleIntervalMs > 0 && typeof check.lastHistoryAt === "number"
        ? Math.floor(check.lastHistoryAt / historySampleIntervalMs)
        : 0;
    const shouldSampleHistory =
      historySampleIntervalMs > 0 &&
      status === "online" &&
      checkResult.status === "online" &&
      historyBucket > lastHistoryBucket;
    // Force a history record on any probe that called the peer (regardless
    // of agreement). Without this, a peer-suppressed probe would be lost
    // (no status transition → no row), and the agreement-rate / >99%-of-
    // failure-rows-have-peer-cols operational checks would have no data.
    // BigQuery columns for peer fields land in Phase 2 Step 6 — until then
    // these rows just have NULL peer columns.
    const shouldRecordHistory = previousStatus !== status || shouldSampleHistory || peerResult !== null;
    const isTransitionRow = previousStatus !== status;
    // confirmed = the post-confirmation status agrees with the raw probe.
    // - online probe → status stays online → confirmed=true
    // - offline probe, threshold crossed → status flips offline → confirmed=true
    // - offline probe held by confirmation gate or peer suppression → status
    //   stays online while checkResult.status=offline → confirmed=false. The
    //   row is audit-only; incident calc filters these out.
    const rowConfirmed = status === checkResult.status;
    // ── Deferred-enqueue contract ──
    // We build the row now (so the data snapshot matches the current probe
    // result) but DEFER the enqueue until finalizeHistoryRow() runs at the
    // end of every return path. Two reasons:
    //   (1) transition rows need alert_sent stamped from triggerAlert's
    //       result, which doesn't exist yet at this point in the function;
    //   (2) keeping the build site here means rowConfirmed is captured
    //       BEFORE any later in-function mutation of `status` (e.g. the
    //       DNS-drift override at ~line 1795 flips status to 'offline' for
    //       drift-detection — the row continues to reflect the probe-time
    //       confirmation state, not the post-drift override).
    // Risk: if anything between here and the return throws unexpectedly,
    // the row is silently lost. The body in between is mostly buffer
    // writes (catch internally) + triggerAlert (catch internally), so the
    // throw window is narrow. Worth revisiting if we see "missing audit
    // row" reports for offline transitions.
    const pendingHistoryRow = shouldRecordHistory
      ? createCheckHistoryRecord(check, checkResult, undefined, {
          region: primaryRegion,
          peer: peerResult,
          confirmed: rowConfirmed,
        })
      : null;
    // Captures triggerAlert(...).delivered for the transition that THIS row
    // represents; remains undefined for sample/peer-only audit rows so the
    // UI can render "no alert attempt" distinct from "alert attempt failed".
    let pendingAlertSent: boolean | undefined;
    const finalizeHistoryRow = async (opts?: { force?: boolean }) => {
      if (!pendingHistoryRow) return;
      if (pendingAlertSent !== undefined) {
        pendingHistoryRow.alert_sent = pendingAlertSent;
      }
      await enqueueHistoryRecord(pendingHistoryRow, opts);
    };
    built.finalizeHistory = finalizeHistoryRow;
    // alertDelivered (declared above the try) decides whether an abandoned
    // invocation still publishes.
    const publishAbandonedAlertState = async (
      update: StatusUpdateData & Record<string, unknown>,
    ): Promise<ProcessOneCheckResult> => {
      logger.warn(`Abandoned invocation for check ${check.id} (${check.name || check.url}) had already delivered an alert (${previousStatus}->${status}); publishing that state so the matching alert can follow`);
      // toAlertedStateUpdate also asks for an immediate recheck: a newer
      // probe may already have written the opposite status with a
      // full-interval nextCheckAt, and the alert that pairs with this
      // publish must not wait that long.
      await addStatusUpdate(check.id, toAlertedStateUpdate(update, Date.now()));
      await finalizeHistoryRow({ force: true });
      return { id: check.id, status, responseTime, skipped: true, reason: "aborted-alert-published" };
    };
    // Another writer changed this check's status while we were deciding and
    // we would now write a different one over it, erasing that transition
    // without an alert. Publish nothing: on the VPS the schedule entry is
    // still due, so the check is probed again at once from the new baseline.
    const supersededResult = (): ProcessOneCheckResult | null => {
      if (alertDelivered || !isBaselineSuperseded(statusAtDecision, check.status, status)) return null;
      logger.info(`Status of check ${check.id} changed to ${check.status} while this probe (${status}) was in flight; skipping the stale write`);
      return { id: check.id, status: check.status ?? "unknown", responseTime, skipped: true, reason: "superseded" };
    };
    const historyRecordedAt = shouldRecordHistory ? now : undefined;

    // Peer status fields written on every probe — null when peer was not
    // consulted, populated otherwise. Always-emit/sometimes-null keeps the
    // producer code simple and the consumer queries unambiguous
    // (peerCheckedAt IS NOT NULL ⇒ peer was consulted).
    // Shared between the Firestore status-update path (typed against
    // StatusUpdateData) and the in-memory websiteForAlert constructions
    // (typed against Website). Both shapes accept these field types.
    const peerFieldsForWebsite = {
      peerRegion: peerResult?.region ?? null,
      peerStatus: (peerResult?.status ?? null) as 'online' | 'offline' | null,
      peerResponseTime: peerResult?.responseTime ?? null,
      peerCheckedAt: peerResult?.checkedAt ?? null,
      peerReachable: peerResult?.reachable ?? null,
    };
    const peerStatusFields: Pick<
      StatusUpdateData,
      'peerRegion' | 'peerStatus' | 'peerResponseTime' | 'peerCheckedAt' | 'peerReachable'
    > = peerFieldsForWebsite;

    // ── Permanent-disagreement streak tracking (Phase 2 Step 7b) ──
    // Set on the first peer-suppressed probe; cleared whenever the peer
    // agrees, the peer is unreachable, or the check returns to UP. When
    // the streak reaches >2h we email the owner exactly once per streak.
    // No re-notify while the same streak persists — notifiedAt is cleared
    // when the streak ends, so a future disagreement instance can email again.
    const PEER_DISAGREE_NOTIFY_THRESHOLD_MS = 2 * 60 * 60 * 1000;
    const prevStreakStart = check.peerDisagreementStreakStartedAt ?? null;
    const prevNotifiedAt = check.peerDisagreementNotifiedAt ?? null;

    // streakUpdate stays undefined if the streak field shouldn't change.
    let streakUpdate: { peerDisagreementStreakStartedAt?: number | null; peerDisagreementNotifiedAt?: number | null } | null = null;

    if (peerSuppressed) {
      if (prevStreakStart == null) {
        streakUpdate = { peerDisagreementStreakStartedAt: now };
      }
      // else: already in streak — leave start timestamp alone
    } else {
      // Streak ends if: check returned to UP, peer agreed, or peer unreachable.
      // (We only act on current peer info — if peer was not called this probe,
      // we leave the streak alone.)
      const streakEnds =
        !observedIsDown ||
        (peerResult !== null && peerResult.reachable === false) ||
        (peerResult !== null && peerResult.reachable === true && peerResult.status === 'offline');
      if (streakEnds && prevStreakStart != null) {
        streakUpdate = { peerDisagreementStreakStartedAt: null, peerDisagreementNotifiedAt: null };
      }
    }

    // Decide whether to notify. We use the *effective* streak state — i.e.,
    // what it would be after this probe — which matters when we just set it.
    const effectiveStreakStart = streakUpdate && 'peerDisagreementStreakStartedAt' in streakUpdate
      ? (streakUpdate.peerDisagreementStreakStartedAt ?? prevStreakStart)
      : prevStreakStart;
    const effectiveNotifiedAt = streakUpdate && 'peerDisagreementNotifiedAt' in streakUpdate
      ? (streakUpdate.peerDisagreementNotifiedAt ?? prevNotifiedAt)
      : prevNotifiedAt;
    const shouldNotifyPeerDisagreement =
      peerSuppressed &&
      effectiveStreakStart != null &&
      now - effectiveStreakStart >= PEER_DISAGREE_NOTIFY_THRESHOLD_MS &&
      effectiveNotifiedAt == null;

    if (shouldNotifyPeerDisagreement && peerResult?.region) {
      // Fire-and-forget — never block the probe on email send.
      const startedAt = effectiveStreakStart as number;
      const peerRegionLabel = peerResult.region;
      void sendPeerDisagreementEmail(check, primaryRegion, peerRegionLabel, startedAt)
        .catch((err) => logger.warn(`Failed to send peer-disagreement email for ${check.id}: ${String(err)}`));
      streakUpdate = { ...(streakUpdate ?? {}), peerDisagreementNotifiedAt: now };
    }

    // Immediate re-check scheduling
    const originalStatusWasOffline = checkResult.status === "offline";
    const isAuthUpStatus = checkResult.statusCode === 401 || checkResult.statusCode === 403;
    const hasNonUpStatusCode =
      checkResult.statusCode < 0 ||
      (checkResult.statusCode >= 400 && checkResult.statusCode < 600 && !isAuthUpStatus);
    const isNonUpStatus = originalStatusWasOffline || hasNonUpStatusCode;
    const shouldImmediateConfirm =
      observedIsDown &&
      withinConfirmationWindow &&
      nextConsecutiveFailures < requiredAttempts;
    const isFirstFailure = nextConsecutiveFailures === 1 && prevConsecutiveFailures === 0;

    let nextCheckAt: number;
    if (immediateRecheckEnabled && shouldImmediateConfirm) {
      nextCheckAt = now + CONFIG.IMMEDIATE_RECHECK_DELAY_MS;
    } else if (immediateRecheckEnabled && isNonUpStatus && isFirstFailure && !isRecentCheck) {
      nextCheckAt = now + CONFIG.IMMEDIATE_RECHECK_DELAY_MS;
    } else if (immediateRecheckEnabled && selfDeferReason === "peer_outage_grace") {
      // Our network is fine and only the peer is unreachable, so few checks
      // are affected: look again soon instead of waiting a full interval, so
      // a real outage is not delayed by more than the grace period. Not done
      // for the self-offline reasons, where every check on the box fails and
      // quick rechecks would turn into a fleet-wide hot loop.
      nextCheckAt = now + CONFIG.IMMEDIATE_RECHECK_DELAY_MS;
    } else {
      nextCheckAt = CONFIG.getNextCheckAtMs(check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now);
    }

    const regionMissing = !check.checkRegion;
    const currentRegion: CheckRegion = (check.checkRegion as CheckRegion | undefined) ?? "vps-eu-1";

    // Only 'pro' — the top of the ladder — is trusted outright, because it can
    // never under-state a user's entitlements. Every other value (including the
    // paid tiers 'indie'/'nano') falls through to a lookup.
    //
    // This used to trust any current-lineup paid tier, on the reasoning that
    // downgrades backfill via `backfillCheckUserTier`. But that only covers
    // DOWNgrades and subscription-webhook UPgrades. A paid→paid upgrade granted
    // through Clerk publicMetadata (`lifetimeNano`, `admin` — see init.ts
    // fetchTierFromClerk) fires no subscription webhook at all, so the backfill
    // never ran and checks created during the user's Nano era stayed stamped
    // 'nano' forever. SMS is the only Pro-exclusive feature gated off this
    // field, so those checks silently dropped every SMS alert while email kept
    // working. Falling through heals the drift on the next probe.
    //
    // Cost is negligible: getEffectiveTierForUser is memoised per scheduler run
    // (one entry per user), and getUserTier itself is TTL-cached on the user doc.
    const cached = check.userTier;
    const effectiveTier =
      cached === "pro"
        ? cached
        : await getEffectiveTierForUser(check.userId);
    // Capture drift BEFORE mutating `check`, otherwise the hasChanges comparison
    // below reads the value we just overwrote and can never be true — which is
    // why a stale tier on an otherwise-stable check was never written back.
    const tierDrifted = (cached ?? null) !== (effectiveTier ?? null);
    check.userTier = effectiveTier as Website["userTier"];

    const targetLat = checkResult.targetLatitude ?? check.targetLatitude;
    const targetLon = checkResult.targetLongitude ?? check.targetLongitude;

    const desiredRegion: CheckRegion = check.checkRegionOverride
      ?? (regionMissing ? pickNearestRegion(targetLat, targetLon) : currentRegion);

    const didRefreshTargetMeta = typeof checkResult.targetMetadataLastChecked === 'number';

    const hasGeoChanges = didRefreshTargetMeta && (
      (check.targetLatitude ?? null) !== (checkResult.targetLatitude ?? null) ||
      (check.targetLongitude ?? null) !== (checkResult.targetLongitude ?? null) ||
      (check.targetCountry ?? null) !== (checkResult.targetCountry ?? null) ||
      (check.targetRegion ?? null) !== (checkResult.targetRegion ?? null) ||
      (check.targetCity ?? null) !== (checkResult.targetCity ?? null) ||
      (check.targetHostname ?? null) !== (checkResult.targetHostname ?? null) ||
      (check.targetIp ?? null) !== (checkResult.targetIp ?? null) ||
      (check.targetIpsJson ?? null) !== (checkResult.targetIpsJson ?? null) ||
      (check.targetIpFamily ?? null) !== (checkResult.targetIpFamily ?? null) ||
      (check.targetAsn ?? null) !== (checkResult.targetAsn ?? null) ||
      (check.targetOrg ?? null) !== (checkResult.targetOrg ?? null) ||
      (check.targetIsp ?? null) !== (checkResult.targetIsp ?? null)
    );

    const hasChanges =
      check.status !== status ||
      regionMissing ||
      currentRegion !== desiredRegion ||
      tierDrifted ||
      check.lastStatusCode !== checkResult.statusCode ||
      Math.abs((check.responseTime || 0) - responseTime) > 100 ||
      (check.detailedStatus || null) !== (checkResult.detailedStatus || null) ||
      hasGeoChanges ||
      (check.lastError ?? null) !== (
        status === "offline" ? (checkResult.error ?? null) : null
      );

    if (!hasChanges) {
      // status / responseTime / lastStatusCode are included even on the
      // no-changes path so the status-buffer hook (and the WS broadcast
      // it feeds) carries the real probe values every cycle. Without
      // them, the live chart and the "Now" field on LiveCheck freeze
      // at the last-broadcast value because deltas only contain
      // lastChecked + streaks. Firestore writes are still optimal — the
      // status-buffer's hash dedup buckets responseTime to 50ms, so a
      // stable check whose rt drifts within the bucket still produces
      // the same hash and gets skipped at flush time.
      const noChangeUpdate: StatusUpdateData & Record<string, unknown> = {
        status,
        lastChecked: now,
        updatedAt: now,
        nextCheckAt,
        responseTime: status !== "offline" ? responseTime : undefined,
        lastStatusCode: checkResult.statusCode,
        consecutiveFailures: nextConsecutiveFailures,
        consecutiveSuccesses: nextConsecutiveSuccesses,
        // Phase timings on the steady-state path too — otherwise stable
        // checks (the overwhelming majority of probes) broadcast deltas
        // without dn/cn/tl/ft and the live chart's phase stack stays
        // empty. The hash dedupe at flush time buckets responseTime to
        // 50ms so phase-only changes still get dedup'd cleanly.
        dnsMs: checkResult.timings?.dnsMs,
        connectMs: checkResult.timings?.connectMs,
        tlsMs: checkResult.timings?.tlsMs,
        ttfbMs: checkResult.timings?.ttfbMs,
        ...peerStatusFields,
        ...(streakUpdate ?? {}),
      };
      if (observedIsDown && failureStartTime) {
        noChangeUpdate.lastFailureTime = failureStartTime;
      } else if (nextConsecutiveFailures === 0 && check.lastFailureTime) {
        noChangeUpdate.lastFailureTime = null;
      }
      if (historyRecordedAt) {
        noChangeUpdate.lastHistoryAt = historyRecordedAt;
      }
      built.update = noChangeUpdate;

      const ncDownEmailPending = (check as Website & { pendingDownEmail?: boolean }).pendingDownEmail === true;
      const ncDownSmsPending = (check as Website & { pendingDownSms?: boolean }).pendingDownSms === true;
      const ncDownWebhooksPending = (check as Website & { pendingDownWebhooks?: boolean }).pendingDownWebhooks === true;
      if (status === "offline" && (ncDownEmailPending || ncDownSmsPending || ncDownWebhooksPending)) {
        const settings = await getUserSettings(check.userId);
        const retryWebsite: Website = {
          ...(check as Website),
          status, responseTime, detailedStatus: checkResult.detailedStatus,
          targetIp: checkResult.targetIp ?? check.targetIp,
          lastStatusCode: checkResult.statusCode, lastError: checkResult.error ?? null,
          consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: nextConsecutiveSuccesses,
          dnsMs: checkResult.timings?.dnsMs, connectMs: checkResult.timings?.connectMs,
          tlsMs: checkResult.timings?.tlsMs, ttfbMs: checkResult.timings?.ttfbMs,
          ...peerFieldsForWebsite,
        };
        // Retry only the channel(s) still pending so a channel that already
        // delivered on the transition is not re-sent (would duplicate the alert).
        // Webhooks are included ONLY when the original dispatch never happened
        // (gate suppression) — pendingDownWebhooks tracks exactly that.
        const result = await triggerAlert(retryWebsite, "online", "offline",
          { consecutiveFailures: nextConsecutiveFailures },
          { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
          { skipWebhooks: !ncDownWebhooksPending, skipEmail: !ncDownEmailPending, skipSms: !ncDownSmsPending, isRetry: true, signal }
        );
        if (alertAnnounced(result)) alertDelivered = true;
        applyPendingRetryFlags(noChangeUpdate, result, "offline", now, check as Website & { pendingDownSince?: number });
      } else if (status === "offline" && check.status === "offline") {
        await maybeSendDownReminder({
          check, now, deployModeDisabledAt, getUserSettings,
          website: {
            ...(check as Website),
            status, detailedStatus: checkResult.detailedStatus,
            targetIp: checkResult.targetIp ?? check.targetIp,
            lastStatusCode: checkResult.statusCode, lastError: checkResult.error ?? null,
            ...peerFieldsForWebsite,
          },
          context: { throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
        });
      }
      const ncUpEmailPending = (check as Website & { pendingUpEmail?: boolean }).pendingUpEmail === true;
      const ncUpSmsPending = (check as Website & { pendingUpSms?: boolean }).pendingUpSms === true;
      const ncUpWebhooksPending = (check as Website & { pendingUpWebhooks?: boolean }).pendingUpWebhooks === true;
      if (status === "online" && (ncUpEmailPending || ncUpSmsPending || ncUpWebhooksPending)) {
        const settings = await getUserSettings(check.userId);
        const retryWebsite: Website = {
          ...(check as Website),
          status, responseTime, detailedStatus: checkResult.detailedStatus,
          targetIp: checkResult.targetIp ?? check.targetIp,
          lastStatusCode: checkResult.statusCode, lastError: null,
          consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: nextConsecutiveSuccesses,
          dnsMs: checkResult.timings?.dnsMs, connectMs: checkResult.timings?.connectMs,
          tlsMs: checkResult.timings?.tlsMs, ttfbMs: checkResult.timings?.ttfbMs,
          ...peerFieldsForWebsite,
        };
        const result = await triggerAlert(retryWebsite, "offline", "online",
          { consecutiveSuccesses: nextConsecutiveSuccesses },
          { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
          { skipWebhooks: !ncUpWebhooksPending, skipEmail: !ncUpEmailPending, skipSms: !ncUpSmsPending, isRetry: true, signal }
        );
        if (alertAnnounced(result)) alertDelivered = true;
        applyPendingRetryFlags(noChangeUpdate, result, "online", now, check as Website & { pendingUpSince?: number });
      }
      if (typeof checkResult.targetMetadataLastChecked === "number") {
        noChangeUpdate.targetMetadataLastChecked = checkResult.targetMetadataLastChecked;
      }
      if (typeof checkResult.securityMetadataLastChecked === "number") {
        if (checkResult.sslCertificate) {
          noChangeUpdate.sslCertificate = buildCleanSslData(checkResult.sslCertificate, checkResult.securityMetadataLastChecked);
          // SSL state transitions are independent of up/down status, so they MUST
          // be evaluated on this steady-state path too. A healthy online check
          // (whose status never changes) recomputes its cert HERE — historically
          // this advanced the stored cert across the 30-day / expiry threshold
          // without ever alerting, which is the core of why ssl_warning was
          // silently missed. Decide off the durable sslAlertedState.
          const loadSettings = () => getUserSettings(check.userId);
          const sslResult = await triggerSSLAlert(check, checkResult.sslCertificate, { loadSettings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache });
          if (sslResult.nextAlertedState !== undefined) {
            noChangeUpdate.sslAlertedState = sslResult.nextAlertedState;
          }
        }
      }
      // Caller gave up on this invocation and already rescheduled the check.
      // Publishing now would overwrite that backoff with a stale result.
      // Unless an owed alert was delivered on the way: then the flags that
      // record it must land, or the same alert is sent again.
      if (signal?.aborted) {
        if (abandonedAction(alertDelivered) === "publish_alerted") {
          return await publishAbandonedAlertState(noChangeUpdate);
        }
        return { id: check.id, status, responseTime, skipped: true, reason: "aborted" };
      }
      const ncSuperseded = supersededResult();
      if (ncSuperseded) return ncSuperseded;
      await addStatusUpdate(check.id, noChangeUpdate);
      await finalizeHistoryRow();
      return { id: check.id, status, responseTime, skipped: true, reason: "no-changes" };
    }

    // ── Has changes — build full update ──
    const updateData: StatusUpdateData & Record<string, unknown> = {
      status,
      checkRegion: desiredRegion,
      userTier: effectiveTier as Website["userTier"],
      lastChecked: now,
      updatedAt: now,
      responseTime: status !== "offline" ? responseTime : undefined,
      lastStatusCode: checkResult.statusCode,
      consecutiveFailures: nextConsecutiveFailures,
      consecutiveSuccesses: nextConsecutiveSuccesses,
      detailedStatus: checkResult.detailedStatus,
      nextCheckAt,
      targetCountry: checkResult.targetCountry,
      targetRegion: checkResult.targetRegion,
      targetCity: checkResult.targetCity,
      targetLatitude: checkResult.targetLatitude,
      targetLongitude: checkResult.targetLongitude,
      targetHostname: checkResult.targetHostname,
      targetIp: checkResult.targetIp,
      targetIpsJson: check.type === 'dns' ? undefined : checkResult.targetIpsJson,
      targetIpFamily: checkResult.targetIpFamily,
      targetAsn: checkResult.targetAsn,
      targetOrg: checkResult.targetOrg,
      targetIsp: checkResult.targetIsp,
      lastError: status === "offline" ? (checkResult.error ?? null) : null,
      // Phase timings — only HTTP probes populate these; the buffer drops
      // undefined keys before writing to Firestore, and the VPS hook
      // ignores absent values, so non-HTTP probes pass through cleanly.
      dnsMs: checkResult.timings?.dnsMs,
      connectMs: checkResult.timings?.connectMs,
      tlsMs: checkResult.timings?.tlsMs,
      ttfbMs: checkResult.timings?.ttfbMs,
      ...('redirectLocation' in checkResult ? { redirectLocation: checkResult.redirectLocation ?? null } : {}),
      ...(checkType === "heartbeat" ? {
        lastPingAt: check.lastPingAt ?? null,
        lastPingMetadata: check.lastPingMetadata ?? null,
      } : {}),
      ...peerStatusFields,
      ...(streakUpdate ?? {}),
    };
    built.update = updateData;

    // ── DNS Record Monitoring: baseline comparison & change detection ──
    if (check.type === 'dns' && check.dnsMonitoring) {
      const dnsResultsRaw = checkResult.targetIpsJson;
      if (dnsResultsRaw) {
        try {
          const dnsResults: Record<string, { values: string[]; responseTimeMs: number; timedOut?: boolean }> = JSON.parse(dnsResultsRaw);
          const monitoring = check.dnsMonitoring;

          // Build lastResult — preserve timedOut marker so compareDnsResults can skip it
          const lastResult: Record<string, { values: string[]; queriedAt: number; responseTimeMs: number; timedOut?: boolean }> = {};
          for (const [rt, data] of Object.entries(dnsResults)) {
            lastResult[rt] = {
              values: data.values,
              queriedAt: now,
              responseTimeMs: data.responseTimeMs,
              ...(data.timedOut ? { timedOut: true } : {}),
            };
          }
          updateData['dnsMonitoring.lastResult'] = lastResult;

          // First check — establish baseline, no alerts.
          // Never seed baseline from a timed-out query: unknown ≠ empty, and a
          // baseline built from timeouts produces false positives later.
          if (!monitoring.baseline || Object.keys(monitoring.baseline).length === 0) {
            const baseline: Record<string, { values: string[]; capturedAt: number }> = {};
            for (const [rt, data] of Object.entries(dnsResults)) {
              if (data.timedOut) continue;
              baseline[rt] = { values: data.values, capturedAt: now };
            }
            // Only persist the baseline if we captured at least one record type successfully
            if (Object.keys(baseline).length > 0) {
              updateData['dnsMonitoring.baseline'] = baseline;
            }
          } else if (status === 'online') {
            // Only compare when DNS queries succeeded (status online)
            const changes = compareDnsResults(
              monitoring.baseline,
              lastResult,
              monitoring.recordTypes,
              now,
            );

            if (changes.length > 0) {
              // DNS drift detected. Alert once and record the change for
              // history/visibility, but immediately adopt the new records as the
              // baseline and keep the check ONLINE. A DNS record change is a
              // point-in-time event, not a sustained outage — forcing status
              // 'offline' here pins the check DOWN forever, because every later
              // run re-detects the same drift against the now-stale baseline and
              // re-overrides to offline (the only escape being a manual baseline
              // accept, which the app UI doesn't even expose). Re-baselining on
              // detection makes DNS monitoring "notify on change" and lets the
              // check recover on its own.
              //
              // Re-baseline from the live values, but never overwrite a known
              // record from a query that timed out this run (unknown ≠ empty);
              // carry the prior baseline entry forward for those.
              const newBaseline: Record<string, { values: string[]; capturedAt: number }> = {};
              for (const [rt, data] of Object.entries(dnsResults)) {
                if (data.timedOut) continue;
                newBaseline[rt] = { values: data.values, capturedAt: now };
              }
              for (const [rt, base] of Object.entries(monitoring.baseline)) {
                if (!(rt in newBaseline)) newBaseline[rt] = base;
              }
              updateData['dnsMonitoring.baseline'] = newBaseline;

              // Append changes, cap at DNS_MAX_CHANGES_HISTORY
              const existingChanges = monitoring.changes ?? [];
              const merged = [...existingChanges, ...changes].slice(-CONFIG.DNS_MAX_CHANGES_HISTORY);
              updateData['dnsMonitoring.changes'] = merged;
              updateData['dnsMonitoring.autoAcceptConsecutiveCount'] = 0;

              // Trigger DNS-specific alert with structured change details
              try {
                await triggerDnsRecordAlert(check, changes);
              } catch (alertErr) {
                logger.error('Failed to trigger DNS record alert', {
                  checkId: check.id, error: alertErr instanceof Error ? alertErr.message : String(alertErr),
                });
              }
            }
          }
        } catch (dnsErr) {
          logger.error('Failed to process DNS results', {
            checkId: check.id,
            error: dnsErr instanceof Error ? dnsErr.message : String(dnsErr),
          });
        }
      }
    }

    if (historyRecordedAt) {
      updateData.lastHistoryAt = historyRecordedAt;
    }
    if (isTransitionRow) {
      updateData.lastStatusChange = now;
    }
    if (typeof checkResult.targetMetadataLastChecked === "number") {
      updateData.targetMetadataLastChecked = checkResult.targetMetadataLastChecked;
    }
    if (currentRegion !== desiredRegion) {
      if (Math.random() < 0.05) {
        logger.info("Auto-migrating check region based on target geo", {
          checkId: check.id, url: check.url, from: currentRegion, to: desiredRegion,
          effectiveTier, targetLat, targetLon,
        });
      }
    }
    if (checkResult.sslCertificate) {
      const sslLastChecked =
        typeof checkResult.securityMetadataLastChecked === "number"
          ? checkResult.securityMetadataLastChecked
          : check.sslCertificate?.lastChecked ?? now;
      updateData.sslCertificate = buildCleanSslData(checkResult.sslCertificate, sslLastChecked);
      // Settings load lazily: almost every probe is an SSL noop, and an
      // eager read here cost three Firestore reads per cache refill.
      const loadSettings = () => getUserSettings(check.userId);
      const sslResult = await triggerSSLAlert(check, checkResult.sslCertificate, { loadSettings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache });
      // Persist the durable alert state so the next probe (and the scheduled
      // refresh writer) compare against what we actually notified about.
      if (sslResult.nextAlertedState !== undefined) {
        updateData.sslAlertedState = sslResult.nextAlertedState;
      }
    }
    if (observedIsDown && failureStartTime) {
      updateData.lastFailureTime = failureStartTime;
    }
    if (status === "offline") {
      updateData.downtimeCount = (Number(check.downtimeCount) || 0) + 1;
      updateData.lastDowntime = now;
      // Preserve a lastError already set earlier in this run (e.g. DNS drift
      // reason from the dnsMonitoring block). Only fall back to checkResult.error.
      if (updateData.lastError == null) {
        updateData.lastError = checkResult.error || null;
      }
    } else {
      updateData.lastError = null;
      if (nextConsecutiveFailures === 0 && check.lastFailureTime) {
        updateData.lastFailureTime = null;
      }
    }

    // Alert logic — `previousStatus` (computed above with buffer awareness)
    // is the same value the history-row decision uses, so the alert path
    // and the audit-row path can't disagree about whether THIS probe is a
    // transition.
    const oldStatus = previousStatus;

    // A recovery found by the first run after a long absence of ours is old
    // news: stored, not sent. Every other change after a restart or a deploy
    // pause is alerted below like any other. See server-resume.ts.
    const oldRecovery = isOldRecovery(resumeRun, {
      from: oldStatus, to: status, checkFrequencyMinutes: check.checkFrequency, now,
    });

    if (oldRecovery) {
      updateData.pendingDownEmail = false;
      updateData.pendingDownSince = null;
      updateData.pendingUpEmail = false;
      updateData.pendingUpSince = null;
      updateData.pendingDownSms = false;
      updateData.pendingUpSms = false;
      updateData.pendingDownWebhooks = false;
      updateData.pendingUpWebhooks = false;
      logger.info(`Old recovery: ${oldStatus} to ${status} for check ${check.id} (${check.name || check.url}) after ${Math.round((resumeRun.awayMs ?? 0) / 60_000)} min away, alert not sent`);
      // Lets the UI's muted-bell tooltip explain the row.
      if (isTransitionRow) pendingAlertSent = false;
    } else if (oldStatus !== status && oldStatus !== "unknown") {
      const settings = await getUserSettings(check.userId);
      // Channels whose owed DOWN was swallowed by the system health gate just
      // now, at recovery. For those channels the user never learned about the
      // outage — so the matching UP alert must be cancelled too (a "recovered"
      // notification for a down they never saw is exactly the false-alarm
      // noise the gate exists to suppress). Populated in the recovery branch,
      // consumed after applyPendingRetryFlags below.
      let gateCancelledPair: { email: boolean; sms: boolean; webhooks: boolean } | null = null;
      if (status === "offline") {
        // Going down — abandon any in-flight recovery (UP) retry; it's moot now.
        updateData.pendingUpEmail = false;
        updateData.pendingUpSince = null;
        updateData.pendingUpSms = false;
        updateData.pendingUpWebhooks = false;
      } else if (status === "online") {
        // Recovering. A confirmed DOWN we couldn't deliver (budget/throttle/
        // transient send error/system health gate) leaves pendingDown* set.
        // Don't silently drop it on recovery — make one best-effort delivery
        // of the still-owed DOWN before clearing, so a real outage isn't lost
        // just because the check bounced back quickly. Webhooks join the
        // retry only when pendingDownWebhooks says the original dispatch
        // never happened (gate suppression); otherwise they already fired on
        // the original transition. If it still can't send (e.g. budget
        // exhausted) we clear anyway — the check is online again and a stale
        // pending flag would otherwise leak until the next downtime.
        const owedDownEmail = (check as Website & { pendingDownEmail?: boolean }).pendingDownEmail === true;
        const owedDownSms = (check as Website & { pendingDownSms?: boolean }).pendingDownSms === true;
        const owedDownWebhooks = (check as Website & { pendingDownWebhooks?: boolean }).pendingDownWebhooks === true;
        if (owedDownEmail || owedDownSms || owedDownWebhooks) {
          const downSnapshot: Website = {
            ...(check as Website),
            status: "offline",
            detailedStatus: "DOWN",
            targetIp: checkResult.targetIp ?? check.targetIp,
            lastError: (check as Website).lastError ?? null,
          };
          const owedResult = await triggerAlert(downSnapshot, "online", "offline",
            undefined,
            { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
            { skipWebhooks: !owedDownWebhooks, skipEmail: !owedDownEmail, skipSms: !owedDownSms, isRetry: true, signal }
          );
          if (alertAnnounced(owedResult)) alertDelivered = true;
          if (owedResult.reason === 'system_health_gate') {
            gateCancelledPair = { email: owedDownEmail, sms: owedDownSms, webhooks: owedDownWebhooks };
          }
        }
        updateData.pendingDownEmail = false;
        updateData.pendingDownSince = null;
        updateData.pendingDownSms = false;
        updateData.pendingDownWebhooks = false;
      }
      const websiteForAlert: Website = {
        ...(check as Website),
        status, responseTime, responseTimeLimit: check.responseTimeLimit,
        detailedStatus: checkResult.detailedStatus,
        // Prefer the IP THIS probe resolved. `check.targetIp` is the stored
        // value, refreshed only by the daily background job, so on a DNS
        // change the alert body would otherwise name a long-dead IP.
        targetIp: checkResult.targetIp ?? check.targetIp,
        lastStatusCode: checkResult.statusCode,
        lastError: status === "offline" ? (checkResult.error ?? null) : null,
        consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: nextConsecutiveSuccesses,
        dnsMs: checkResult.timings?.dnsMs, connectMs: checkResult.timings?.connectMs,
        tlsMs: checkResult.timings?.tlsMs, ttfbMs: checkResult.timings?.ttfbMs,
        ...peerFieldsForWebsite,
      };
      // Recovery emails say how long the check was down. Read before this
      // update clears lastFailureTime.
      const recoveryDownSince = status === "online" && oldStatus === "offline"
        ? resolveDownSince(check, now)
        : undefined;
      const result = await triggerAlert(websiteForAlert, oldStatus, status,
        { consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: nextConsecutiveSuccesses },
        { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
        recoveryDownSince !== undefined ? { downSince: recoveryDownSince, signal } : { signal }
      );
      if (alertAnnounced(result)) alertDelivered = true;
      // Start (or stop) the "still down" reminder clock for this check.
      if (status === "offline") noteDownEmail(check.id, now);
      else clearDownReminder(check.id);
      // Stamp alert_sent onto the transition row that's about to be enqueued.
      // Only transition rows carry meaningful alert_sent (heartbeats/peer-
      // audit rows leave it null so the UI can tell them apart).
      if (isTransitionRow) {
        pendingAlertSent = result.delivered;
      }
      applyPendingRetryFlags(updateData, result, status, now, check as Website & { pendingDownSince?: number; pendingUpSince?: number });
      // Pair cancellation: if the gate swallowed this check's DOWN alert on a
      // channel and is still swallowing it at recovery, drop the matching UP
      // retry for that channel — the user never saw the down, so a later
      // "recovered" would be pure noise (the false-alarm storm the gate is
      // for). Channels whose down WAS delivered keep their pending UP and
      // get the recovery once the gate clears.
      if (gateCancelledPair && status === "online") {
        if (gateCancelledPair.email) {
          updateData.pendingUpEmail = false;
          updateData.pendingUpSince = null;
        }
        if (gateCancelledPair.sms) updateData.pendingUpSms = false;
        if (gateCancelledPair.webhooks) updateData.pendingUpWebhooks = false;
      }
    } else {
      // Status didn't change — only retry previously failed alerts.
      const sdDownEmailPending = (check as Website & { pendingDownEmail?: boolean }).pendingDownEmail === true;
      const sdDownSmsPending = (check as Website & { pendingDownSms?: boolean }).pendingDownSms === true;
      const sdDownWebhooksPending = (check as Website & { pendingDownWebhooks?: boolean }).pendingDownWebhooks === true;
      if (status === "offline" && (sdDownEmailPending || sdDownSmsPending || sdDownWebhooksPending)) {
        const settings = await getUserSettings(check.userId);
        const retryWebsite: Website = {
          ...(check as Website),
          status, responseTime, detailedStatus: checkResult.detailedStatus,
          targetIp: checkResult.targetIp ?? check.targetIp,
          lastStatusCode: checkResult.statusCode, lastError: checkResult.error ?? null,
          consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: nextConsecutiveSuccesses,
          dnsMs: checkResult.timings?.dnsMs, connectMs: checkResult.timings?.connectMs,
          tlsMs: checkResult.timings?.tlsMs, ttfbMs: checkResult.timings?.ttfbMs,
          ...peerFieldsForWebsite,
        };
        // Retry only the channel(s) still pending so a channel that already
        // delivered on the transition is not re-sent (would duplicate the alert).
        const result = await triggerAlert(retryWebsite, "online", "offline",
          { consecutiveFailures: nextConsecutiveFailures },
          { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
          { skipWebhooks: !sdDownWebhooksPending, skipEmail: !sdDownEmailPending, skipSms: !sdDownSmsPending, isRetry: true, signal }
        );
        if (alertAnnounced(result)) alertDelivered = true;
        applyPendingRetryFlags(updateData, result, "offline", now, check as Website & { pendingDownSince?: number });
      } else if (status === "offline" && oldStatus === "offline") {
        await maybeSendDownReminder({
          check, now, deployModeDisabledAt, getUserSettings,
          website: {
            ...(check as Website),
            status, detailedStatus: checkResult.detailedStatus,
            targetIp: checkResult.targetIp ?? check.targetIp,
            lastStatusCode: checkResult.statusCode, lastError: checkResult.error ?? null,
            ...peerFieldsForWebsite,
          },
          context: { throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
        });
      }
      const sdUpEmailPending = (check as Website & { pendingUpEmail?: boolean }).pendingUpEmail === true;
      const sdUpSmsPending = (check as Website & { pendingUpSms?: boolean }).pendingUpSms === true;
      const sdUpWebhooksPending = (check as Website & { pendingUpWebhooks?: boolean }).pendingUpWebhooks === true;
      if (status === "online" && (sdUpEmailPending || sdUpSmsPending || sdUpWebhooksPending)) {
        const settings = await getUserSettings(check.userId);
        const retryWebsite: Website = {
          ...(check as Website),
          status, responseTime, detailedStatus: checkResult.detailedStatus,
          targetIp: checkResult.targetIp ?? check.targetIp,
          lastStatusCode: checkResult.statusCode, lastError: null,
          consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: nextConsecutiveSuccesses,
          dnsMs: checkResult.timings?.dnsMs, connectMs: checkResult.timings?.connectMs,
          tlsMs: checkResult.timings?.tlsMs, ttfbMs: checkResult.timings?.ttfbMs,
          ...peerFieldsForWebsite,
        };
        const result = await triggerAlert(retryWebsite, "offline", "online",
          { consecutiveSuccesses: nextConsecutiveSuccesses },
          { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
          { skipWebhooks: !sdUpWebhooksPending, skipEmail: !sdUpEmailPending, skipSms: !sdUpSmsPending, isRetry: true, signal }
        );
        if (alertAnnounced(result)) alertDelivered = true;
        applyPendingRetryFlags(updateData, result, "online", now, check as Website & { pendingUpSince?: number });
      }
    }
    // See the no-changes path above: an abandoned invocation must not publish.
    // The exception is the 2026-12-09 bug: this invocation was abandoned while
    // triggerAlert was parked, the DOWN mail went out when the network came
    // back, and the return below then dropped the offline status. The check
    // stayed "online", so the next healthy probe was no transition and the
    // customer never got the UP. A delivered alert now always publishes the
    // state it announced; an abandoned invocation that told nobody anything
    // still publishes nothing.
    if (signal?.aborted) {
      if (abandonedAction(alertDelivered) === "publish_alerted") {
        return await publishAbandonedAlertState(updateData);
      }
      return { id: check.id, status, responseTime, skipped: true, reason: "aborted" };
    }
    const superseded = supersededResult();
    if (superseded) return superseded;
    await addStatusUpdate(check.id, updateData);
    await finalizeHistoryRow();
    return { id: check.id, status, responseTime };
  } catch (error) {
    // The exception came AFTER this invocation announced an alert (a later
    // settings read, the SSL alert, the status write itself). The customer
    // has been told, so the state behind the alert is published first, with
    // the same helpers as the main path. Treating it as an internal retry
    // would leave the status as it was, and the matching UP (or DOWN) could
    // never follow. Nothing is published here when no alert was announced.
    const announcedAction = announcedExceptionAction({
      alertAnnounced: alertDelivered,
      hasBuiltUpdate: built.update !== null,
      aborted: signal?.aborted === true,
    });
    // Our own failures in a row for this check, this one included. Counted in
    // memory only (check-exception.ts).
    let internalStreak: InternalFailureRecord | null = null;
    if (announcedAction !== "none" && built.update) {
      const announcedError = error instanceof Error ? error.message : "Unknown error";
      const announcedStatus = typeof built.update.status === "string" ? built.update.status : (check.status ?? "unknown");
      const abandoned = announcedAction === "publish_abandoned";
      // It is still a failure of ours: it shows in /health and in the log.
      internalStreak = internalFailures.recordFailure(check.id, Date.now());
      logger.error(`${INTERNAL_CHECK_FAILURE_TAG} check=${check.id} (${check.name || check.url || check.id}) threw after an alert was announced (${check.status ?? "unknown"}->${announcedStatus}); publishing that state${abandoned ? " (invocation abandoned)" : ""}, ${internalStreak.streak} in a row: ${announcedError}`);
      if (internalStreak.crossedThreshold) {
        logger.error(internalStuckLogLine(check, announcedError, internalStreak.streak, internalStreak.firstFailureAt));
      }
      try {
        await addStatusUpdate(check.id, abandoned ? toAlertedStateUpdate(built.update, Date.now()) : built.update);
        await built.finalizeHistory?.(abandoned ? { force: true } : undefined);
        return {
          id: check.id,
          status: announcedStatus,
          error: announcedError,
          skipped: true,
          reason: abandoned ? "aborted-alert-published" : "alert-published-after-error",
        };
      } catch (publishError) {
        // The write itself is what fails. Nothing more can be done from
        // here; the ordinary rules below apply and the next run tries again.
        logger.error(`Could not publish the announced state of check ${check.id} after an exception: ${publishError instanceof Error ? publishError.message : String(publishError)}`);
      }
    }
    // Abandoned invocation: the "error" here is typically the abort itself
    // surfacing through a ctx read, not an observation about the endpoint.
    // Recording it as a failure would let a timed-out invocation push a
    // healthy check toward confirmed-down. The caller already rescheduled
    // the check when it gave up; write nothing.
    if (signal?.aborted) {
      return {
        id: check.id,
        status: check.status ?? "unknown",
        error: error instanceof Error ? error.message : "aborted",
        skipped: true,
        reason: "aborted",
      };
    }
    const errorMessage = error instanceof Error ? error.message : "Unknown error";
    const now = Date.now();
    // An exception from the probe function is not an internal failure. Not
    // counted twice when the publish above already did.
    // (The cast: `stage` is only assigned inside the probing() closure, which
    // the compiler's flow analysis does not follow.)
    if ((stage as CheckStage) !== "probe" && !internalStreak) {
      internalStreak = internalFailures.recordFailure(check.id, now);
    }
    const plan = planCheckException({
      stage,
      now,
      internalStreak: internalStreak?.streak,
      consecutiveFailures: check.consecutiveFailures,
      lastFailureTime: check.lastFailureTime,
      downConfirmationAttempts: check.downConfirmationAttempts,
      immediateRecheckEnabled: check.immediateRecheckEnabled,
      regularNextCheckAt: CONFIG.getNextCheckAtMs(check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now),
      rules: {
        downConfirmationAttempts: CONFIG.DOWN_CONFIRMATION_ATTEMPTS,
        downConfirmationWindowMs: CONFIG.DOWN_CONFIRMATION_WINDOW_MS,
        immediateRecheckDelayMs: CONFIG.IMMEDIATE_RECHECK_DELAY_MS,
      },
    });

    // Our own failure, not the target's (2026-12-09: an alert-settings read
    // timed out and customers got DOWN alerts that quoted the timeout). The
    // check keeps its status and counters, nobody is alerted, and it is
    // probed again after the short recheck delay. The update carries the
    // schedule move only, so on the VPS it is a deferred heartbeat, not an
    // extra Firestore write.
    //
    // Only the first few failures in a row get the short delay. After that
    // the check goes back to its normal interval and one INTERNAL_CHECK_STUCK
    // line is written; the runner's /health shows the counts. A long streak
    // never becomes a DOWN alert.
    if (plan.kind === "internal_retry") {
      logger.error(internalFailureLogLine(check, errorMessage, plan.recheckDelayMs, internalStreak?.streak));
      if (internalStreak?.crossedThreshold) {
        logger.error(internalStuckLogLine(check, errorMessage, internalStreak.streak, internalStreak.firstFailureAt, plan.recheckDelayMs));
      }
      await addStatusUpdate(check.id, plan.update as StatusUpdateData);
      return { id: check.id, status: check.status ?? "unknown", error: errorMessage, skipped: true, reason: "internal-error" };
    }

    // From here on the probe function itself threw. In practice that is a
    // check the probe cannot even start on (no usable url, a url that does
    // not parse): network failures come back as an offline result and take
    // the main path, with the peer gate and the self-connectivity guard.
    if (plan.kind === "confirming_down") {
      await addStatusUpdate(check.id, plan.update as StatusUpdateData);
      return { id: check.id, status: check.status || "online", error: errorMessage, skipped: true, reason: "confirming-down" };
    }
    const { nextConsecutiveFailures, failureStartTime } = plan;
    // Same rule as the main path: compared again right before the write.
    const errStatusAtDecision = check.status;

    // Confirmed down — defer enqueue until after we know whether the alert
    // attempt at the bottom of this branch was delivered, so the row can
    // carry alert_sent. This is unconditionally a confirmed transition
    // (we only get here after the shouldConfirmDown gate above returned).
    // Use the same buffer-aware previous-status view that the alert path
    // uses (`effectiveOldStatus` below), so "is this a transition row?"
    // and "do we fire an alert?" can't disagree.
    const errBufferedUpdate = statusUpdateBuffer.get(check.id);
    const errPreviousStatus = errBufferedUpdate?.status && errBufferedUpdate.status.trim().length > 0
      ? errBufferedUpdate.status
      : (check.status || "unknown");
    const isErrorTransitionRow = errPreviousStatus !== "offline";
    const pendingErrorHistoryRow = isErrorTransitionRow
      ? createCheckHistoryRecord(check, {
          status: "offline", responseTime: 0, statusCode: 0,
          error: errorMessage, timings: { totalMs: 0 },
        }, undefined, { region: region as CheckRegion, confirmed: true })
      : null;
    let pendingErrorAlertSent: boolean | undefined;
    const finalizeErrorHistoryRow = async (opts?: { force?: boolean }) => {
      if (!pendingErrorHistoryRow) return;
      if (pendingErrorAlertSent !== undefined) {
        pendingErrorHistoryRow.alert_sent = pendingErrorAlertSent;
      }
      await enqueueHistoryRecord(pendingErrorHistoryRow, opts);
    };
    // Set once the alert below told the customer something (see alertAnnounced).
    let errAlertAnnounced = false;
    const historyRecordedAt = isErrorTransitionRow ? now : undefined;

    const hasChanges = check.status !== "offline" || check.lastError !== errorMessage;

    if (!hasChanges) {
      await addStatusUpdate(check.id, {
        lastChecked: now,
        updatedAt: now,
        nextCheckAt: CONFIG.getNextCheckAtMs(check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now),
      });
      await finalizeErrorHistoryRow();
      return { id: check.id, status: "offline", error: errorMessage, skipped: true, reason: "no-changes" };
    }

    const updateData: StatusUpdateData & Record<string, unknown> = {
      status: "offline",
      lastChecked: now,
      updatedAt: now,
      lastError: errorMessage,
      downtimeCount: (Number(check.downtimeCount) || 0) + 1,
      lastDowntime: now,
      lastFailureTime: failureStartTime,
      consecutiveFailures: nextConsecutiveFailures,
      consecutiveSuccesses: 0,
      detailedStatus: "DOWN",
      nextCheckAt: CONFIG.getNextCheckAtMs(check.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now),
    };
    if (historyRecordedAt) {
      updateData.lastHistoryAt = historyRecordedAt;
    }
    if (isErrorTransitionRow) {
      updateData.lastStatusChange = now;
    }

    // Reuse the same buffer-aware view computed above for the transition-row
    // decision, so the alert path and the audit-row path stay aligned.
    const oldStatus = errPreviousStatus;

    if (oldStatus !== "offline" && oldStatus !== "unknown") {
      const settings = await getUserSettings(check.userId);
      const errorWebsite: Website = {
        ...(check as Website),
        status: "offline", responseTime: 0, detailedStatus: "DOWN",
        lastStatusCode: 0, lastError: errorMessage,
        consecutiveFailures: nextConsecutiveFailures, consecutiveSuccesses: 0,
      };
      const result = await triggerAlert(errorWebsite, oldStatus, "offline",
        { consecutiveFailures: nextConsecutiveFailures },
        { settings, throttleCache, budgetCache, emailMonthlyBudgetCache, smsThrottleCache, smsBudgetCache, smsMonthlyBudgetCache },
        { signal }
      );
      if (alertAnnounced(result)) errAlertAnnounced = true;
      pendingErrorAlertSent = result.delivered;
      noteDownEmail(check.id, now);
      // This is a down transition — abandon any in-flight recovery retry, then
      // let applyPendingRetryFlags set the per-channel down-retry flags (incl.
      // pendingDownSms) so a deferred SMS isn't dropped (the recovery-SMS bug
      // had the same shape on the UP side).
      updateData.pendingUpEmail = false;
      updateData.pendingUpSince = null;
      updateData.pendingUpSms = false;
      updateData.pendingUpWebhooks = false;
      applyPendingRetryFlags(updateData, result, "offline", now, check as Website & { pendingDownSince?: number });
    }
    // The same three rules as the main path, in the same order.
    // 1. Abandoned (the settings read or the alert above can outlast the
    //    worker): publish nothing, unless the alert was announced. Then the
    //    offline state it announced is published with fresh clocks and an
    //    immediate recheck, and its history row is forced past the runner's
    //    abort filter.
    if (signal?.aborted) {
      if (abandonedAction(errAlertAnnounced) === "publish_alerted") {
        logger.warn(`Abandoned invocation for check ${check.id} (${check.name || check.url}) had already delivered an alert (${oldStatus}->offline, error path); publishing that state so the matching alert can follow`);
        await addStatusUpdate(check.id, toAlertedStateUpdate(updateData, Date.now()));
        await finalizeErrorHistoryRow({ force: true });
        return { id: check.id, status: "offline", error: errorMessage, skipped: true, reason: "aborted-alert-published" };
      }
      return { id: check.id, status: check.status ?? "unknown", error: errorMessage, skipped: true, reason: "aborted" };
    }
    // 2. Another writer changed the status while this one was deciding.
    if (!errAlertAnnounced && isBaselineSuperseded(errStatusAtDecision, check.status, "offline")) {
      logger.info(`Status of check ${check.id} changed to ${check.status} while this probe (offline, error path) was in flight; skipping the stale write`);
      return { id: check.id, status: check.status ?? "unknown", error: errorMessage, skipped: true, reason: "superseded" };
    }
    // 3. The ordinary write.
    await addStatusUpdate(check.id, updateData);
    await finalizeErrorHistoryRow();
    return { id: check.id, status: "offline", error: errorMessage };
  }
}

// UserCheckStats, getUserCheckStats, initializeUserCheckStats, refreshRateLimitWindows
// imported from check-helpers.ts

// ── Check Edit Notifications ──────────────────────────────────────────────
// Writes a lightweight doc to `check_edits` so the VPS in-memory schedule
// can pick up user-initiated changes via onSnapshot on this small collection
// (instead of listening on the full `checks` collection, which causes a
// feedback loop with status buffer writes).
// TTL policy on `expiresAt` auto-cleans docs after 24 hours.
type CheckEditAction = 'added' | 'modified' | 'removed';
export const notifyCheckEdit = (checkId: string, action: CheckEditAction): Promise<FirebaseFirestore.DocumentReference> =>
  firestore.collection('check_edits').add({
    checkId,
    action,
    timestamp: Date.now(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });

/** The DNS state a check starts with. The first probe fills the baseline, without an alert. */
const newDnsMonitoring = (recordTypes: string[]) => ({
  recordTypes,
  baseline: {},
  lastResult: {},
  changes: [],
  autoAccept: false,
  autoAcceptConsecutiveCount: 0,
});

/**
 * Whether this account's checks belong in the default region. A plan without
 * region choice is only held to that when we are sure of the plan: during a
 * Clerk outage the tier is a guess, and moving a check on it would stick.
 * `regions` are the ones at stake; when all are the default there is nothing to
 * be sure about, and no extra read.
 */
const regionLockedFor = async (uid: string, tier: UserTier, regions: unknown[]): Promise<boolean> => {
  if (TIER_LIMITS[tier].regionChoice) return false;
  if (regions.every((region) => !region || region === "vps-eu-1")) return true;
  const sure = await getUserTierDetailed(uid);
  return sure.confirmed && !TIER_LIMITS[sure.tier].regionChoice;
};

// Callable function to add a check or REST endpoint
export const addCheck = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, VPS_MANUAL_CHECK_SECRET],
}, async (request) => {
  try {
    const {
      url,
      name: rawName,
      checkFrequency,
      type = 'website',
      httpMethod,
      expectedStatusCodes,
      requestHeaders = {},
      requestBody = '',
      responseValidation = {},
      redirectValidation,
      responseTimeLimit,
      downConfirmationAttempts,
      cacheControlNoCache,
      ignoreSslErrors,
      checkRegionOverride,
      pingPackets,
      timezone,
      dnsRecordTypes,
      severity,
      runImmediately,
      public: isPublic,
      publicSlug,
    } = request.data || {};

    const uid = await resolveAccountId(request, "write");

    const now = Date.now();

    // OPTIMIZATION: Use cached user stats instead of querying all checks
    // This reduces reads from O(n) to O(1) for count/rate-limit checks
    let stats = await getUserCheckStats(uid);
    if (!stats) {
      // First time or stats missing - initialize from actual checks (one-time cost)
      stats = await initializeUserCheckStats(uid);
    } else {
      // Refresh rate limit windows based on current time
      stats = refreshRateLimitWindows(stats, now);
    }

    // Get user tier early so we can enforce tier-based limits
    // Use live lookup to avoid stale cache after upgrade
    const userTier = await getUserTierLive(uid);

    // Enforce tier-based maximum checks per user (honours the legacy Free cap)
    const maxChecks = await getMaxChecksForUser(uid, userTier);
    const addLimits = singleAddLimits(maxChecks);
    const addRefusedError = (reason: AddRefusal): HttpsError => {
      if (reason === "cap") {
        return new HttpsError("resource-exhausted", `You have reached the maximum of ${maxChecks} checks for your plan. Please delete some checks or upgrade your plan to add more.`);
      }
      const max = { minute: addLimits.perMinute, hour: addLimits.perHour, day: addLimits.perDay }[reason];
      return new HttpsError("resource-exhausted", `Rate limit exceeded: Maximum ${max} checks per ${reason}. Please wait before adding more.`);
    };
    if (stats.checkCount >= maxChecks) {
      // Safety check: re-initialize from actual Firestore data in case stats are stale
      // (e.g., checks were deleted without updating user_check_stats)
      stats = await initializeUserCheckStats(uid);
    }
    // The transaction below decides; this only spares a refused call the work.
    const earlyRefusal = refuseAdd(stats, 1, addLimits);
    if (earlyRefusal) throw addRefusedError(earlyRefusal);

    const resolvedType = normalizeCheckType(type);

    const nameCheck = validateCheckName(rawName);
    if (!nameCheck.ok) {
      throw new HttpsError('invalid-argument', nameCheck.reason);
    }
    const name = nameCheck.name;

    const decision = decideNewCheck(
      { url, checkFrequency, httpMethod, requestBody, responseTimeLimit, downConfirmationAttempts, checkRegionOverride, dnsRecordTypes },
      {
        type: resolvedType,
        tier: userTier,
        callerIsAdmin: resolvedType === 'llm' && await callerIsVerifiedAdmin(request),
        regionLocked: await regionLockedFor(uid, userTier, [checkRegionOverride]),
      },
    );
    if (!decision.ok) throw new HttpsError(decision.code, decision.reason);
    const { checkFrequency: finalCheckFrequency, checkRegion, checkRegionOverride: effectiveRegionOverride } = decision;

    // Generate heartbeat token and synthetic URL.
    // Domain-only checks (type='domain') also use a synthetic URL form
    // (`domain://example.com`) so they get a distinct duplicate-detection
    // key from a DNS check on the same hostname.
    let heartbeatToken: string | undefined;
    let domainExpirySeed: DomainExpiry | undefined;
    let effectiveUrl = url;
    if (resolvedType === 'heartbeat') {
      heartbeatToken = crypto.randomBytes(32).toString('hex');
      effectiveUrl = `heartbeat://${heartbeatToken}`;
    } else if (resolvedType === 'domain') {
      const inputDomain = extractDomain(typeof url === 'string' ? url : '');
      if (!inputDomain) {
        throw new HttpsError(
          'invalid-argument',
          'Could not extract a domain. Enter a bare domain like "example.com".'
        );
      }
      const validation = validateDomainForRdap(inputDomain);
      if (!validation.valid) {
        throw new HttpsError('invalid-argument', validation.error || 'Domain not supported');
      }
      // Refuse if any other check (including a regular HTTP check with DI
      // enabled) already monitors this domain — the DI scheduler would
      // otherwise run RDAP for both rows and double-alert on expiry.
      const existingMonitor = await firestore.collection('checks')
        .where('userId', '==', uid)
        .where('domainExpiry.enabled', '==', true)
        .where('domainExpiry.domain', '==', inputDomain)
        .limit(1)
        .get();
      if (!existingMonitor.empty) {
        const existing = existingMonitor.docs[0].data() as Website;
        throw new HttpsError(
          'already-exists',
          `Domain "${inputDomain}" is already monitored on check "${existing.name}"`
        );
      }
      effectiveUrl = `domain://${inputDomain}`;
      domainExpirySeed = {
        enabled: true,
        domain: inputDomain,
        status: 'unknown',
        lastCheckedAt: 0,
        nextCheckAt: now, // pick up on next DI scheduler tick
        consecutiveErrors: 0,
        alertThresholds: DEFAULT_ALERT_THRESHOLDS,
        alertsSent: [],
      };
    }

    // Map CheckType to Website["type"] for compatibility with default functions
    const websiteType: Website["type"] = resolvedType === "rest_endpoint" ? "rest" : resolvedType;
    const isHttpCheck = resolvedType === "website" || resolvedType === "rest_endpoint" || resolvedType === "llm" || resolvedType === "redirect";
    const resolvedHttpMethod = isHttpCheck ? (httpMethod || getDefaultHttpMethod(resolvedType)) : undefined;
    const resolvedExpectedStatusCodes =
      isHttpCheck
        ? Array.isArray(expectedStatusCodes) && expectedStatusCodes.length > 0
          ? expectedStatusCodes
          : getDefaultExpectedStatusCodes(websiteType)
        : undefined;

    if (severity !== undefined && severity !== null) {
      if (!Number.isInteger(severity) || severity < 1 || severity > 5) {
        throw new HttpsError("invalid-argument", "Severity must be an integer between 1 (P1) and 5 (P5)");
      }
    }

    // OPTIMIZATION: Use URL hash index for O(1) duplicate detection
    // Instead of querying all checks, we check the hash index in user stats
    const canonicalUrl = getCanonicalUrlKey(effectiveUrl);
    const urlHash = hashCanonicalUrl(canonicalUrl);
    
    // Check hash index first (O(1) lookup)
    const duplicateError = (): HttpsError => {
      const typeLabel =
        resolvedType === 'rest_endpoint'
          ? 'API'
          : resolvedType === 'tcp'
            ? 'TCP'
            : resolvedType === 'udp'
              ? 'UDP'
              : resolvedType === 'ping'
                ? 'Ping'
                : resolvedType === 'redirect'
                  ? 'Redirect'
                  : resolvedType === 'domain'
                    ? 'Domain'
                    : 'website';
      return new HttpsError("already-exists", `A ${typeLabel} check already exists for this URL`);
    };
    if (await findDuplicateCheckId(uid, stats, urlHash)) throw duplicateError();

    // Public landing-page exposure is admin-only (surfaces on exit1.dev/status).
    const adminPublicFields: Record<string, unknown> = {};
    if (isPublic !== undefined || publicSlug !== undefined) {
      if (await callerIsVerifiedAdmin(request)) {
        if (isPublic !== undefined) adminPublicFields.public = isPublic === true;
        if (publicSlug !== undefined) {
          const slug = String(publicSlug || '')
            .toLowerCase()
            .replace(/[^a-z0-9.-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .replace(/-{2,}/g, '-');
          adminPublicFields.publicSlug = slug || null;
        }
      } else {
        logger.warn(`Non-admin ${uid} attempted to create a public check — ignored`);
      }
    }

    // Add check with new cost optimization fields. The transaction adds orderIndex.
    const docRef = firestore.collection("checks").doc();
    const newCheck = {
      url: effectiveUrl,
      name: name || effectiveUrl,
      userId: uid,
      userTier,
      checkRegion,
      ...(effectiveRegionOverride ? { checkRegionOverride: effectiveRegionOverride } : {}),
      checkFrequency: finalCheckFrequency,
      consecutiveFailures: 0,
      lastFailureTime: null,
      disabled: false,
      immediateRecheckEnabled: true, // Default to enabled for new checks
      createdAt: now,
      updatedAt: now,
      downtimeCount: 0,
      lastDowntime: null,
      status: "unknown",
      lastChecked: 0, // Will be checked on next scheduled run
      // If we're running the check inline below, push the scheduler's next
      // pickup to the standard interval so it doesn't race our manual run.
      // Domain-only checks aren't probed by the uptime scheduler. The DI
      // scheduler runs them via `domainExpiry.nextCheckAt` instead, so leave
      // `nextCheckAt` null to keep them out of `paginateDueChecks`.
      nextCheckAt: resolvedType === 'domain'
        ? null
        : runImmediately === true
          ? CONFIG.getNextCheckAtMs(finalCheckFrequency, now)
          : now,
      type: resolvedType,
      ...(isHttpCheck
        ? {
          httpMethod: resolvedHttpMethod,
          expectedStatusCodes: resolvedExpectedStatusCodes,
          requestHeaders,
          requestBody,
          responseValidation,
          cacheControlNoCache: cacheControlNoCache === true,
          ignoreSslErrors: ignoreSslErrors === true,
          ...(resolvedType === 'redirect' && redirectValidation && typeof redirectValidation === 'object' && redirectValidation.expectedTarget
            ? { redirectValidation: { expectedTarget: String(redirectValidation.expectedTarget).slice(0, 2000), matchMode: redirectValidation.matchMode === 'exact' ? 'exact' : 'contains' } }
            : {}),
        }
        : {}),
      ...(typeof responseTimeLimit === 'number' ? { responseTimeLimit } : {}),
      ...(typeof downConfirmationAttempts === 'number' ? { downConfirmationAttempts } : {}),
      ...(typeof pingPackets === 'number' && pingPackets >= 1 && pingPackets <= 5 ? { pingPackets } : {}),
      ...(typeof severity === 'number' ? { severity } : {}),
      ...(typeof timezone === 'string' && timezone ? { timezone } : {}),
      ...(resolvedType === 'dns' ? {
        dnsMonitoring: newDnsMonitoring(decision.dnsRecordTypes),
      } : {}),
      ...(resolvedType === 'heartbeat' ? {
        heartbeatToken,
        lastPingAt: null,
        lastPingMetadata: null,
      } : {}),
      ...(domainExpirySeed ? { domainExpiry: domainExpirySeed } : {}),
      ...adminPublicFields,
    };

    // The cap, the rate limits and the counter move in one transaction, so
    // parallel calls can't all pass on the same count.
    const created = await createChecksWithinLimits(
      uid, [{ ref: docRef, urlHash, data: newCheck }], addLimits, now,
    );
    if (created.status === "refused") throw addRefusedError(created.reason);
    if (created.status === "invalid") {
      throw new HttpsError("invalid-argument", `The check could not be saved: ${created.error}`);
    }
    if (created.duplicateIds.has(docRef.id)) throw duplicateError();

    // Optional: run the check inline so the caller gets an immediate live
    // status in the same response. Used by the onboarding "first check" step
    // to avoid stacking two cold-start RTTs. Skips alerting/flap logic because
    // a brand-new check has no prior status to compare against.
    let immediateResult:
      | { status: 'online' | 'offline' | 'degraded'; responseTime: number; detailedStatus?: string }
      | null = null;
    if (runImmediately === true && resolvedType !== 'domain') {
      try {
        const websiteInMemory: Website = {
          id: docRef.id,
          url: effectiveUrl,
          name: name || effectiveUrl,
          userId: uid,
          userTier,
          checkRegion,
          ...(effectiveRegionOverride ? { checkRegionOverride: effectiveRegionOverride } : {}),
          checkFrequency: finalCheckFrequency,
          consecutiveFailures: 0,
          downtimeCount: 0,
          createdAt: now,
          updatedAt: now,
          status: 'unknown',
          lastChecked: 0,
          type: resolvedType,
          ...(isHttpCheck
            ? {
              httpMethod: resolvedHttpMethod,
              expectedStatusCodes: resolvedExpectedStatusCodes,
              requestHeaders,
              requestBody,
              responseValidation,
              cacheControlNoCache: cacheControlNoCache === true,
              ignoreSslErrors: ignoreSslErrors === true,
            }
            : {}),
          ...(typeof responseTimeLimit === 'number' ? { responseTimeLimit } : {}),
          ...(typeof pingPackets === 'number' ? { pingPackets } : {}),
        } as Website;

        const checkResult = await executeCheckViaVps(websiteInMemory, resolvedType);
        const checkNow = Date.now();

        await storeCheckHistory(websiteInMemory, checkResult);

        const statusUpdate: StatusUpdateData & { lastStatusCode?: number; userTier?: Website['userTier'] } = {
          status: checkResult.status,
          checkRegion,
          userTier,
          lastChecked: checkNow,
          lastHistoryAt: checkNow,
          updatedAt: checkNow,
          responseTime: checkResult.status === 'online' ? checkResult.responseTime : null,
          lastStatusCode: checkResult.statusCode,
          consecutiveFailures: checkResult.status === 'online' ? 0 : 1,
          detailedStatus: checkResult.detailedStatus,
          targetCountry: checkResult.targetCountry,
          targetRegion: checkResult.targetRegion,
          targetCity: checkResult.targetCity,
          targetLatitude: checkResult.targetLatitude,
          targetLongitude: checkResult.targetLongitude,
          targetHostname: checkResult.targetHostname,
          targetIp: checkResult.targetIp,
          targetIpsJson: checkResult.targetIpsJson,
          targetIpFamily: checkResult.targetIpFamily,
          targetAsn: checkResult.targetAsn,
          targetOrg: checkResult.targetOrg,
          targetIsp: checkResult.targetIsp,
          nextCheckAt: CONFIG.getNextCheckAtMs(finalCheckFrequency, checkNow),
        };

        if (checkResult.status === 'offline') {
          statusUpdate.downtimeCount = 1;
          statusUpdate.lastDowntime = checkNow;
          statusUpdate.lastFailureTime = checkNow;
          statusUpdate.lastError = checkResult.error || null;
        }

        await addStatusUpdate(docRef.id, statusUpdate);
        await flushStatusUpdates();
        await flushBigQueryInserts();

        immediateResult = {
          status: checkResult.status,
          responseTime: checkResult.responseTime,
          detailedStatus: checkResult.detailedStatus,
        };
      } catch (err) {
        // Check was created successfully — the scheduler will pick it up on
        // its normal cadence. Don't fail the whole call just because the
        // inline run didn't return; the caller still gets a valid check id.
        logger.warn('Inline initial check failed; check was still created', {
          checkId: docRef.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    await notifyCheckEdit(docRef.id, 'added');
    logger.info(`Check added successfully: ${url} by user ${uid} (${created.stats.checkCount}/${maxChecks} total checks)`);

    return immediateResult
      ? { id: docRef.id, ...immediateResult }
      : { id: docRef.id };
  } catch (error) {
    logger.error('Error in addCheck function:', error);
    if (error instanceof HttpsError) {
      throw error;
    }
    throw new HttpsError("internal", error instanceof Error ? error.message : "Unknown error");
  }
});

// Callable function to bulk add checks (used by bulk import). The per-minute and
// per-hour limits do not apply here: customers moving in add hundreds in an hour.
export const bulkAddChecks = onCall({
  cors: true,
  maxInstances: 5,
  timeoutSeconds: 120,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  try {
    const uid = await resolveAccountId(request, "write");

    const { checks: items } = request.data || {};
    if (!Array.isArray(items) || items.length === 0) {
      throw new HttpsError("invalid-argument", "checks must be a non-empty array");
    }

    const MAX_BULK_IMPORT = 200;
    if (items.length > MAX_BULK_IMPORT) {
      throw new HttpsError("invalid-argument", `Maximum ${MAX_BULK_IMPORT} checks per bulk import`);
    }

    // The import dialog sends 10 checks per call, one call after another, so
    // this leaves room for a file of 3,000 rows and still stops a loop.
    await enforceCallableRateLimit({
      action: "bulkAddChecks",
      key: uid,
      limit: 300,
      windowMs: 10 * 60 * 1000,
      message: "Too many import requests. Please wait 10 minutes and try again.",
    });

    const now = Date.now();

    // Get user stats once for the entire batch
    let stats = await getUserCheckStats(uid);
    if (!stats) {
      stats = await initializeUserCheckStats(uid);
    } else {
      stats = refreshRateLimitWindows(stats, now);
    }

    // Get user tier once for all checks
    const userTier = await getUserTierLive(uid);

    // Check total capacity (current + new must not exceed tier limit)
    const maxChecks = await getMaxChecksForUser(uid, userTier);
    const regionLocked = await regionLockedFor(uid, userTier, items.map((item) => item?.checkRegionOverride));
    const addLimits = bulkAddLimits(maxChecks);
    const addRefusedError = (reason: AddRefusal, count: number, checkCount: number): HttpsError => new HttpsError(
      "resource-exhausted",
      reason === "cap"
        ? `Adding ${count} checks would exceed the maximum of ${maxChecks} for your plan. You currently have ${checkCount} checks (${Math.max(0, maxChecks - checkCount)} remaining).`
        : `Rate limit exceeded: Adding ${count} checks would exceed the daily limit of ${CONFIG.RATE_LIMIT_CHECKS_PER_DAY}. Please try again tomorrow.`
    );
    if (stats.checkCount + items.length > maxChecks) {
      // Safety check: re-initialize from actual Firestore data in case stats are stale
      stats = await initializeUserCheckStats(uid);
    }
    // The transaction below decides, on the rows that pass. This only spares a
    // call the work when not even one check fits.
    const earlyRefusal = refuseAdd(stats, 1, addLimits);
    if (earlyRefusal) throw addRefusedError(earlyRefusal, items.length, stats.checkCount);

    // One lookup for the whole call, and only when a row needs it.
    const callerIsAdmin =
      items.some((item) => normalizeCheckType(item?.type) === 'llm') && await callerIsVerifiedAdmin(request);

    type ItemResult = { url: string; name?: string; success: boolean; id?: string; error?: string };
    const results: ItemResult[] = [];
    // Rows that passed validation, with the result each one gets if it is created.
    const pending: Array<NewCheck & { result: ItemResult }> = [];
    const seenHashes = new Set<string>();

    for (const item of items) {
      try {
        const {
          url,
          name: rawName,
          checkFrequency,
          type = 'website',
          httpMethod,
          expectedStatusCodes,
          requestHeaders = {},
          requestBody = '',
          responseValidation = {},
          redirectValidation,
          responseTimeLimit,
          downConfirmationAttempts,
          cacheControlNoCache,
          ignoreSslErrors,
          checkRegionOverride,
          dnsRecordTypes,
        } = item;

        const resolvedType = normalizeCheckType(type);

        const nameCheck = validateCheckName(rawName);
        if (!nameCheck.ok) {
          results.push({ url, success: false, error: nameCheck.reason });
          continue;
        }
        const name = nameCheck.name;

        const bulkRefusal = refuseBulkType(resolvedType);
        if (bulkRefusal) {
          results.push({ url, name, success: false, error: bulkRefusal });
          continue;
        }

        const decision = decideNewCheck(
          { url, checkFrequency, httpMethod, requestBody, responseTimeLimit, downConfirmationAttempts, checkRegionOverride, dnsRecordTypes },
          { type: resolvedType, tier: userTier, callerIsAdmin, regionLocked },
        );
        if (!decision.ok) {
          results.push({ url, name, success: false, error: decision.reason });
          continue;
        }

        // Duplicate detection via hash index
        const canonicalUrl = getCanonicalUrlKey(url);
        const urlHash = hashCanonicalUrl(canonicalUrl);

        if (seenHashes.has(urlHash) || await findDuplicateCheckId(uid, stats, urlHash)) {
          results.push({ url, name, success: false, error: "A check already exists for this URL" });
          continue;
        }

        // Map type for compatibility
        const websiteType: Website["type"] = resolvedType === "rest_endpoint" ? "rest" : resolvedType;
        const isHttpCheck = resolvedType === "website" || resolvedType === "rest_endpoint" || resolvedType === "llm" || resolvedType === "redirect";
        const resolvedHttpMethod = isHttpCheck ? (httpMethod || getDefaultHttpMethod(resolvedType)) : undefined;
        const resolvedExpectedStatusCodes =
          isHttpCheck
            ? Array.isArray(expectedStatusCodes) && expectedStatusCodes.length > 0
              ? expectedStatusCodes
              : getDefaultExpectedStatusCodes(websiteType)
            : undefined;

        // Sanitize redirectValidation (redirect check type only)
        let validatedRedirectValidation: { expectedTarget: string; matchMode: 'contains' | 'exact' } | undefined;
        if (resolvedType === 'redirect' && redirectValidation && typeof redirectValidation === 'object') {
          const rv = redirectValidation as Record<string, unknown>;
          if (rv.expectedTarget && typeof rv.expectedTarget === 'string') {
            validatedRedirectValidation = {
              expectedTarget: String(rv.expectedTarget).slice(0, 2000),
              matchMode: rv.matchMode === 'exact' ? 'exact' : 'contains',
            };
          }
        }

        const ref = firestore.collection("checks").doc();
        const data = {
          url,
          name: name || url,
          userId: uid,
          userTier,
          checkRegion: decision.checkRegion,
          ...(decision.checkRegionOverride ? { checkRegionOverride: decision.checkRegionOverride } : {}),
          checkFrequency: decision.checkFrequency,
          consecutiveFailures: 0,
          lastFailureTime: null,
          disabled: false,
          immediateRecheckEnabled: true,
          createdAt: now,
          updatedAt: now,
          downtimeCount: 0,
          lastDowntime: null,
          status: "unknown",
          lastChecked: 0,
          nextCheckAt: now,
          type: resolvedType,
          ...(isHttpCheck
            ? {
              httpMethod: resolvedHttpMethod,
              expectedStatusCodes: resolvedExpectedStatusCodes,
              requestHeaders,
              requestBody,
              responseValidation,
              cacheControlNoCache: cacheControlNoCache === true,
              ignoreSslErrors: ignoreSslErrors === true,
              ...(validatedRedirectValidation ? { redirectValidation: validatedRedirectValidation } : {}),
            }
            : {}),
          ...(typeof responseTimeLimit === 'number' ? { responseTimeLimit } : {}),
          ...(typeof downConfirmationAttempts === 'number' ? { downConfirmationAttempts } : {}),
          ...(resolvedType === 'dns' ? { dnsMonitoring: newDnsMonitoring(decision.dnsRecordTypes) } : {}),
        };

        seenHashes.add(urlHash);
        const result: ItemResult = { url, name, success: true, id: ref.id };
        pending.push({ ref, urlHash, data, result });
        results.push(result);
      } catch (itemError) {
        results.push({
          url: item?.url || 'unknown',
          name: item?.name,
          success: false,
          error: itemError instanceof Error ? itemError.message : 'Unknown error',
        });
      }
    }

    // Checks and counters commit together, so a row that fails is never counted
    // and parallel imports can't pass the cap or the daily limit.
    const outcome = await createChecksBulk(uid, pending, addLimits, now);
    if (outcome.status === "refused") throw addRefusedError(outcome.reason, pending.length, outcome.stats.checkCount);

    for (const { ref, result } of pending) {
      const failure = outcome.failed.get(ref.id);
      if (!failure) continue;
      result.success = false;
      delete result.id;
      result.error =
        failure === "duplicate" ? "A check already exists for this URL"
          : typeof failure === "string" ? addRefusedError(failure, 1, maxChecks).message
            : failure.error;
    }

    const added = pending.filter(({ result }) => result.success);
    const addedCount = added.length;
    // The checks exist whatever happens here; the runner's resync finds them.
    const notified = await Promise.allSettled(added.map(({ ref }) => notifyCheckEdit(ref.id, 'added')));
    const missed = notified.filter((n) => n.status === "rejected").length;
    if (missed > 0) logger.warn(`Bulk import: ${missed} check edit notices failed for user ${uid}`);

    logger.info(`Bulk import: ${addedCount}/${items.length} checks added for user ${uid}`);

    return { results };
  } catch (error) {
    logger.error('Error in bulkAddChecks:', error);
    if (error instanceof HttpsError) throw error;
    throw new HttpsError("internal", error instanceof Error ? error.message : "Unknown error");
  }
});

// Callable function to get all checks for a user
export const getChecks = onCall({
  cors: true, // Enable CORS for this function
  maxInstances: 10, // Limit concurrent instances
}, async (request) => {
  const uid = await resolveAccountId(request, "read");

  try {
    const checksSnapshot = await firestore
      .collection("checks")
      .where("userId", "==", uid)
      .orderBy("orderIndex", "asc")
      .get();

    const checks = checksSnapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data()
    })) as Website[];

    // Sort checks: those with orderIndex first, then by createdAt
    const sortedChecks = checks.sort((a, b) => {
      if (a.orderIndex !== undefined && b.orderIndex !== undefined) {
        return a.orderIndex - b.orderIndex;
      }
      if (a.orderIndex !== undefined) return -1;
      if (b.orderIndex !== undefined) return 1;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });

    return {
      success: true,
      data: sortedChecks,
      count: sortedChecks.length
    };
  } catch (error) {
    logger.error(`Failed to get checks for user ${uid}:`, error);
    throw new HttpsError("internal", `Failed to get checks: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
});



// Callable function to update a check or REST endpoint
export const updateCheck = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const {
    id,
    url,
    name: rawName,
    checkFrequency,
    type,
    httpMethod,
    expectedStatusCodes,
    requestHeaders,
    requestBody,
    responseValidation,
    redirectValidation,
    immediateRecheckEnabled,
    downConfirmationAttempts,
    peerConfirmDisabled,
    responseTimeLimit,
    cacheControlNoCache,
    ignoreSslErrors,
    checkRegionOverride,
    pingPackets,
    dnsRecordTypes,
    timezone,
    severity,
    public: isPublic,
    publicSlug
  } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  if (!id) {
    throw new HttpsError("invalid-argument", "Check ID required");
  }

  // Get user tier for region enforcement
  const userTierForUpdate = await getUserTierLive(uid);

  // Validate checkRegionOverride if provided. What is stored is decided
  // further down, once we know whether this update touches the probe at all.
  const VALID_REGIONS: CheckRegion[] = ["vps-eu-1", "vps-us-1"];
  if (checkRegionOverride !== undefined && checkRegionOverride !== null) {
    if (!VALID_REGIONS.includes(checkRegionOverride)) {
      throw new HttpsError("invalid-argument", `Invalid region. Must be one of: ${VALID_REGIONS.join(", ")}`);
    }
  }

  if (responseTimeLimit !== undefined && responseTimeLimit !== null) {
    if (typeof responseTimeLimit !== 'number' || !Number.isFinite(responseTimeLimit) || responseTimeLimit <= 0) {
      throw new HttpsError("invalid-argument", "Response time limit must be a positive number in milliseconds");
    }
    if (responseTimeLimit > CONFIG.RESPONSE_TIME_LIMIT_MAX_MS) {
      throw new HttpsError(
        "invalid-argument",
        `Response time limit cannot exceed ${CONFIG.RESPONSE_TIME_LIMIT_MAX_MS}ms`
      );
    }
  }

  if (downConfirmationAttempts !== undefined && downConfirmationAttempts !== null) {
    if (typeof downConfirmationAttempts !== 'number' || !Number.isFinite(downConfirmationAttempts)) {
      throw new HttpsError("invalid-argument", "Down confirmation attempts must be a number");
    }
    if (downConfirmationAttempts < 1 || downConfirmationAttempts > 99) {
      throw new HttpsError(
        "invalid-argument",
        "Down confirmation attempts must be between 1 and 99"
      );
    }
  }

  if (severity !== undefined && severity !== null) {
    if (!Number.isInteger(severity) || severity < 1 || severity > 5) {
      throw new HttpsError("invalid-argument", "Severity must be an integer between 1 (P1) and 5 (P5)");
    }
  }

  // Check if check exists and belongs to user
  const checkDoc = await firestore.collection("checks").doc(id).get();
  if (!checkDoc.exists) {
    throw new HttpsError("not-found", "Check not found");
  }
  const checkData = checkDoc.data();
  if (checkData?.userId !== uid) {
    throw new HttpsError("permission-denied", "Insufficient permissions");
  }

    const existingType = normalizeCheckType(checkData.type);
    const targetType = normalizeCheckType(type ?? checkData.type);

    // The name is validated only when it changes. Clients resend the stored
    // name with every save, and a name that predates the rules (too long, a
    // stray control character) must not block an unrelated edit.
    const storedName = typeof checkData.name === 'string' ? checkData.name : '';
    const nameUnchanged =
      rawName === undefined || rawName === null ||
      (typeof rawName === 'string' && (rawName === storedName || rawName.trim() === storedName.trim()));
    let name = checkData.name;
    if (!nameUnchanged) {
      const nameCheck = validateCheckName(rawName);
      if (!nameCheck.ok) {
        throw new HttpsError('invalid-argument', nameCheck.reason);
      }
      // An empty name keeps the stored one.
      name = nameCheck.name ?? checkData.name;
    }

    // Plan rules for the type and interval, held only against what changes.
    const planRefusal = refuseCheckUpdate(
      { type: existingType, checkFrequency: checkData.checkFrequency },
      { type: targetType, checkFrequency },
      userTierForUpdate,
    );
    if (planRefusal) throw new HttpsError(planRefusal.code, planRefusal.reason);

    // LLM checks are in admin-only preview — gate setting/keeping the type.
    if (targetType === 'llm' && !(await callerIsVerifiedAdmin(request))) {
      throw new HttpsError('permission-denied', 'LLM checks are currently in admin-only preview.');
    }

    // Domain-only checks have a synthetic URL and only meaningful settings are
    // name and alert thresholds. Type changes into or out of `domain` would
    // leave the row in an inconsistent state, so reject them.
    if (existingType === 'domain' && targetType !== 'domain') {
      throw new HttpsError(
        "failed-precondition",
        "Domain-only checks can't be converted to another type. Delete and re-create instead."
      );
    }
    if (existingType !== 'domain' && targetType === 'domain') {
      throw new HttpsError(
        "failed-precondition",
        "A check can't be converted into a domain-only check. Create a new domain entry instead."
      );
    }

    // A heartbeat needs the ping token that only create hands out.
    const heartbeatUrl = targetType === 'heartbeat' ? heartbeatUrlOf(checkData) : null;
    if (targetType === 'heartbeat' && existingType !== 'heartbeat' && !heartbeatUrl) {
      throw new HttpsError(
        "failed-precondition",
        "A check can't be converted into a heartbeat check. Create a new heartbeat check instead."
      );
    }

    // Domain-only checks have a synthetic URL keyed off the registered domain;
    // the user can't change the domain via update (delete + recreate instead).
    // Force-preserve the existing URL so we don't desync the dedup hash from
    // `domainExpiry.domain`.
    // Partial input is accepted: a call that names no url keeps the stored one.
    // A heartbeat's url is its ping token: the form has no url to send for it.
    const effectiveUrlForUpdate =
      targetType === 'heartbeat' ? heartbeatUrl ?? checkData.url
        : existingType === 'domain' || url === undefined || url === null ? checkData.url : url;
    const urlProvidedAndDiffers = effectiveUrlForUpdate !== checkData.url;
    const typeChanged = targetType !== existingType;

    // The stored url was validated when it was saved. It is validated again
    // only when it, or the type that decides its rules, actually changes.
    if (urlProvidedAndDiffers || typeChanged) {
      const urlValidation = CONFIG.validateUrl(effectiveUrlForUpdate, targetType);
      if (!urlValidation.valid) {
        throw new HttpsError("invalid-argument", `URL validation failed: ${urlValidation.reason}`);
      }
    }

    if (targetType === 'rest_endpoint' || targetType === 'llm') {
      const effectiveMethod = httpMethod ?? checkData.httpMethod ?? getDefaultHttpMethod(targetType);
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(effectiveMethod)) {
        throw new HttpsError("invalid-argument", "Invalid HTTP method. Must be one of: GET, POST, PUT, PATCH, DELETE, HEAD");
      }

      if (requestBody && ['POST', 'PUT', 'PATCH'].includes(effectiveMethod)) {
        try {
          JSON.parse(requestBody);
        } catch {
          throw new HttpsError("invalid-argument", "Request body must be valid JSON");
        }
      }

      if (expectedStatusCodes && (!Array.isArray(expectedStatusCodes) || expectedStatusCodes.length === 0)) {
        throw new HttpsError("invalid-argument", "Expected status codes must be a non-empty array");
      }
    }

    // Duplicate detection through the URL hash index, and only when the url
    // changes. An update that leaves the url alone cannot create a duplicate,
    // so it skips the index reads, and a legacy duplicate no longer fails an
    // unrelated edit (the bulk editor calls this once per check).
    let newUrlHash = '';
    let oldUrlHash: string | null = null;
    let urlChanged = false;
    if (urlProvidedAndDiffers) {
      const canonicalUrl = getCanonicalUrlKey(effectiveUrlForUpdate);
      newUrlHash = hashCanonicalUrl(canonicalUrl);

      // Get old URL hash to update index if URL changed
      const oldCanonicalUrl = getCanonicalUrlKeySafe(checkData.url);
      oldUrlHash = oldCanonicalUrl ? hashCanonicalUrl(oldCanonicalUrl) : null;
      urlChanged = oldUrlHash !== newUrlHash;
    }

    if (urlChanged) {
      // Check hash index for duplicate (exclude current check by checking if hash points to this check)
      let stats = await getUserCheckStats(uid);
      if (!stats) {
        stats = await initializeUserCheckStats(uid);
      }

      const existingCheckId = await findDuplicateCheckId(uid, stats, newUrlHash);
      if (existingCheckId && existingCheckId !== id) {
        const typeLabel =
          targetType === 'rest_endpoint'
            ? 'API'
            : targetType === 'tcp'
              ? 'TCP'
              : targetType === 'udp'
                ? 'UDP'
                : targetType === 'ping'
                  ? 'Ping'
                  : targetType === 'redirect'
                    ? 'Redirect'
                    : 'website';
        throw new HttpsError("already-exists", `A ${typeLabel} check already exists for this URL`);
      }
    }

  // Does this update change what the probe does or when it runs? Only then is
  // the check re-probed at once and its region re-evaluated. A change of name,
  // severity, timezone or alert-side settings leaves the schedule alone, so
  // editing many checks at once does not fire a probe for each.
  const differs = (key: string, value: unknown): boolean =>
    value !== undefined && JSON.stringify(value ?? null) !== JSON.stringify(checkData[key] ?? null);
  const probeChanged =
    urlProvidedAndDiffers ||
    typeChanged ||
    differs('checkFrequency', checkFrequency) ||
    differs('httpMethod', httpMethod) ||
    differs('expectedStatusCodes', expectedStatusCodes) ||
    differs('requestHeaders', requestHeaders) ||
    differs('requestBody', requestBody) ||
    differs('responseValidation', responseValidation) ||
    differs('redirectValidation', redirectValidation) ||
    differs('responseTimeLimit', responseTimeLimit) ||
    differs('cacheControlNoCache', cacheControlNoCache) ||
    differs('ignoreSslErrors', ignoreSslErrors) ||
    differs('pingPackets', pingPackets) ||
    differs('checkRegionOverride', checkRegionOverride);

  // Region choice is gated to tiers with regionChoice = true (Pro/Agency).
  // Other tiers are locked to vps-eu-1 whatever they pass, enforced whenever
  // the update names a region or changes the probe. An update that does
  // neither leaves both region fields as they are, and so does one made while
  // we can't be sure of the plan.
  const effectiveRegionOverride: typeof checkRegionOverride =
    TIER_LIMITS[userTierForUpdate].regionChoice
      ? checkRegionOverride
      : (checkRegionOverride !== undefined || probeChanged)
        && await regionLockedFor(uid, userTierForUpdate, [checkRegionOverride, checkData.checkRegionOverride, checkData.checkRegion])
        ? "vps-eu-1"
        : undefined;

  // Prepare update data.
  // Domain-only checks: keep the synthetic URL untouched and don't reschedule
  // the uptime probe (they aren't probed at all, see processOneCheck guard).
  const updateData: Record<string, unknown> = existingType === 'domain' || !probeChanged
    ? {
        name,
        updatedAt: Date.now(),
      }
    : {
        url: effectiveUrlForUpdate,
        name,
        updatedAt: Date.now(),
        lastChecked: 0, // Force re-check on next scheduled run
        nextCheckAt: Date.now(), // Check immediately on next scheduler run
      };

  // Add checkFrequency if provided
  if (checkFrequency !== undefined) updateData.checkFrequency = checkFrequency;

  // Add immediate re-check setting if provided
  if (immediateRecheckEnabled !== undefined) updateData.immediateRecheckEnabled = immediateRecheckEnabled;

  // Add down confirmation attempts if provided
  if (downConfirmationAttempts !== undefined) updateData.downConfirmationAttempts = downConfirmationAttempts;

  // Phase 2: per-check peer-confirmation escape hatch.
  if (peerConfirmDisabled !== undefined) updateData.peerConfirmDisabled = peerConfirmDisabled === true;

  if (responseTimeLimit !== undefined) updateData.responseTimeLimit = responseTimeLimit;

  // Becoming DNS starts the same DNS state a new check gets. Leaving DNS drops
  // it, so a later switch back can't be compared with the old records.
  if (typeChanged && targetType === 'dns') {
    const recordTypes = readDnsRecordTypes(dnsRecordTypes);
    if (!recordTypes) throw new HttpsError("invalid-argument", NO_KNOWN_DNS_RECORD_TYPE);
    updateData.dnsMonitoring = newDnsMonitoring(recordTypes);
  } else if (typeChanged && existingType === 'dns') {
    const { FieldValue } = await import("firebase-admin/firestore");
    updateData.dnsMonitoring = FieldValue.delete();
  }

  // Add REST endpoint fields if provided
  if (type !== undefined) updateData.type = type;
  if (httpMethod !== undefined) updateData.httpMethod = httpMethod;
  if (expectedStatusCodes !== undefined) updateData.expectedStatusCodes = expectedStatusCodes;
  if (requestHeaders !== undefined) updateData.requestHeaders = requestHeaders;
  if (requestBody !== undefined) updateData.requestBody = requestBody;
  if (responseValidation !== undefined) updateData.responseValidation = responseValidation;
  if (redirectValidation !== undefined) {
    if (redirectValidation && typeof redirectValidation === 'object' && redirectValidation.expectedTarget) {
      updateData.redirectValidation = {
        expectedTarget: String(redirectValidation.expectedTarget).slice(0, 2000),
        matchMode: redirectValidation.matchMode === 'exact' ? 'exact' : 'contains',
      };
    } else {
      updateData.redirectValidation = null;
    }
  }
  if (cacheControlNoCache !== undefined) updateData.cacheControlNoCache = cacheControlNoCache;
  if (ignoreSslErrors !== undefined) updateData.ignoreSslErrors = ignoreSslErrors === true;
  if (typeof pingPackets === 'number' && pingPackets >= 1 && pingPackets <= 5) updateData.pingPackets = pingPackets;
  if (timezone !== undefined) updateData.timezone = timezone || null;
  if (severity !== undefined) updateData.severity = severity; // P1–P5 importance; null clears back to default

  // Public landing-page exposure is admin-only — these checks surface on the
  // marketing site (exit1.dev/status). Silently ignore the fields for
  // non-admins so normal updates from other users still succeed.
  if (isPublic !== undefined || publicSlug !== undefined) {
    const callerIsAdmin = await callerIsVerifiedAdmin(request);
    if (callerIsAdmin) {
      if (isPublic !== undefined) updateData.public = isPublic === true;
      if (publicSlug !== undefined) {
        const slug = String(publicSlug || '')
          .toLowerCase()
          .replace(/[^a-z0-9.-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .replace(/-{2,}/g, '-');
        updateData.publicSlug = slug || null;
      }
    } else {
      logger.warn(`Non-admin ${uid} attempted to set public flag on check ${id} — ignored`);
    }
  }

  // Handle region override: null clears the override (back to auto), a valid region pins it
  // Free-tier users are always forced to vps-eu-1 via effectiveRegionOverride
  if (effectiveRegionOverride !== undefined) {
    updateData.checkRegionOverride = effectiveRegionOverride; // null or a valid region string
    // When user sets a manual region, also update checkRegion immediately so the correct scheduler picks it up
    if (effectiveRegionOverride !== null) {
      updateData.checkRegion = effectiveRegionOverride;
    }
  }

  // Update check directly so caller gets immediate error feedback
  try {
    await withFirestoreRetry(() => firestore.collection("checks").doc(id).update(updateData));
    await notifyCheckEdit(id, 'modified');

    // Update URL hash index if URL changed
    if (urlChanged) {
      const { FieldValue } = await import("firebase-admin/firestore");
      const urlHashes: Record<string, unknown> = { [newUrlHash]: id };
      if (oldUrlHash) {
        urlHashes[oldUrlHash] = FieldValue.delete();
      }
      await firestore.collection("user_check_stats").doc(uid).set({ urlHashes }, { merge: true });
    }
    
    return { success: true };
  } catch (error) {
    logger.error(`Failed to update check ${id} for user ${uid}:`, error);
    if (error instanceof HttpsError) {
      throw error;
    }
    throw new HttpsError("internal", error instanceof Error ? error.message : "Unknown error");
  }
});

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
  const websiteDoc = await firestore.collection("checks").doc(id).get();
  if (!websiteDoc.exists) {
    throw new HttpsError("not-found", "Website not found");
  }
  const websiteData = websiteDoc.data();
  if (websiteData?.userId !== uid) {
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
  const snaps = await firestore.getAll(...ids.map((id) => firestore.collection("checks").doc(id)));
  const owned = snaps.filter((snap) => snap.data()?.userId === uid).map((snap) => snap.id);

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
  const checkDoc = await firestore.collection("checks").doc(id).get();
  if (!checkDoc.exists) {
    throw new HttpsError("not-found", "Check not found");
  }
  const checkData = checkDoc.data();
  if (checkData?.userId !== uid) {
    throw new HttpsError("permission-denied", "Insufficient permissions");
  }

  const now = Date.now();
  const disabledReason = reason || "Manually disabled by user";

  if (disabled) {
    await withFirestoreRetry(() => firestore.collection("checks").doc(id).update({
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
    const website: Website = { ...(checkData as Website), id };
    await handleCheckDisabled(website, disabledReason, now);
    await flushBigQueryInserts(); // Ensure history is persisted immediately
  }

  return {
    success: true,
    disabled,
    message: disabled ? "Check disabled" : "Check enabled"
  };
});

const VALID_MAINTENANCE_DURATIONS = [300000, 900000, 1800000, 3600000]; // 5m, 15m, 30m, 1h

export const toggleMaintenanceMode = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const { checkId, enabled, duration, reason } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  if (!checkId) {
    throw new HttpsError("invalid-argument", "Check ID required");
  }
  if (typeof enabled !== "boolean") {
    throw new HttpsError("invalid-argument", "enabled must be a boolean");
  }

  // Validate duration when enabling
  if (enabled) {
    if (!duration || !VALID_MAINTENANCE_DURATIONS.includes(duration)) {
      throw new HttpsError("invalid-argument", "Duration must be one of: 300000, 900000, 1800000, 3600000");
    }
  }

  // Check if check exists and belongs to user
  const checkDoc = await firestore.collection("checks").doc(checkId).get();
  if (!checkDoc.exists) {
    throw new HttpsError("not-found", "Check not found");
  }
  const checkData = checkDoc.data();
  if (checkData?.userId !== uid) {
    throw new HttpsError("permission-denied", "Insufficient permissions");
  }

  // Tier gating: Nano and up. Read the tier live rather than from the copy
  // cached on the check document: that copy goes stale (missing on old checks,
  // not refreshed by every upgrade path) and defaulted to "free", which is the
  // same drift that silently disabled SMS for Pro users in 2026-08.
  const userTier = await getUserTierLive(uid);
  if (!isNanoTier(userTier)) {
    throw new HttpsError("permission-denied", "Maintenance mode requires a Nano or Pro subscription");
  }

  // Cannot enable maintenance on a disabled check
  if (enabled && checkData.disabled) {
    throw new HttpsError("failed-precondition", "Cannot enable maintenance on a disabled check. Enable the check first.");
  }

  const now = Date.now();
  const website: Website = { ...(checkData as Website), id: checkId };

  if (enabled) {
    const updateData: Record<string, unknown> = {
      maintenanceMode: true,
      maintenanceStartedAt: now,
      maintenanceExpiresAt: now + duration,
      maintenanceDuration: duration,
      maintenanceReason: reason || null,
      updatedAt: now,
    };
    await withFirestoreRetry(() => firestore.collection("checks").doc(checkId).update(updateData));
    await notifyCheckEdit(checkId, 'modified');
    await createMaintenanceLog({ ...website, maintenanceReason: reason || null }, "maintenance_start");
  } else {
    // Exiting maintenance early
    const maintDuration = now - (website.maintenanceStartedAt || now);
    const updateData: Record<string, unknown> = {
      maintenanceMode: false,
      maintenanceStartedAt: null,
      maintenanceExpiresAt: null,
      maintenanceDuration: null,
      maintenanceReason: null,
      updatedAt: now,
      nextCheckAt: now, // Trigger immediate verification check
    };
    await withFirestoreRetry(() => firestore.collection("checks").doc(checkId).update(updateData));
    await notifyCheckEdit(checkId, 'modified');
    await createMaintenanceLog(website, "maintenance_end", maintDuration);
  }

  return {
    success: true,
    maintenanceMode: enabled,
    message: enabled ? "Maintenance mode enabled" : "Maintenance mode disabled",
  };
});

const VALID_SCHEDULED_DURATIONS = [300000, 900000, 1800000, 3600000, 7200000, 14400000]; // 5m-4h
const VALID_RECURRING_DURATION_MINUTES = [5, 15, 30, 60, 120, 240];

// Helper: validate auth, ownership, and return check data
const validateCheckOwnership = async (uid: string | undefined, checkId: string) => {
  if (!uid) throw new HttpsError("unauthenticated", "Authentication required");
  if (!checkId) throw new HttpsError("invalid-argument", "Check ID required");
  const checkDoc = await firestore.collection("checks").doc(checkId).get();
  if (!checkDoc.exists) throw new HttpsError("not-found", "Check not found");
  const checkData = checkDoc.data();
  if (checkData?.userId !== uid) throw new HttpsError("permission-denied", "Insufficient permissions");
  return { checkData, checkDoc };
};

export const scheduleMaintenanceWindow = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const { checkId, startTime, duration, reason } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  const { checkData } = await validateCheckOwnership(uid, checkId);

  // Live tier, not the stale copy on checkData.userTier. Ownership is already
  // validated above, so the check's userId is the caller.
  const userTier = await getUserTierLive(checkData.userId);
  if (!isNanoTier(userTier)) throw new HttpsError("permission-denied", "Maintenance scheduling requires a Nano or Pro subscription");

  const now = Date.now();
  if (!startTime || typeof startTime !== "number" || startTime < now - 60000) {
    throw new HttpsError("invalid-argument", "Start time must be in the future");
  }
  if (!duration || !VALID_SCHEDULED_DURATIONS.includes(duration)) {
    throw new HttpsError("invalid-argument", "Invalid duration");
  }
  if (checkData.maintenanceMode) {
    throw new HttpsError("failed-precondition", "Check is currently in maintenance");
  }
  if (checkData.maintenanceScheduledStart) {
    throw new HttpsError("failed-precondition", "A scheduled window already exists. Cancel it first.");
  }
  if (checkData.disabled) {
    throw new HttpsError("failed-precondition", "Cannot schedule maintenance on a disabled check");
  }

  await withFirestoreRetry(() => firestore.collection("checks").doc(checkId).update({
    maintenanceScheduledStart: startTime,
    maintenanceScheduledDuration: duration,
    maintenanceScheduledReason: reason || null,
    updatedAt: now,
  }));
  await notifyCheckEdit(checkId, 'modified');

  const website: Website = { ...(checkData as Website), id: checkId, maintenanceReason: reason || null };
  try { await createMaintenanceLog(website, "maintenance_scheduled"); } catch { /* best-effort */ }

  return { success: true, message: "Maintenance window scheduled" };
});

export const cancelScheduledMaintenance = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const { checkId } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  const { checkData } = await validateCheckOwnership(uid, checkId);

  if (!checkData.maintenanceScheduledStart) {
    throw new HttpsError("failed-precondition", "No scheduled maintenance to cancel");
  }

  await withFirestoreRetry(() => firestore.collection("checks").doc(checkId).update({
    maintenanceScheduledStart: null,
    maintenanceScheduledDuration: null,
    maintenanceScheduledReason: null,
    updatedAt: Date.now(),
  }));
  await notifyCheckEdit(checkId, 'modified');

  const website: Website = { ...(checkData as Website), id: checkId };
  try { await createMaintenanceLog(website, "maintenance_schedule_cancelled"); } catch { /* best-effort */ }

  return { success: true, message: "Scheduled maintenance cancelled" };
});

export const setRecurringMaintenance = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const { checkId, daysOfWeek, startTimeMinutes, durationMinutes, timezone, reason } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  const { checkData } = await validateCheckOwnership(uid, checkId);

  // Live tier, not the stale copy on checkData.userTier (see above).
  const userTier = await getUserTierLive(checkData.userId);
  if (!isNanoTier(userTier)) throw new HttpsError("permission-denied", "Recurring maintenance requires a Nano or Pro subscription");

  if (!Array.isArray(daysOfWeek) || daysOfWeek.length === 0 || daysOfWeek.some((d: unknown) => typeof d !== "number" || (d as number) < 0 || (d as number) > 6)) {
    throw new HttpsError("invalid-argument", "daysOfWeek must be a non-empty array of numbers 0-6");
  }
  if (typeof startTimeMinutes !== "number" || startTimeMinutes < 0 || startTimeMinutes > 1439) {
    throw new HttpsError("invalid-argument", "startTimeMinutes must be 0-1439");
  }
  if (!VALID_RECURRING_DURATION_MINUTES.includes(durationMinutes)) {
    throw new HttpsError("invalid-argument", "Invalid duration");
  }
  try { Intl.DateTimeFormat(undefined, { timeZone: timezone }); } catch {
    throw new HttpsError("invalid-argument", "Invalid timezone");
  }
  if (checkData.disabled) {
    throw new HttpsError("failed-precondition", "Cannot set recurring maintenance on a disabled check");
  }

  const now = Date.now();
  await withFirestoreRetry(() => firestore.collection("checks").doc(checkId).update({
    maintenanceRecurring: {
      daysOfWeek: [...new Set(daysOfWeek as number[])].sort(),
      startTimeMinutes,
      durationMinutes,
      timezone,
      reason: reason || null,
      createdAt: now,
    },
    maintenanceRecurringActiveUntil: null,
    updatedAt: now,
  }));
  await notifyCheckEdit(checkId, 'modified');

  return { success: true, message: "Recurring maintenance configured" };
});

export const deleteRecurringMaintenance = onCall({
  cors: true,
  maxInstances: 10,
}, async (request) => {
  const { checkId } = request.data || {};
  const uid = await resolveAccountId(request, "write");
  await validateCheckOwnership(uid, checkId);

  await withFirestoreRetry(() => firestore.collection("checks").doc(checkId).update({
    maintenanceRecurring: null,
    maintenanceRecurringActiveUntil: null,
    updatedAt: Date.now(),
  }));
  await notifyCheckEdit(checkId, 'modified');

  return { success: true, message: "Recurring maintenance deleted" };
});

// ── VPS proxy for manual checks ──
// Routes check execution through the VPS so the request comes from a static IP
// that users can allowlist. Falls back to local execution if the VPS is
// unreachable or not configured.
async function executeCheckViaVps(website: Website, checkType: CheckType) {
  const vpsUrl = CONFIG.VPS_MANUAL_CHECK_URL;
  let vpsSecret: string | undefined;
  try { vpsSecret = VPS_MANUAL_CHECK_SECRET.value(); } catch { vpsSecret = process.env.VPS_MANUAL_CHECK_SECRET; }

  if (!vpsUrl || !vpsSecret) {
    logger.warn('VPS manual check not configured, executing locally', { hasUrl: !!vpsUrl, hasSecret: !!vpsSecret });
  }

  if (vpsUrl && vpsSecret) {
    try {
      const resp = await fetch(`${vpsUrl}/api/manual-check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${vpsSecret}`,
        },
        body: JSON.stringify({ website, checkType }),
        signal: AbortSignal.timeout(CONFIG.VPS_MANUAL_CHECK_TIMEOUT_MS),
      });
      if (!resp.ok) {
        const errBody = await resp.text();
        throw new Error(`VPS returned ${resp.status}: ${errBody}`);
      }
      return await resp.json();
    } catch (err) {
      logger.warn('VPS manual check proxy failed, falling back to local execution', { error: String(err) });
    }
  }

  // Fallback: execute locally (no static IP)
  return checkType === "tcp"
    ? checkTcpEndpoint(website)
    : checkType === "udp"
      ? checkUdpEndpoint(website)
      : checkType === "ping"
        ? checkPingEndpoint(website)
        : checkType === "websocket"
          ? checkWebSocketEndpoint(website)
          : checkRestEndpoint(website);
}

// Optional: Manual trigger for immediate checking (for testing)
const MANUAL_CHECK_LIMITS = {
  perCheckPerMinute: 4,
  perAccountPerMinute: 20,
};
const manualCheckPerCheckLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, maxKeys: 20_000 });

/**
 * True when the person making this call is a verified admin. Admin gates must
 * test the caller: `resolveAccountId` returns the account owner, so testing
 * that would hand an admin's powers to every member of the admin's team.
 */
async function callerIsVerifiedAdmin(request: { auth?: { uid?: string } | null }): Promise<boolean> {
  const callerUid = request.auth?.uid;
  if (!callerUid) return false;
  return syncAdminStatus(callerUid);
}

export const manualCheck = onCall({
  secrets: [
    RESEND_API_KEY,
    RESEND_FROM,
    DAY3_API_KEY,
    DAY3_FROM,
    CLERK_SECRET_KEY_PROD,
    CLERK_SECRET_KEY_DEV,
    TWILIO_ACCOUNT_SID,
    TWILIO_AUTH_TOKEN,
    TWILIO_FROM_NUMBER,
    TWILIO_MESSAGING_SERVICE_SID,
    VPS_MANUAL_CHECK_SECRET,
  ],
}, async (request) => {
  const { checkId } = request.data || {};
  const uid = await resolveAccountId(request, "write");

  // Every call probes the target from the VPS address, writes a history row
  // and can fire alerts, so it is limited. The account limit lives in
  // Firestore (holds across instances); the per-check one is a cheap
  // in-memory guard against hammering one target.
  if (typeof checkId === "string" && checkId) {
    const perCheck = manualCheckPerCheckLimiter.consume(`${uid}:${checkId}`, MANUAL_CHECK_LIMITS.perCheckPerMinute);
    if (!perCheck.allowed) {
      throw new HttpsError(
        "resource-exhausted",
        `This check was just run. Try again in ${perCheck.retryAfterSeconds ?? perCheck.resetAfterSeconds} seconds.`,
      );
    }
  }
  await enforceCallableRateLimit({
    action: "manualCheck",
    key: uid,
    limit: MANUAL_CHECK_LIMITS.perAccountPerMinute,
    windowMs: 60_000,
    message: "Too many manual checks. Please wait a minute and try again.",
    // A Firestore hiccup should not take "Check now" away.
    failOpen: true,
  });

  // ── Deploy Mode guard: allow manual check to run but suppress alerts ──
  let deployModeActive = false;
  try {
    const dmDoc = await firestore.doc("system_settings/deploy_mode").get();
    if (dmDoc.exists) {
      const dm = dmDoc.data();
      deployModeActive = !!(dm?.enabled && dm?.expiresAt > Date.now());
    }
  } catch { /* fail-open */ }

  if (checkId) {
    // Check specific check
    const checkDoc = await firestore.collection("checks").doc(checkId).get();
    if (!checkDoc.exists) {
      throw new HttpsError("not-found", "Check not found");
    }
    const checkData = checkDoc.data() as Website;
    if (checkData?.userId !== uid) {
      throw new HttpsError("permission-denied", "Insufficient permissions");
    }
    if (normalizeCheckType(checkData.type) === 'domain') {
      throw new HttpsError(
        "failed-precondition",
        "Domain-only checks aren't probed for uptime. Use Refresh on the Domain Intelligence page to re-fetch RDAP data."
      );
    }
    const website: Website = { ...checkData, id: checkDoc.id };

    // Load fresh settings from Firestore (bypass module-level cache so
    // recently-disabled webhooks are not included)
    const [emailDoc, smsDoc, webhooksSnapshot] = await Promise.all([
      firestore.collection('emailSettings').doc(uid).get(),
      firestore.collection('smsSettings').doc(uid).get(),
      firestore.collection('webhooks').where("userId", "==", uid).where("enabled", "==", true).get(),
    ]);
    const alertContext: AlertContext = {
      settings: {
        email: emailDoc.exists ? (emailDoc.data() as EmailSettings) : null,
        sms: smsDoc.exists ? (smsDoc.data() as SmsSettings) : null,
        webhooks: webhooksSnapshot.docs.map(d => d.data() as WebhookSettings),
      },
      throttleCache: new Set<string>(),
      budgetCache: new Map<string, number>(),
      emailMonthlyBudgetCache: new Map<string, number>(),
      smsThrottleCache: new Set<string>(),
      smsBudgetCache: new Map<string, number>(),
      smsMonthlyBudgetCache: new Map<string, number>()
    };

    // Track whether status changed to notify VPS in-memory schedule
    let statusChangedInManualCheck = false;

    // Perform immediate check — proxy through VPS for static IP, fallback to local
    try {
      const checkType = normalizeCheckType(website.type);
      // Manual check-now is the user's escape hatch for stale/stuck SSL state:
      // strip the cached cert so the executor's freshness gate sees it as due
      // and re-reads the certificate this run (both the VPS proxy and the
      // local fallback receive this object). The stored cert is only
      // overwritten when the fresh observation succeeds, so a failed re-read
      // can't wipe known-good data.
      const checkResult = await executeCheckViaVps({ ...website, sslCertificate: undefined }, checkType);
      // The target's network dropped our probe (probe-blockers.ts). That is
      // no observation: keep the stored status, write nothing, alert nobody.
      if ((checkResult as { probeBlocked?: boolean }).probeBlocked === true) {
        logger.warn(`Manual check: probe blocked for ${checkId}: ${checkResult.error}`);
        return { status: website.status ?? 'unknown', lastChecked: Date.now() };
      }
      // Same for a host known to reset our probes (host-block.ts): one reading
      // without the peer region must not flip the check. The schedule decides.
      if (isPossibleHostBlock(checkResult.targetIp, checkResult)) {
        logger.warn(`Manual check: host may be blocking us for ${checkId}: ${checkResult.error}`);
        return { status: website.status ?? 'unknown', lastChecked: Date.now() };
      }
      const status = checkResult.status;
      const responseTime = checkResult.responseTime;
      const prevConsecutiveFailures = Number(website.consecutiveFailures || 0);
      const nextConsecutiveFailures = status === 'online' ? 0 : prevConsecutiveFailures + 1;

      // Store check history using optimized approach
      await storeCheckHistory(website, checkResult);

      const now = Date.now();
      // Use live tier to avoid stale cached tier on the check doc (e.g., after upgrades).
      // A default served because the lookup failed never replaces the stored one.
      const { tier, failedOpen } = await getUserTierDetailed(uid);
      const effectiveTier = failedOpen ? website.userTier ?? tier : tier;
      website.userTier = effectiveTier as Website["userTier"];
      const targetLat = checkResult.targetLatitude ?? website.targetLatitude;
      const targetLon = checkResult.targetLongitude ?? website.targetLongitude;

        const updateData: StatusUpdateData & { lastStatusCode?: number; userTier?: Website["userTier"] } = {
          status,
          checkRegion: website.checkRegionOverride
            ?? (website.checkRegion as CheckRegion | undefined)
            ?? pickNearestRegion(targetLat, targetLon),
          userTier: effectiveTier as Website["userTier"],
          lastChecked: now,
          lastHistoryAt: now,
          updatedAt: now,
        responseTime: status === 'online' ? responseTime : null,
        lastStatusCode: checkResult.statusCode,
        consecutiveFailures: nextConsecutiveFailures,
        detailedStatus: checkResult.detailedStatus,
        // Phase timings — see processOneCheck's main path for rationale.
        dnsMs: checkResult.timings?.dnsMs,
        connectMs: checkResult.timings?.connectMs,
        tlsMs: checkResult.timings?.tlsMs,
        ttfbMs: checkResult.timings?.ttfbMs,
        targetCountry: checkResult.targetCountry,
        targetRegion: checkResult.targetRegion,
        targetCity: checkResult.targetCity,
        targetLatitude: checkResult.targetLatitude,
        targetLongitude: checkResult.targetLongitude,
        targetHostname: checkResult.targetHostname,
        targetIp: checkResult.targetIp,
        targetIpsJson: checkResult.targetIpsJson,
        targetIpFamily: checkResult.targetIpFamily,
        targetAsn: checkResult.targetAsn,
        targetOrg: checkResult.targetOrg,
        targetIsp: checkResult.targetIsp,
        nextCheckAt: CONFIG.getNextCheckAtMs(website.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now)
      };

      if (typeof checkResult.targetMetadataLastChecked === "number") {
        updateData.targetMetadataLastChecked = checkResult.targetMetadataLastChecked;
      }

      // Add SSL certificate information if available
      if (checkResult.sslCertificate) {
        const sslLastChecked =
          typeof checkResult.securityMetadataLastChecked === "number"
            ? checkResult.securityMetadataLastChecked
            : website.sslCertificate?.lastChecked ?? now;
        updateData.sslCertificate = buildCleanSslData(checkResult.sslCertificate, sslLastChecked);

        // Trigger SSL alerts if needed (state-change detection vs the durable
        // sslAlertedState). Persist the resulting state alongside the cert update.
        if (checkResult.sslCertificate && !deployModeActive) {
          const sslResult = await triggerSSLAlert(website, checkResult.sslCertificate, alertContext);
          if (sslResult.nextAlertedState !== undefined) {
            updateData.sslAlertedState = sslResult.nextAlertedState;
          }
        }
      }


      if (status === 'offline') {
        updateData.downtimeCount = (Number(website.downtimeCount) || 0) + 1;
        updateData.lastDowntime = now;
        updateData.lastFailureTime =
          prevConsecutiveFailures > 0 && website.lastFailureTime
            ? website.lastFailureTime
            : now;
        updateData.lastError = checkResult.error || null;
      } else {
        updateData.lastError = null;
        if (nextConsecutiveFailures === 0 && website.lastFailureTime) {
          updateData.lastFailureTime = null;
        }
      }

      // CRITICAL: Check buffer first to get the most recent status before determining oldStatus
      // This prevents duplicate alerts when status updates are buffered
      // Must check BEFORE adding update to buffer
      const bufferedUpdate = statusUpdateBuffer.get(checkId);
      const effectiveOldStatus = bufferedUpdate?.status && bufferedUpdate.status.trim().length > 0
        ? bufferedUpdate.status
        : (website.status || 'unknown');

      const oldStatus = effectiveOldStatus;

      await addStatusUpdate(checkId, updateData);

      if (oldStatus !== status && oldStatus !== 'unknown' && !deployModeActive) {
        statusChangedInManualCheck = true;
        // Current consecutive counts for the alert (flap suppression is handled per-check, not here)
        const counters = {
          consecutiveFailures: nextConsecutiveFailures,
          consecutiveSuccesses: status === 'online' ? 1 : 0,
        };
        // Enrich website with current check result data for the alert email
        const websiteForAlert: Website = {
          ...website,
          status,
          responseTime: status === 'online' ? responseTime : 0,
          detailedStatus: checkResult.detailedStatus,
          lastStatusCode: checkResult.statusCode,
          targetIp: checkResult.targetIp ?? website.targetIp,
          lastError: status === 'offline' ? (checkResult.error ?? null) : null,
          consecutiveFailures: nextConsecutiveFailures,
          consecutiveSuccesses: status === 'online' ? 1 : 0,
          dnsMs: checkResult.timings?.dnsMs,
          connectMs: checkResult.timings?.connectMs,
          tlsMs: checkResult.timings?.tlsMs,
          ttfbMs: checkResult.timings?.ttfbMs,
        };
        const result = await triggerAlert(websiteForAlert, oldStatus, status, counters, alertContext);
        // Manual checks used to discard the AlertResult, so a deferred alert
        // (gate suppression, throttle, transient send error) was lost for
        // good — the scheduled probe then sees no transition and never
        // re-fires. Persist the per-channel retry flags exactly like the
        // scheduled path; the next scheduled probe drives the retry. Re-sent
        // via a second addStatusUpdate because the buffer replaces (not
        // merges) entries — updateData still carries the full status update.
        applyPendingRetryFlags(
          updateData as StatusUpdateData & Record<string, unknown>, result, status, Date.now(),
          website as Website & { pendingDownSince?: number | null; pendingUpSince?: number | null }
        );
        await addStatusUpdate(checkId, updateData);
      }
      return { status, lastChecked: Date.now() };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      const now = Date.now();
      const prevConsecutiveFailures = Number(website.consecutiveFailures || 0);
      const nextConsecutiveFailures = prevConsecutiveFailures + 1;
      const failureStartTime =
        prevConsecutiveFailures > 0 && website.lastFailureTime
          ? website.lastFailureTime
          : now;

      // ── Down confirmation for exceptions (DNS EREFUSED, network errors, etc.) ──
      // Mirror the scheduler's confirmation logic so transient errors don't
      // immediately declare offline.
      const requiredAttempts = (website as Website & { downConfirmationAttempts?: number }).downConfirmationAttempts ?? CONFIG.DOWN_CONFIRMATION_ATTEMPTS;
      const withinConfirmationWindow =
        failureStartTime ? now - failureStartTime <= CONFIG.DOWN_CONFIRMATION_WINDOW_MS : true;
      const shouldConfirmDown = withinConfirmationWindow && nextConsecutiveFailures < requiredAttempts;
      const immediateRecheckEnabled = (website as Website & { immediateRecheckEnabled?: boolean }).immediateRecheckEnabled !== false;

      if (shouldConfirmDown) {
        const nextCheckAt = immediateRecheckEnabled
          ? now + CONFIG.IMMEDIATE_RECHECK_DELAY_MS
          : CONFIG.getNextCheckAtMs(website.checkFrequency || CONFIG.CHECK_INTERVAL_MINUTES, now);
        await addStatusUpdate(checkId, {
          lastChecked: now,
          updatedAt: now,
          nextCheckAt,
          consecutiveFailures: nextConsecutiveFailures,
          consecutiveSuccesses: 0,
          lastFailureTime: failureStartTime,
        } as StatusUpdateData);
        return { status: website.status || 'online', error: errorMessage };
      }

      // ── Confirmed down: enough consecutive failures ──

      // Store check history for error case using optimized approach
      await storeCheckHistory(website, {
        status: 'offline',
        responseTime: 0,
        statusCode: 0,
        error: errorMessage,
        // Include timing data for consistency - only totalMs is meaningful for errors
        timings: { totalMs: 0 },
      });

        const updateData: StatusUpdateData = {
          status: 'offline',
          lastChecked: now,
          lastHistoryAt: now,
          updatedAt: now,
          lastError: errorMessage,
        downtimeCount: (Number(website.downtimeCount) || 0) + 1,
        lastDowntime: now,
        lastFailureTime: failureStartTime,
        consecutiveFailures: nextConsecutiveFailures,
        detailedStatus: 'DOWN'
      };

      // CRITICAL: Check buffer first to get the most recent status before determining oldStatus
      // Must check BEFORE adding update to buffer
      const bufferedUpdate = statusUpdateBuffer.get(checkId);
      const effectiveOldStatus = bufferedUpdate?.status && bufferedUpdate.status.trim().length > 0
        ? bufferedUpdate.status
        : (website.status || 'unknown');

      const oldStatus = effectiveOldStatus;
      const newStatus = 'offline';

      await addStatusUpdate(checkId, updateData);

      if (oldStatus !== newStatus && oldStatus !== 'unknown' && !deployModeActive) {
        statusChangedInManualCheck = true;
        // Current consecutive counts for the alert (flap suppression is handled per-check, not here)
        const counters = {
          consecutiveFailures: nextConsecutiveFailures,
          consecutiveSuccesses: 0,
        };
        const errorWebsite: Website = {
          ...website,
          status: 'offline',
          responseTime: 0,
          detailedStatus: 'DOWN',
          lastStatusCode: 0,
          lastError: errorMessage,
          consecutiveFailures: nextConsecutiveFailures,
          consecutiveSuccesses: 0,
        };
        const result = await triggerAlert(errorWebsite, oldStatus, newStatus, counters, alertContext);
        // Same retry-flag bookkeeping as the manual success path — a deferred
        // DOWN alert from a manual check must survive to the next scheduled
        // probe instead of being dropped.
        applyPendingRetryFlags(
          updateData as StatusUpdateData & Record<string, unknown>, result, newStatus, Date.now(),
          website as Website & { pendingDownSince?: number | null; pendingUpSince?: number | null }
        );
        await addStatusUpdate(checkId, updateData);
      }
      return { status: 'offline', error: errorMessage };
    } finally {
      await flushBigQueryInserts();
      await flushStatusUpdates();
      // Notify VPS in-memory schedule about the status change so it doesn't
      // see stale status and trigger a duplicate webhook alert on its next
      // auto-check. The flush above ensures Firestore has the updated status
      // before the VPS re-reads it via the check_edits listener.
      if (statusChangedInManualCheck) {
        notifyCheckEdit(checkId, 'modified').catch((err) => {
          logger.warn(`Failed to notify VPS of manual check status change for ${checkId}:`, err);
        });
      }
    }
  }

  throw new Error("Check ID required");
});

// Callable function to force-update check regions for all user's checks
// Useful for migrating existing checks to nearest region
export const updateCheckRegions = onCall({
  cors: true,
  maxInstances: 10,
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, "write");

  try {
    // A live lookup that keeps the last known tier when Clerk does not answer.
    // The stored tier is never cleared first: other calls read it meanwhile.
    const userTier = await getUserTierLive(uid);
    logger.info(`Updating check regions for user ${uid}, tier: ${userTier}`);

    // Get all user's checks
    const checksSnapshot = await firestore
      .collection("checks")
      .where("userId", "==", uid)
      .get();

    if (checksSnapshot.empty) {
      return { success: true, updated: 0, message: "No checks found" };
    }

    logger.info(`Found ${checksSnapshot.size} checks for user ${uid}`);

    const updates: Array<{ id: string; from: CheckRegion; to: CheckRegion }> = [];
    const checksNeedingGeo: Array<{ doc: FirebaseFirestore.QueryDocumentSnapshot; check: Website }> = [];
    let batch = firestore.batch();
    let batchCount = 0;
    const skippedChecks: Array<{ id: string; reason: string }> = [];

    // First pass: process checks that already have geo data
    for (const doc of checksSnapshot.docs) {
      const check = doc.data() as Website;
      const currentRegion: CheckRegion = (check.checkRegion as CheckRegion | undefined) ?? "vps-eu-1";

      // Skip checks with a manual region override — user has pinned the region
      if (check.checkRegionOverride) {
        skippedChecks.push({ id: doc.id, reason: `Manual region override (${check.checkRegionOverride})` });
        continue;
      }

      // Use existing target geo if available
      const targetLat = check.targetLatitude;
      const targetLon = check.targetLongitude;

      if (typeof targetLat === "number" && typeof targetLon === "number") {
        const desiredRegion = pickNearestRegion(targetLat, targetLon);

        logger.info(`Check ${doc.id} (${check.url}): current=${currentRegion}, desired=${desiredRegion}, lat=${targetLat}, lon=${targetLon}`);

        if (currentRegion !== desiredRegion) {
          logger.info(`Updating check ${doc.id} from ${currentRegion} to ${desiredRegion}`);
          batch.update(doc.ref, {
            checkRegion: desiredRegion,
            updatedAt: Date.now()
          });
          updates.push({ id: doc.id, from: currentRegion, to: desiredRegion });
          batchCount++;

          // Firestore batch limit is 500, commit and start new batch if needed
          if (batchCount >= 500) {
            await batch.commit();
            batch = firestore.batch(); // Create new batch for next set of updates
            batchCount = 0;
          }
        } else {
          skippedChecks.push({ id: doc.id, reason: `Already correct region (${currentRegion})` });
        }
      } else {
        // Collect checks that need geo data from history
        logger.debug(`Check ${doc.id} (${check.url}) missing geo data on document, will check BigQuery`);
        checksNeedingGeo.push({ doc, check });
      }
    }

    // Second pass: fetch geo data from BigQuery for checks missing it
    if (checksNeedingGeo.length > 0) {
      logger.info(`Fetching geo data from BigQuery for ${checksNeedingGeo.length} checks`);

      const { getCheckHistory } = await import('./bigquery.js');

      // Query BigQuery for the most recent entry with geo data for each check
      for (const { doc, check } of checksNeedingGeo) {
        try {
          logger.info(`Fetching BigQuery history for check ${doc.id} (${check.url})`);
          // Get the most recent check history entry (limit 1, sorted by timestamp desc)
          // Bounded on purpose: BigQuery bills by day partition, and without a
          // start this read defaulted to 90 days (about 1.5 GB per check). The
          // newest row is all that is wanted; two days covers every interval.
          const history = await getCheckHistory(doc.id, uid, 1, 0, Date.now() - 2 * 24 * 60 * 60 * 1000);
          const historyArray = Array.isArray(history) ? history : [];

          logger.info(`BigQuery returned ${historyArray.length} history entries for check ${doc.id}`);

          if (historyArray.length > 0) {
            const latest = historyArray[0] as {
              target_latitude?: number | null;
              target_longitude?: number | null;
            };

            const targetLat = latest.target_latitude ?? undefined;
            const targetLon = latest.target_longitude ?? undefined;

            logger.info(`Check ${doc.id} history geo: lat=${targetLat}, lon=${targetLon}`);

            if (typeof targetLat === "number" && typeof targetLon === "number") {
              const currentRegion: CheckRegion = (check.checkRegion as CheckRegion | undefined) ?? "vps-eu-1";
              const desiredRegion = pickNearestRegion(targetLat, targetLon);

              logger.info(`Check ${doc.id} (${check.url}) from BigQuery: current=${currentRegion}, desired=${desiredRegion}, lat=${targetLat}, lon=${targetLon}`);

              if (currentRegion !== desiredRegion) {
                logger.info(`Updating check ${doc.id} from ${currentRegion} to ${desiredRegion} (from BigQuery)`);
                batch.update(doc.ref, {
                  checkRegion: desiredRegion,
                  targetLatitude: targetLat, // Also update the check doc with geo data
                  targetLongitude: targetLon,
                  updatedAt: Date.now()
                });
                updates.push({ id: doc.id, from: currentRegion, to: desiredRegion });
                batchCount++;

                // Firestore batch limit is 500, commit and start new batch if needed
                if (batchCount >= 500) {
                  await batch.commit();
                  batch = firestore.batch();
                  batchCount = 0;
                }
              } else {
                logger.info(`Check ${doc.id} already has correct region ${currentRegion}, but updating geo data on document`);
                // Even if region is correct, update the check doc with geo data for future use
                batch.update(doc.ref, {
                  targetLatitude: targetLat,
                  targetLongitude: targetLon,
                  updatedAt: Date.now()
                });
                batchCount++;
                if (batchCount >= 500) {
                  await batch.commit();
                  batch = firestore.batch();
                  batchCount = 0;
                }
              }
            } else {
              logger.warn(`Check ${doc.id} (${check.url}) has no geo data in history (lat=${targetLat}, lon=${targetLon})`);
              skippedChecks.push({ id: doc.id, reason: `No geo data in BigQuery history` });
            }
          } else {
            logger.warn(`Check ${doc.id} (${check.url}) has no history entries in BigQuery`);
            skippedChecks.push({ id: doc.id, reason: `No history entries in BigQuery` });
          }
        } catch (error) {
          logger.error(`Failed to fetch geo data from BigQuery for check ${doc.id}:`, error);
          skippedChecks.push({ id: doc.id, reason: `BigQuery error: ${error instanceof Error ? error.message : String(error)}` });
          // Continue with other checks
        }
      }
    }

    // Commit remaining updates
    if (batchCount > 0) {
      await batch.commit();
    }

    // Notify VPS schedule of region changes
    await Promise.all(updates.map(u => notifyCheckEdit(u.id, 'modified').catch(() => {})));

    logger.info(`Updated ${updates.length} check regions for user ${uid}`, {
      updates: updates.map(u => ({ id: u.id, from: u.from, to: u.to })),
      skipped: skippedChecks.length,
      checksNeedingGeo: checksNeedingGeo.length
    });

    return {
      success: true,
      updated: updates.length,
      updates: updates.map(u => ({ id: u.id, from: u.from, to: u.to })),
      skipped: skippedChecks.length,
      debug: {
        totalChecks: checksSnapshot.size,
        checksWithGeo: checksSnapshot.size - checksNeedingGeo.length,
        checksNeedingGeo: checksNeedingGeo.length,
        skipped: skippedChecks.slice(0, 10) // First 10 for debugging
      }
    };
  } catch (error) {
    logger.error(`Failed to update check regions for user ${uid}:`, error);
    throw new Error(`Failed to update check regions: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
});


