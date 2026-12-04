// Shared validation for the alert settings callables (email.ts, sms.ts).
// Pure: no Firestore, so it is unit-testable.

import { HttpsError } from "firebase-functions/v2/https";

/** Email addresses an account may alert in its main list. Matches the public API. */
export const MAX_EMAIL_RECIPIENTS = 10;
/** Extra addresses on one check or one folder. */
export const MAX_EMAIL_OVERRIDE_RECIPIENTS = 10;
/** Phone numbers per channel (SMS, WhatsApp). Numbers are not verified, so keep it short. */
export const MAX_SMS_NUMBERS = 5;

const MAX_EVENTS = 20;
const EVENT_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;

// Deliberately permissive: exactly one @, something before it, a dot in the
// domain. Apostrophes (o'brien@) and non-ASCII domains (IDN) are real
// addresses and must pass. What is refused is only what could smuggle a second
// address or a header line into a send: whitespace, angle brackets, commas,
// semicolons and double quotes here, control characters in hasControlChars.
const EMAIL_PATTERN = /^[^\s@<>",;]+@[^\s@<>",;.]+(?:\.[^\s@<>",;.]+)+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_RECIPIENT_LENGTH = 320;
// A display name may not hold anything that could start another address.
const DISPLAY_NAME_FORBIDDEN = /[@<>,;]/;

/** True when the string holds a C0 control character or DEL. */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isValidEmailAddress(value: string): boolean {
  return value.length <= MAX_EMAIL_LENGTH && !hasControlChars(value) && EMAIL_PATTERN.test(value);
}

/**
 * A recipient as stored in settings: a bare address, or the
 * `Display Name <address>` form that older settings already hold.
 */
export function isValidEmailRecipient(value: string): boolean {
  if (value.length > MAX_RECIPIENT_LENGTH || hasControlChars(value)) return false;
  const angled = value.match(/^([^<>]*)<([^<>]*)>$/);
  if (!angled) return isValidEmailAddress(value);
  return !DISPLAY_NAME_FORBIDDEN.test(angled[1]) && isValidEmailAddress(angled[2].trim());
}

/**
 * Event names from untrusted input: strings shaped like an event key, deduped
 * and capped. Unknown names are kept (the senders ignore them) so a newer
 * client is never broken by an older backend; anything that is not a short
 * identifier is dropped.
 */
export function sanitizeAlertEvents(events: unknown): string[] {
  if (!Array.isArray(events)) return [];
  const out = new Set<string>();
  for (const raw of events) {
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (EVENT_PATTERN.test(value)) out.add(value);
    if (out.size >= MAX_EVENTS) break;
  }
  return Array.from(out);
}

/**
 * Trim, validate and dedupe a recipient list. Throws on a bad address.
 *
 * `existing` is the list already stored in the same place. An entry it holds
 * is accepted unchanged whatever its shape: the app resends the whole list on
 * every save, so validating stored entries would lock a user with one odd
 * address out of every later change.
 */
export function sanitizeEmailRecipients(recipients: unknown, existing: readonly unknown[] = []): string[] {
  if (!Array.isArray(recipients)) return [];
  const stored = new Set<string>();
  for (const e of existing) {
    if (typeof e === "string" && e.trim()) stored.add(e.trim().toLowerCase());
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of recipients) {
    if (typeof raw !== "string") continue;
    const value = raw.trim();
    if (!value) continue;
    if (!stored.has(value.toLowerCase()) && !isValidEmailRecipient(value)) {
      throw new HttpsError("invalid-argument", `"${value.slice(0, 80)}" is not a valid email address`);
    }
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * Enforce a recipient cap. A list that was already over the cap before the cap
 * existed may stay or shrink, but not grow.
 */
export function assertRecipientCount(next: number, cap: number, existing: number, noun: string): void {
  if (next <= cap) return;
  if (next <= existing) return;
  throw new HttpsError("invalid-argument", `You can add up to ${cap} ${noun}.`);
}

/**
 * Events from a per-check or per-folder override. `undefined` (leave alone)
 * and `null` (clear) pass through.
 */
export function sanitizeOptionalEvents(events: unknown): string[] | null | undefined {
  if (events === undefined || events === null) return events as null | undefined;
  if (!Array.isArray(events)) {
    throw new HttpsError("invalid-argument", "events must be an array when provided");
  }
  return sanitizeAlertEvents(events);
}

/**
 * Recipients from a per-check or per-folder override, validated and capped.
 * `undefined` (leave alone) and `null` (clear) pass through. `existing` is the
 * override list already stored: its entries are accepted unchanged, and a list
 * already over the cap may stay or shrink, but not grow.
 */
export function sanitizeOptionalRecipients(
  recipients: unknown,
  cap: number,
  existing: readonly unknown[] = [],
): string[] | null | undefined {
  if (recipients === undefined || recipients === null) return recipients as null | undefined;
  if (!Array.isArray(recipients)) {
    throw new HttpsError("invalid-argument", "recipients must be an array when provided");
  }
  const clean = sanitizeEmailRecipients(recipients, existing);
  if (clean.length > cap && clean.length > existing.length) {
    throw new HttpsError("invalid-argument", `You can add up to ${cap} email addresses here.`);
  }
  return clean;
}
