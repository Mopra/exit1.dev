import test from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";

import { assertNotOnHold, PlanHoldError, planHoldUntil } from "../plan-hold-policy";

const UNTIL = Date.UTC(2030, 0, 1);

test("no hold by default", () => {
  for (const doc of [undefined, null, {}, { planHoldUntil: null }]) {
    assert.equal(planHoldUntil(doc), 0);
    assert.doesNotThrow(() => assertNotOnHold(doc, UNTIL));
  }
});

test("milliseconds, a timestamp and an ISO date all work, and end on the moment", () => {
  for (const planHoldUntil of [UNTIL, Timestamp.fromMillis(UNTIL), "2030-01-01T00:00:00Z"]) {
    assert.throws(() => assertNotOnHold({ planHoldUntil }, UNTIL - 1), PlanHoldError);
    assert.doesNotThrow(() => assertNotOnHold({ planHoldUntil }, UNTIL));
  }
});

test("a value we cannot read protects the account", () => {
  for (const planHoldUntil of ["soon", UNTIL / 1000, NaN, true, {}]) {
    assert.throws(() => assertNotOnHold({ planHoldUntil }, UNTIL * 2), PlanHoldError);
  }
});
