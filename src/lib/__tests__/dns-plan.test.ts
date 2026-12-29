// Run with: node --test src/lib/__tests__/dns-plan.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { cheapestDnsTier, getTierLimits, type TierKey } from "../subscription.ts"

const dnsMinIntervalSeconds = (tier: TierKey) => getTierLimits(tier).minDnsIntervalSeconds

test("DNS checks start on the first paid plan", () => {
  assert.equal(dnsMinIntervalSeconds("free"), null)
  assert.deepEqual(cheapestDnsTier(), { tier: "indie", name: "Indie" })
})

test("DNS intervals: 5 minutes on Indie and Nano, 1 minute on Pro, nothing faster", () => {
  assert.deepEqual((["indie", "nano", "pro"] as const).map(dnsMinIntervalSeconds), [300, 300, 60])
  assert.equal(cheapestDnsTier(300)?.tier, "indie")
  assert.equal(cheapestDnsTier(120)?.tier, "pro")
  assert.equal(cheapestDnsTier(60)?.tier, "pro")
  assert.equal(cheapestDnsTier(30), null)
})
