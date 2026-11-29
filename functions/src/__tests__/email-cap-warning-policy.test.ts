import test from "node:test";
import assert from "node:assert/strict";

import {
  emailCapWarningDedupKey,
  emailCapWarningThreshold,
  shouldWarnEmailCap,
} from "../email-cap-warning-policy";

test("threshold is 80% of the cap, rounded up", () => {
  assert.equal(emailCapWarningThreshold(300), 240);
  assert.equal(emailCapWarningThreshold(1000), 800);
  assert.equal(emailCapWarningThreshold(7), 6);
});

test("warns only from 80% up to, not including, the cap", () => {
  assert.equal(shouldWarnEmailCap(239, 300), false);
  assert.equal(shouldWarnEmailCap(240, 300), true);
  assert.equal(shouldWarnEmailCap(299, 300), true);
  assert.equal(shouldWarnEmailCap(300, 300), false);
});

test("never warns for a missing or zero cap", () => {
  assert.equal(shouldWarnEmailCap(5, 0), false);
  assert.equal(shouldWarnEmailCap(5, NaN), false);
});

test("dedupe key is stable within a window and differs across windows and users", () => {
  const a = emailCapWarningDedupKey("u1", 100);
  assert.equal(a, emailCapWarningDedupKey("u1", 100));
  assert.notEqual(a, emailCapWarningDedupKey("u1", 200));
  assert.notEqual(a, emailCapWarningDedupKey("u2", 100));
  // Must not collide with the limit-reached key.
  assert.notEqual(a, "u1__email__100");
});
