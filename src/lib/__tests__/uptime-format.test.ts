// Run with: node --test src/lib/__tests__/uptime-format.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import {
  combinedDowntimeMs,
  formatDowntime,
  formatUptimePercent,
  measuredDowntimeMs,
  timeWeightedUptime,
  windowUptime,
} from "../uptime-format.ts"

test("uptime is rounded down to two decimals, 100% only for a true 100", () => {
  assert.equal(formatUptimePercent(100), "100%")
  assert.equal(formatUptimePercent(99.9966), "99.99%")
  assert.equal(formatUptimePercent(99.99), "99.99%")
  assert.equal(formatUptimePercent(99.95), "99.95%")
  assert.equal(formatUptimePercent(98.91), "98.91%")
  assert.equal(formatUptimePercent(0), "0.00%")
})

test("a missing value is unknown, never 0%", () => {
  assert.equal(formatUptimePercent(null), null)
  assert.equal(formatUptimePercent(undefined), null)
  assert.equal(formatUptimePercent(NaN), null)
})

const DAY = 24 * 60 * 60 * 1000
const MIN = 60 * 1000

test("a short outage counts by its length, not by rows logged", () => {
  const days = Array.from({ length: 30 }, () => ({ upMs: DAY, downMs: 0 }))
  days[12] = { upMs: DAY - 5 * MIN, downMs: 5 * MIN }
  assert.equal(formatUptimePercent(timeWeightedUptime(days)), "99.98%")
  days[12] = { upMs: DAY - 1000, downMs: 1000 }
  assert.equal(formatUptimePercent(timeWeightedUptime(days)), "99.99%")
})

test("no measured time is unknown, even when rows were logged", () => {
  assert.equal(timeWeightedUptime([]), null)
  assert.equal(timeWeightedUptime([{}, { upMs: 0, downMs: 0 }]), null)
  const rowsOnly = [{ totalChecks: 10, onlineChecks: 10, offlineChecks: 0 }]
  assert.equal(timeWeightedUptime(rowsOnly as object[]), null)
})

test("days without the fields are skipped", () => {
  assert.equal(timeWeightedUptime([{}, { upMs: 3 * MIN, downMs: MIN }, { upMs: null, downMs: null }]), 75)
  assert.equal(timeWeightedUptime([{ upMs: 3 * MIN }, { downMs: MIN }]), 75)
  assert.equal(timeWeightedUptime([{ downMs: DAY }]), 0)
})

test("the 30-day backend number only stands in for a 30-day window", () => {
  assert.equal(windowUptime([{}], 30, 99.5), 99.5)
  assert.equal(windowUptime([{}], 7, 99.5), null)
  assert.equal(windowUptime([{}], 90, 99.5), null)
  assert.equal(windowUptime([{}], 30, null), null)
  assert.equal(windowUptime([{ upMs: DAY, downMs: 0 }], 30, 50), 100)
})

test("downtime is the measured time down, not a share of rows", () => {
  const day = { totalChecks: 24, offlineChecks: 1, upMs: DAY - 2 * MIN, downMs: 2 * MIN }
  assert.equal(measuredDowntimeMs([day, {}, { upMs: DAY, downMs: 0 }]), 2 * MIN)
  assert.equal(measuredDowntimeMs([{ upMs: DAY, downMs: 0 }]), 0)
  assert.equal(measuredDowntimeMs([{ downMs: MIN }]), MIN)
})

test("downtime without measured time is unknown, even when rows failed", () => {
  assert.equal(measuredDowntimeMs([]), null)
  assert.equal(measuredDowntimeMs([{}, { upMs: 0, downMs: 0 }, { upMs: null, downMs: null }]), null)
  const rowsOnly = [{ totalChecks: 10, offlineChecks: 3 }]
  assert.equal(measuredDowntimeMs(rowsOnly as object[]), null)
})

test("total and average downtime skip unknown checks", () => {
  const checks = [[{ upMs: DAY, downMs: 6 * MIN }], [{ upMs: DAY, downMs: 0 }], [{}], []]
  assert.equal(combinedDowntimeMs(checks, "total"), 6 * MIN)
  assert.equal(combinedDowntimeMs(checks, "average"), 3 * MIN)
  assert.equal(combinedDowntimeMs([[{}], []], "total"), null)
  assert.equal(combinedDowntimeMs([[{}], []], "average"), null)
  assert.equal(combinedDowntimeMs([], "average"), null)
})

test("real downtime never prints as 0, and unknown never as 0h", () => {
  assert.equal(formatDowntime(null), "--")
  assert.equal(formatDowntime(0), "0h")
  assert.equal(formatDowntime(0.4), "1s")
  assert.equal(formatDowntime(42_000), "42s")
  assert.equal(formatDowntime(59_999), "59s")
  assert.equal(formatDowntime(MIN), "1m")
  assert.equal(formatDowntime(59.6 * MIN), "1h 0m")
  assert.equal(formatDowntime(185 * MIN), "3h 5m")
  assert.equal(formatDowntime(DAY - 1), "1d 0h")
  assert.equal(formatDowntime(DAY + 2 * 60 * MIN), "1d 2h")
})
