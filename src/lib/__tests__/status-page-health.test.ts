// Run with: node --test src/lib/__tests__/status-page-health.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { groupMaintenance, liveCheckStatus, overallLabel, summarizeHealth } from "../status-page-health.ts"

const label = (...statuses: string[]) => overallLabel(summarizeHealth(statuses.map((status) => ({ status }))))

test("the overall status puts outages before maintenance", () => {
  assert.equal(label("online", "UP"), "All systems operational")
  assert.equal(label("online", "maintenance"), "Some systems are under maintenance")
  assert.equal(label("maintenance", "maintenance"), "Under maintenance")
  assert.equal(label("offline", "maintenance"), "Partial outage in progress")
  assert.equal(label("offline", "DOWN"), "Major outage in progress")
  assert.equal(label("REACHABLE_WITH_ERROR", "maintenance"), "Some systems are degraded")
})

test("a check in maintenance is not counted as operational or down", () => {
  const summary = summarizeHealth([{ status: "online" }, { status: "maintenance" }, { status: "offline" }])
  assert.deepEqual([summary.operational, summary.maintenance, summary.down, summary.total], [1, 1, 1, 3])
})

const MIN = 60_000
const T = 1_800_000_000_000

test("checks that share a window are one entry, active first", () => {
  const window = { startsAt: T + 60 * MIN, endsAt: T + 120 * MIN }
  const groups = groupMaintenance([
    { checkId: "a", name: "A", status: "online", upcomingMaintenance: { startsAt: T + 90 * MIN, endsAt: T + 95 * MIN } },
    { checkId: "b", name: "B", status: "online", upcomingMaintenance: window },
    { checkId: "c", name: "C", status: "online", upcomingMaintenance: { ...window } },
    { checkId: "d", name: "D", status: "maintenance", maintenanceEndsAt: T + 5 },
    { checkId: "e", name: "E", status: "maintenance", maintenanceEndsAt: T + 900 },
    { checkId: "f", name: "F", status: "maintenance", maintenanceEndsAt: null },
    { checkId: "g", name: "G", status: "online" },
  ])
  assert.deepEqual(groups.map((g) => [g.kind, g.names]), [
    ["active", ["D", "E"]],
    ["active", ["F"]],
    ["upcoming", ["B", "C"]],
    ["upcoming", ["A"]],
  ])
})

test("a snapshot from before maintenance existed lists nothing", () => {
  assert.deepEqual(groupMaintenance([{ checkId: "a", name: "A", status: "online" }]), [])
})

test("live data never flips a check out of maintenance", () => {
  const live = (snapshot: string, check: Parameters<typeof liveCheckStatus>[1]) => liveCheckStatus(snapshot, check, T)
  assert.equal(live("maintenance", { status: "online" }), "maintenance")
  assert.equal(live("online", { status: "offline", maintenanceMode: true }), "maintenance")
  assert.equal(live("online", { status: "offline", maintenanceMode: false }), "offline")
  assert.equal(live("maintenance", undefined), "maintenance")
  assert.equal(live("online", { status: "online", maintenanceMode: true, disabled: true }), "online")
})

test("a live flag left on after the window does not keep the check in maintenance", () => {
  const check = { status: "online", maintenanceMode: true, maintenanceExpiresAt: T }
  assert.equal(liveCheckStatus("online", check, T - 1), "maintenance")
  assert.equal(liveCheckStatus("online", check, T), "online")
})
