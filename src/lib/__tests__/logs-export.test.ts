// Run with: node --test src/lib/__tests__/logs-export.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import type { CheckHistory } from "../../api/types"
import { LOG_EXPORT_HEADERS, LOG_EXPORT_WIDTHS, logExportRow } from "../logs-export.ts"
import { maintenanceLabel } from "../logs-view.ts"

const check = { name: "Shop", url: "https://shop.example" }
const entry = (extra: Partial<CheckHistory>) =>
  ({ id: "1", websiteId: "c", timestamp: Date.UTC(2026, 11, 31, 23, 5, 9), status: "online", ...extra }) as CheckHistory

test("headers, widths and cells line up", () => {
  assert.equal(LOG_EXPORT_WIDTHS.length, LOG_EXPORT_HEADERS.length)
  assert.equal(logExportRow(entry({}), check).length, LOG_EXPORT_HEADERS.length)
})

test("a healthy row has UTC times and no second region", () => {
  assert.deepEqual(logExportRow(entry({ statusCode: 200, responseTime: 80, region: "vps-eu-1" }), check), [
    "online", "Shop", "https://shop.example", "Dec 31, 2026", "23:05:09", 200, 80, "N/A",
    "Frankfurt", "N/A", "N/A", "N/A", "N/A",
  ])
})

test("a failure says what the second region saw", () => {
  const failed = entry({
    status: "offline", error: "timeout", region: "vps-us-1",
    peerCheckedAt: 1, peerRegion: "vps-eu-1", peerReachable: true, peerStatus: "offline", peerStatusCode: 503, peerResponseTime: 40,
  })
  assert.deepEqual(logExportRow(failed, check).slice(7), ["timeout", "Boston", "Frankfurt", "offline", 503, 40])
  assert.equal(logExportRow({ ...failed, peerReachable: false }, check)[10], "no answer")
})

test("each maintenance event has its own label", () => {
  assert.equal(maintenanceLabel("maintenance_start"), "Maintenance started")
  assert.equal(maintenanceLabel("maintenance_end"), "Maintenance ended")
  assert.equal(maintenanceLabel("maintenance_scheduled"), "Maintenance scheduled")
  assert.equal(maintenanceLabel("maintenance_schedule_cancelled"), "Scheduled maintenance cancelled")
  assert.equal(maintenanceLabel(undefined), "Maintenance")
})
