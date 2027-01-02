// Run with: node --test src/lib/__tests__/logs-entry.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import type { CheckHistory } from "../../api/types"
import { formatSiteTime, toLogEntry } from "../logs-entry.ts"

const site = { id: "c", name: "Shop", url: "https://shop.example", timezone: "Europe/Copenhagen" }
const entry = {
  id: "r1", websiteId: "c", userId: "u", createdAt: 1, timestamp: Date.UTC(2026, 11, 31, 23, 5, 9), status: "offline",
  statusCode: 500, edgeHeadersJson: "{}", responseBodySample: "oops", targetIsp: "ISP", peerRegion: "vps-us-1", confirmed: true,
} as CheckHistory

test("a row gets the check's name, UTC time and local time, and keeps every detail", () => {
  const row = toLogEntry(entry, site)
  assert.deepEqual([row.websiteName, row.websiteUrl, row.time, row.date], ["Shop", "https://shop.example", "23:05:09", "Dec 31, 2026"])
  assert.match(row.localTime!, /^12:05:09\sAM/)
  assert.deepEqual(
    [row.edgeHeadersJson, row.responseBodySample, row.targetIsp, row.peerRegion, row.confirmed],
    ["{}", "oops", "ISP", "vps-us-1", true],
  )
})

test("no zone, or an unknown one, gives no local time", () => {
  assert.equal(formatSiteTime(0), undefined)
  assert.equal(formatSiteTime(0, null), undefined)
  assert.equal(formatSiteTime(0, "Nowhere/Land"), undefined)
})
