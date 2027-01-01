import test from "node:test";
import assert from "node:assert/strict";

import {
  BODY_SNIPPET_BYTES,
  VALIDATION_BODY_BYTES,
  bodyReadLimit,
  earlyOutcomeTest,
  effectiveJsonAssertions,
  evaluateResponseValidation,
} from "../response-validation";
import { assertJsonPath } from "../json-path";

// The /health payload from the feature request.
const HEALTH = JSON.stringify({
  ready: true,
  database: "ok",
  engines: {
    "mail-intake": { ok: true, sinceMs: 120000, overdue: false },
    "billing": { ok: false, sinceMs: "900000", overdue: true },
  },
});

test("numeric operators compare numbers and numeric strings", () => {
  const body = JSON.parse(HEALTH);
  assert.equal(assertJsonPath(body, "$.engines['mail-intake'].sinceMs", "less_than", 300000).passed, true);
  assert.equal(assertJsonPath(body, "$.engines['mail-intake'].sinceMs", "less_than", "300000").passed, true);
  assert.equal(assertJsonPath(body, "$.engines.billing.sinceMs", "less_than", 300000).passed, false);
  assert.equal(assertJsonPath(body, "$.engines.billing.sinceMs", "greater_or_equal", 900000).passed, true);
  assert.equal(assertJsonPath(body, "$.engines.billing.sinceMs", "greater_than", 900000).passed, false);
  assert.equal(assertJsonPath(body, "$.engines['mail-intake'].sinceMs", "less_or_equal", 120000).passed, true);
});

test("numeric operators fail clearly on non-numbers and missing paths", () => {
  const body = JSON.parse(HEALTH);
  const notNumber = assertJsonPath(body, "$.database", "less_than", 5);
  assert.equal(notNumber.passed, false);
  assert.match(notNumber.reason ?? "", /expected a number < 5, got "ok"/);
  assert.equal(assertJsonPath(body, "$.ready", "greater_than", 0).passed, false);
  assert.match(assertJsonPath(body, "$.nope", "less_than", 5).reason ?? "", /did not match/);
  assert.match(assertJsonPath(body, "$.engines.billing.sinceMs", "less_than", "abc").reason ?? "", /not a number/);
});

test("legacy single assertion still runs unchanged", () => {
  assert.deepEqual(
    evaluateResponseValidation(HEALTH, { jsonPath: "$.database", expectedValue: "ok" }),
    { passed: true },
  );
  const failed = evaluateResponseValidation(HEALTH, { jsonPath: "$.database", jsonPathOperator: "not_equals", expectedValue: "ok" });
  assert.equal(failed.passed, false);
});

test("jsonAssertions replaces the legacy single assertion", () => {
  const list = effectiveJsonAssertions({
    jsonPath: "$.database",
    expectedValue: "broken",
    jsonAssertions: [{ path: "$.ready", operator: "equals", expectedValue: true }],
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].path, "$.ready");
});

test("jsonAssertions all mode needs every assertion and reports each failure", () => {
  const ok = evaluateResponseValidation(HEALTH, {
    jsonAssertions: [
      { path: "$.ready", operator: "equals", expectedValue: true },
      { path: "$.engines['mail-intake'].sinceMs", operator: "less_than", expectedValue: 300000 },
      { path: "$.engines['mail-intake'].overdue", operator: "equals", expectedValue: false },
    ],
  });
  assert.deepEqual(ok, { passed: true });

  const bad = evaluateResponseValidation(HEALTH, {
    jsonAssertionsMode: "all",
    jsonAssertions: [
      { path: "$.ready", operator: "equals", expectedValue: true },
      { path: "$.engines.billing.ok", operator: "equals", expectedValue: true },
      { path: "$.engines.billing.sinceMs", operator: "less_than", expectedValue: 300000 },
    ],
  });
  assert.equal(bad.passed, false);
  assert.match(bad.reason ?? "", /^2 JSON assertions failed: /);
});

test("jsonAssertions any mode passes when one assertion holds", () => {
  const assertions = [
    { path: "$.engines.billing.ok", operator: "equals" as const, expectedValue: true },
    { path: "$.engines['mail-intake'].ok", operator: "equals" as const, expectedValue: true },
  ];
  assert.deepEqual(evaluateResponseValidation(HEALTH, { jsonAssertionsMode: "any", jsonAssertions: assertions }), { passed: true });
  const none = evaluateResponseValidation(HEALTH, {
    jsonAssertionsMode: "any",
    jsonAssertions: [assertions[0], { path: "$.database", operator: "equals", expectedValue: "down" }],
  });
  assert.equal(none.passed, false);
  assert.match(none.reason ?? "", /^No JSON assertion passed/);
});

test("text: contains all (default), contains any, and must not contain", () => {
  assert.equal(evaluateResponseValidation(HEALTH, { containsText: ["ready", "DATABASE"] }).passed, true);
  assert.equal(evaluateResponseValidation(HEALTH, { containsText: ["ready", "maintenance"] }).passed, false);
  assert.equal(evaluateResponseValidation(HEALTH, { containsText: ["ready", "maintenance"], containsTextMode: "any" }).passed, true);
  const anyMiss = evaluateResponseValidation(HEALTH, { containsText: ["foo", "bar"], containsTextMode: "any" });
  assert.equal(anyMiss.passed, false);
  assert.match(anyMiss.reason ?? "", /any of the expected texts/);
  const forbidden = evaluateResponseValidation(HEALTH, { notContainsText: ["error", "Overdue"] });
  assert.equal(forbidden.passed, false);
  assert.match(forbidden.reason ?? "", /forbidden text: "Overdue"/);
  assert.equal(evaluateResponseValidation(HEALTH, { notContainsText: ["error", ""] }).passed, true);
});

test("invalid JSON fails JSON assertions but not text-only validation", () => {
  assert.equal(evaluateResponseValidation("<html>ok</html>", { containsText: ["ok"] }).passed, true);
  const res = evaluateResponseValidation("<html>ok</html>", { jsonAssertions: [{ path: "$.a", operator: "exists" }] });
  assert.equal(res.passed, false);
  assert.match(res.reason ?? "", /not valid JSON/);
});

test("JSON that was cut off is called incomplete, not invalid, and the real limit is named", () => {
  const rule = { jsonPath: "$.a", jsonPathOperator: "exists" as const };
  const cut = evaluateResponseValidation('{"a": 1, "b": "', rule, 65536);
  assert.equal(cut.passed, false);
  assert.match(cut.reason ?? "", /only the first 65536 bytes/);
  assert.doesNotMatch(cut.reason ?? "", /not valid/);
  assert.doesNotMatch(evaluateResponseValidation("{oops", rule).reason ?? "", /first/);
});

test("the hint does not depend on how many characters the bytes make", () => {
  // Three bytes a character: far fewer characters than bytes.
  const body = `{"a":"${"\u5168".repeat(20_000)}`;
  assert.ok(body.length < 65536);
  const res = evaluateResponseValidation(body, { jsonPath: "$.a", jsonPathOperator: "exists" }, 65536);
  assert.match(res.reason ?? "", /only the first 65536 bytes/);
});

test("earlyOutcomeTest: required text settles it only when the rest can not change the outcome", () => {
  const text = earlyOutcomeTest({ containsText: ["One", "two"] });
  assert.equal(text?.("one"), false);
  assert.equal(text?.("ONE and two"), true);
  assert.equal(earlyOutcomeTest({ containsText: ["one", "two"], containsTextMode: "any" })?.("two"), true);

  // Forbidden text may still come, and JSON must be whole.
  const mixed = earlyOutcomeTest({ containsText: ["one"], notContainsText: ["bad"] });
  assert.equal(mixed?.("one"), false);
  assert.equal(mixed?.("bad"), false);
  assert.equal(mixed?.("one bad"), true);
  assert.equal(earlyOutcomeTest({ notContainsText: ["bad"] })?.("fine"), false);
  assert.equal(earlyOutcomeTest({ notContainsText: ["bad"] })?.("bad"), true);

  for (const rule of [undefined, {}, { containsText: [] }, { jsonPath: "$.a" }, { jsonPath: "$.a", containsText: ["one"] }]) {
    assert.equal(earlyOutcomeTest(rule), undefined);
  }
});

test("text missing from a cut off response says how much was read", () => {
  for (const mode of ["all", "any"] as const) {
    const rule = { containsText: ["footer"], containsTextMode: mode };
    assert.match(evaluateResponseValidation("<html>", rule, 65536).reason ?? "", /only the first 65536 bytes/);
    assert.doesNotMatch(evaluateResponseValidation("<html>", rule).reason ?? "", /first/);
  }
});

test("only a check with a text or JSON rule reads more than the snippet", () => {
  for (const none of [undefined, null, {}, { containsText: [] }, { containsText: [""] }, { jsonAssertions: [] }, { expectedValue: "x" }]) {
    assert.equal(bodyReadLimit(none), BODY_SNIPPET_BYTES);
  }
  for (const rule of [
    { containsText: ["a"] }, { notContainsText: ["a"] }, { jsonPath: "$.a" },
    { jsonAssertions: [{ path: "$.a", operator: "exists" as const }] },
  ]) {
    assert.equal(bodyReadLimit(rule), VALIDATION_BODY_BYTES);
  }
});
