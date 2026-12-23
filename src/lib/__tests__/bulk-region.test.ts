// Run with: node --test src/lib/__tests__/bulk-region.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import type { Website } from "../../types.ts"
import {
  changedSettingsFor,
  describeRegionPlan,
  describeRegionResult,
  isInRegion,
  listNames,
  planRegionMove,
  regionBlockReason,
} from "../bulk-region.ts"

const check = (id: string, over: Partial<Website> = {}): Website =>
  ({ id, name: id, url: `https://${id}.example`, type: "website", checkRegion: "vps-eu-1", ...over }) as Website

test("a mixed selection is split into move, already there and blocked", () => {
  const plan = planRegionMove(
    [
      check("eu"),
      check("us", { checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" }),
      check("dom", { type: "domain" }),
      check("beat", { type: "heartbeat" }),
      check("paused", { disabled: true }),
    ],
    "vps-us-1",
  )
  assert.deepEqual(plan.move.map((c) => c.id), ["eu", "paused"])
  assert.deepEqual(plan.alreadyThere.map((c) => c.id), ["us"])
  assert.deepEqual(plan.blocked.map((b) => [b.check.id, b.reason]), [["dom", "domain"], ["beat", "heartbeat"]])
})

test("only domain-only and heartbeat checks are blocked", () => {
  for (const type of ["website", "rest_endpoint", "tcp", "udp", "ping", "websocket", "redirect", "dns"] as const) {
    assert.equal(regionBlockReason({ type }), null)
  }
  assert.equal(regionBlockReason({ type: undefined }), null)
})

test("already there needs both the running region and the stored choice", () => {
  assert.equal(isInRegion({ checkRegion: "vps-eu-1" }, "vps-eu-1"), true)
  assert.equal(isInRegion({}, "vps-eu-1"), true)
  // After a downgrade: runs in Frankfurt, choice still says Boston.
  const reset = { checkRegion: "vps-eu-1", checkRegionOverride: "vps-us-1" } as const
  assert.equal(isInRegion(reset, "vps-us-1"), false)
  assert.equal(isInRegion(reset, "vps-eu-1"), false)
})

test("the call for a check carries the region only when it has to move", () => {
  const settings = { checkRegionOverride: "vps-us-1" as const }
  assert.deepEqual(changedSettingsFor(check("a"), settings), settings)
  assert.deepEqual(changedSettingsFor(check("a", { checkRegionOverride: "vps-us-1" }), settings), settings)
  assert.deepEqual(changedSettingsFor(check("a", { checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" }), settings), {})
  assert.deepEqual(changedSettingsFor(check("a", { type: "heartbeat" }), settings), {})
})

test("other settings still go to checks that cannot move", () => {
  const settings = { checkRegionOverride: "vps-us-1" as const, severity: 2 as const, timezone: undefined }
  assert.deepEqual(changedSettingsFor(check("a", { type: "domain" }), settings), { severity: 2 })
  assert.deepEqual(changedSettingsFor(check("a", { type: "domain", severity: 2 }), settings), {})
})

test("a retry after a partial failure sends only what is left", () => {
  const all = Array.from({ length: 500 }, (_, i) =>
    check(`c${i}`, i < 480 ? { checkRegion: "vps-us-1", checkRegionOverride: "vps-us-1" } : {}))
  assert.equal(planRegionMove(all, "vps-us-1").move.length, 20)
})

test("the text names what cannot move and why, and shortens long lists", () => {
  const plan = planRegionMove(
    [check("eu"), ...["d1", "d2", "d3", "d4", "d5"].map((id) => check(id, { type: "domain" }))],
    "vps-us-1",
  )
  assert.deepEqual(describeRegionPlan(plan, "vps-us-1"), [
    "1 check will move to Boston.",
    "5 checks can't move (domain only, so there is no uptime check to move): d1, d2, d3 and 2 more",
  ])
  assert.equal(describeRegionResult(plan, "vps-us-1"), "1 check moved to Boston. 5 can't move.")
  assert.equal(listNames([{ name: "a" }, { name: "b" }]), "a, b")
  assert.deepEqual(describeRegionPlan(planRegionMove([check("eu")], "vps-eu-1"), "vps-eu-1"), [
    "No checks to move to Frankfurt.",
    "1 check already in Frankfurt.",
  ])
})
