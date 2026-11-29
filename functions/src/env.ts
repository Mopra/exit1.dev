import { defineSecret } from 'firebase-functions/params';

export const RESEND_API_KEY = defineSecret('RESEND_API_KEY');
export const RESEND_FROM = defineSecret('RESEND_FROM');
export const CLERK_WEBHOOK_SECRET = defineSecret('CLERK_WEBHOOK_SECRET');
// GA4 Measurement Protocol API secret (GA4 Admin > Data streams > web stream >
// Measurement Protocol API secrets). Used by clerkWebhook to send the
// server-side `purchase`. Empty or "unset" disables the send.
export const GA4_MP_API_SECRET = defineSecret('GA4_MP_API_SECRET');
// Signing secret for the Resend → resendWebhook endpoint (Svix). Set via
// `firebase functions:secrets:set RESEND_WEBHOOK_SECRET` after creating the
// webhook in the Resend dashboard (Webhooks → endpoint → Signing Secret).
export const RESEND_WEBHOOK_SECRET = defineSecret('RESEND_WEBHOOK_SECRET');
// Day3 (go.day3.app) — the email platform we're migrating to. During the
// dual-write period every contact write goes to both Resend and Day3.
export const DAY3_API_KEY = defineSecret('DAY3_API_KEY');
// Optional. Transactional sends fall back to RESEND_FROM when unset, which is
// what we want once the same sending domain is verified in both providers —
// the From address should not change under the user when the switch flips.
// Set it only to send from a different address while testing Day3.
export const DAY3_FROM = defineSecret('DAY3_FROM');
// Signing secret for the Day3 → day3Webhook endpoint (`whsec_…`). Created with
// the endpoint in the Day3 dashboard (API keys → Webhooks) and set via
// `firebase functions:secrets:set DAY3_WEBHOOK_SECRET`. Day3 shows it once.
export const DAY3_WEBHOOK_SECRET = defineSecret('DAY3_WEBHOOK_SECRET');
export const CLERK_SECRET_KEY_PROD = defineSecret('CLERK_SECRET_KEY_PROD');
export const CLERK_SECRET_KEY_DEV = defineSecret('CLERK_SECRET_KEY_DEV');
export const TWILIO_ACCOUNT_SID = defineSecret('TWILIO_ACCOUNT_SID');
export const TWILIO_AUTH_TOKEN = defineSecret('TWILIO_AUTH_TOKEN');
export const TWILIO_FROM_NUMBER = defineSecret('TWILIO_FROM_NUMBER');
export const TWILIO_MESSAGING_SERVICE_SID = defineSecret('TWILIO_MESSAGING_SERVICE_SID');
// Meta WhatsApp Cloud API (WhatsApp alerts). A permanent System User token with
// whatsapp_business_messaging, and the Phone Number ID (not the phone number)
// from WhatsApp Manager. Both hold the placeholder 'unset' until the WhatsApp
// Business Account is live; WhatsApp stays dark while either is unset. After a
// `secrets:set`, redeploy every function that binds them (see memory on pinned
// secret versions), and put the same values in each VPS .env.
export const WHATSAPP_ACCESS_TOKEN = defineSecret('WHATSAPP_ACCESS_TOKEN');
export const WHATSAPP_PHONE_NUMBER_ID = defineSecret('WHATSAPP_PHONE_NUMBER_ID');
// Telegram bot token from @BotFather (alert-telegram.ts). The same value goes in
// each VPS .env as TELEGRAM_BOT_TOKEN. The webhook's secret_token is derived from
// it, so there is no second secret to pay for.
export const TELEGRAM_BOT_TOKEN = defineSecret('TELEGRAM_BOT_TOKEN');
// Cloudflare API token for Cloudflare for SaaS custom hostnames (custom status
// page domains, cloudflare-saas.ts). Scoped to the exit1.dev zone: SSL and
// Certificates Edit, Zone Read. The reconciler runs on the VPS, so the same
// value goes in each VPS .env as CLOUDFLARE_SAAS_API_TOKEN. Rotating it needs a
// redeploy of every function that binds it (Gen2 pins secret versions).
export const CLOUDFLARE_SAAS_API_TOKEN = defineSecret('CLOUDFLARE_SAAS_API_TOKEN');
// Signs the unsubscribe links in SLA report emails (HMAC over report id and
// recipient). The monthly email job runs on the VPS cron, so the same value
// goes in each VPS .env as SLA_UNSUBSCRIBE_SECRET. Rotating it invalidates
// links in emails already sent, and needs a redeploy of every bound function.
export const SLA_UNSUBSCRIBE_SECRET = defineSecret('SLA_UNSUBSCRIBE_SECRET');
export const VPS_MANUAL_CHECK_SECRET = defineSecret('VPS_MANUAL_CHECK_SECRET');
// Shared secret for the probe generator endpoint (probe PLAN.md §6). probe signs
// every request as HMAC-SHA256(secret, timestamp + "." + rawBody), and probe
// calls the function's own URL directly, which is publicly reachable, so the
// signature is the entire gate. Same value as PROBE_HMAC_SECRET in probe's own
// .env; a mismatch makes every call 401. Set with
// `firebase functions:secrets:set PROBE_HMAC_SECRET`, then REDEPLOY the
// function -- a secret only reaches a function on its next deploy.
export const PROBE_HMAC_SECRET = defineSecret('PROBE_HMAC_SECRET');

export const getResendCredentials = () => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' ? value.trim() : undefined;

  let apiKey: string | undefined;
  try {
    apiKey = sanitize(RESEND_API_KEY.value());
  } catch {
    apiKey = sanitize(process.env.RESEND_API_KEY);
  }

  let fromAddress: string | undefined;
  try {
    fromAddress = sanitize(RESEND_FROM.value());
  } catch {
    fromAddress = sanitize(process.env.RESEND_FROM);
  }

  return {
    apiKey,
    fromAddress: fromAddress || 'Exit1.dev <alerts@updates.exit1.dev>',
  };
};

/**
 * Clerk secret for server-side user lookups. Production first, then the dev
 * instance, then the env fallback used by local scripts. Every function that
 * needs Clerk should read it from here rather than carrying its own try/catch
 * ladder: when a secret is rotated (Gen2 pins versions, so that means a
 * redeploy) this is the one place that has to be right.
 */
export const getClerkSecretKey = (): string | undefined => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

  for (const secret of [CLERK_SECRET_KEY_PROD, CLERK_SECRET_KEY_DEV]) {
    try {
      const v = sanitize(secret.value());
      if (v) return v;
    } catch {
      // Not bound to this function; try the next source.
    }
  }
  return sanitize(process.env.CLERK_SECRET_KEY_PROD);
};

export const getDay3ApiKey = (): string | undefined => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

  try {
    return sanitize(DAY3_API_KEY.value());
  } catch {
    return sanitize(process.env.DAY3_API_KEY);
  }
};

/**
 * Credentials for transactional sending via Day3. The From address defaults to
 * whatever Resend sends as, so flipping the provider is invisible to the
 * recipient — provided the same domain is verified on both sides.
 */
export const getDay3EmailCredentials = () => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

  let fromAddress: string | undefined;
  try {
    fromAddress = sanitize(DAY3_FROM.value());
  } catch {
    fromAddress = sanitize(process.env.DAY3_FROM);
  }

  return {
    apiKey: getDay3ApiKey(),
    fromAddress: fromAddress || getResendCredentials().fromAddress,
  };
};

export const getWhatsAppCredentials = () => {
  const sanitize = (value?: string | null) => {
    const v = typeof value === 'string' ? value.trim() : undefined;
    return v && v !== 'unset' ? v : undefined;
  };

  let accessToken: string | undefined;
  try {
    accessToken = sanitize(WHATSAPP_ACCESS_TOKEN.value());
  } catch {
    accessToken = sanitize(process.env.WHATSAPP_ACCESS_TOKEN);
  }

  let phoneNumberId: string | undefined;
  try {
    phoneNumberId = sanitize(WHATSAPP_PHONE_NUMBER_ID.value());
  } catch {
    phoneNumberId = sanitize(process.env.WHATSAPP_PHONE_NUMBER_ID);
  }

  return { accessToken, phoneNumberId };
};

export const isWhatsAppConfigured = (): boolean => {
  const { accessToken, phoneNumberId } = getWhatsAppCredentials();
  return Boolean(accessToken && phoneNumberId);
};

export const getTwilioCredentials = () => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' ? value.trim() : undefined;

  let accountSid: string | undefined;
  try {
    accountSid = sanitize(TWILIO_ACCOUNT_SID.value());
  } catch {
    accountSid = sanitize(process.env.TWILIO_ACCOUNT_SID);
  }

  let authToken: string | undefined;
  try {
    authToken = sanitize(TWILIO_AUTH_TOKEN.value());
  } catch {
    authToken = sanitize(process.env.TWILIO_AUTH_TOKEN);
  }

  let fromNumber: string | undefined;
  try {
    fromNumber = sanitize(TWILIO_FROM_NUMBER.value());
  } catch {
    fromNumber = sanitize(process.env.TWILIO_FROM_NUMBER);
  }

  let messagingServiceSid: string | undefined;
  try {
    messagingServiceSid = sanitize(TWILIO_MESSAGING_SERVICE_SID.value());
  } catch {
    messagingServiceSid = sanitize(process.env.TWILIO_MESSAGING_SERVICE_SID);
  }

  return {
    accountSid,
    authToken,
    fromNumber,
    messagingServiceSid,
  };
};

export const getCloudflareSaasToken = (): string | undefined => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  try {
    const v = sanitize(CLOUDFLARE_SAAS_API_TOKEN.value());
    if (v) return v;
  } catch {
    // Not bound to this function (the VPS cron host); use the env.
  }
  return sanitize(process.env.CLOUDFLARE_SAAS_API_TOKEN);
};

export const getSlaUnsubscribeSecret = (): string | undefined => {
  const sanitize = (value?: string | null) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  try {
    const v = sanitize(SLA_UNSUBSCRIBE_SECRET.value());
    if (v) return v;
  } catch {
    // Not bound to this function (the VPS cron host); use the env.
  }
  return sanitize(process.env.SLA_UNSUBSCRIBE_SECRET);
};
