/**
 * The rules for editing a stored check.
 *
 * Pure: no Firestore, no HTTP. The `updateCheck` callable reads the facts and
 * calls these in order. Four of its reads depend on what an earlier rule
 * found, so the rules come in stages, and each stage says whether the next
 * read is needed:
 *
 *   refuseUpdateInput    before the check is read
 *   startCheckUpdate     says whether the caller must be an admin (one lookup)
 *   resolveUpdateTarget  says whether the url moves (the URL index reads) and
 *                        which regions are at stake (the plan lookup)
 *   planCheckUpdate      the fields to write; `publicRequest` asks for the
 *                        second admin lookup
 *   updatePayload        the document update itself
 */
import { CONFIG, TIER_LIMITS, type Tier } from "./config";
import { getDefaultHttpMethod } from "./check-defaults";
import { validateCheckName } from "./check-name";
import { NO_KNOWN_DNS_RECORD_TYPE, readDnsRecordTypes, refuseCheckUpdate } from "./check-limits-policy";
import {
  namesPublicFields,
  newDnsMonitoring,
  readPublicFields,
  readRedirectValidation,
  refusal,
  refuseMaxRedirects,
  refuseSeverity,
  type Refusal,
} from "./check-field-rules";
import type { CheckType } from "./check-helpers";
import type { CheckRegion } from "./check-region";

/** The update as the client sent it. Nothing in it has been checked yet. */
export interface CheckUpdateInput {
  url?: unknown;
  name?: unknown;
  checkFrequency?: unknown;
  type?: unknown;
  httpMethod?: unknown;
  expectedStatusCodes?: unknown;
  requestHeaders?: unknown;
  requestBody?: unknown;
  responseValidation?: unknown;
  redirectValidation?: unknown;
  maxRedirects?: unknown;
  immediateRecheckEnabled?: unknown;
  downConfirmationAttempts?: unknown;
  peerConfirmDisabled?: unknown;
  responseTimeLimit?: unknown;
  cacheControlNoCache?: unknown;
  ignoreSslErrors?: unknown;
  checkRegionOverride?: unknown;
  pingPackets?: unknown;
  dnsRecordTypes?: unknown;
  timezone?: unknown;
  severity?: unknown;
  public?: unknown;
  publicSlug?: unknown;
}

/** The stored check document. The rules read its fields loosely, as they always have. */
export type StoredCheck = Record<string, unknown>;

/** The stored type and the type the check has after the update, both normalised. */
export interface UpdateTypes {
  existingType: CheckType;
  targetType: CheckType;
}

/** Stands in the planned fields for "delete this field". The handler swaps in Firestore's own marker. */
export const DELETE_FIELD: unique symbol = Symbol("delete field");

const VALID_REGIONS: CheckRegion[] = ["vps-eu-1", "vps-us-1"];
const REST_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
const BODY_METHODS = ["POST", "PUT", "PATCH"];

// ── Stage 1: the request alone ──────────────────────────────────────────────

/** Why the request is refused before the check is even read, or null. */
export const refuseUpdateInput = (input: CheckUpdateInput): Refusal | null => {
  const { checkRegionOverride, responseTimeLimit, downConfirmationAttempts, maxRedirects, severity } = input;

  // What is stored for the region is decided later, once it is known whether
  // the update touches the probe at all.
  if (checkRegionOverride !== undefined && checkRegionOverride !== null) {
    if (!VALID_REGIONS.includes(checkRegionOverride as CheckRegion)) {
      return refusal("invalid-argument", `Invalid region. Must be one of: ${VALID_REGIONS.join(", ")}`);
    }
  }

  if (responseTimeLimit !== undefined && responseTimeLimit !== null) {
    if (typeof responseTimeLimit !== "number" || !Number.isFinite(responseTimeLimit) || responseTimeLimit <= 0) {
      return refusal("invalid-argument", "Response time limit must be a positive number in milliseconds");
    }
    if (responseTimeLimit > CONFIG.RESPONSE_TIME_LIMIT_MAX_MS) {
      return refusal("invalid-argument", `Response time limit cannot exceed ${CONFIG.RESPONSE_TIME_LIMIT_MAX_MS}ms`);
    }
  }

  if (downConfirmationAttempts !== undefined && downConfirmationAttempts !== null) {
    if (typeof downConfirmationAttempts !== "number" || !Number.isFinite(downConfirmationAttempts)) {
      return refusal("invalid-argument", "Down confirmation attempts must be a number");
    }
    if (downConfirmationAttempts < 1 || downConfirmationAttempts > 99) {
      return refusal("invalid-argument", "Down confirmation attempts must be between 1 and 99");
    }
  }

  return refuseMaxRedirects(maxRedirects) ?? refuseSeverity(severity);
};

// ── Stage 2: the name and the plan ──────────────────────────────────────────

export interface UpdateStart {
  ok: true;
  /** The name the check has after the update. */
  name: unknown;
  /** Set when only an admin may make this update: the refusal for everyone else. */
  adminOnly: Refusal | null;
}

export const startCheckUpdate = (
  stored: StoredCheck,
  input: CheckUpdateInput,
  facts: UpdateTypes & { tier: Tier },
): Refusal | UpdateStart => {
  const { existingType, targetType, tier } = facts;
  const rawName = input.name;

  // The name is validated only when it changes. Clients resend the stored
  // name with every save, and a name that predates the rules (too long, a
  // stray control character) must not block an unrelated edit.
  const storedName = typeof stored.name === "string" ? stored.name : "";
  const nameUnchanged =
    rawName === undefined || rawName === null ||
    (typeof rawName === "string" && (rawName === storedName || rawName.trim() === storedName.trim()));
  let name = stored.name;
  if (!nameUnchanged) {
    const nameCheck = validateCheckName(rawName);
    if (!nameCheck.ok) return refusal("invalid-argument", nameCheck.reason);
    // An empty name keeps the stored one.
    name = nameCheck.name ?? stored.name;
  }

  // Plan rules for the type and interval, held only against what changes.
  const planRefusal = refuseCheckUpdate(
    { type: existingType, checkFrequency: stored.checkFrequency },
    { type: targetType, checkFrequency: input.checkFrequency },
    tier,
  );
  if (planRefusal) return refusal(planRefusal.code, planRefusal.reason);

  // LLM checks are in admin-only preview: setting the type and keeping it are both gated.
  const adminOnly = targetType === "llm"
    ? refusal("permission-denied", "LLM checks are currently in admin-only preview.")
    : null;

  return { ok: true, name, adminOnly };
};

// ── Stage 3: the type, the url and what the probe does ──────────────────────

export interface UpdateTarget {
  ok: true;
  /** The url the check has after the update. */
  url: unknown;
  /** The url differs from the stored one: the URL index has to be asked about a duplicate. */
  urlDiffers: boolean;
  typeChanged: boolean;
  /** The update changes what the probe does or when it runs. */
  probeChanged: boolean;
  /**
   * The regions at stake when the plan has no region choice and the update
   * names a region or changes the probe. Null when the region is not in
   * question, and then nobody needs to be sure of the plan.
   */
  regionsAtStake: unknown[] | null;
}

export const resolveUpdateTarget = (
  stored: StoredCheck,
  input: CheckUpdateInput,
  /** `heartbeatUrl`: the stored check's ping url, when the target type is heartbeat. */
  facts: UpdateTypes & { tier: Tier; heartbeatUrl: string | null },
): Refusal | UpdateTarget => {
  const { existingType, targetType, tier, heartbeatUrl } = facts;
  const { url, httpMethod, requestBody, expectedStatusCodes, checkRegionOverride } = input;

  // Domain-only checks have a synthetic URL and only meaningful settings are
  // name and alert thresholds. Type changes into or out of `domain` would
  // leave the row in an inconsistent state, so reject them.
  if (existingType === "domain" && targetType !== "domain") {
    return refusal(
      "failed-precondition",
      "Domain-only checks can't be converted to another type. Delete and re-create instead.",
    );
  }
  if (existingType !== "domain" && targetType === "domain") {
    return refusal(
      "failed-precondition",
      "A check can't be converted into a domain-only check. Create a new domain entry instead.",
    );
  }

  // A heartbeat needs the ping token that only create hands out.
  if (targetType === "heartbeat" && existingType !== "heartbeat" && !heartbeatUrl) {
    return refusal(
      "failed-precondition",
      "A check can't be converted into a heartbeat check. Create a new heartbeat check instead.",
    );
  }

  // Domain-only checks have a synthetic URL keyed off the registered domain;
  // the user can't change the domain via update (delete + recreate instead).
  // Force-preserve the existing URL so we don't desync the dedup hash from
  // `domainExpiry.domain`.
  // Partial input is accepted: a call that names no url keeps the stored one.
  // A heartbeat's url is its ping token: the form has no url to send for it.
  const effectiveUrl =
    targetType === "heartbeat" ? heartbeatUrl ?? stored.url
      : existingType === "domain" || url === undefined || url === null ? stored.url : url;
  const urlDiffers = effectiveUrl !== stored.url;
  const typeChanged = targetType !== existingType;

  // The stored url was validated when it was saved. It is validated again
  // only when it, or the type that decides its rules, actually changes.
  if (urlDiffers || typeChanged) {
    // Same words as addCheck. validateUrl is written for strings and throws on most other values.
    if (typeof effectiveUrl !== "string") return refusal("invalid-argument", "URL is required");
    const urlValidation = CONFIG.validateUrl(effectiveUrl, targetType);
    if (!urlValidation.valid) {
      return refusal("invalid-argument", `URL validation failed: ${urlValidation.reason}`);
    }
  }

  if (targetType === "rest_endpoint" || targetType === "llm") {
    const effectiveMethod = (httpMethod ?? stored.httpMethod ?? getDefaultHttpMethod(targetType)) as string;
    if (!REST_METHODS.includes(effectiveMethod)) {
      return refusal("invalid-argument", `Invalid HTTP method. Must be one of: ${REST_METHODS.join(", ")}`);
    }

    if (requestBody && BODY_METHODS.includes(effectiveMethod)) {
      try {
        JSON.parse(requestBody as string);
      } catch {
        return refusal("invalid-argument", "Request body must be valid JSON");
      }
    }

    if (expectedStatusCodes && (!Array.isArray(expectedStatusCodes) || expectedStatusCodes.length === 0)) {
      return refusal("invalid-argument", "Expected status codes must be a non-empty array");
    }
  }

  // Does this update change what the probe does or when it runs? Only then is
  // the check re-probed at once and its region re-evaluated. A change of name,
  // severity, timezone or alert-side settings leaves the schedule alone, so
  // editing many checks at once does not fire a probe for each.
  const differs = (key: keyof CheckUpdateInput): boolean =>
    input[key] !== undefined && JSON.stringify(input[key] ?? null) !== JSON.stringify(stored[key] ?? null);
  const probeChanged =
    urlDiffers ||
    typeChanged ||
    differs("checkFrequency") ||
    differs("httpMethod") ||
    differs("expectedStatusCodes") ||
    differs("requestHeaders") ||
    differs("requestBody") ||
    differs("responseValidation") ||
    differs("redirectValidation") ||
    // Checks saved before the field was carried through have none. That means 0,
    // so the form's 0 on an untouched check is no change.
    (input.maxRedirects !== undefined && (input.maxRedirects ?? 0) !== (stored.maxRedirects ?? 0)) ||
    differs("responseTimeLimit") ||
    differs("cacheControlNoCache") ||
    differs("ignoreSslErrors") ||
    differs("pingPackets") ||
    differs("checkRegionOverride");

  // Plans without region choice are locked to vps-eu-1 whatever they pass,
  // enforced whenever the update names a region or changes the probe.
  const regionsAtStake =
    !TIER_LIMITS[tier].regionChoice && (checkRegionOverride !== undefined || probeChanged)
      ? [checkRegionOverride, stored.checkRegionOverride, stored.checkRegion]
      : null;

  return { ok: true, url: effectiveUrl, urlDiffers, typeChanged, probeChanged, regionsAtStake };
};

// ── Stage 4: the fields to write ────────────────────────────────────────────

export interface UpdatePlan {
  ok: true;
  /** Written for every caller. A value of DELETE_FIELD removes the field. */
  fields: Record<string, unknown>;
  /**
   * The public landing-page values as sent, unread. Null when the request
   * names none of them. Only `updatePayload` reads them, and only for an admin.
   */
  publicRequest: { isPublic: unknown; publicSlug: unknown } | null;
  /** The region fields, written after the others. */
  regionFields: Record<string, unknown>;
}

export const planCheckUpdate = (
  input: CheckUpdateInput,
  facts: UpdateTypes & {
    tier: Tier;
    name: unknown;
    target: UpdateTarget;
    /** The answer for `target.regionsAtStake`: the plan is known for certain to have no region choice. */
    regionLocked: boolean;
    now: number;
  },
): Refusal | UpdatePlan => {
  const { existingType, targetType, tier, name, target, regionLocked, now } = facts;
  const {
    checkFrequency,
    type,
    httpMethod,
    expectedStatusCodes,
    requestHeaders,
    requestBody,
    responseValidation,
    redirectValidation,
    maxRedirects,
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
  } = input;

  // Domain-only checks: keep the synthetic URL untouched and don't reschedule
  // the uptime probe (they aren't probed at all, see processOneCheck guard).
  const fields: Record<string, unknown> = existingType === "domain" || !target.probeChanged
    ? {
        name,
        updatedAt: now,
      }
    : {
        url: target.url,
        name,
        updatedAt: now,
        lastChecked: 0, // Force re-check on next scheduled run
        nextCheckAt: now, // Check immediately on next scheduler run
      };

  if (checkFrequency !== undefined) fields.checkFrequency = checkFrequency;
  if (immediateRecheckEnabled !== undefined) fields.immediateRecheckEnabled = immediateRecheckEnabled;
  if (downConfirmationAttempts !== undefined) fields.downConfirmationAttempts = downConfirmationAttempts;

  // Phase 2: per-check peer-confirmation escape hatch.
  if (peerConfirmDisabled !== undefined) fields.peerConfirmDisabled = peerConfirmDisabled === true;

  if (responseTimeLimit !== undefined) fields.responseTimeLimit = responseTimeLimit;

  // Becoming DNS starts the same DNS state a new check gets. Leaving DNS drops
  // it, so a later switch back can't be compared with the old records.
  if (target.typeChanged && targetType === "dns") {
    const recordTypes = readDnsRecordTypes(dnsRecordTypes);
    if (!recordTypes) return refusal("invalid-argument", NO_KNOWN_DNS_RECORD_TYPE);
    fields.dnsMonitoring = newDnsMonitoring(recordTypes);
  } else if (target.typeChanged && existingType === "dns") {
    fields.dnsMonitoring = DELETE_FIELD;
  }

  if (type !== undefined) fields.type = type;
  if (httpMethod !== undefined) fields.httpMethod = httpMethod;
  if (expectedStatusCodes !== undefined) fields.expectedStatusCodes = expectedStatusCodes;
  if (requestHeaders !== undefined) fields.requestHeaders = requestHeaders;
  if (requestBody !== undefined) fields.requestBody = requestBody;
  if (responseValidation !== undefined) fields.responseValidation = responseValidation;
  if (redirectValidation !== undefined) fields.redirectValidation = readRedirectValidation(redirectValidation);
  if (maxRedirects !== undefined) fields.maxRedirects = maxRedirects; // null is the default, 0
  if (cacheControlNoCache !== undefined) fields.cacheControlNoCache = cacheControlNoCache;
  if (ignoreSslErrors !== undefined) fields.ignoreSslErrors = ignoreSslErrors === true;
  if (typeof pingPackets === "number" && pingPackets >= 1 && pingPackets <= 5) fields.pingPackets = pingPackets;
  if (timezone !== undefined) fields.timezone = timezone || null;
  if (severity !== undefined) fields.severity = severity; // P1 to P5 importance; null clears back to default

  // Region choice is gated to plans with regionChoice. Other plans are locked
  // to vps-eu-1 whatever they pass. An update that neither names a region nor
  // changes the probe leaves both region fields as they are, and so does one
  // made while we can't be sure of the plan.
  const effectiveRegionOverride = TIER_LIMITS[tier].regionChoice
    ? checkRegionOverride
    : regionLocked ? "vps-eu-1" : undefined;

  // null clears the override (back to auto), a valid region pins it.
  const regionFields: Record<string, unknown> = {};
  if (effectiveRegionOverride !== undefined) {
    regionFields.checkRegionOverride = effectiveRegionOverride;
    // A pinned region is also the region right away, so the correct scheduler picks the check up.
    if (effectiveRegionOverride !== null) regionFields.checkRegion = effectiveRegionOverride;
  }

  // Public landing-page exposure is admin-only: these checks surface on the
  // marketing site (exit1.dev/status). For everyone else the fields are
  // ignored, so normal updates still succeed.
  const publicRequest = namesPublicFields(input.public, input.publicSlug)
    ? { isPublic: input.public, publicSlug: input.publicSlug }
    : null;
  return { ok: true, fields, publicRequest, regionFields };
};

/**
 * The document update: the planned fields, the public fields for an admin,
 * then the region. Call it after the admin lookup: the public values are read
 * here and nowhere earlier, so what a non-admin sent in them is never touched.
 */
export const updatePayload = (plan: UpdatePlan, callerIsAdmin: boolean): Record<string, unknown> => ({
  ...plan.fields,
  ...(callerIsAdmin && plan.publicRequest
    ? readPublicFields(plan.publicRequest.isPublic, plan.publicRequest.publicSlug)
    : {}),
  ...plan.regionFields,
});
