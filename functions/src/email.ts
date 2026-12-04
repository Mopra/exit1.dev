import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { firestore, getUserTier } from "./init";
import { EmailSettings } from "./types";
import { RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM, CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV } from "./env";
import { CONFIG } from "./config";
import { normalizeCheckFilter } from "./webhook-events";
import { notifySettingsEdit } from "./check-helpers";
import { getActiveSuppressions, clearEmailSuppressionByUser } from "./email-suppression";
import { enforceCallableRateLimit } from "./callable-rate-limit";
import {
  MAX_EMAIL_RECIPIENTS,
  MAX_EMAIL_OVERRIDE_RECIPIENTS,
  assertRecipientCount,
  sanitizeAlertEvents,
  sanitizeEmailRecipients,
  sanitizeOptionalEvents,
  sanitizeOptionalRecipients,
} from "./alert-settings-validation";
import { sendTransactionalEmail, isTransactionalEmailConfigured } from "./email-send";
import { resolveAccountId } from "./team-access";
import { normalizeDownReminderInterval } from "./down-reminder";

const isValidDownReminderInput = (value: unknown): boolean =>
  value === 0 || value === null || normalizeDownReminderInterval(value) !== 0;

// Callable function to save email settings
export const saveEmailSettings = onCall(async (request) => {
  const uid = await resolveAccountId(request, 'write');

  const { recipients, recipient, enabled, events, checkFilter, emailFormat, downReminderIntervalMinutes } = request.data || {};

  // Reminder-only update: the app's reminder control saves just this field, so
  // it never races the debounced recipients/filter save. Needs an existing doc.
  const reminderOnly = downReminderIntervalMinutes !== undefined
    && recipients === undefined && recipient === undefined && events === undefined;
  if (reminderOnly) {
    if (!isValidDownReminderInput(downReminderIntervalMinutes)) {
      throw new HttpsError('invalid-argument', 'downReminderIntervalMinutes must be 0, 10, 30 or 60');
    }
    const ref = firestore.collection('emailSettings').doc(uid);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new HttpsError('failed-precondition', 'Add an email address before turning on reminders');
    }
    await ref.update({
      downReminderIntervalMinutes: normalizeDownReminderInterval(downReminderIntervalMinutes),
      updatedAt: Date.now(),
    });
    await notifySettingsEdit(uid);
    return { success: true };
  }

  const now = Date.now();
  const docRef = firestore.collection('emailSettings').doc(uid);
  const docSnap = await docRef.get();
  const stored = docSnap.data() as Partial<EmailSettings> | undefined;
  // Addresses already saved are accepted as they are; only new ones are validated.
  const storedRecipients: string[] = stored?.recipients?.length
    ? stored.recipients
    : stored?.recipient ? [stored.recipient] : [];

  // Support both old 'recipient' field and new 'recipients' array for backwards compatibility
  let emailRecipients: string[] = [];
  if (Array.isArray(recipients) && recipients.length > 0) {
    emailRecipients = sanitizeEmailRecipients(recipients, storedRecipients);
  } else if (recipient && typeof recipient === 'string') {
    emailRecipients = sanitizeEmailRecipients([recipient], storedRecipients);
  }

  if (emailRecipients.length === 0) {
    throw new HttpsError('invalid-argument', 'At least one recipient email is required');
  }
  const cleanEvents = sanitizeAlertEvents(events);
  if (cleanEvents.length === 0) {
    throw new HttpsError('invalid-argument', 'At least one event is required');
  }

  // Normalize checkFilter if provided
  const normalizedCheckFilter = normalizeCheckFilter(checkFilter);

  // Addresses are not verified, so the list is capped. A list that was
  // already longer may stay or shrink, but not grow.
  assertRecipientCount(
    emailRecipients.length,
    MAX_EMAIL_RECIPIENTS,
    stored?.recipients?.length ?? 0,
    'email addresses',
  );

  // Use merge: true to avoid read-then-write pattern
  // This reduces 1 read + 1 write to just 1 write
  const setData: Record<string, unknown> = {
    userId: uid,
    recipients: emailRecipients,
    enabled: Boolean(enabled),
    events: cleanEvents,
    updatedAt: now,
  };
  if (normalizedCheckFilter !== undefined) {
    setData.checkFilter = normalizedCheckFilter;
  } else if (checkFilter === null) {
    setData.checkFilter = FieldValue.delete();
  }
  if (emailFormat === 'html' || emailFormat === 'text') {
    setData.emailFormat = emailFormat;
  }
  if (downReminderIntervalMinutes !== undefined) {
    if (!isValidDownReminderInput(downReminderIntervalMinutes)) {
      throw new HttpsError('invalid-argument', 'downReminderIntervalMinutes must be 0, 10, 30 or 60');
    }
    setData.downReminderIntervalMinutes = normalizeDownReminderInterval(downReminderIntervalMinutes);
  }
  // merge: true preserves existing fields like createdAt — only set createdAt on first create
  if (!docSnap.exists) {
    setData.createdAt = now;
  }
  await docRef.set(setData, { merge: true });
  await notifySettingsEdit(uid);

  return { success: true };
});

/**
 * Turn on email alerts for every check, present and future, without discarding
 * anything the user already configured.
 *
 * The onboarding alert step used to call `saveEmailSettings` directly, which
 * REPLACES `recipients`, `events` and `enabled`. For a fresh account that is fine;
 * for a returning user with three saved addresses and a curated event list it
 * silently reduced them to one address and the defaults. This merges instead:
 * recipients are unioned, events are unioned, `enabled` is forced on, and the
 * check filter is set to 'all' so new checks are covered. Per-check and per-folder
 * overrides are untouched.
 */
export const enableEmailAlertsForAllChecks = onCall(async (request) => {
  const uid = await resolveAccountId(request, 'write');

  const { recipients, events } = (request.data || {}) as { recipients?: unknown; events?: unknown };
  const incomingRecipients = sanitizeEmailRecipients(recipients);
  if (incomingRecipients.length === 0) {
    throw new HttpsError('invalid-argument', 'At least one recipient email is required');
  }
  const incomingEvents = normalizeCheckFilter({ mode: 'all', defaultEvents: events })?.defaultEvents ?? [];
  if (incomingEvents.length === 0) {
    throw new HttpsError('invalid-argument', 'At least one event is required');
  }

  const docRef = firestore.collection('emailSettings').doc(uid);
  const now = Date.now();

  await firestore.runTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const existing = snap.exists ? (snap.data() as Partial<EmailSettings>) : {};

    const existingRecipients = existing.recipients?.length
      ? existing.recipients
      : existing.recipient ? [existing.recipient] : [];
    const seen = new Set<string>();
    const mergedRecipients: string[] = [];
    for (const r of [...existingRecipients, ...incomingRecipients]) {
      const key = r.trim().toLowerCase();
      if (key && !seen.has(key)) {
        seen.add(key);
        mergedRecipients.push(r.trim());
      }
    }

    assertRecipientCount(mergedRecipients.length, MAX_EMAIL_RECIPIENTS, existingRecipients.length, 'email addresses');

    const mergedEvents = [...new Set([...(existing.events ?? []), ...incomingEvents])];

    tx.set(docRef, {
      userId: uid,
      enabled: true,
      recipients: mergedRecipients,
      events: mergedEvents,
      checkFilter: { mode: 'all', defaultEvents: mergedEvents },
      updatedAt: now,
      ...(snap.exists ? {} : { createdAt: now }),
    }, { merge: true });
  });

  await notifySettingsEdit(uid);
  return { success: true };
});

/**
 * The override recipients already stored for one check or folder. Reads the
 * settings doc only when the call carries a recipient list.
 */
async function loadStoredOverrideRecipients(
  uid: string,
  rawRecipients: unknown,
  pick: (data: FirebaseFirestore.DocumentData | undefined) => unknown,
): Promise<string[]> {
  if (!Array.isArray(rawRecipients) || rawRecipients.length === 0) return [];
  const snap = await firestore.collection('emailSettings').doc(uid).get();
  const stored = pick(snap.data());
  return Array.isArray(stored) ? stored.filter((r): r is string => typeof r === 'string') : [];
}

// Update per-check overrides
export const updateEmailPerCheck = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');
  const { checkId, enabled, events: rawEvents, recipients: rawRecipients } = request.data || {};
  if (!checkId || typeof checkId !== 'string') {
    throw new HttpsError('invalid-argument', 'checkId is required');
  }
  const events = sanitizeOptionalEvents(rawEvents);
  // The stored override list is read first: its entries are accepted as they
  // are and an over-cap list may stay or shrink. One read, only when the call
  // carries recipients.
  const existing = await loadStoredOverrideRecipients(uid, rawRecipients, (d) => d?.perCheck?.[checkId]?.recipients);
  const recipients = sanitizeOptionalRecipients(rawRecipients, MAX_EMAIL_OVERRIDE_RECIPIENTS, existing);

  // Gate extra recipients behind Pro tier (grandfathered users can remove but not add).
  // Founders map to 'pro' via tierFromPlanKey, so they keep access.
  if (recipients !== undefined && recipients !== null && Array.isArray(recipients) && recipients.length > 0) {
    const tier = await getUserTier(uid);
    if (tier !== 'pro') {
      if (recipients.length > existing.length) {
        throw new HttpsError('permission-denied',
          'Extra recipients is a Pro feature. Upgrade to add per-check recipients.');
      }
    }
  }

  const now = Date.now();
  const docRef = firestore.collection('emailSettings').doc(uid);

  const clearOverride = enabled === null && events === null && recipients === null;
  const updateData: Record<string, unknown> = { updatedAt: now };

  if (clearOverride) {
    updateData[`perCheck.${checkId}`] = FieldValue.delete();
  } else {
    if (enabled !== undefined) {
      updateData[`perCheck.${checkId}.enabled`] =
        enabled === null ? FieldValue.delete() : Boolean(enabled);
    }
    if (events !== undefined) {
      updateData[`perCheck.${checkId}.events`] =
        events === null ? FieldValue.delete() : events;
    }
    if (recipients !== undefined) {
      // Sanitize recipients: trim whitespace and filter empty strings
      const sanitizedRecipients = recipients === null 
        ? FieldValue.delete() 
        : (recipients as string[]).map((r: string) => r.trim()).filter((r: string) => r.length > 0);
      updateData[`perCheck.${checkId}.recipients`] = sanitizedRecipients;
    }
  }

  try {
    await docRef.update(updateData);
  } catch (error: unknown) {
    const err = error as { code?: unknown; message?: unknown } | null;
    const code = typeof err?.code === 'number' ? err.code : null;
    const message = typeof err?.message === 'string' ? err.message : '';
    const isNotFound = code === 5 || message.includes('No document to update');
    if (!isNotFound) {
      throw error;
    }

    const shouldCreate =
      (enabled !== undefined && enabled !== null) ||
      (events !== undefined && events !== null) ||
      (recipients !== undefined && recipients !== null);
    if (!shouldCreate) {
      return { success: true };
    }

    const perCheckEntry: Record<string, unknown> = {};
    if (enabled !== undefined && enabled !== null) {
      perCheckEntry.enabled = Boolean(enabled);
    }
    if (events !== undefined && events !== null) {
      perCheckEntry.events = events;
    }
    if (recipients !== undefined && recipients !== null) {
      perCheckEntry.recipients = (recipients as string[]).map((r: string) => r.trim()).filter((r: string) => r.length > 0);
    }

    await docRef.set({
      userId: uid,
      recipient: '',
      enabled: false,
      events: ['website_down', 'website_up', 'website_error'],
      perCheck: Object.keys(perCheckEntry).length ? { [checkId]: perCheckEntry } : {},
      createdAt: now,
      updatedAt: now,
    } as EmailSettings);
  }
  await notifySettingsEdit(uid);
  return { success: true };
});

// Bulk update per-check overrides (reduces N function calls to 1)
export const bulkUpdateEmailPerCheck = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');
  
  const { updates } = request.data || {};
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new HttpsError('invalid-argument', 'updates array is required');
  }
  
  // Limit batch size to prevent abuse
  const MAX_BATCH_SIZE = 50;
  // Stored override lists, read once and only when some update carries
  // recipients: stored entries are accepted as they are (see the validator).
  const carriesRecipients = updates.some(
    (u: unknown) => !!u && typeof u === 'object' && Array.isArray((u as Record<string, unknown>).recipients),
  );
  const storedPerCheck: Record<string, { recipients?: string[] }> = carriesRecipients
    ? (await firestore.collection('emailSettings').doc(uid).get()).data()?.perCheck ?? {}
    : {};
  const limitedUpdates = updates
    .slice(0, MAX_BATCH_SIZE)
    .filter((u: unknown): u is Record<string, unknown> => !!u && typeof u === 'object')
    .map((u) => ({
      checkId: typeof u.checkId === 'string' ? u.checkId : undefined,
      enabled: u.enabled as boolean | null | undefined,
      events: sanitizeOptionalEvents(u.events),
      recipients: sanitizeOptionalRecipients(
        u.recipients,
        MAX_EMAIL_OVERRIDE_RECIPIENTS,
        typeof u.checkId === 'string' ? storedPerCheck[u.checkId]?.recipients ?? [] : [],
      ),
    }));

  // Gate extra recipients behind Pro tier (Founders resolve to 'pro' and keep access).
  const hasRecipientAdditions = limitedUpdates.some(
    (u: { recipients?: string[] | null }) => Array.isArray(u.recipients) && u.recipients.length > 0
  );
  if (hasRecipientAdditions) {
    const tier = await getUserTier(uid);
    if (tier !== 'pro') {
      const existingPerCheck = storedPerCheck;
      const isAdding = limitedUpdates.some((u: { checkId?: string; recipients?: string[] | null }) => {
        if (!Array.isArray(u.recipients) || u.recipients.length === 0) return false;
        const existing: string[] = existingPerCheck[u.checkId ?? '']?.recipients ?? [];
        return u.recipients.length > existing.length;
      });
      if (isAdding) {
        throw new HttpsError('permission-denied',
          'Extra recipients is a Pro feature. Upgrade to add per-check recipients.');
      }
    }
  }

  const now = Date.now();
  const docRef = firestore.collection('emailSettings').doc(uid);

  // Build update object for all checks at once
  const updateData: Record<string, unknown> = { updatedAt: now };

  for (const update of limitedUpdates) {
    const { checkId, enabled, events, recipients } = update;
    if (!checkId || typeof checkId !== 'string') continue;
    
    const clearOverride = enabled === null && events === null && recipients === null;
    
    if (clearOverride) {
      updateData[`perCheck.${checkId}`] = FieldValue.delete();
    } else {
      if (enabled !== undefined) {
        updateData[`perCheck.${checkId}.enabled`] =
          enabled === null ? FieldValue.delete() : Boolean(enabled);
      }
      if (events !== undefined) {
        updateData[`perCheck.${checkId}.events`] =
          events === null ? FieldValue.delete() : events;
      }
      if (recipients !== undefined) {
        // Sanitize recipients: trim whitespace and filter empty strings
        const sanitizedRecipients = recipients === null 
          ? FieldValue.delete() 
          : (recipients as string[]).map((r: string) => r.trim()).filter((r: string) => r.length > 0);
        updateData[`perCheck.${checkId}.recipients`] = sanitizedRecipients;
      }
    }
  }
  
  try {
    await docRef.update(updateData);
  } catch (error: unknown) {
    const err = error as { code?: unknown; message?: unknown } | null;
    const code = typeof err?.code === 'number' ? err.code : null;
    const message = typeof err?.message === 'string' ? err.message : '';
    const isNotFound = code === 5 || message.includes('No document to update');
    
    if (!isNotFound) {
      throw error;
    }
    
    // Document doesn't exist - create it with the updates
    const perCheck: Record<string, { enabled?: boolean; events?: string[]; recipients?: string[] }> = {};
    for (const update of limitedUpdates) {
      const { checkId, enabled, events, recipients } = update;
      if (!checkId || typeof checkId !== 'string') continue;
      if (enabled === null && events === null && recipients === null) continue;
      
      const entry: { enabled?: boolean; events?: string[]; recipients?: string[] } = {};
      if (enabled !== undefined && enabled !== null) {
        entry.enabled = Boolean(enabled);
      }
      if (events !== undefined && events !== null) {
        entry.events = events;
      }
      if (recipients !== undefined && recipients !== null) {
        entry.recipients = (recipients as string[]).map((r: string) => r.trim()).filter((r: string) => r.length > 0);
      }
      if (Object.keys(entry).length > 0) {
        perCheck[checkId] = entry;
      }
    }
    
    await docRef.set({
      userId: uid,
      recipient: '',
      enabled: false,
      events: ['website_down', 'website_up', 'website_error'],
      perCheck,
      createdAt: now,
      updatedAt: now,
    } as EmailSettings);
  }

  await notifySettingsEdit(uid);
  return { success: true, updatedCount: limitedUpdates.length };
});

// Update per-folder overrides (enable/disable email alerts for all checks in a folder)
export const updateEmailPerFolder = onCall(async (request) => {
  const uid = await resolveAccountId(request, 'write');
  const { folderPath, enabled, events: rawEvents, recipients: rawRecipients } = request.data || {};
  if (!folderPath || typeof folderPath !== 'string') {
    throw new HttpsError('invalid-argument', 'folderPath is required');
  }
  const events = sanitizeOptionalEvents(rawEvents);

  // Sanitize folder path
  const normalizedFolder = folderPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalizedFolder) {
    throw new HttpsError('invalid-argument', 'Invalid folder path');
  }
  const existing = await loadStoredOverrideRecipients(uid, rawRecipients, (d) => d?.perFolder?.[normalizedFolder]?.recipients);
  const recipients = sanitizeOptionalRecipients(rawRecipients, MAX_EMAIL_OVERRIDE_RECIPIENTS, existing);

  // Gate folder-level extra recipients behind Pro tier (Founders map to 'pro').
  if (recipients !== undefined && recipients !== null && Array.isArray(recipients) && recipients.length > 0) {
    const tier = await getUserTier(uid);
    if (tier !== 'pro') {
      if (recipients.length > existing.length) {
        throw new HttpsError('permission-denied',
          'Extra recipients is a Pro feature. Upgrade to add per-folder recipients.');
      }
    }
  }

  const now = Date.now();
  const docRef = firestore.collection('emailSettings').doc(uid);

  const clearOverride = enabled === null && events === null && recipients === null;

  // Use FieldPath for safe nested field access (folder names may contain / or other chars
  // that conflict with Firestore dot-notation parsing)
  const updates: { path: FieldPath; value: unknown }[] = [
    { path: new FieldPath('updatedAt'), value: now },
  ];

  if (clearOverride) {
    updates.push({ path: new FieldPath('perFolder', normalizedFolder), value: FieldValue.delete() });
  } else {
    if (enabled !== undefined) {
      updates.push({
        path: new FieldPath('perFolder', normalizedFolder, 'enabled'),
        value: enabled === null ? FieldValue.delete() : Boolean(enabled),
      });
    }
    if (events !== undefined) {
      updates.push({
        path: new FieldPath('perFolder', normalizedFolder, 'events'),
        value: events === null ? FieldValue.delete() : events,
      });
    }
    if (recipients !== undefined) {
      const sanitizedRecipients = recipients === null
        ? FieldValue.delete()
        : (recipients as string[]).map((r: string) => r.trim()).filter((r: string) => r.length > 0);
      updates.push({
        path: new FieldPath('perFolder', normalizedFolder, 'recipients'),
        value: sanitizedRecipients,
      });
    }
  }

  try {
    // Build alternating FieldPath/value args for update(field1, val1, field2, val2, ...)
    const [first, ...rest] = updates;
    const moreArgs: unknown[] = [];
    for (const u of rest) {
      moreArgs.push(u.path, u.value);
    }
    await docRef.update(first.path, first.value, ...moreArgs);
  } catch (error: unknown) {
    const err = error as { code?: unknown; message?: unknown } | null;
    const code = typeof err?.code === 'number' ? err.code : null;
    const message = typeof err?.message === 'string' ? err.message : '';
    const isNotFound = code === 5 || message.includes('No document to update');
    if (!isNotFound) {
      logger.error('Failed to update email perFolder settings', { uid, folderPath: normalizedFolder, error: message || String(error) });
      throw new HttpsError('internal', 'Failed to update folder settings');
    }

    // Document doesn't exist - create it with the folder override
    const shouldCreate =
      (enabled !== undefined && enabled !== null) ||
      (events !== undefined && events !== null) ||
      (recipients !== undefined && recipients !== null);
    if (!shouldCreate) {
      return { success: true };
    }

    const perFolderEntry: Record<string, unknown> = {};
    if (enabled !== undefined && enabled !== null) {
      perFolderEntry.enabled = Boolean(enabled);
    }
    if (events !== undefined && events !== null) {
      perFolderEntry.events = events;
    }
    if (recipients !== undefined && recipients !== null) {
      perFolderEntry.recipients = (recipients as string[]).map((r: string) => r.trim()).filter((r: string) => r.length > 0);
    }

    await docRef.set({
      userId: uid,
      recipient: '',
      enabled: false,
      events: ['website_down', 'website_up', 'website_error'],
      perFolder: Object.keys(perFolderEntry).length ? { [normalizedFolder]: perFolderEntry } : {},
      createdAt: now,
      updatedAt: now,
    } as EmailSettings);
  }
  await notifySettingsEdit(uid);
  return { success: true };
});

// Get email settings
export const getEmailSettings = onCall(async (request) => {
  const uid = await resolveAccountId(request, 'read');
  const doc = await firestore.collection('emailSettings').doc(uid).get();
  if (!doc.exists) {
    return { success: true, data: null };
  }
  return { success: true, data: doc.data() as EmailSettings };
});

const getWindowStart = (nowMs: number, windowMs: number): number => {
  return Math.floor(nowMs / windowMs) * windowMs;
};

export const getEmailUsage = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, 'read');

  const now = Date.now();
  const hourlyWindowMs = CONFIG.EMAIL_USER_BUDGET_WINDOW_MS;
  const monthlyWindowMs = CONFIG.EMAIL_USER_MONTHLY_BUDGET_WINDOW_MS;
  const hourlyWindowStart = getWindowStart(now, hourlyWindowMs);
  const monthlyWindowStart = getWindowStart(now, monthlyWindowMs);

  // Run all reads in parallel: tier lookup + hourly + monthly usage docs
  // This reduces latency by ~50% compared to sequential tier lookup then usage reads
  const [resolvedTier, hourlySnap, monthlySnap] = await Promise.all([
    getUserTier(uid),
    firestore.collection(CONFIG.EMAIL_USER_BUDGET_COLLECTION).doc(`${uid}__${hourlyWindowStart}`).get(),
    firestore.collection(CONFIG.EMAIL_USER_MONTHLY_BUDGET_COLLECTION).doc(`${uid}__${monthlyWindowStart}`).get(),
  ]);

  const hourlyCount = hourlySnap.exists
    ? Number((hourlySnap.data() as { count?: unknown }).count || 0)
    : 0;
  const monthlyCount = monthlySnap.exists
    ? Number((monthlySnap.data() as { count?: unknown }).count || 0)
    : 0;

  return {
    success: true,
    data: {
      hourly: {
        count: hourlyCount,
        max: CONFIG.getEmailBudgetMaxPerWindowForTier(resolvedTier),
        windowStart: hourlyWindowStart,
        windowEnd: hourlyWindowStart + hourlyWindowMs,
      },
      monthly: {
        count: monthlyCount,
        max: CONFIG.getEmailMonthlyBudgetMaxPerWindowForTier(resolvedTier),
        windowStart: monthlyWindowStart,
        windowEnd: monthlyWindowStart + monthlyWindowMs,
      },
    },
  };
});

// ============================================================================
// BOUNCE SUPPRESSIONS (see resend-webhook.ts / email-suppression.ts)
// ============================================================================

// Every address the user's settings can deliver to: global + per-check +
// per-folder recipients.
function getAllConfiguredRecipients(settings: EmailSettings): string[] {
  const all: string[] = [...getEmailRecipients(settings)];
  const perCheck = (settings.perCheck ?? {}) as Record<string, { recipients?: string[] }>;
  for (const entry of Object.values(perCheck)) {
    if (Array.isArray(entry?.recipients)) all.push(...entry.recipients);
  }
  const perFolder = ((settings as unknown as { perFolder?: Record<string, { recipients?: string[] }> }).perFolder) ?? {};
  for (const entry of Object.values(perFolder)) {
    if (Array.isArray(entry?.recipients)) all.push(...entry.recipients);
  }
  return all;
}

// Return the caller's recipients that are currently suppressed (bouncing),
// so the Emails page can surface a warning banner.
export const getEmailSuppressions = onCall(async (request) => {
  const uid = await resolveAccountId(request, 'read');

  const snap = await firestore.collection('emailSettings').doc(uid).get();
  if (!snap.exists) {
    return { success: true, data: [] };
  }

  const recipients = getAllConfiguredRecipients(snap.data() as EmailSettings);
  const suppressions = await getActiveSuppressions(recipients);

  return {
    success: true,
    data: suppressions.map((s) => ({
      email: s.email,
      permanent: s.permanent,
      suppressedUntil: s.suppressedUntil,
      lastBounceKind: s.lastBounceKind,
      lastBounceAt: s.lastBounceAt,
      lastReason: s.lastReason,
      totalBounces: s.totalBounces,
    })),
  };
});

// Resume delivery to a bouncing address. Only allowed for addresses present
// in the caller's own settings, so users can't clear suppressions for
// recipients they don't use.
export const resumeSuppressedEmail = onCall(async (request) => {
  const uid = await resolveAccountId(request, 'write');
  const { email } = request.data || {};
  if (!email || typeof email !== 'string') {
    throw new HttpsError('invalid-argument', 'email is required');
  }

  const snap = await firestore.collection('emailSettings').doc(uid).get();
  const settings = snap.exists ? (snap.data() as EmailSettings) : null;
  const normalized = email.trim().toLowerCase();
  const owned = settings
    ? getAllConfiguredRecipients(settings).some((r) => r.trim().toLowerCase() === normalized)
    : false;
  if (!owned) {
    throw new HttpsError('permission-denied', 'Address is not in your email settings');
  }

  const outcome = await clearEmailSuppressionByUser(normalized);
  if (outcome === 'complaint') {
    // The recipient marked our mail as spam. Only they can undo that, so an
    // account that merely lists the address may not switch delivery back on.
    throw new HttpsError(
      'failed-precondition',
      'This address reported our email as spam, so we cannot resume it from here. Ask the recipient to write to connect@exit1.dev from that address.',
    );
  }
  if (outcome === 'cooldown') {
    throw new HttpsError(
      'failed-precondition',
      'This address bounced again after it was resumed recently. Check the address, or write to connect@exit1.dev.',
    );
  }
  logger.info('Email suppression cleared by user', { uid, email: normalized });
  return { success: true };
});

// Helper to get recipients array from settings (supports both old and new format)
function getEmailRecipients(settings: EmailSettings): string[] {
  if (settings.recipients && settings.recipients.length > 0) {
    return settings.recipients;
  }
  if (settings.recipient) {
    return [settings.recipient];
  }
  return [];
}

const TEST_EMAIL_MAX_PER_HOUR = 5;

// Send a test email to the configured recipients
export const sendTestEmail = onCall({
  secrets: [RESEND_API_KEY, RESEND_FROM, DAY3_API_KEY, DAY3_FROM],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');

  try {
    const snap = await firestore.collection('emailSettings').doc(uid).get();
    if (!snap.exists) {
      throw new HttpsError('failed-precondition', 'Email settings not found');
    }
    const settings = snap.data() as EmailSettings;
    const recipients = getEmailRecipients(settings).slice(0, MAX_EMAIL_RECIPIENTS);

    if (recipients.length === 0) {
      throw new HttpsError('failed-precondition', 'No recipient emails configured');
    }

    // Recipients are not verified, so test mail is limited per account. The
    // counter lives in Firestore and holds across instances.
    await enforceCallableRateLimit({
      action: 'sendTestEmail',
      key: uid,
      limit: TEST_EMAIL_MAX_PER_HOUR,
      windowMs: 60 * 60 * 1000,
      message: 'You have sent several test emails recently. Please try again in an hour.',
    });

    if (!isTransactionalEmailConfigured()) {
      throw new HttpsError('failed-precondition', 'Email delivery is not configured');
    }

    logger.info('sendTestEmail: preparing to send', { uid, recipients });

    const format = settings.emailFormat || 'html';
    const subject = 'Test: Exit1 email alerts';

    const html = format === 'text' ? undefined : `
      <div style="font-family:Inter,ui-sans-serif,system-ui,Segoe UI,Roboto,Helvetica,Arial,sans-serif;line-height:1.6;padding:16px;background:#0b1220;color:#e2e8f0">
        <div style="max-width:560px;margin:0 auto;background:rgba(2,6,23,0.6);backdrop-filter:blur(12px);border:1px solid rgba(148,163,184,0.15);border-radius:12px;padding:20px">
          <h2 style="margin:0 0 8px 0">Test email from Exit1</h2>
          <p style="margin:0 0 12px 0;color:#94a3b8">If you see this, your email alerts are configured.</p>
        </div>
      </div>`;
    const text = format === 'text'
      ? 'Test email from Exit1\n=======================\n\nIf you see this, your email alerts are configured.'
      : undefined;

    // Send to all recipients with delay to avoid Resend rate limit (2 req/sec).
    // Day3 allows 600 req/min, so the pacing is unnecessary there — but the
    // delay stays because a message can fall back onto Resend mid-loop.
    for (let i = 0; i < recipients.length; i++) {
      const recipient = recipients[i];

      // Add 600ms delay between sends to stay under rate limit
      if (i > 0) {
        await new Promise(resolve => setTimeout(resolve, 600));
      }

      const result = await sendTransactionalEmail({
        to: recipient,
        subject,
        ...(format === 'text' ? { text: text! } : { html: html! }),
        category: 'test',
        meta: { uid },
      });
      logger.info('sendTestEmail: sent', {
        uid,
        recipient,
        provider: result.provider,
        messageId: result.id,
      });
    }

    return { success: true };
  } catch (error) {
    if (error instanceof HttpsError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : 'Failed to send test email';
    logger.error('sendTestEmail failed', error);
    throw new HttpsError('internal', message);
  }
});


