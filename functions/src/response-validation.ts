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

/** How many bytes of the response this check may read. */
export function bodyReadLimit(validation: ResponseValidation | undefined | null): number {
  if (!validation) return BODY_SNIPPET_BYTES;
  const hasRule =
    nonEmpty(validation.containsText).length > 0 ||
    nonEmpty(validation.notContainsText).length > 0 ||
    effectiveJsonAssertions(validation).length > 0;
  return hasRule ? VALIDATION_BODY_BYTES : BODY_SNIPPET_BYTES;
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

/**
 * `cutAtBytes` is set when `body` is only the start of the response: the
 * number of bytes that were read. A failure then says so, because the missing
 * part may hold the text, or the end of perfectly valid JSON.
 */
export function evaluateResponseValidation(
  body: string,
  validation: ResponseValidation,
  cutAtBytes?: number,
): ResponseValidationResult {
  const cutNote = cutAtBytes === undefined
    ? ""
    : ` (only the first ${cutAtBytes} bytes of the response were read)`;
  const includes = textFinder(body);

  // Required text (case-insensitive substring).
  const required = nonEmpty(validation.containsText);
  if (required.length > 0) {
    if (validation.containsTextMode === "any") {
      if (!required.some(includes)) {
        return {
          passed: false,
          reason: `Response did not contain any of the expected texts: ${required.map((t) => JSON.stringify(t)).join(", ")}${cutNote}`,
        };
      }
    } else {
      const missing = required.find((t) => !includes(t));
      if (missing !== undefined) {
        return { passed: false, reason: `Response did not contain expected text: ${JSON.stringify(missing)}${cutNote}` };
      }
    }
  }

  // Forbidden text. Text past the part that was read goes unseen.
  const forbidden = nonEmpty(validation.notContainsText).find(includes);
  if (forbidden !== undefined) {
    return { passed: false, reason: `Response contained forbidden text: ${JSON.stringify(forbidden)}` };
  }

  const assertions = effectiveJsonAssertions(validation);
  if (assertions.length === 0) return { passed: true };

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    return {
      passed: false,
      reason: cutAtBytes !== undefined
        ? `JSONPath validation could not run: only the first ${cutAtBytes} bytes of the response were read, so the JSON is incomplete`
        : "JSONPath validation failed: response body is not valid JSON",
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
