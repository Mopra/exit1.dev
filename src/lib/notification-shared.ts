import type { WebhookEvent } from '../api/types';
import { AlertCircle, AlertTriangle, CheckCircle, Clock, RefreshCw } from 'lucide-react';
import { eventAllowedForCheck, type GateSettings } from '../../functions/src/email-gate';

export const ALL_NOTIFICATION_EVENTS: { value: WebhookEvent; label: string; icon: typeof AlertCircle }[] = [
  { value: 'website_down', label: 'Down', icon: AlertTriangle },
  { value: 'website_up', label: 'Up', icon: CheckCircle },
  { value: 'ssl_error', label: 'SSL Error', icon: AlertCircle },
  { value: 'ssl_warning', label: 'SSL Warning', icon: AlertCircle },
  { value: 'domain_expiring', label: 'Domain Expiring', icon: Clock },
  { value: 'domain_expired', label: 'Domain Expired', icon: AlertTriangle },
  { value: 'domain_renewed', label: 'Domain Renewed', icon: RefreshCw },
];

export const DEFAULT_NOTIFICATION_EVENTS: WebhookEvent[] = [
  'website_down', 'website_up', 'ssl_error', 'ssl_warning',
  'domain_expiring', 'domain_expired', 'domain_renewed',
];

// SMS leaves out recovery texts. Every text is paid for, and UP was half of all
// sends; "it's back" can wait for email. Users can still tick Up themselves.
export const SMS_DEFAULT_NOTIFICATION_EVENTS: WebhookEvent[] =
  DEFAULT_NOTIFICATION_EVENTS.filter((e) => e !== 'website_up');

export type NotificationPendingOverride = {
  enabled?: boolean | null;
  events?: WebhookEvent[] | null;
  recipients?: string[] | null;
};

// ---------------------------------------------------------------------------
// WhatsApp numbers
// ---------------------------------------------------------------------------

/** Country codes Meta's WhatsApp Business platform cannot deliver to (sanctions). */
export const WHATSAPP_BLOCKED_PREFIXES = ['+53', '+98', '+850', '+963'];

/**
 * Client-side mirror of the backend check in functions/src/sms.ts: E.164, and
 * any country except Cuba, Iran, North Korea and Syria. Country codes are
 * prefix-free, so a plain startsWith is exact. Returns an error message, or
 * null when the number is fine.
 */
export function whatsappNumberError(raw: string): string | null {
  const phone = raw.trim();
  if (!/^\+[1-9]\d{6,14}$/.test(phone)) {
    return 'Use E.164 format, e.g. +27821234567.';
  }
  if (WHATSAPP_BLOCKED_PREFIXES.some((p) => phone.startsWith(p))) {
    return 'WhatsApp alerts are not available in Cuba, Iran, North Korea or Syria.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// SMS destinations
// ---------------------------------------------------------------------------

// Client-side mirror of functions/src/sms-countries.ts, so the SMS page can
// flag a number we do not text and offer WhatsApp for it. Change both together.
const SMS_ALLOWED_PREFIXES = [
  '+30', '+31', '+33', '+34', '+36', '+39', '+40', '+41', '+43',
  '+44', '+45', '+46', '+47', '+48', '+49',
  '+351', '+352', '+353', '+354', '+356', '+357', '+358', '+359',
  '+370', '+371', '+372', '+385', '+386', '+420', '+421', '+423',
];
const SMS_NANP_BLOCKED_AREA_CODES = new Set([
  '242', '246', '264', '268', '284', '345', '441', '473', '649', '658',
  '664', '721', '758', '767', '784', '809', '829', '849', '868', '869', '876',
]);

const compactPhone = (raw: string): string => raw.trim().replace(/[\s()-]/g, '');

/**
 * True for a complete phone number in a country we do not send SMS to. False
 * while the number is still being typed, so the hint does not flicker.
 */
export function isSmsUnsupportedNumber(raw: string): boolean {
  const p = compactPhone(raw);
  if (!/^\+\d{8,15}$/.test(p)) return false;
  // +1 is only judged once all ten digits are there, or every US number
  // would be flagged while it is typed.
  if (p.startsWith('+1')) {
    return /^\+1\d{10}$/.test(p) && SMS_NANP_BLOCKED_AREA_CODES.has(p.slice(2, 5));
  }
  return !SMS_ALLOWED_PREFIXES.some((prefix) => p.startsWith(prefix));
}

// Country codes where people often keep the 0 they dial at home (+81 070...).
// National numbers there never start with 0, so dropping it is safe. Italy
// (+39) is left out on purpose: its landlines keep the 0.
const TRUNK_ZERO_COUNTRY_CODES = ['27', '32', '44', '49', '55', '61', '64', '81', '91'];

/** The same number in the form WhatsApp expects: no spaces, no stray 0. */
export function toWhatsappNumber(raw: string): string {
  const p = compactPhone(raw);
  for (const cc of TRUNK_ZERO_COUNTRY_CODES) {
    if (p.startsWith(`+${cc}0`)) return `+${cc}${p.slice(cc.length + 2)}`;
  }
  return p;
}

// ---------------------------------------------------------------------------
// Delivery gate
// ---------------------------------------------------------------------------

// The rules live in functions/src/email-gate.ts and check-coverage.ts, which the
// alert path and the app share. Nothing is mirrored here.
export type { GateSettings };

/** Stands in for a check that does not exist yet. The id never matches a per-check entry. */
export const NEW_CHECK = { id: '__new_check__', folder: null };

/**
 * Would a check created right now be covered? Used by onboarding to decide whether
 * to show the alert step.
 */
export function coversNewChecks(settings: GateSettings | null | undefined, event: WebhookEvent): boolean {
  return eventAllowedForCheck(settings, NEW_CHECK, event);
}

export type NotificationUsageWindow = {
  count: number;
  max: number;
  windowStart: number;
  windowEnd: number;
};

export type NotificationUsage = {
  hourly: NotificationUsageWindow;
  monthly: NotificationUsageWindow;
};
