// Run with: node --test src/lib/__tests__/domain-expiry-view.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { getDomainStatusBadge, isExpiryDateMissing } from "../domain-expiry-view.ts"

const CHECKED = 1_798_000_000_000

test("an answer without an expiry date is never shown as covered", () => {
  assert.equal(isExpiryDateMissing({ lastCheckedAt: CHECKED }), true)
  assert.deepEqual(getDomainStatusBadge("unknown", undefined, { lastCheckedAt: CHECKED }), {
    label: "No expiry date",
    variant: "warning",
  })
})

test("a domain not looked up yet, or whose lookup failed, is unknown", () => {
  assert.equal(isExpiryDateMissing({ lastCheckedAt: 0 }), false)
  assert.equal(isExpiryDateMissing({ lastCheckedAt: CHECKED, lastError: "timed out" }), false)
  assert.equal(getDomainStatusBadge("unknown", undefined, { lastCheckedAt: 0 }).label, "Unknown")
  assert.equal(getDomainStatusBadge("unknown", undefined, { lastCheckedAt: CHECKED, lastError: "timed out" }).label, "Unknown")
  assert.equal(getDomainStatusBadge("error", undefined, { lastCheckedAt: CHECKED }).label, "Error")
})

test("a domain with a date shows its days left", () => {
  assert.equal(isExpiryDateMissing({ expiryDate: CHECKED, lastCheckedAt: CHECKED }), false)
  const shown = [400, 90, 30, 7, 0].map((days) => getDomainStatusBadge("active", days))
  assert.deepEqual(shown, [
    { label: "400d", variant: "default" },
    { label: "90d", variant: "secondary" },
    { label: "30d", variant: "warning" },
    { label: "7d", variant: "destructive" },
    { label: "Expired", variant: "destructive" },
  ])
})
