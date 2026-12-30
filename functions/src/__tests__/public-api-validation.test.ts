import test from "node:test";
import assert from "node:assert/strict";

import {
  InvalidParamError,
  parseDateParam,
  validateRequestHeaders,
  validateResponseValidation,
  validateRequestBody,
  validateHttpMethod,
  validateTimezone,
  validateExpectedStatusCodes,
  isValidDocId,
} from "../public-api-validation";

// The public API's input checks. They decide what a client may store in a
// check document, which the VPS runner later loads and acts on.

test("parseDateParam reads ISO dates, Unix seconds and Unix milliseconds", () => {
  assert.equal(parseDateParam("2023-12-21T22:30:56Z"), Date.UTC(2023, 11, 21, 22, 30, 56));
  assert.equal(parseDateParam("1700000000000"), 1_700_000_000_000);
  // A bare number below 1e12 counts as seconds.
  assert.equal(parseDateParam("1700000000"), 1_700_000_000_000);
});

test("parseDateParam throws InvalidParamError on a bad value", () => {
  for (const bad of ["yesterday", "", "12:00"]) {
    assert.throws(() => parseDateParam(bad), (e: unknown) => e instanceof InvalidParamError && e instanceof Error, bad);
  }
  assert.throws(() => parseDateParam("nope"), /Invalid date format: nope\. Use ISO 8601/);
});

test("validateRequestHeaders accepts nothing, and a plain string map", () => {
  assert.deepEqual(validateRequestHeaders(undefined), { valid: true, sanitized: {} });
  assert.deepEqual(validateRequestHeaders(null), { valid: true, sanitized: {} });
  assert.deepEqual(validateRequestHeaders({ "X-Token": "abc" }), { valid: true, sanitized: { "X-Token": "abc" } });
});

test("validateRequestHeaders refuses wrong shapes, blocked names and oversize input", () => {
  assert.deepEqual(validateRequestHeaders("x"), { valid: false, error: "requestHeaders must be a plain object" });
  assert.deepEqual(validateRequestHeaders(["a"]), { valid: false, error: "requestHeaders must be a plain object" });
  assert.deepEqual(validateRequestHeaders({ a: 1 }), { valid: false, error: "requestHeaders keys and values must be strings" });
  for (const name of ["host", "Authorization", "COOKIE", "set-cookie", "x-forwarded-for", "x-real-ip", "proxy-authorization", "transfer-encoding", "content-length"]) {
    assert.deepEqual(validateRequestHeaders({ [name]: "v" }), { valid: false, error: `Header "${name}" is not allowed` });
  }
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`h${i}`, "v"]));
  assert.deepEqual(validateRequestHeaders(many), { valid: false, error: "requestHeaders cannot have more than 20 entries" });
  const twenty = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`h${i}`, "v"]));
  assert.equal(validateRequestHeaders(twenty).valid, true);
  assert.equal(validateRequestHeaders({ a: "x".repeat(2048) }).valid, true);
  assert.deepEqual(validateRequestHeaders({ a: "x".repeat(2049) }), { valid: false, error: 'Header value for "a" exceeds max length (2048)' });
});

test("validateResponseValidation accepts nothing and keeps only known fields", () => {
  assert.deepEqual(validateResponseValidation(undefined), { valid: true, sanitized: {} });
  assert.deepEqual(validateResponseValidation(null), { valid: true, sanitized: {} });
  assert.deepEqual(
    validateResponseValidation({
      containsText: ["ok"],
      notContainsText: ["error"],
      containsTextMode: "any",
      jsonAssertionsMode: "all",
      jsonPath: "$.status",
      jsonPathOperator: "equals",
      expectedValue: "up",
      unknownField: "dropped",
    }),
    {
      valid: true,
      sanitized: {
        containsText: ["ok"],
        jsonPath: "$.status",
        expectedValue: "up",
        jsonPathOperator: "equals",
        containsTextMode: "any",
        jsonAssertionsMode: "all",
        notContainsText: ["error"],
      },
    },
  );
});

test("validateResponseValidation refuses bad shapes with the field named", () => {
  const err = (rv: unknown) => validateResponseValidation(rv).error;
  assert.equal(err("x"), "responseValidation must be a plain object");
  assert.equal(err([]), "responseValidation must be a plain object");
  assert.equal(err({ containsText: "ok" }), "responseValidation.containsText must be an array of strings");
  assert.equal(err({ containsText: [1] }), "responseValidation.containsText must be an array of strings");
  assert.equal(err({ containsText: Array(11).fill("a") }), "responseValidation.containsText: max 10 entries");
  assert.equal(err({ notContainsText: "ok" }), "responseValidation.notContainsText must be an array of strings");
  assert.equal(err({ notContainsText: Array(11).fill("a") }), "responseValidation.notContainsText: max 10 entries");
  assert.equal(err({ jsonPath: 5 }), "responseValidation.jsonPath must be a string (max 500 chars)");
  assert.equal(err({ jsonPath: "a".repeat(501) }), "responseValidation.jsonPath must be a string (max 500 chars)");
  assert.equal(err({ expectedValue: "a".repeat(1001) }), "responseValidation.expectedValue string exceeds max length (1000 chars)");
  assert.equal(err({ expectedValue: { big: "a".repeat(2000) } }), "responseValidation.expectedValue object is too large");
  assert.match(err({ jsonPathOperator: "bogus" }) ?? "", /^responseValidation\.jsonPathOperator must be one of: /);
  assert.equal(err({ containsTextMode: "some" }), 'responseValidation.containsTextMode must be "all" or "any"');
  assert.equal(err({ jsonAssertionsMode: "some" }), 'responseValidation.jsonAssertionsMode must be "all" or "any"');
});

test("validateResponseValidation checks each JSON assertion", () => {
  const err = (jsonAssertions: unknown) => validateResponseValidation({ jsonAssertions }).error;
  assert.equal(err("x"), "responseValidation.jsonAssertions must be an array");
  assert.equal(err(Array(21).fill({ path: "$.a", operator: "exists" })), "responseValidation.jsonAssertions: max 20 entries");
  assert.equal(err(["x"]), "responseValidation.jsonAssertions[0] must be an object");
  assert.equal(err([{ path: "" }]), "responseValidation.jsonAssertions[0].path must be a non-empty string (max 500 chars)");
  assert.match(err([{ path: "$..a[*]" }]) ?? "", /^responseValidation\.jsonAssertions\[0\]\.path is not a supported JSONPath/);
  assert.match(err([{ path: "$.a", operator: "bogus" }]) ?? "", /^responseValidation\.jsonAssertions\[0\]\.operator must be one of: /);
  assert.equal(err([{ path: "$.a" }]), "responseValidation.jsonAssertions[0].expectedValue is required for operator equals");
  assert.equal(
    err([{ path: "$.a", operator: "exists" }, { path: "$.b", operator: "greater_than", expectedValue: "many" }]),
    "responseValidation.jsonAssertions[1].expectedValue must be a number for operator greater_than",
  );

  // The operator defaults to equals, numeric strings pass, and extra keys are dropped.
  assert.deepEqual(
    validateResponseValidation({
      jsonAssertions: [
        { path: "$.a", expectedValue: 1, note: "dropped" },
        { path: "$.b", operator: "exists", expectedValue: "ignored" },
        { path: "$.c", operator: "less_or_equal", expectedValue: " 5 " },
      ],
    }),
    {
      valid: true,
      sanitized: {
        jsonAssertions: [
          { path: "$.a", operator: "equals", expectedValue: 1 },
          { path: "$.b", operator: "exists" },
          { path: "$.c", operator: "less_or_equal", expectedValue: " 5 " },
        ],
      },
    },
  );
});

test("validateRequestBody accepts empty values and strings up to 64 KB", () => {
  for (const ok of [undefined, null, "", "{}", "x".repeat(65536)]) {
    assert.deepEqual(validateRequestBody(ok), { valid: true });
  }
  assert.deepEqual(validateRequestBody({}), { valid: false, error: "requestBody must be a string" });
  assert.deepEqual(validateRequestBody("x".repeat(65537)), { valid: false, error: "requestBody exceeds max length (65536 chars)" });
});

test("validateHttpMethod accepts the seven methods, upper case only", () => {
  for (const m of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) assert.equal(validateHttpMethod(m), null);
  assert.equal(validateHttpMethod(undefined), null);
  const message = "httpMethod must be one of: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS";
  for (const bad of ["get", "TRACE", "", null, 5]) assert.equal(validateHttpMethod(bad), message);
});

test("validateTimezone accepts empty values and IANA names", () => {
  for (const ok of [undefined, null, "", "Europe/Copenhagen", "UTC"]) assert.equal(validateTimezone(ok), null);
  const message = 'timezone must be an IANA time zone name like "Europe/Copenhagen"';
  for (const bad of ["Mars/Olympus", 5, "x".repeat(65)]) assert.equal(validateTimezone(bad), message);
});

test("validateExpectedStatusCodes accepts up to 50 integers from 100 to 599", () => {
  assert.deepEqual(validateExpectedStatusCodes(undefined), { valid: true });
  assert.deepEqual(validateExpectedStatusCodes(null), { valid: true });
  assert.deepEqual(validateExpectedStatusCodes([]), { valid: true });
  assert.deepEqual(validateExpectedStatusCodes([100, 200, 599]), { valid: true });
  assert.deepEqual(validateExpectedStatusCodes(Array(50).fill(200)), { valid: true });
  assert.deepEqual(validateExpectedStatusCodes(200), { valid: false, error: "expectedStatusCodes must be an array" });
  assert.deepEqual(validateExpectedStatusCodes(Array(51).fill(200)), { valid: false, error: "expectedStatusCodes may hold at most 50 codes" });
  for (const bad of [99, 600, 200.5, "200", null]) {
    assert.deepEqual(validateExpectedStatusCodes([bad]), { valid: false, error: "expectedStatusCodes must contain integers between 100 and 599" });
  }
});

test("isValidDocId accepts 1 to 128 letters, digits, hyphens and underscores", () => {
  for (const ok of ["a", "Abc_123-x", "a".repeat(128)]) assert.equal(isValidDocId(ok), true, ok);
  for (const bad of ["", "a".repeat(129), "a/b", "a b", "a.b", "../x", "é"]) assert.equal(isValidDocId(bad), false, bad);
});
