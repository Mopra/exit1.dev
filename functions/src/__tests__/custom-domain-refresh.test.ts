// checkStatusPageDomain is a command with a historical name. This covers the
// decision it makes before it touches DNS, Cloudflare or Firestore.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CUSTOM_DOMAIN, newDomainDoc, planDomainRefresh, type CustomDomainDoc } from "../custom-domain-policy";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const THROTTLE = CUSTOM_DOMAIN.checkThrottleMs;

const doc = (overrides: Partial<CustomDomainDoc> = {}): CustomDomainDoc => ({
  ...newDomainDoc({ hostname: "status.acme.com", accountId: "owner", statusPageId: "page1", now: NOW - DAY }),
  ...overrides,
});

test("pending, verifying and active are checked as they stand, without an entitlement lookup", () => {
  for (const status of ["pending", "verifying", "active"] as const) {
    const before = doc({ status });
    const plan = planDomainRefresh(before, NOW, 0);
    assert.equal(plan.kind, "check");
    if (plan.kind !== "check") continue;
    assert.equal(plan.start, before);
    assert.equal(plan.needsEntitlement, false);
  }
});

test("a check inside the throttle window does nothing; at the window edge it runs", () => {
  const before = doc({ status: "verifying" });
  assert.deepEqual(planDomainRefresh(before, NOW, NOW - 1), { kind: "throttled" });
  assert.deepEqual(planDomainRefresh(before, NOW, NOW - THROTTLE + 1), { kind: "throttled" });
  assert.equal(planDomainRefresh(before, NOW, NOW - THROTTLE).kind, "check");
});

test("retry puts a failed domain back to pending and is never throttled", () => {
  const before = doc({
    status: "failed", failedReason: "timeout", lastError: "The TXT record was not found within 72 hours",
    movedSince: NOW - DAY, statusChangedAt: NOW - DAY,
  });
  const plan = planDomainRefresh(before, NOW, NOW - 1);
  assert.equal(plan.kind, "retry");
  if (plan.kind !== "retry") return;
  assert.equal(plan.needsEntitlement, true);
  assert.equal(plan.start.status, "pending");
  assert.equal(plan.start.failedReason, null);
  assert.equal(plan.start.lastError, null);
  assert.equal(plan.start.movedSince, null);
  assert.equal(plan.start.statusChangedAt, NOW);
  assert.equal(plan.start.verifyToken, before.verifyToken);
  assert.equal(before.status, "failed", "the input doc is not changed");
});

test("reconnect skips the TXT step when ownership was verified recently", () => {
  const before = doc({ status: "disabled", disabledReason: "plan_downgrade", ownershipVerifiedAt: NOW - DAY });
  const plan = planDomainRefresh(before, NOW, NOW - 1);
  assert.equal(plan.kind, "reconnect");
  if (plan.kind !== "reconnect") return;
  assert.equal(plan.needsEntitlement, true);
  assert.equal(plan.start.status, "verifying");
  assert.equal(plan.start.disabledReason, null);
});

test("reconnect asks for the TXT again when ownership is old or was never verified", () => {
  const old = doc({
    status: "disabled", disabledReason: "plan_downgrade",
    ownershipVerifiedAt: NOW - CUSTOM_DOMAIN.reverifyAfterMs - 1,
  });
  const never = doc({ status: "disabled", disabledReason: "owner", ownershipVerifiedAt: null });
  for (const before of [old, never]) {
    const plan = planDomainRefresh(before, NOW, 0);
    assert.equal(plan.kind, "reconnect");
    if (plan.kind === "reconnect") assert.equal(plan.start.status, "pending");
  }
});

test("the policy module imports no Firestore, firebase-functions or init", () => {
  const compiled = readFileSync(join(__dirname, "..", "custom-domain-policy.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]);
  const impure = required.filter((name) => /^firebase-admin|^firebase-functions|^\.\/init$/.test(name));
  assert.deepEqual(impure, []);
});
