// Run with: node --test src/lib/__tests__/webhook-events.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { webhookEventsFor } from "../webhook-events.ts"

const names = (paid: boolean, chosen?: string[]) => webhookEventsFor(paid, chosen).map((event) => event.value)

test("a paid plan can choose both DNS record events", () => {
  assert.deepEqual(names(true).slice(-2), ["dns_record_changed", "dns_record_missing"])
})

test("a failed lookup is no event of its own: it arrives as website_down", () => {
  assert.ok(!(names(true) as string[]).includes("dns_resolution_failed"))
})

test("Free is not offered DNS events, but can switch off one it still has", () => {
  assert.ok(!names(false).some((event) => event.startsWith("dns_")))
  assert.deepEqual(names(false, ["dns_record_changed"]).filter((event) => event.startsWith("dns_")), ["dns_record_changed"])
})
