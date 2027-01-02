/**
 * Which email contacts go with a deleted account. Pure rules; the IO is in
 * contact-erasure.ts.
 *
 * A contact is keyed by an address, not by an account, so an address has to be
 * shown to be the deleted user's. That is the case when Clerk named it as their
 * address before the deletion (`own`), or when the contact carries the day they
 * signed up. Every other address in their alert settings can be a colleague or
 * a mailing list, and is left alone.
 */

import { normalizeEmail } from "./email-suppression-policy";

/** An address that may belong to a deleted account. */
export interface ErasureAddress {
  email: string;
  /** True when we know it was the address of this account. */
  own: boolean;
}

/** What one email provider holds for an address. Null when it holds nothing. */
export interface ProviderContact {
  unsubscribed: boolean;
  /** The day the account was made, "2026-12-30", when the contact has it. */
  signupDay: string | null;
}

export type ErasureDecision =
  | { action: "erase"; keepOptOut: boolean }
  /** Ask again on the next run. */
  | { action: "wait" }
  /** Not ours to erase. Stop asking. */
  | { action: "drop"; reason: "somebody_has_it" | "not_shown_to_be_theirs" };

/**
 * How long an address that somebody still has is asked about again. Clerk's
 * search can lag just behind a deletion. After that it belongs to a person who
 * has an account, for example one who signed up again.
 */
export const IN_USE_WAIT_MS = 3 * 24 * 60 * 60 * 1000;

/** More addresses than this are an alert list, not one person. */
export const MAX_ERASURE_ADDRESSES = 20;

const normalize = (email: unknown): string => (typeof email === "string" ? normalizeEmail(email) : "");

/** One entry per address, lower case, `own` first. */
export function collectErasureAddresses(own: unknown[], recipients: unknown[]): ErasureAddress[] {
  const found = new Map<string, boolean>();
  for (const email of own.map(normalize)) if (email.includes("@")) found.set(email, true);
  for (const email of recipients.map(normalize)) if (email.includes("@") && !found.has(email)) found.set(email, false);
  return [...found].map(([email, isOwn]) => ({ email, own: isOwn })).slice(0, MAX_ERASURE_ADDRESSES);
}

export function decideErasure(input: {
  address: ErasureAddress;
  /** Any user in any Clerk instance has the address. */
  inUse: boolean;
  /** The day the deleted account was made, when known. */
  signupDay: string | null;
  contacts: Array<ProviderContact | null>;
  ageMs: number;
}): ErasureDecision {
  const { address, inUse, signupDay, contacts, ageMs } = input;
  if (inUse) {
    return address.own && ageMs < IN_USE_WAIT_MS ? { action: "wait" } : { action: "drop", reason: "somebody_has_it" };
  }
  const sameDay = signupDay !== null && contacts.some((c) => c?.signupDay === signupDay);
  if (!address.own && !sameDay) return { action: "drop", reason: "not_shown_to_be_theirs" };
  return { action: "erase", keepOptOut: contacts.some((c) => c?.unsubscribed === true) };
}
