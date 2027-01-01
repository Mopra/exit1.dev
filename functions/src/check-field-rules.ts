/**
 * Rules for single check fields that adding a check and editing one share.
 *
 * Pure: no Firestore, no HTTP. A rule returns a `Refusal` (the code and the
 * exact words the caller sees) and the handler turns it into an HttpsError.
 */
import type { CheckType } from "./check-helpers";
import { hasBodyRules, type ResponseValidation } from "./response-validation";

export type RefusalCode =
  | "invalid-argument"
  | "permission-denied"
  | "failed-precondition"
  | "already-exists"
  | "resource-exhausted";

export interface Refusal {
  ok: false;
  code: RefusalCode;
  reason: string;
}

export const refusal = (code: RefusalCode, reason: string): Refusal => ({ ok: false, code, reason });

/** Severity is P1 to P5. Not given, or null, is the default. */
export const refuseSeverity = (severity: unknown): Refusal | null => {
  if (severity === undefined || severity === null) return null;
  if (!Number.isInteger(severity) || (severity as number) < 1 || (severity as number) > 5) {
    return refusal("invalid-argument", "Severity must be an integer between 1 (P1) and 5 (P5)");
  }
  return null;
};

/** How many redirects a probe follows: 0 to 10. Not given, or null, is the default, 0. */
export const refuseMaxRedirects = (maxRedirects: unknown): Refusal | null => {
  if (maxRedirects === undefined || maxRedirects === null) return null;
  if (!Number.isInteger(maxRedirects) || (maxRedirects as number) < 0 || (maxRedirects as number) > 10) {
    return refusal("invalid-argument", "maxRedirects must be an integer between 0 and 10");
  }
  return null;
};

interface RequestSettings {
  type: CheckType;
  httpMethod?: unknown;
  responseValidation?: unknown;
}

const HTTP_TYPES: readonly CheckType[] = ["website", "rest_endpoint", "llm", "redirect"];

const wantsBodyOfHead = ({ type, httpMethod, responseValidation }: RequestSettings): boolean =>
  HTTP_TYPES.includes(type) &&
  typeof httpMethod === "string" && httpMethod.trim().toUpperCase() === "HEAD" &&
  hasBodyRules(responseValidation as ResponseValidation | null | undefined);

/**
 * A HEAD request gets no response body, so a text or JSON rule can never be
 * checked with it. `before` is the stored check on an edit: one that already
 * has this combination can still be edited.
 */
export const refuseHeadWithBodyRules = (after: RequestSettings, before?: RequestSettings): Refusal | null =>
  wantsBodyOfHead(after) && !(before && wantsBodyOfHead(before))
    ? refusal("invalid-argument", "A HEAD request gets no response body, so text and JSON rules can't be checked. Use GET, or remove the rules.")
    : null;

/** The refusal for a URL the account already monitors. */
export const duplicateUrlRefusal = (type: CheckType): Refusal => {
  const typeLabel =
    type === "rest_endpoint"
      ? "API"
      : type === "tcp"
        ? "TCP"
        : type === "udp"
          ? "UDP"
          : type === "ping"
            ? "Ping"
            : type === "redirect"
              ? "Redirect"
              : type === "domain"
                ? "Domain"
                : "website";
  return refusal("already-exists", `A ${typeLabel} check already exists for this URL`);
};

export interface RedirectValidation {
  expectedTarget: string;
  matchMode: "exact" | "contains";
}

/** The redirect rule as it is stored, or null when the request names no target. */
export const readRedirectValidation = (value: unknown): RedirectValidation | null => {
  if (!value || typeof value !== "object") return null;
  const requested = value as { expectedTarget?: unknown; matchMode?: unknown };
  if (!requested.expectedTarget) return null;
  return {
    expectedTarget: String(requested.expectedTarget).slice(0, 2000),
    matchMode: requested.matchMode === "exact" ? "exact" : "contains",
  };
};

/**
 * Whether a request names a public landing-page field. Only an admin may set
 * them, so this alone decides whether the caller is looked up. It reads
 * nothing out of the values.
 */
export const namesPublicFields = (isPublic: unknown, publicSlug: unknown): boolean =>
  isPublic !== undefined || publicSlug !== undefined;

/**
 * The public landing-page fields as they are stored. Call it for an admin
 * only, after the lookup: the slug is turned into text here, and for anyone
 * else the values are ignored unread, whatever they hold.
 */
export const readPublicFields = (isPublic: unknown, publicSlug: unknown): Record<string, unknown> => {
  const fields: Record<string, unknown> = {};
  if (isPublic !== undefined) fields.public = isPublic === true;
  if (publicSlug !== undefined) {
    const slug = String(publicSlug || "")
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .replace(/-{2,}/g, "-");
    fields.publicSlug = slug || null;
  }
  return fields;
};

/** The DNS state a check starts with. The first probe fills the baseline, without an alert. */
export const newDnsMonitoring = (recordTypes: string[]) => ({
  recordTypes,
  baseline: {},
  lastResult: {},
  changes: [],
  autoAccept: false,
  autoAcceptConsecutiveCount: 0,
});
