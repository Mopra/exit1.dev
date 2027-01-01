import test from "node:test";
import assert from "node:assert/strict";

import { MAX_HELD_SLOW_READS, isInconclusive, peerOpinion, shouldHoldSlowRead } from "../unsettled-rule-policy";

const SLOW = { status: "online", statusCode: 200, ruleCheck: "unsettled_slow" } as const;
const DOWN_ON_RULE = { status: "offline", detailedStatus: "UP", lastStatusCode: 200, consecutiveFailures: 4, consecutiveSuccesses: 0 };

test("a slow read is held only for a check that fails on its rule", () => {
  assert.equal(shouldHoldSlowRead(DOWN_ON_RULE, SLOW), true);
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, status: "online", consecutiveFailures: 1 }, SLOW), true);
  // Nothing failing: a slow read is a normal success.
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, status: "online", consecutiveFailures: 0 }, SLOW), false);
  // Down for a bad status, a timeout or the response time limit.
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, detailedStatus: "DOWN", lastStatusCode: 500 }, SLOW), false);
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, detailedStatus: "DOWN" }, SLOW), false);
  // Down for a code that was not expected.
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, lastStatusCode: 204 }, SLOW), false);
  // The cap, a pass and a failure go their normal way.
  for (const ruleCheck of ["unsettled_limit", undefined] as const) {
    assert.equal(shouldHoldSlowRead(DOWN_ON_RULE, { ...SLOW, ruleCheck }), false);
  }
  assert.equal(shouldHoldSlowRead(DOWN_ON_RULE, { ...SLOW, status: "offline" }), false);
});

test("the hold ends after a fixed number of slow reads in a row", () => {
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, consecutiveSuccesses: MAX_HELD_SLOW_READS - 1 }, SLOW), true);
  assert.equal(shouldHoldSlowRead({ ...DOWN_ON_RULE, consecutiveSuccesses: MAX_HELD_SLOW_READS }, SLOW), false);
});

test("a peer without a verdict on the rule has no opinion on a failed rule, and counts on anything else", () => {
  const peer = { status: "online", inconclusive: true, reachable: true };
  assert.deepEqual(peerOpinion(peer, { status: "offline", ruleCheck: "failed" }), { ...peer, status: null });
  assert.equal(peerOpinion(peer, { status: "offline" }), peer);
  const plain = { status: "online" };
  assert.equal(peerOpinion(plain, { status: "offline", ruleCheck: "failed" }), plain);
  assert.equal(peerOpinion(null, { status: "offline" }), null);
});

test("what a runner tells its peer", () => {
  assert.equal(isInconclusive(SLOW), true);
  assert.equal(isInconclusive({ status: "online", ruleCheck: "unsettled_limit" }), true);
  // Turned offline by the response time limit: a verdict.
  assert.equal(isInconclusive({ ...SLOW, status: "offline" }), false);
  assert.equal(isInconclusive({ status: "online" }), false);
});
