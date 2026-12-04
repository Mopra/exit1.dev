import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { FieldValue } from "firebase-admin/firestore";
import { firestore, getUserTierLive, getClerkClient } from "./init";
import { SmsSettings } from "./types";
import { CONFIG, TIER_LIMITS } from "./config";
import {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER,
  TWILIO_MESSAGING_SERVICE_SID,
  WHATSAPP_ACCESS_TOKEN,
  WHATSAPP_PHONE_NUMBER_ID,
  CLERK_SECRET_KEY_PROD,
  CLERK_SECRET_KEY_DEV,
  getTwilioCredentials,
  isWhatsAppConfigured,
} from "./env";
import { normalizeCheckFilter } from "./webhook-events";
import { notifySettingsEdit } from "./check-helpers";
import { resolveAccountId } from "./team-access";
import { enforceCallableRateLimit } from "./callable-rate-limit";
import { acquireUserSmsBudget, acquireUserSmsMonthlyBudget } from "./alert-throttle";
import { sanitizeAlertEvents, MAX_SMS_NUMBERS, assertRecipientCount } from "./alert-settings-validation";
import { isSmsDestinationAllowed, SMS_ALLOWED_REGIONS_LABEL } from "./sms-countries";
import {
  isWhatsAppDestinationAllowed,
  getWhatsAppRecipients,
  WHATSAPP_BLOCKED_REGIONS_LABEL,
} from "./whatsapp-countries";

const normalizePhone = (raw: string): string => {
  const trimmed = raw.trim();
  const normalized = trimmed.replace(/[\s()-]/g, '');
  if (!/^\+\d{8,15}$/.test(normalized)) {
    throw new HttpsError('invalid-argument', 'Phone number must be in E.164 format (e.g., +15551234567)');
  }
  // A number in a country we do not text is stored anyway. Refusing it here
  // also refused the WhatsApp number saved in the same call, which locked
  // people with an old Belgian or Japanese number out of switching. The send
  // path skips such numbers (getSmsRecipients) and the SMS page offers to move
  // them to WhatsApp.
  return normalized;
};

const normalizeWhatsAppPhone = (raw: string): string => {
  const normalized = raw.trim().replace(/[\s()-]/g, '');
  if (!/^\+\d{8,15}$/.test(normalized)) {
    throw new HttpsError('invalid-argument', 'WhatsApp number must be in E.164 format (e.g., +27821234567)');
  }
  if (!isWhatsAppDestinationAllowed(normalized)) {
    throw new HttpsError('invalid-argument', `WhatsApp alerts are not available for numbers in ${WHATSAPP_BLOCKED_REGIONS_LABEL}.`);
  }
  return normalized;
};

const getWindowStart = (nowMs: number, windowMs: number): number => {
  return Math.floor(nowMs / windowMs) * windowMs;
};

// Helper function to check if user is admin (from Firestore cache or Clerk)
async function isAdminUser(uid: string): Promise<boolean> {
  try {
    // First check Firestore cache
    const userRef = firestore.collection('users').doc(uid);
    const userDoc = await userRef.get();
    
    if (userDoc.exists) {
      const userData = userDoc.data();
      const updatedAt = userData?.updatedAt || 0;
      const oneHourAgo = Date.now() - (60 * 60 * 1000);
      
      // If we have cached admin status from within the last hour, use it
      if (updatedAt > oneHourAgo && typeof userData?.admin === 'boolean') {
        return userData.admin;
      }
    }

    // If no cache or cache is stale, check Clerk
    const prodClient = getClerkClient('prod');
    const devClient = getClerkClient('dev');
    
    let clerkUser = null;
    
    // Try prod first
    if (prodClient) {
      try {
        clerkUser = await prodClient.users.getUser(uid);
      } catch (prodError: unknown) {
        const err = prodError as { status?: number; errors?: Array<{ code?: string }> };
        if (err?.status !== 404 && err?.errors?.[0]?.code !== 'resource_not_found') {
          logger.warn(`Failed to get user ${uid} from prod Clerk:`, prodError);
        }
      }
    }
    
    // If not found in prod, try dev
    if (!clerkUser && devClient) {
      try {
        clerkUser = await devClient.users.getUser(uid);
      } catch (devError: unknown) {
        logger.warn(`Failed to get user ${uid} from dev Clerk:`, devError);
      }
    }
    
    if (!clerkUser) {
      // If we have cached data, use it even if stale
      if (userDoc.exists) {
        const userData = userDoc.data();
        if (typeof userData?.admin === 'boolean') {
          return userData.admin;
        }
      }
      return false;
    }
    
    const adminStatus = clerkUser.publicMetadata?.admin === true;
    
    // Update cache
    await userRef.set({
      admin: adminStatus,
      updatedAt: Date.now()
    }, { merge: true });
    
    return adminStatus;
  } catch (error) {
    logger.error(`Error checking admin status for ${uid}:`, error);
    // Fallback to cache if available
    try {
      const userRef = firestore.collection('users').doc(uid);
      const userDoc = await userRef.get();
      if (userDoc.exists) {
        const userData = userDoc.data();
        if (typeof userData?.admin === 'boolean') {
          return userData.admin;
        }
      }
    } catch {
      // Ignore cache errors
    }
    return false;
  }
}

const ensureSmsTierOrAdmin = async (uid: string) => {
  // Admins are treated as having SMS access regardless of tier.
  const admin = await isAdminUser(uid);
  if (admin) {
    return;
  }

  // Gate on the canonical SMS feature flag. Currently true for Pro only.
  const tier = await getUserTierLive(uid);
  if (!TIER_LIMITS[tier].smsAlerts) {
    throw new HttpsError(
      'permission-denied',
      'SMS alerts require the Pro plan. Please upgrade to enable SMS notifications.'
    );
  }
};

const sendTwilioMessage = async (to: string, body: string) => {
  const { accountSid, authToken, fromNumber, messagingServiceSid } = getTwilioCredentials();

  if (!accountSid || !authToken) {
    throw new HttpsError('failed-precondition', 'SMS delivery is not configured');
  }

  if (!messagingServiceSid && !fromNumber) {
    throw new HttpsError('failed-precondition', 'Twilio sender configuration is missing');
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`;
  const params = new URLSearchParams({
    To: to,
    Body: body,
  });

  if (messagingServiceSid) {
    params.set('MessagingServiceSid', messagingServiceSid);
  } else if (fromNumber) {
    params.set('From', fromNumber);
  }

  const auth = Buffer.from(`${accountSid}:${authToken}`).toString('base64');

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: params.toString(),
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const apiMessage =
      typeof data?.message === 'string'
        ? data.message
        : `Twilio request failed (${response.status})`;
    const errorCode = typeof data?.code === 'number' ? ` (code ${data.code})` : '';
    if (response.status === 401 || response.status === 403) {
      throw new HttpsError(
        'internal',
        `Twilio authentication failed${errorCode}. Verify TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN for the deployed functions.`
      );
    }
    throw new HttpsError('internal', `${apiMessage}${errorCode}`);
  }

  return data;
};

// Callable function to save SMS settings
export const saveSmsSettings = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');

  await ensureSmsTierOrAdmin(uid);

  const { recipients, recipient, enabled, events, checkFilter, whatsappRecipients, whatsappOptIn } = request.data || {};

  // Support both old 'recipient' field and new 'recipients' array for backwards compatibility
  let phoneRecipients: string[] = [];
  if (Array.isArray(recipients) && recipients.length > 0) {
    phoneRecipients = Array.from(new Set(
      recipients.map((r: unknown) => normalizePhone(String(r ?? ''))).filter((r: string) => r.length > 0)
    ));
  } else if (recipient && typeof recipient === 'string') {
    phoneRecipients = [normalizePhone(recipient)];
  }

  // WhatsApp numbers are only accepted while WhatsApp is configured, so nobody
  // saves a number that silently never gets an alert.
  let whatsappNumbers: string[] | undefined;
  if (Array.isArray(whatsappRecipients)) {
    whatsappNumbers = Array.from(new Set(whatsappRecipients.map((r: string) => normalizeWhatsAppPhone(String(r)))));
    if (whatsappNumbers.length > 0) {
      if (!isWhatsAppConfigured()) {
        throw new HttpsError('failed-precondition', 'WhatsApp alerts are not available yet.');
      }
      if (whatsappOptIn !== true) {
        throw new HttpsError('invalid-argument', 'Please agree to receive alerts on WhatsApp before adding a WhatsApp number.');
      }
    }
  }

  // Explicit empty lists mean the user removed their last number, which must
  // be saved. Only a call that sends no list at all is rejected.
  const explicitClear = Array.isArray(recipients) && Array.isArray(whatsappRecipients);
  if (!explicitClear && phoneRecipients.length === 0 && !(whatsappNumbers && whatsappNumbers.length > 0)) {
    throw new HttpsError('invalid-argument', 'At least one recipient phone number is required');
  }
  const cleanEvents = sanitizeAlertEvents(events);
  if (cleanEvents.length === 0) {
    throw new HttpsError('invalid-argument', 'At least one event is required');
  }

  // Normalize checkFilter if provided
  const normalizedCheckFilter = normalizeCheckFilter(checkFilter);

  const now = Date.now();
  const docRef = firestore.collection('smsSettings').doc(uid);
  const docSnap = await docRef.get();

  // Numbers are not verified, so the list is kept short. An account that
  // already holds more keeps them, but cannot add to them.
  const existing = docSnap.data() as SmsSettings | undefined;
  assertRecipientCount(phoneRecipients.length, MAX_SMS_NUMBERS, existing?.recipients?.length ?? 0, 'phone numbers');
  if (whatsappNumbers) {
    assertRecipientCount(whatsappNumbers.length, MAX_SMS_NUMBERS, existing?.whatsappRecipients?.length ?? 0, 'WhatsApp numbers');
  }

  // Use merge: true to avoid read-then-write pattern
  // This reduces 1 read + 1 write to just 1 write
  const setData: Record<string, unknown> = {
    userId: uid,
    recipients: phoneRecipients,
    enabled: Boolean(enabled),
    events: cleanEvents,
    updatedAt: now,
  };
  // The old single `recipient` field is the fallback readers use when the
  // list is empty. Left in place, a number the user just removed or moved to
  // WhatsApp came straight back from it.
  if (Array.isArray(recipients)) {
    setData.recipient = FieldValue.delete();
  }
  if (whatsappNumbers !== undefined) {
    setData.whatsappRecipients = whatsappNumbers;
    if (whatsappNumbers.length > 0) {
      // Keep the first consent time; Meta asks us to be able to show when the
      // user opted in.
      setData.whatsappOptInAt = docSnap.data()?.whatsappOptInAt ?? now;
    } else {
      setData.whatsappOptInAt = FieldValue.delete();
    }
  }
  if (normalizedCheckFilter !== undefined) {
    setData.checkFilter = normalizedCheckFilter;
  } else if (checkFilter === null) {
    setData.checkFilter = FieldValue.delete();
  }
  // merge: true preserves existing fields like createdAt, only set createdAt on first create
  if (!docSnap.exists) {
    setData.createdAt = now;
  }
  await docRef.set(setData, { merge: true });
  await notifySettingsEdit(uid);

  return { success: true };
});

// Update per-check overrides
export const updateSmsPerCheck = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');

  await ensureSmsTierOrAdmin(uid);

  const { checkId, enabled, events } = request.data || {};
  if (!checkId || typeof checkId !== 'string') {
    throw new HttpsError('invalid-argument', 'checkId is required');
  }
  if (events !== undefined && events !== null && !Array.isArray(events)) {
    throw new HttpsError('invalid-argument', 'events must be an array when provided');
  }

  const cleanEvents = events === undefined || events === null ? events : sanitizeAlertEvents(events);

  const now = Date.now();
  const docRef = firestore.collection('smsSettings').doc(uid);
  const clearOverride = enabled === null && events === null;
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
        events === null ? FieldValue.delete() : cleanEvents;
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
      (events !== undefined && events !== null);
    if (!shouldCreate) {
      return { success: true };
    }

    const perCheckEntry: Record<string, unknown> = {};
    if (enabled !== undefined && enabled !== null) {
      perCheckEntry.enabled = Boolean(enabled);
    }
    if (events !== undefined && events !== null) {
      perCheckEntry.events = cleanEvents;
    }

    await docRef.set({
      userId: uid,
      recipient: '',
      enabled: false,
      events: ['website_down', 'website_error'], // no UP: recovery texts are opt-in (cost)
      perCheck: Object.keys(perCheckEntry).length ? { [checkId]: perCheckEntry } : {},
      createdAt: now,
      updatedAt: now,
    } as SmsSettings);
  }
  await notifySettingsEdit(uid);
  return { success: true };
});

// Bulk update per-check overrides (reduces N function calls to 1)
export const bulkUpdateSmsPerCheck = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');

  await ensureSmsTierOrAdmin(uid);

  const { updates } = request.data || {};
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new HttpsError('invalid-argument', 'updates array is required');
  }

  // Limit batch size to prevent abuse
  const MAX_BATCH_SIZE = 50;
  const limitedUpdates = updates
    .slice(0, MAX_BATCH_SIZE)
    .filter((u: unknown): u is Record<string, unknown> => !!u && typeof u === 'object')
    .map((u) => ({
      checkId: u.checkId,
      enabled: u.enabled,
      // undefined and null keep their meaning (untouched, cleared).
      events: Array.isArray(u.events) ? sanitizeAlertEvents(u.events) : (u.events === null ? null : undefined),
    }));

  const now = Date.now();
  const docRef = firestore.collection('smsSettings').doc(uid);

  // Build update object for all checks at once
  const updateData: Record<string, unknown> = { updatedAt: now };

  for (const update of limitedUpdates) {
    const { checkId, enabled, events } = update;
    if (!checkId || typeof checkId !== 'string') continue;

    const clearOverride = enabled === null && events === null;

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
    const perCheck: Record<string, { enabled?: boolean; events?: string[] }> = {};
    for (const update of limitedUpdates) {
      const { checkId, enabled, events } = update;
      if (!checkId || typeof checkId !== 'string') continue;
      if (enabled === null && events === null) continue;

      const entry: { enabled?: boolean; events?: string[] } = {};
      if (enabled !== undefined && enabled !== null) {
        entry.enabled = Boolean(enabled);
      }
      if (events !== undefined && events !== null) {
        entry.events = events;
      }
      if (Object.keys(entry).length > 0) {
        perCheck[checkId] = entry;
      }
    }

    await docRef.set({
      userId: uid,
      recipient: '',
      enabled: false,
      events: ['website_down', 'website_error'], // no UP: recovery texts are opt-in (cost)
      perCheck,
      createdAt: now,
      updatedAt: now,
    } as SmsSettings);
  }

  await notifySettingsEdit(uid);
  return { success: true, updatedCount: limitedUpdates.length };
});

// Get SMS settings
export const getSmsSettings = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV, WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID],
}, async (request) => {
  const uid = await resolveAccountId(request, 'read');

  await ensureSmsTierOrAdmin(uid);

  const whatsappAvailable = isWhatsAppConfigured();
  const doc = await firestore.collection('smsSettings').doc(uid).get();
  if (!doc.exists) {
    return { success: true, data: null, whatsappAvailable };
  }
  return { success: true, data: doc.data() as SmsSettings, whatsappAvailable };
});

export const getSmsUsage = onCall({
  secrets: [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV],
}, async (request) => {
  const uid = await resolveAccountId(request, 'read');

  const admin = await isAdminUser(uid);
  // SMS is enabled on tiers whose TIER_LIMITS.smsAlerts = true (Pro).
  // Admins are treated as Pro for gating purposes.
  let resolvedTier: 'free' | 'indie' | 'nano' | 'pro' = 'free';

  if (admin) {
    resolvedTier = 'pro';
  } else {
    const liveTier = await getUserTierLive(uid);
    if ((liveTier as unknown) === 'scale' || (liveTier as unknown) === 'agency') resolvedTier = 'pro';
    else if ((liveTier as unknown) === 'premium') resolvedTier = 'nano';
    else resolvedTier = liveTier;
  }

  if (!TIER_LIMITS[resolvedTier].smsAlerts) {
    throw new HttpsError(
      'permission-denied',
      'SMS alerts require the Pro plan. Please upgrade to enable SMS notifications.'
    );
  }

  const now = Date.now();
  const hourlyWindowMs = CONFIG.SMS_USER_BUDGET_WINDOW_MS;
  const monthlyWindowMs = CONFIG.SMS_USER_MONTHLY_BUDGET_WINDOW_MS;
  const hourlyWindowStart = getWindowStart(now, hourlyWindowMs);
  const monthlyWindowStart = getWindowStart(now, monthlyWindowMs);

  const [hourlySnap, monthlySnap] = await Promise.all([
    firestore.collection(CONFIG.SMS_USER_BUDGET_COLLECTION).doc(`${uid}__${hourlyWindowStart}`).get(),
    firestore.collection(CONFIG.SMS_USER_MONTHLY_BUDGET_COLLECTION).doc(`${uid}__${monthlyWindowStart}`).get(),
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
        max: CONFIG.getSmsBudgetMaxPerWindowForTier(resolvedTier),
        windowStart: hourlyWindowStart,
        windowEnd: hourlyWindowStart + hourlyWindowMs,
      },
      monthly: {
        count: monthlyCount,
        max: CONFIG.getSmsMonthlyBudgetMaxPerWindowForTier(resolvedTier),
        windowStart: monthlyWindowStart,
        windowEnd: monthlyWindowStart + monthlyWindowMs,
      },
    },
  };
});

// Helper to get recipients array from settings (supports both old and new format)
function getSmsRecipients(settings: SmsSettings): string[] {
  const all = settings.recipients && settings.recipients.length > 0
    ? settings.recipients
    : settings.recipient ? [settings.recipient] : [];
  return all.filter(isSmsDestinationAllowed);
}

// A test goes to at most this many numbers, and an account gets this many
// tests an hour.
const MAX_TEST_RECIPIENTS = MAX_SMS_NUMBERS;
const TEST_SMS_MAX_PER_HOUR = 5;

// Send a test SMS to the configured recipients
export const sendTestSms = onCall({
  secrets: [TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, TWILIO_MESSAGING_SERVICE_SID, WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID],
}, async (request) => {
  const uid = await resolveAccountId(request, 'write');

  await ensureSmsTierOrAdmin(uid);

  try {
    const snap = await firestore.collection('smsSettings').doc(uid).get();
    if (!snap.exists) {
      throw new HttpsError('failed-precondition', 'SMS settings not found');
    }
    const settings = snap.data() as SmsSettings;

    // Test sends cost real money and the numbers are not verified, so they
    // are limited per account (shared across instances) and each message is
    // charged to the same hourly and monthly budgets as a real alert.
    await enforceCallableRateLimit({
      action: 'sendTestSms',
      key: uid,
      limit: TEST_SMS_MAX_PER_HOUR,
      windowMs: 60 * 60 * 1000,
      message: 'You have sent several test messages recently. Please try again in an hour.',
    });
    // Only an admin gets here on a tier without SMS; budget them as Pro.
    const liveTier = await getUserTierLive(uid);
    const smsTier = TIER_LIMITS[liveTier].smsAlerts ? liveTier : 'pro';
    const chargeBudget = async (): Promise<void> => {
      const hourly = await acquireUserSmsBudget(
        uid,
        CONFIG.SMS_USER_BUDGET_WINDOW_MS,
        CONFIG.getSmsBudgetMaxPerWindowForTier(smsTier),
      );
      const monthly = hourly && await acquireUserSmsMonthlyBudget(
        uid,
        CONFIG.SMS_USER_MONTHLY_BUDGET_WINDOW_MS,
        CONFIG.getSmsMonthlyBudgetMaxPerWindowForTier(smsTier),
      );
      if (!hourly || !monthly) {
        throw new HttpsError('resource-exhausted', 'Your SMS budget is used up for now, so the test was not sent.');
      }
    };

    if (request.data?.channel === 'whatsapp') {
      if (!isWhatsAppConfigured()) {
        throw new HttpsError('failed-precondition', 'WhatsApp alerts are not available yet.');
      }
      const whatsappNumbers = getWhatsAppRecipients(settings).slice(0, MAX_TEST_RECIPIENTS);
      if (whatsappNumbers.length === 0) {
        throw new HttpsError('failed-precondition', 'No WhatsApp numbers saved.');
      }
      // Loaded on demand: alert-whatsapp pulls in the alert helpers, which the
      // other SMS callables do not need on a cold start.
      const { sendWhatsAppTemplate, WHATSAPP_TEMPLATES } = await import('./alert-whatsapp.js');
      for (const recipient of whatsappNumbers) {
        await chargeBudget();
        await sendWhatsAppTemplate(recipient, WHATSAPP_TEMPLATES.test, []);
        logger.info('sendTestSms: whatsapp sent', { uid, recipient: `***${recipient.replace(/\D/g, '').slice(-4)}` });
      }
      return { success: true };
    }
    const recipients = getSmsRecipients(settings).slice(0, MAX_TEST_RECIPIENTS);

    if (recipients.length === 0) {
      throw new HttpsError('failed-precondition', `No phone numbers we can text. SMS is available in ${SMS_ALLOWED_REGIONS_LABEL}.`);
    }

    const body = 'Exit1 SMS test: your alerts are ready.\nReply STOP to opt out.';
    
    // Send to all recipients
    for (const recipient of recipients) {
      await chargeBudget();
      await sendTwilioMessage(recipient, body);
      logger.info('sendTestSms: sent', { uid, recipient: `***${recipient.replace(/\D/g, '').slice(-4)}` });
    }

    return { success: true };
  } catch (error) {
    if (error instanceof HttpsError) {
      throw error;
    }

    const message = error instanceof Error ? error.message : 'Failed to send test SMS';
    logger.error('sendTestSms failed', error);
    throw new HttpsError('internal', message);
  }
});
