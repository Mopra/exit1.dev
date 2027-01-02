// Run with: node --test src/lib/__tests__/domain-expiry-view.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { daysLeftLabel, expirySortDays, getDomainStatusBadge, getRegistryProblem, isExpiryDateMissing } from "../domain-expiry-view.ts"

const CHECKED = 1_798_000_000_000

test("an answer without an expiry date is never shown as covered", () => {
  assert.equal(isExpiryDateMissing({ lastCheckedAt: CHECKED }), true)
  assert.deepEqual(getDomainStatusBadge("unknown", undefined, { lastCheckedAt: CHECKED }), {
    label: "No expiry date",
    variant: "warning",
  })
})

test("a registry that does not answer is no healthy state either (.ch, .li)", () => {
  assert.equal(isExpiryDateMissing({ lastCheckedAt: CHECKED }), true)
  for (const status of ["unknown", "error"] as const) {
    assert.equal(getDomainStatusBadge(status, undefined, { lastCheckedAt: CHECKED, lastError: "refused" }).label, "No expiry date")
  }
})

test("a domain not looked up yet is unknown, and failing lookups of a known date are an error", () => {
  assert.equal(isExpiryDateMissing({ lastCheckedAt: 0 }), false)
  assert.equal(getDomainStatusBadge("unknown", undefined, { lastCheckedAt: 0 }).label, "Unknown")
  assert.equal(getDomainStatusBadge("error", 200, { lastCheckedAt: CHECKED, lastError: "timed out" }).label, "Error")
})

test("a domain with a date shows its days left", () => {
  assert.equal(isExpiryDateMissing({ expiryDate: CHECKED, lastCheckedAt: CHECKED }), false)
  const shown = [400, 90, 30, 7, 0, -1].map((days) => getDomainStatusBadge("active", days))
  assert.deepEqual(shown, [
    { label: "400d", variant: "default" },
    { label: "90d", variant: "secondary" },
    { label: "30d", variant: "warning" },
    { label: "7d", variant: "destructive" },
    { label: "<1d", variant: "destructive" },
    { label: "Expired", variant: "destructive" },
  ])
  assert.deepEqual([5, 1, 0, -2].map(daysLeftLabel), ["5 days", "1 day", "Less than a day", "Expired"])
})

test("an end stage at the registry is shown as a problem, whatever the date says", () => {
  const label = (registryStatus: string[], days = 360) => getDomainStatusBadge("active", days, { registryStatus }).label
  assert.equal(label(["client transfer prohibited"]), "360d")
  assert.equal(label(["auto renew period"]), "Check renewal")
  assert.equal(label(["autoRenewPeriod https://icann.org/epp#autoRenewPeriod"]), "Check renewal")
  assert.equal(label(["auto renew period"], -3), "Expired")
  assert.equal(label(["pending delete", "redemption period"], -3), "In redemption")
  assert.equal(label(["pendingDelete"]), "Being deleted")
  // A card that is not handed the status list still does not say all is well.
  assert.equal(getDomainStatusBadge("expired", 360).label, "Expired")
  assert.equal(getRegistryProblem(undefined), null)
})

test("sorting by expiry puts a domain being deleted first and one without a date last", () => {
  const domains = [
    { id: "none" },
    { id: "far", daysUntilExpiry: 200 },
    { id: "redemption", daysUntilExpiry: 300, registryStatus: ["redemptionPeriod"] },
    { id: "expired", daysUntilExpiry: -3 },
    { id: "none2" },
  ]
  const order = [...domains].sort((a, b) => expirySortDays(a) - expirySortDays(b)).map((d) => d.id)
  assert.deepEqual(order, ["redemption", "expired", "far", "none", "none2"])
})
