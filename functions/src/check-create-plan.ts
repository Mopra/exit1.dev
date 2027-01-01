/**
 * The rules for the document a new check starts as.
 *
 * Pure: no Firestore, no HTTP. Whether the account may create the check at
 * all is `decideNewCheck` in check-limits-policy.ts. This module holds what
 * the `addCheck` callable does with a check that is allowed: the words of
 * each refusal, the synthetic urls, and the document itself.
 */
import { CONFIG, type Tier } from "./config";
import { getDefaultExpectedStatusCodes, getDefaultHttpMethod } from "./check-defaults";
import type { AddLimits, AddRefusal, NewCheckDecision } from "./check-limits-policy";
import { newDnsMonitoring, readRedirectValidation, refusal, type Refusal } from "./check-field-rules";
import type { CheckType } from "./check-helpers";
import type { DomainExpiry, Website } from "./types";

/** The new check as the client sent it. `decideNewCheck` has checked what it covers. */
export interface NewCheckInput {
  httpMethod?: unknown;
  expectedStatusCodes?: unknown;
  requestHeaders?: unknown;
  requestBody?: unknown;
  responseValidation?: unknown;
  redirectValidation?: unknown;
  maxRedirects?: unknown;
  responseTimeLimit?: unknown;
  downConfirmationAttempts?: unknown;
  cacheControlNoCache?: unknown;
  ignoreSslErrors?: unknown;
  pingPackets?: unknown;
  timezone?: unknown;
  severity?: unknown;
  runImmediately?: unknown;
}

// ── Refusals ────────────────────────────────────────────────────────────────

/** The refusal for an account at its cap or over a rate limit. */
export const addRefusal = (reason: AddRefusal, limits: AddLimits): Refusal => {
  if (reason === "cap") {
    return refusal(
      "resource-exhausted",
      `You have reached the maximum of ${limits.maxChecks} checks for your plan. Please delete some checks or upgrade your plan to add more.`,
    );
  }
  const max = { minute: limits.perMinute, hour: limits.perHour, day: limits.perDay }[reason];
  return refusal("resource-exhausted", `Rate limit exceeded: Maximum ${max} checks per ${reason}. Please wait before adding more.`);
};

export const NO_DOMAIN_IN_INPUT: Refusal = refusal(
  "invalid-argument",
  'Could not extract a domain. Enter a bare domain like "example.com".',
);

/** The refusal for a domain the registry lookup can't handle, in the lookup's own words when it has any. */
export const unsupportedDomain = (error: string | undefined): Refusal =>
  refusal("invalid-argument", error || "Domain not supported");

/**
 * The refusal for a domain another check already watches (a regular HTTP
 * check with Domain Intelligence counts). Two rows would run the registry
 * lookup twice and alert twice on expiry.
 */
export const domainAlreadyMonitored = (domain: string, checkName: unknown): Refusal =>
  refusal("already-exists", `Domain "${domain}" is already monitored on check "${checkName}"`);

// ── Synthetic urls ──────────────────────────────────────────────────────────

/** A heartbeat's url is its ping token. */
export const heartbeatCheckUrl = (token: string): string => `heartbeat://${token}`;

/**
 * A domain-only check's url. Its own scheme gives it a duplicate-detection key
 * apart from a DNS check on the same hostname.
 */
export const domainCheckUrl = (domain: string): string => `domain://${domain}`;

/** The expiry state a domain-only check starts with. */
export const newDomainExpiry = (domain: string, now: number, alertThresholds: number[]): DomainExpiry => ({
  enabled: true,
  domain,
  status: "unknown",
  lastCheckedAt: 0,
  nextCheckAt: now, // picked up on the next Domain Intelligence scheduler tick
  consecutiveErrors: 0,
  alertThresholds,
  alertsSent: [],
});

// ── The document ────────────────────────────────────────────────────────────

/** The request settings of an HTTP check with their defaults, or null for a type that sends no HTTP request. */
export const newCheckHttpSettings = (type: CheckType, input: NewCheckInput) => {
  if (type !== "website" && type !== "rest_endpoint" && type !== "llm" && type !== "redirect") return null;
  // The defaults are keyed by the stored document type.
  const websiteType: Website["type"] = type === "rest_endpoint" ? "rest" : type;
  const { expectedStatusCodes } = input;
  return {
    httpMethod: input.httpMethod || getDefaultHttpMethod(type),
    expectedStatusCodes: Array.isArray(expectedStatusCodes) && expectedStatusCodes.length > 0
      ? expectedStatusCodes
      : getDefaultExpectedStatusCodes(websiteType),
    requestHeaders: input.requestHeaders === undefined ? {} : input.requestHeaders,
    requestBody: input.requestBody === undefined ? "" : input.requestBody,
    responseValidation: input.responseValidation === undefined ? {} : input.responseValidation,
    cacheControlNoCache: input.cacheControlNoCache === true,
    ignoreSslErrors: input.ignoreSslErrors === true,
    ...(typeof input.maxRedirects === "number" ? { maxRedirects: input.maxRedirects } : {}),
  };
};

export interface NewCheckFacts {
  /** The account that owns the check. */
  uid: string;
  tier: Tier;
  now: number;
  type: CheckType;
  /** The validated name, if one was given. */
  name: string | undefined;
  /** The url the check is stored with: the client's, or a synthetic one. */
  url: unknown;
  decision: Extract<NewCheckDecision, { ok: true }>;
  /** Heartbeat checks only. */
  heartbeatToken?: string;
  /** Domain-only checks only. */
  domainExpiry?: DomainExpiry;
  /** The public landing-page fields, already cleared for this caller. */
  adminFields: Record<string, unknown>;
}

/** The document a new check is created as. The create transaction adds orderIndex. */
export const newCheckDocument = (input: NewCheckInput, facts: NewCheckFacts): Record<string, unknown> => {
  const { uid, tier, now, type, name, url, decision, heartbeatToken, domainExpiry, adminFields } = facts;
  const { redirectValidation, responseTimeLimit, downConfirmationAttempts, pingPackets, severity, timezone } = input;
  const http = newCheckHttpSettings(type, input);
  const redirect = type === "redirect" ? readRedirectValidation(redirectValidation) : null;

  return {
    url,
    name: name || url,
    userId: uid,
    userTier: tier,
    checkRegion: decision.checkRegion,
    ...(decision.checkRegionOverride ? { checkRegionOverride: decision.checkRegionOverride } : {}),
    checkFrequency: decision.checkFrequency,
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
    // When the caller runs the check inline, the scheduler's next pickup moves
    // to the standard interval so it doesn't race that run.
    // Domain-only checks aren't probed by the uptime scheduler. The DI
    // scheduler runs them via `domainExpiry.nextCheckAt` instead, so
    // `nextCheckAt` stays null to keep them out of `paginateDueChecks`.
    nextCheckAt: type === "domain"
      ? null
      : input.runImmediately === true
        ? CONFIG.getNextCheckAtMs(decision.checkFrequency, now)
        : now,
    type,
    ...(http
      ? {
        ...http,
        ...(redirect ? { redirectValidation: redirect } : {}),
      }
      : {}),
    ...(typeof responseTimeLimit === "number" ? { responseTimeLimit } : {}),
    ...(typeof downConfirmationAttempts === "number" ? { downConfirmationAttempts } : {}),
    ...(typeof pingPackets === "number" && pingPackets >= 1 && pingPackets <= 5 ? { pingPackets } : {}),
    ...(typeof severity === "number" ? { severity } : {}),
    ...(typeof timezone === "string" && timezone ? { timezone } : {}),
    ...(type === "dns" ? {
      dnsMonitoring: newDnsMonitoring(decision.dnsRecordTypes),
    } : {}),
    ...(type === "heartbeat" ? {
      heartbeatToken,
      lastPingAt: null,
      lastPingMetadata: null,
    } : {}),
    ...(domainExpiry ? { domainExpiry } : {}),
    ...adminFields,
  };
};
