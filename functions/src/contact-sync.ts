// ============================================================================
// DUAL-PROVIDER CONTACT SYNC
//
// Single entry point for "this user's marketing contact data changed". Fans out
// to Resend and Day3 independently: one provider failing never affects the
// other, and neither ever fails the user-facing operation that triggered it.
//
// Resend remains authoritative. Day3 is additive during the migration.
//
// Deliberately NOT fanned out:
//   - Automation events (triggerResendEvent). Day3 v1 has no events API, so
//     lifecycle automations stay Resend-only.
//   - Topic opt-in. Day3's topics were created with default_subscribed: true,
//     so new contacts are subscribed without a per-contact write.
// ============================================================================

import * as logger from "firebase-functions/logger";
import { Resend } from "resend";
import { sleep } from "./contact-model";
import { deleteResendContact, RESEND_RATE_LIMIT_MS, upsertContactProperties } from "./resend-sync";
import { deleteDay3Contact, upsertDay3Contact } from "./day3-sync";

export interface ProviderResult {
  attempted: boolean;
  success: boolean;
  error?: string;
}

export interface ContactSyncResult {
  resend: ProviderResult;
  day3: ProviderResult;
}

export interface ContactSyncInput {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  properties: Record<string, string>;
  resendApiKey?: string;
  day3ApiKey?: string;
  /** Included in logs so failures are traceable to a user. */
  userId?: string;
}

const skipped: ProviderResult = { attempted: false, success: false };

/**
 * Push a user's contact properties to both providers.
 *
 * Never throws — every failure is captured per provider and logged. Callers
 * that need to know whether to stamp a sync timestamp should check the
 * individual results.
 */
export async function syncContactToProviders(
  input: ContactSyncInput,
): Promise<ContactSyncResult> {
  const { email, firstName, lastName, properties, userId } = input;

  const [resendResult, day3Result] = await Promise.all([
    syncToResend(input),
    syncToDay3(input),
  ]);

  if (!resendResult.success && resendResult.attempted) {
    logger.warn("Resend contact sync failed", { userId, email, error: resendResult.error });
  }
  if (!day3Result.success && day3Result.attempted) {
    logger.warn("Day3 contact sync failed", { userId, email, error: day3Result.error });
  }
  if (resendResult.success && day3Result.success) {
    logger.debug("Contact synced to both providers", {
      userId, email, propertyCount: Object.keys(properties).length,
      firstName: Boolean(firstName), lastName: Boolean(lastName),
    });
  }

  return { resend: resendResult, day3: day3Result };
}

async function syncToResend(input: ContactSyncInput): Promise<ProviderResult> {
  if (!input.resendApiKey) return skipped;
  try {
    const resend = new Resend(input.resendApiKey);
    const result = await upsertContactProperties(
      resend,
      input.email,
      input.properties,
      { firstName: input.firstName, lastName: input.lastName },
    );
    return { attempted: true, success: result.success, error: result.error };
  } catch (err) {
    return {
      attempted: true,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function syncToDay3(input: ContactSyncInput): Promise<ProviderResult> {
  if (!input.day3ApiKey) return skipped;
  try {
    const result = await upsertDay3Contact(input.day3ApiKey, {
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      attributes: input.properties,
    });
    return { attempted: true, success: result.success, error: result.error };
  } catch (err) {
    return {
      attempted: true,
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** A failed delete would leave a name and an address behind, so it is tried again. */
const DELETE_ATTEMPTS = 3;

async function eraseContact(
  provider: "Resend" | "Day3",
  apiKey: string | undefined,
  remove: (apiKey: string) => Promise<{ success: boolean; error?: string }>,
  userId?: string,
): Promise<ProviderResult> {
  if (!apiKey) return skipped;
  let error: string | undefined;
  for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(RESEND_RATE_LIMIT_MS);
    try {
      const result = await remove(apiKey);
      if (result.success) return { attempted: true, success: true };
      error = result.error;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  logger.error(`${provider} contact of a deleted account is still there`, { userId, error });
  return { attempted: true, success: false, error };
}

/**
 * Remove a deleted user's contact from both email providers. Never throws: the
 * account is gone by now, and a failure is logged as an error with the user id.
 */
export async function deleteContactFromProviders(input: {
  email: string;
  resendApiKey: string | undefined;
  day3ApiKey: string | undefined;
  userId?: string;
}): Promise<ContactSyncResult> {
  const { email, userId } = input;
  const [resend, day3] = await Promise.all([
    eraseContact("Resend", input.resendApiKey, (key) => deleteResendContact(key, email), userId),
    eraseContact("Day3", input.day3ApiKey, (key) => deleteDay3Contact(key, email), userId),
  ]);
  return { resend, day3 };
}
