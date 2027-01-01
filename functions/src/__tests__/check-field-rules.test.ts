// The field rules that adding and editing a check share.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  duplicateUrlRefusal,
  namesPublicFields,
  newDnsMonitoring,
  readPublicFields,
  readRedirectValidation,
  refusal,
  refuseHeadWithBodyRules,
  refuseMaxRedirects,
  refuseSeverity,
} from "../check-field-rules";
import type { CheckType } from "../check-helpers";

test("severity: P1 to P5, or left out", () => {
  for (const ok of [undefined, null, 1, 3, 5]) assert.equal(refuseSeverity(ok), null, String(ok));
  for (const bad of [0, 6, 2.5, -1, "2", true, {}, Number.NaN]) {
    assert.deepEqual(
      refuseSeverity(bad),
      refusal("invalid-argument", "Severity must be an integer between 1 (P1) and 5 (P5)"),
      String(bad),
    );
  }
});

test("redirects to follow: a whole number from 0 to 10, or left out", () => {
  for (const ok of [undefined, null, 0, 1, 7, 10]) assert.equal(refuseMaxRedirects(ok), null, String(ok));
  for (const bad of [-1, 11, 2.5, "5", "", true, {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(
      refuseMaxRedirects(bad),
      refusal("invalid-argument", "maxRedirects must be an integer between 0 and 10"),
      String(bad),
    );
  }
});

test("a duplicate url is refused in the words of its type", () => {
  const labels: Array<[CheckType, string]> = [
    ["website", "website"],
    ["rest_endpoint", "API"],
    ["tcp", "TCP"],
    ["udp", "UDP"],
    ["ping", "Ping"],
    ["redirect", "Redirect"],
    ["domain", "Domain"],
    ["llm", "website"],
    ["websocket", "website"],
    ["dns", "website"],
    ["heartbeat", "website"],
  ];
  for (const [type, label] of labels) {
    assert.deepEqual(duplicateUrlRefusal(type), {
      ok: false,
      code: "already-exists",
      reason: `A ${label} check already exists for this URL`,
    });
  }
});

test("a redirect rule needs a target, is cut at 2000 characters and matches loosely unless told to be exact", () => {
  for (const none of [undefined, null, "", "https://a.example.org", 5, {}, { expectedTarget: "" }, { matchMode: "exact" }]) {
    assert.equal(readRedirectValidation(none), null, JSON.stringify(none));
  }
  assert.deepEqual(readRedirectValidation({ expectedTarget: "https://a.example.org" }), {
    expectedTarget: "https://a.example.org",
    matchMode: "contains",
  });
  assert.deepEqual(readRedirectValidation({ expectedTarget: "https://a.example.org", matchMode: "exact", extra: 1 }), {
    expectedTarget: "https://a.example.org",
    matchMode: "exact",
  });
  assert.equal(readRedirectValidation({ expectedTarget: 12345, matchMode: "EXACT" })?.expectedTarget, "12345");
  assert.equal(readRedirectValidation({ expectedTarget: 12345, matchMode: "EXACT" })?.matchMode, "contains");
  assert.equal(readRedirectValidation({ expectedTarget: "x".repeat(2500) })?.expectedTarget.length, 2000);
});

/** A slug that cannot be turned into text: String() throws on it. */
const UNREADABLE = { toString: 1 };

test("public fields: a request names them when either is there, whatever it holds", () => {
  assert.equal(namesPublicFields(undefined, undefined), false);
  for (const [isPublic, slug] of [[true, undefined], [false, undefined], [null, undefined], [undefined, ""], [undefined, null], [undefined, "shop"], [true, "shop"]]) {
    assert.equal(namesPublicFields(isPublic, slug), true, JSON.stringify([isPublic, slug]));
  }
});

test("public fields: asking whether they are named never reads the values", () => {
  assert.throws(() => String(UNREADABLE), TypeError);
  assert.equal(namesPublicFields(undefined, UNREADABLE), true);
  assert.equal(namesPublicFields(UNREADABLE, undefined), true);
  // Reading them is for an admin only, and there the bad slug does fail.
  assert.throws(() => readPublicFields(undefined, UNREADABLE), TypeError);
  assert.deepEqual(readPublicFields(UNREADABLE, undefined), { public: false });
  assert.deepEqual(readPublicFields(undefined, undefined), {});
});

test("public fields: the flag is true only for true, the slug is tidied or cleared", () => {
  const cases: Array<[unknown, unknown, Record<string, unknown>]> = [
    [true, undefined, { public: true }],
    [false, undefined, { public: false }],
    ["yes", undefined, { public: false }],
    [null, undefined, { public: false }],
    [undefined, "My Slug", { publicSlug: "my-slug" }],
    [undefined, "  My Slug!! -- 2 ", { publicSlug: "my-slug-2" }],
    [undefined, "a.b-c", { publicSlug: "a.b-c" }],
    [undefined, "", { publicSlug: null }],
    [undefined, null, { publicSlug: null }],
    [undefined, "!!!", { publicSlug: null }],
    [undefined, 42, { publicSlug: "42" }],
    [true, "Shop", { public: true, publicSlug: "shop" }],
  ];
  for (const [isPublic, slug, expected] of cases) {
    assert.deepEqual(readPublicFields(isPublic, slug), expected, JSON.stringify([isPublic, slug]));
  }
  assert.deepEqual(Object.keys(readPublicFields(true, "Shop")), ["public", "publicSlug"]);
});

test("a check starts its DNS state empty, with the record types it was asked to watch", () => {
  assert.deepEqual(newDnsMonitoring(["A", "MX"]), {
    recordTypes: ["A", "MX"],
    baseline: {},
    lastResult: {},
    changes: [],
    autoAccept: false,
    autoAcceptConsecutiveCount: 0,
  });
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the field rules import only the pure body rules", () => {
  const compiled = readFileSync(join(__dirname, "..", "check-field-rules.js"), "utf8");
  assert.deepEqual([...compiled.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]), ["./response-validation"]);
  assert.ok(!compiled.includes("HttpsError"));
});

test("HEAD with a text or JSON rule is refused, unless the check already had both", () => {
  const rule = { containsText: ["ok"] };
  const both = { type: "website" as const, httpMethod: "HEAD", responseValidation: rule };
  assert.equal(refuseHeadWithBodyRules(both)?.code, "invalid-argument");
  assert.match(refuseHeadWithBodyRules({ ...both, httpMethod: "head", responseValidation: { jsonPath: "$.a" } })?.reason ?? "", /Use GET/);
  // Allowed: no rules, another method, a type that sends no HTTP request.
  assert.equal(refuseHeadWithBodyRules({ ...both, responseValidation: {} }), null);
  assert.equal(refuseHeadWithBodyRules({ ...both, responseValidation: null }), null);
  assert.equal(refuseHeadWithBodyRules({ ...both, httpMethod: "GET" }), null);
  assert.equal(refuseHeadWithBodyRules({ ...both, type: "ping" }), null);
  // An edit.
  assert.equal(refuseHeadWithBodyRules(both, both), null);
  assert.ok(refuseHeadWithBodyRules(both, { ...both, httpMethod: "GET" }));
  assert.ok(refuseHeadWithBodyRules(both, { ...both, type: "ping" }));
});
