import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  nextSendAfterFor,
  reportScopeChanged,
  selectReportChecks,
  validateSlaReportInput,
  SLA_MAX_CHECKS_PER_REPORT,
  type OwnerCheck,
  type SlaReportScope,
} from "../sla-reports-policy";

const base = {
  name: "Acme hosting",
  targetPercent: 99.9,
  checkIds: ["abc"],
  folderPaths: [],
  timezone: "Europe/Copenhagen",
  schedule: { enabled: false, recipients: [] },
};

test("valid input normalizes", () => {
  const v = validateSlaReportInput({
    ...base,
    name: "  Acme   hosting ",
    folderPaths: ["/Clients//Acme/"],
    schedule: { enabled: true, recipients: ["Ops <OPS@Acme.com>", "ops@acme.com", "b@x.io"] },
    branding: { companyName: " Acme ", brandColor: "#2563EB", logoUrl: "https://acme.com/logo.png?v=2" },
  });
  assert.equal(v.name, "Acme hosting");
  assert.deepEqual(v.folderPaths, ["Clients/Acme"]);
  assert.deepEqual(v.schedule.recipients, ["ops@acme.com", "b@x.io"]);
  assert.equal(v.countBlockedAsDown, false);
  assert.deepEqual(v.branding, { companyName: "Acme", brandColor: "#2563eb", logoUrl: "https://acme.com/logo.png?v=2" });
});

test("name length, target range and precision", () => {
  assert.throws(() => validateSlaReportInput({ ...base, name: "A" }));
  assert.throws(() => validateSlaReportInput({ ...base, name: "x".repeat(81) }));
  assert.throws(() => validateSlaReportInput({ ...base, targetPercent: 89.9 }));
  assert.throws(() => validateSlaReportInput({ ...base, targetPercent: 100 }));
  assert.throws(() => validateSlaReportInput({ ...base, targetPercent: 99.9999 }));
  assert.equal(validateSlaReportInput({ ...base, targetPercent: 99.995 }).targetPercent, 99.995);
  assert.equal(validateSlaReportInput({ ...base, targetPercent: "99.95" }).targetPercent, 99.95);
});

test("timezone, scope and recipients are validated", () => {
  assert.throws(() => validateSlaReportInput({ ...base, timezone: "Mars/Base" }), /time zone/);
  assert.throws(() => validateSlaReportInput({ ...base, checkIds: [], folderPaths: [] }), /at least one/);
  assert.throws(() => validateSlaReportInput({ ...base, checkIds: ["bad id"] }));
  assert.throws(() => validateSlaReportInput({ ...base, folderPaths: ["a/b/c/d/e/f/g/h/i/j/k"] }), /nested/);
  assert.throws(() => validateSlaReportInput({ ...base, schedule: { enabled: true, recipients: [] } }), /recipient/);
  assert.throws(() => validateSlaReportInput({ ...base, schedule: { enabled: false, recipients: ["nope"] } }), /valid email/);
  const eleven = Array.from({ length: 11 }, (_, i) => `u${i}@x.io`);
  assert.throws(() => validateSlaReportInput({ ...base, schedule: { enabled: true, recipients: eleven } }), /at most 10/);
});

test("branding rejects http, SVG and bad colors", () => {
  assert.throws(() => validateSlaReportInput({ ...base, branding: { logoUrl: "http://a.com/l.png" } }), /https/);
  assert.throws(() => validateSlaReportInput({ ...base, branding: { logoUrl: "https://a.com/l.svg" } }), /PNG or JPEG/);
  assert.throws(() => validateSlaReportInput({ ...base, branding: { brandColor: "red" } }), /hex/);
  assert.equal(validateSlaReportInput({ ...base, branding: { companyName: "  " } }).branding, null);
});

const check = (id: string, over: Partial<OwnerCheck> = {}): OwnerCheck => ({
  id, userId: "owner", name: id.toUpperCase(), url: `https://${id}`, folder: null, type: "website", createdAt: 1, ...over,
});

test("scope: explicit ids, folders with subfolders, no dns or domain, deleted kept", () => {
  const pool = [
    check("a"),
    check("b", { folder: "Clients/Acme" }),
    check("c", { folder: "Clients/Acme/API" }),
    check("d", { folder: "Clients/Acme-old" }),
    check("e", { folder: "Clients/Acme", type: "dns" }),
    check("f", { userId: "stranger", folder: "Clients/Acme" }),
  ];
  const { checks, truncated } = selectReportChecks({ userId: "owner", checkIds: ["a", "gone"], folderPaths: ["Clients/Acme"] }, pool);
  assert.equal(truncated, false);
  assert.deepEqual(checks.map((c) => c.checkId), ["a", "gone", "b", "c"]);
  assert.equal(checks[1].deleted, true);
});

test("scope is capped after folder resolution", () => {
  const pool = Array.from({ length: 300 }, (_, i) => check(`c${i}`, { folder: "Big" }));
  const { checks, truncated } = selectReportChecks({ userId: "owner", folderPaths: ["Big"] }, pool);
  assert.equal(checks.length, SLA_MAX_CHECKS_PER_REPORT);
  assert.equal(truncated, true);
});

test("nextSendAfter is the local month end plus 2 h, or null", () => {
  assert.equal(nextSendAfterFor(false, "UTC", 0), null);
  assert.equal(nextSendAfterFor(true, "Europe/Copenhagen", Date.parse("2026-11-20T00:00:00Z")), Date.parse("2026-12-01T01:00:00Z"));
  assert.equal(nextSendAfterFor(true, "Pacific/Kiritimati", Date.parse("2026-11-20T00:00:00Z")), Date.parse("2026-11-30T12:00:00Z"));
});

const scope: SlaReportScope = {
  timezone: "Europe/Copenhagen",
  targetPercent: 99.9,
  countBlockedAsDown: false,
  checkIds: ["a", "b"],
  folderPaths: ["Clients/Acme"],
};

test("scope: a new report and every edit that moves the numbers count as changed", () => {
  assert.equal(reportScopeChanged(null, scope), true);
  assert.equal(reportScopeChanged(scope, { ...scope, timezone: "UTC" }), true);
  assert.equal(reportScopeChanged(scope, { ...scope, targetPercent: 99.95 }), true);
  assert.equal(reportScopeChanged(scope, { ...scope, countBlockedAsDown: true }), true);
  assert.equal(reportScopeChanged(scope, { ...scope, checkIds: ["a"] }), true);
  assert.equal(reportScopeChanged(scope, { ...scope, checkIds: ["b", "a"] }), true);
  assert.equal(reportScopeChanged(scope, { ...scope, folderPaths: [] }), true);
});

test("scope: the same scope, or only a new name, schedule or branding, is unchanged", () => {
  assert.equal(reportScopeChanged(scope, { ...scope, checkIds: [...scope.checkIds], folderPaths: [...scope.folderPaths] }), false);
  const saved = { ...scope, name: "Old", schedule: { enabled: false, recipients: [] }, branding: null };
  const edited = { ...scope, name: "New", schedule: { enabled: true, recipients: ["a@x.io"] }, branding: { companyName: "Acme" } };
  assert.equal(reportScopeChanged(saved, edited), false);
});

test("the policy module imports no Firestore, firebase-functions or init", () => {
  const compiled = readFileSync(join(__dirname, "..", "sla-reports-policy.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  const impure = required.filter((name) => /^firebase-admin|^firebase-functions|^\.\/init$/.test(name));
  assert.deepEqual(impure, []);
});

test("no message shows a field name from the code", () => {
  const bad: Array<Record<string, unknown>> = [
    { name: "" }, { targetPercent: "x" }, { targetPercent: 1 }, { targetPercent: 99.99999 }, { checkIds: "a" }, { checkIds: ["a b"] }, { folderPaths: 1 }, { folderPaths: [""] },
    { checkIds: [] }, { timezone: "x" }, { countBlockedAsDown: 1 }, { schedule: 1 }, { schedule: { recipients: 1 } }, { schedule: { recipients: [1] } }, { schedule: { enabled: true } },
    { kind: "x" }, { replyTo: 1 }, { replyTo: "x" }, { branding: 1 }, { branding: { logoUrl: "x" } }, { branding: { logoUrl: "http://a.b/c.png" } }, { branding: { brandColor: "x" } },
  ];
  for (const b of bad) {
    assert.throws(() => validateSlaReportInput({ ...base, ...b }), (e: Error) => {
      assert.match(e.message, /^[A-Z].*(\.|: \S+)$/);
      assert.doesNotMatch(e.message, /[a-z][A-Z]|IANA|array|object|undefined|\bschedule\./);
      return true;
    }, JSON.stringify(b));
  }
});

// ── Client reports: kind, replyTo and the optional target ───────────────────

test("kind: absent on create means sla, missing on an edit keeps what is stored", () => {
  assert.equal(validateSlaReportInput(base).kind, "sla");
  assert.equal(validateSlaReportInput(base, { targetPercent: 99.9 }).kind, "sla");
  assert.equal(validateSlaReportInput({ ...base, kind: "client" }).kind, "client");
  assert.equal(validateSlaReportInput(base, { kind: "client", targetPercent: 99.9 }).kind, "client");
  assert.equal(validateSlaReportInput({ ...base, kind: "sla" }, { kind: "client", targetPercent: 99.9 }).kind, "sla");
  for (const kind of ["SLA", "", 1, {}]) assert.throws(() => validateSlaReportInput({ ...base, kind }), /client report or an SLA report/);
});

test("replyTo: one address, kept when missing, cleared by null or empty", () => {
  assert.equal(validateSlaReportInput(base).replyTo, null);
  assert.equal(validateSlaReportInput({ ...base, replyTo: " Ann <ANN@Acme.com> " }).replyTo, "ann@acme.com");
  const stored = { replyTo: "old@acme.com", targetPercent: 99.9 };
  assert.equal(validateSlaReportInput(base, stored).replyTo, "old@acme.com");
  assert.equal(validateSlaReportInput({ ...base, replyTo: null }, stored).replyTo, null);
  assert.equal(validateSlaReportInput({ ...base, replyTo: "" }, stored).replyTo, null);
  for (const replyTo of ["nope", "a@x.io, b@x.io", "a@x.io\nBcc: b@x.io", 5, ["a@x.io"]]) {
    assert.throws(() => validateSlaReportInput({ ...base, replyTo }), /email address/);
  }
});

test("the target is optional for a client report only, and survives a switch of kind", () => {
  const { targetPercent: _omitted, ...noTarget } = base;
  assert.ok(_omitted);
  assert.throws(() => validateSlaReportInput(noTarget), /target as a number/);
  assert.equal(validateSlaReportInput({ ...noTarget, kind: "client" }).targetPercent, 99.9);
  assert.equal(validateSlaReportInput({ ...noTarget, kind: "client" }, { kind: "sla", targetPercent: 99.5 }).targetPercent, 99.5);
  assert.equal(validateSlaReportInput({ ...base, kind: "client", targetPercent: 99 }, { targetPercent: 99.5 }).targetPercent, 99);
  assert.throws(() => validateSlaReportInput({ ...base, kind: "client", targetPercent: 12 }), /between/);
});

test("scope: a change of kind recomputes the month; absent and sla are the same", () => {
  assert.equal(reportScopeChanged(scope, { ...scope, kind: "client" }), true);
  assert.equal(reportScopeChanged({ ...scope, kind: "client" }, { ...scope, kind: "sla" }), true);
  assert.equal(reportScopeChanged(scope, { ...scope, kind: "sla" }), false);
});
