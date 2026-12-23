// Run with: node --test src/lib/__tests__/new-year-offer.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { NEW_YEAR_OFFER_ENDS_AT, showNewYearOffer } from "../new-year-offer.ts"

const free = {
  subscription: { eligibleForFreeTrial: true },
  realTier: "free" as const,
  inTeamAccount: false,
  now: Date.parse("2026-12-24T12:00:00Z"),
}

test("shown to a Free account that never subscribed", () => {
  assert.equal(showNewYearOffer(free, true), true)
})

test("hidden from paid accounts, past subscribers and while Clerk loads", () => {
  for (const realTier of ["indie", "nano", "pro"] as const) {
    assert.equal(showNewYearOffer({ ...free, realTier }, true), false)
  }
  assert.equal(showNewYearOffer({ ...free, subscription: { eligibleForFreeTrial: false } }, true), false)
  assert.equal(showNewYearOffer({ ...free, subscription: null }, true), false)
})

test("hidden while working in somebody else's account", () => {
  assert.equal(showNewYearOffer({ ...free, inTeamAccount: true }, true), false)
})

test("ends 3 January 23:59 Danish time", () => {
  assert.equal(new Date(NEW_YEAR_OFFER_ENDS_AT).toISOString(), "2027-01-03T22:59:00.000Z")
  assert.equal(showNewYearOffer({ ...free, now: NEW_YEAR_OFFER_ENDS_AT }, true), true)
  assert.equal(showNewYearOffer({ ...free, now: NEW_YEAR_OFFER_ENDS_AT + 1 }, true), false)
})

test("the switch turns it off", () => {
  assert.equal(showNewYearOffer(free, false), false)
})
