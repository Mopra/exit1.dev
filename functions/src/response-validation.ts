/**
 * Response body validation for HTTP/REST checks: text assertions and JSONPath
 * assertions, evaluated against the (possibly cut off) response body.
 *
 * Kept pure and dependency-free like json-path.ts, because it runs on the VPS
 * runner too (via the compiled functions/lib).
 *
 * Shape is backwards compatible. A legacy check has at most one JSONPath
 * assertion (jsonPath / jsonPathOperator / expectedValue) and a containsText
 * list that must all be present. Newer checks may add:
 *   - containsTextMode: 'any' to pass when at least one containsText entry is present
 *   - notContainsText: entries that must NOT appear
 *   - jsonAssertions + jsonAssertionsMode: several JSONPath assertions joined by AND / OR
 * When jsonAssertions is non-empty it replaces the legacy single assertion.
 */

import { assertJsonPath, type JsonPathOperator } from "./json-path";

export type MatchMode = "all" | "any";

export interface JsonAssertion {
  path: string;
  operator?: JsonPathOperator;
  expectedValue?: unknown;
}

export interface ResponseValidation {
  containsText?: string[];
  containsTextMode?: MatchMode;
  notContainsText?: string[];
  jsonPath?: string;
  expectedValue?: unknown;
  jsonPathOperator?: JsonPathOperator;
  jsonAssertions?: JsonAssertion[];
  jsonAssertionsMode?: MatchMode;
}

export interface ResponseValidationResult {
  passed: boolean;
  reason?: string;
  /**
   * Set with passed: false when we stopped reading and the part we have does
   * not settle the rule. Says nothing bad about the site, so it must not count
   * as down.
   */
  inconclusive?: boolean;
}

/** A response that sent something this shortly before our time was up is slow, not silent. */
export const BODY_SILENCE_MS = 1_000;

/** Set when only the start of a response was read. */
export interface BodyCut {
  bytes: number;
  /**
   * limit: we stopped, at the most we read or because the outcome was settled.
   * slow: our time for the body was up while bytes still came in.
   * broken: the response went silent or broke off.
   */
  why: "limit" | "slow" | "broken";
}

/**
 * How much of a response is kept: the block page detection looks at it, and
 * it is the most that is ever stored or sent on.
 */
export const BODY_SNIPPET_BYTES = 8 * 1024;

/**
 * The most that is read, after decompression, when a text or JSON rule has to
 * be checked. Measured on production 2027-01-01: pages with a text rule are
 * 3 KB (median) to 428 KB (90th percentile), and no phrase sat past 200 KB.
 */
export const VALIDATION_BODY_BYTES = 1024 * 1024;

/** The JSONPath assertions a check actually runs: the list if set, else the legacy single one. */
export function effectiveJsonAssertions(validation: ResponseValidation): JsonAssertion[] {
  const list = (validation.jsonAssertions ?? []).filter(
    (a) => a && typeof a.path === "string" && a.path.trim() !== ""
  );
  if (list.length > 0) return list;
  if (validation.jsonPath) {
    return [{
      path: validation.jsonPath,
      operator: validation.jsonPathOperator,
      expectedValue: validation.expectedValue,
    }];
  }
  return [];
}

/** True when the validation config asks for anything at all (so the body must be read). */
export function hasResponseValidation(validation: ResponseValidation | undefined | null): boolean {
  if (!validation) return false;
  return Boolean(
    validation.containsText?.length ||
    validation.notContainsText?.length ||
    validation.jsonPath ||
    validation.expectedValue !== undefined ||
    validation.jsonAssertions?.length
  );
}

const nonEmpty = (list: string[] | undefined): string[] =>
  (list ?? []).filter((t) => typeof t === "string" && t.length > 0);

/** Case-insensitive substring search in one body. */
const textFinder = (body: string) => {
  const lowerBody = body.toLowerCase();
  return (text: string): boolean => lowerBody.includes(text.toLowerCase());
};

/** True when there is at least one text or JSON rule that looks at the response body. */
export function hasBodyRules(validation: ResponseValidation | undefined | null): boolean {
  if (!validation) return false;
  return (
    nonEmpty(validation.containsText).length > 0 ||
    nonEmpty(validation.notContainsText).length > 0 ||
    effectiveJsonAssertions(validation).length > 0
  );
}

/** How many bytes of the response this check may read. */
export function bodyReadLimit(validation: ResponseValidation | undefined | null): number {
  return hasBodyRules(validation) ? VALIDATION_BODY_BYTES : BODY_SNIPPET_BYTES;
}

/** Status codes whose response has no body by definition of HTTP. */
const BODILESS_STATUS_CODES: ReadonlySet<number> = new Set([204, 205, 304]);

/**
 * Why this response can not hold a body at all, or null when it can. An empty
 * body that could have held something is a failed rule. One that HTTP forbids
 * says nothing about the rule, so the rule was not checked and the check stays
 * online.
 */
export function whyNoBodyPossible(method: string, statusCode: number): string | null {
  if (method.toUpperCase() === "HEAD") {
    return "The site answered, but the text and JSON rules could not be checked: a HEAD request gets no response body. Use GET to check the content.";
  }
  if (BODILESS_STATUS_CODES.has(statusCode)) {
    return `The site answered, but the text and JSON rules could not be checked: a response with status ${statusCode} has no body.`;
  }
  return null;
}

/**
 * For a check with text rules: a test that says whether the start of a response
 * already decides the outcome, so the rest need not be read. It decides once
 * all required text is in and there is nothing left that the rest could break,
 * or once forbidden text is in as well. Undefined when only the whole response
 * can tell (JSONPath rules alone).
 */
export function earlyOutcomeTest(
  validation: ResponseValidation | undefined | null,
): ((bodySoFar: string) => boolean) | undefined {
  if (!validation) return undefined;
  const required = nonEmpty(validation.containsText);
  const forbidden = nonEmpty(validation.notContainsText);
  if (required.length === 0 && forbidden.length === 0) return undefined;
  const needsWhole = forbidden.length > 0 || effectiveJsonAssertions(validation).length > 0;
  if (needsWhole && forbidden.length === 0) return undefined;

  return (bodySoFar) => {
    const includes = textFinder(bodySoFar);
    const requiredFound = required.length === 0 ||
      (validation.containsTextMode === "any" ? required.some(includes) : required.every(includes));
    return requiredFound && (!needsWhole || forbidden.some(includes));
  };
}

const EMPTY_NOTE = " (the response was empty)";

const sizeLabel = (bytes: number): string =>
  bytes >= 1023.5 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.round(bytes / 1024)} KB`;

/**
 * `cut` is set when `body` is only the start of the response.
 *
 * A response we stopped reading ourselves (at our limit, or out of time while
 * it still came in) is `inconclusive` when the missing part may hold the text,
 * or the end of valid JSON. One that went silent or broke off is the site's
 * doing and fails, with the reason in the message. So does any rule that
 * certainly fails, whatever the other rules say.
 */
export function evaluateResponseValidation(
  body: string,
  validation: ResponseValidation,
  cut?: BodyCut,
): ResponseValidationResult {
  const weStopped = cut !== undefined && cut.why !== "broken";
  const cutNote = cut && !weStopped
    ? ` (only the first ${cut.bytes} bytes arrived before the response stalled or broke off)`
    : body === "" && !cut ? EMPTY_NOTE : "";
  const includes = textFinder(body);

  // Required text (case-insensitive substring).
  const required = nonEmpty(validation.containsText);
  const anyMode = validation.containsTextMode === "any";
  const missing = required.filter((t) => !includes(t));
  let unsettled: string | undefined;
  if (anyMode ? required.length > 0 && missing.length === required.length : missing.length > 0) {
    if (weStopped) {
      const wanted = anyMode
        ? `none of ${missing.map((t) => JSON.stringify(t)).join(", ")} is`
        : `${JSON.stringify(missing[0])} is not`;
      unsettled = cut.why === "slow"
        ? `The site answered, but the text rule could not be checked: ${wanted} in the part of the response that came in before our time for reading it was up. Use a text nearer the top, such as the page title.`
        : `The site answered, but the text rule could not be checked: ${wanted} in the first ${sizeLabel(cut.bytes)} of the response, and we do not read further. Use a text nearer the top, such as the page title.`;
    } else {
      return {
        passed: false,
        reason: anyMode
          ? `Response did not contain any of the expected texts: ${required.map((t) => JSON.stringify(t)).join(", ")}${cutNote}`
          : `Response did not contain expected text: ${JSON.stringify(missing[0])}${cutNote}`,
      };
    }
  }

  // Forbidden text. Text past the part that was read goes unseen.
  const forbidden = nonEmpty(validation.notContainsText).find(includes);
  if (forbidden !== undefined) {
    return { passed: false, reason: `Response contained forbidden text: ${JSON.stringify(forbidden)}` };
  }

  const forbiddenRules = nonEmpty(validation.notContainsText);
  if (weStopped && unsettled === undefined && forbiddenRules.length > 0) {
    const where = cut.why === "slow"
      ? "in the part of the response that came in before our time for reading it was up"
      : `in the first ${sizeLabel(cut.bytes)} of the response, and we do not read further`;
    unsettled = `The site answered, but the forbidden text rule was checked in part only: none of ${forbiddenRules.map((t) => JSON.stringify(t)).join(", ")} is ${where}.`;
  }

  const textOutcome: ResponseValidationResult = unsettled === undefined
    ? { passed: true }
    : { passed: false, inconclusive: true, reason: unsettled };
  const jsonOutcome = evaluateJsonRules(body, validation, cut);
  return jsonOutcome.passed || (jsonOutcome.inconclusive && !textOutcome.passed) ? textOutcome : jsonOutcome;
}

function evaluateJsonRules(
  body: string,
  validation: ResponseValidation,
  cut: BodyCut | undefined,
): ResponseValidationResult {
  const assertions = effectiveJsonAssertions(validation);
  if (assertions.length === 0) return { passed: true };

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    // A long web page where JSON was expected is a plain failure, cut off or not.
    // A start with nothing in it yet can still become JSON.
    if (!cut || !/^\s*(?:$|[{["])/.test(body)) {
      return { passed: false, reason: `JSONPath validation failed: response body is not valid JSON${body === "" && !cut ? EMPTY_NOTE : ""}` };
    }
    if (cut.why === "broken") {
      return {
        passed: false,
        reason: `JSONPath validation could not run: only the first ${cut.bytes} bytes arrived before the response stalled or broke off, so the JSON is incomplete`,
      };
    }
    const problem = cut.why === "slow"
      ? "the response was still coming in when our time for reading it was up"
      : `the response is longer than ${sizeLabel(cut.bytes)}, the most we read`;
    return {
      passed: false,
      inconclusive: true,
      reason: `The site answered, but the JSON rule could not be checked: ${problem}. Point the check at a smaller response.`,
    };
  }

  const results = assertions.map((a) =>
    assertJsonPath(parsedBody, a.path, a.operator ?? "equals", a.expectedValue)
  );
  const failures = results
    .map((r, i) => (r.passed ? null : r.reason ?? `JSONPath validation failed: ${assertions[i].path}`))
    .filter((r): r is string => r !== null);

  if (validation.jsonAssertionsMode === "any" && assertions.length > 1) {
    if (failures.length < assertions.length) return { passed: true };
    return { passed: false, reason: `No JSON assertion passed: ${failures.join("; ")}` };
  }
  if (failures.length === 0) return { passed: true };
  return {
    passed: false,
    reason: failures.length === 1
      ? failures[0]
      : `${failures.length} JSON assertions failed: ${failures.join("; ")}`,
  };
}
