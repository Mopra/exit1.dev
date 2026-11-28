import type { WebhookEvent } from '../api/types';
import { AlertCircle, AlertTriangle, CheckCircle, Clock, RefreshCw } from 'lucide-react';
import { getAncestorPaths } from './folder-utils';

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

/** Just enough of a settings document to answer the gate question. */
export type GateSettings = {
  enabled?: boolean;
  recipient?: string;
  recipients?: string[];
  /** SMS settings only: WhatsApp is a second transport of the same text channel. */
  whatsappRecipients?: string[];
  events?: WebhookEvent[];
  perCheck?: Record<string, { enabled?: boolean; events?: WebhookEvent[]; recipients?: string[] }>;
  perFolder?: Record<string, { enabled?: boolean; events?: WebhookEvent[]; recipients?: string[] }>;
  checkFilter?: { mode?: 'all' | 'include'; defaultEvents?: WebhookEvent[] };
};

/**
 * Folder inheritance: exact match first, then the nearest parent. Built on the
 * canonical folder-path helpers so this read side agrees with the Emails page's
 * write side about what a path's ancestors are.
 */
function resolvePerFolderEntry(settings: GateSettings, folder?: string | null) {
  if (!folder || !settings.perFolder) return undefined;
  const exact = settings.perFolder[folder];
  if (exact) return exact;
  // getAncestorPaths is outermost-first; the gate wants nearest-first.
  for (const ancestor of getAncestorPaths(folder).reverse()) {
    const entry = settings.perFolder[ancestor];
    if (entry) return entry;
  }
  return undefined;
}

/** Non-empty, trimmed recipients only, so `['']` does not count as an address. */
const usable = (list?: string[]) => (list ?? []).map((r) => r.trim()).filter(Boolean);

/**
 * Would this channel actually deliver `event` for this check?
 *
 * Mirrors the server gate in `functions/src/email-gate.ts` (`eventAllowedForCheck`).
 * Kept in step by hand: if the precedence rules change on one side they must change
 * on the other, or the UI will claim coverage the alert path does not honour.
 *
 * The trap this exists to surface: `checkFilter.mode` used to default to `'include'`,
 * so a settings document with a valid recipient and every event ticked still
 * delivered nothing until checks were individually enabled or the mode was switched
 * to 'all'.
 */
export function willDeliver(
  settings: GateSettings | null | undefined,
  check: { id: string; folder?: string | null },
  event: WebhookEvent,
): boolean {
  if (!settings) return false;
  if (settings.enabled === false) return false;

  const perCheck = settings.perCheck?.[check.id];
  // Folder recipients count whether or not the check has its own entry; the
  // per-check entry decides whether to send, not who else is copied. This used to
  // be gated on `!perCheck`, which disagreed with the server and showed the
  // "nobody will be told" banner to users who were covered via a folder address.
  const folderEntry = resolvePerFolderEntry(settings, check.folder);
  // A phone number in a country we do not text is saved but never sent to, so
  // it must not count as coverage. Email addresses pass this filter untouched.
  const globalRecipients = (usable(settings.recipients).length
    ? usable(settings.recipients)
    : usable(settings.recipient ? [settings.recipient] : [])
  ).filter((r) => !isSmsUnsupportedNumber(r));
  const recipientCount =
    globalRecipients.length
    + usable(perCheck?.recipients).length
    + usable(folderEntry?.recipients).length
    + usable(settings.whatsappRecipients).length;
  if (recipientCount === 0) return false;

  const globalAllows = (settings.events ?? []).includes(event);

  const perCheckEnabled = perCheck && 'enabled' in perCheck ? perCheck.enabled : undefined;
  if (perCheckEnabled === true) return perCheck?.events ? perCheck.events.includes(event) : globalAllows;
  if (perCheckEnabled === false) return false;

  // Folder enabled/events only apply when the check has no entry of its own.
  const perFolder = !perCheck ? folderEntry : undefined;
  const perFolderEnabled = perFolder && 'enabled' in perFolder ? perFolder.enabled : undefined;
  if (perFolderEnabled === true) return perFolder?.events ? perFolder.events.includes(event) : globalAllows;
  if (perFolderEnabled === false) return false;

  if (settings.checkFilter?.mode === 'all') {
    const defaults = settings.checkFilter.defaultEvents;
    return defaults ? defaults.includes(event) : globalAllows;
  }
  return false;
}

/**
 * Would a check created right now be covered? Used by onboarding to decide whether
 * to show the alert step. A synthetic id never matches a per-check entry, so this
 * is exactly "does the document cover checks by default", which is the question.
 */
export function coversNewChecks(settings: GateSettings | null | undefined, event: WebhookEvent): boolean {
  return willDeliver(settings, { id: '__new_check__', folder: null }, event);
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
