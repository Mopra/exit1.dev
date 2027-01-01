// Run with: node --test src/lib/__tests__/report-view.test.ts
import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import type { CheckReport, ReportSlice } from "../../api/types"
import {
  formatResponseMs,
  isLonePoint,
  reportBars,
  reportCacheKey,
  reportFigures,
  reportNotes,
  reportRange,
  retryDelayMs,
} from "../report-view.ts"

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const at = (iso: string) => Date.parse(`${iso}Z`)

const realZone = process.env.TZ
afterEach(() => {
  if (realZone === undefined) delete process.env.TZ
  else process.env.TZ = realZone
})

const slice = (day: string, over: Partial<ReportSlice> = {}): ReportSlice => ({
  day, startMs: at(`${day}T00:00`), endMs: at(`${day}T00:00`) + DAY,
  upMs: DAY, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0,
  outages: 0, avgResponseMs: null, responseSamples: 0, ...over,
})
const unmeasured = { upMs: 0, noDataMs: DAY }

const report = (over: Partial<CheckReport> = {}): CheckReport => ({
  timeZone: "UTC", startMs: at("2026-12-01T00:00"), endMs: at("2026-12-04T00:00"), limitedBy: null,
  dataStartMs: at("2026-12-01T00:00"),
  totals: { upMs: 3 * DAY, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0 },
  uptimePercentage: 100, outages: [], mtbiMs: null,
  response: { avgMs: null, minMs: null, maxMs: null, samples: 0, skippedDays: 0 },
  checks: { total: 0, online: 0, offline: 0 }, unit: "day", slices: [], ...over,
})
const nothing = { upMs: 0, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 3 * DAY }

test("a response time over a second keeps its decimal", () => {
  assert.deepEqual(
    [0.4, 850, 999.4, 999.6, 1400, 1449, 12_000, null].map(formatResponseMs),
    ["0ms", "850ms", "999ms", "1.0s", "1.4s", "1.4s", "12.0s", "No data"],
  )
})

test("durations in the cards", () => {
  const downtime = (downMs: number) => reportFigures(report({ totals: { ...nothing, upMs: DAY, downMs } })).downtime
  assert.deepEqual([0, 42_000, 5 * MIN, 65 * MIN, 53 * HOUR].map(downtime), ["0m", "42s", "5m", "1h 5m", "2d 5h"])
})

test("nothing measured says so, and a fully down check says 0%", () => {
  const none = reportFigures(report({ uptimePercentage: null, dataStartMs: null, totals: nothing }))
  assert.deepEqual(none, { uptime: "No data", incidents: "No data", downtime: "No data", mtbi: "-", response: "No data" })
  const down = reportFigures(report({
    uptimePercentage: 0, totals: { ...nothing, noDataMs: 0, downMs: 3 * DAY }, mtbiMs: 3 * DAY,
    outages: [{ startMs: 0, endMs: 3 * DAY, ongoing: false }],
  }))
  assert.deepEqual([down.uptime, down.incidents, down.downtime, down.mtbi], ["0.00%", "1", "3d 0h", "3d 0h"])
})

test("uptime is rounded down, as on badges and status pages", () => {
  assert.equal(reportFigures(report({ uptimePercentage: 99.999 })).uptime, "99.99%")
  assert.equal(reportFigures(report({ uptimePercentage: 100 })).uptime, "100%")
})

test("a preset hits the cache again within five minutes, and the zone is part of the key", () => {
  const now = at("2026-12-20T15:01")
  const key = (nowMs: number, zone = "UTC") => {
    const { start, end } = reportRange("30d", undefined, nowMs)
    return reportCacheKey(start, end, zone)
  }
  assert.equal(key(now), key(now + 3 * MIN + 17))
  assert.notEqual(key(now), key(now + 5 * MIN))
  assert.notEqual(key(now), key(now, "Europe/Copenhagen"))
})

test("presets reach back their full length", () => {
  const now = at("2026-12-20T15:01")
  for (const [preset, days] of [["24h", 1], ["60d", 60], ["90d", 90]] as const) {
    assert.deepEqual(reportRange(preset, undefined, now), { start: now - days * DAY, end: now })
  }
})

test("picked days are whole local days, also over a clock change", () => {
  const picked = (zone: string, from: [number, number, number], to: [number, number, number]) => {
    process.env.TZ = zone
    const { start, end } = reportRange("24h", { from: new Date(...from), to: new Date(...to) }, 0)
    return [start, end].map((ms) => new Date(ms).toISOString().slice(0, 16))
  }
  assert.deepEqual(picked("America/Los_Angeles", [2026, 11, 29], [2026, 11, 31]), ["2026-12-29T08:00", "2027-01-01T08:00"])
  assert.deepEqual(picked("Europe/Copenhagen", [2026, 11, 29], [2026, 11, 31]), ["2026-12-28T23:00", "2026-12-31T23:00"])
  assert.deepEqual(picked("Europe/Copenhagen", [2026, 2, 29], [2026, 2, 29]), ["2026-03-28T23:00", "2026-03-29T22:00"])
})

test("a day bar carries its own date, west and east of UTC", () => {
  const data = { bucketSizeMs: DAY, report: report({ slices: ["2026-12-29", "2026-12-30", "2026-12-31"].map((d) => slice(d)) }) }
  for (const zone of ["America/Los_Angeles", "UTC", "Europe/Copenhagen", "Pacific/Auckland"]) {
    process.env.TZ = zone
    assert.deepEqual(reportBars(data, { locale: "en-US" }).map((b) => b.label), ["Dec 29", "Dec 30", "Dec 31"], zone)
  }
})

test("a day without data is a gap, a day down is 0", () => {
  const bars = reportBars({ bucketSizeMs: DAY, report: report({ slices: [
    slice("2026-12-01", { upMs: DAY - 6 * MIN, downMs: 6 * MIN, outages: 2, avgResponseMs: 200, responseSamples: 10 }),
    slice("2026-12-02", unmeasured),
    slice("2026-12-03", { upMs: 0, downMs: DAY, outages: 1 }),
  ] }) }, { locale: "en-US" })
  assert.deepEqual(bars, [
    { label: "Dec 1", incidents: 2, downtimeMin: 6, uptimePct: 99.58, avgResponseTime: 200 },
    { label: "Dec 2", incidents: null, downtimeMin: null, uptimePct: null, avgResponseTime: null },
    { label: "Dec 3", incidents: 1, downtimeMin: 1440, uptimePct: 0, avgResponseTime: null },
  ])
  assert.deepEqual([0, 1, 2].map((i) => isLonePoint(bars, i, "uptimePct")), [true, false, true])
})

test("a range without any data has no bars", () => {
  assert.deepEqual(reportBars({ bucketSizeMs: DAY, report: report({ slices: [slice("2026-12-01", unmeasured)] }) }), [])
})

test("weekly bars add up seven days and weigh response times by their checks", () => {
  const slices = Array.from({ length: 10 }, (_, i) => slice(`2026-12-${String(i + 1).padStart(2, "0")}`, { outages: 1, avgResponseMs: i === 0 ? 1000 : 100, responseSamples: i === 0 ? 2 : 1 }))
  const bars = reportBars({ bucketSizeMs: 7 * DAY, report: report({ slices }) }, { locale: "en-US" })
  assert.deepEqual(bars.map((b) => [b.label, b.incidents, b.avgResponseTime]), [["Dec 1", 7, 325], ["Dec 8", 3, 100]])
})

test("hours are labelled in the report's zone", () => {
  const hour = slice("2026-12-29", { startMs: at("2026-12-29T14:00"), endMs: at("2026-12-29T15:00"), upMs: HOUR })
  const [bar] = reportBars({ bucketSizeMs: HOUR, report: report({ unit: "hour", timeZone: "America/New_York", slices: [hour] }) }, { locale: "en-US" })
  assert.equal(bar.label, "09 AM")
})

test("the notes say since when, and what was left out", () => {
  assert.deepEqual(reportNotes(report(), at("2026-12-01T00:00"), "en-US"), [])
  const late = report({
    dataStartMs: at("2026-12-03T10:00"),
    totals: { ...nothing, upMs: HOUR, blockedMs: 3 * HOUR, maintenanceMs: 65 * MIN, noDataMs: 2 * DAY + 10 * HOUR + 30 * MIN },
  })
  assert.deepEqual(reportNotes(late, at("2026-12-01T00:00"), "en-US"), [
    "Data starts Dec 3, 2026.",
    "Not counted in uptime: 1h 5m maintenance, 3h 0m blocked by a firewall, 30m without data.",
  ])
})

test("an empty report says why", () => {
  const empty = (over: Partial<CheckReport>) => reportNotes(report({ dataStartMs: null, totals: nothing, ...over }), 0)
  const at0 = { startMs: at("2026-12-01T00:00"), endMs: at("2026-12-01T00:00") }
  assert.match(empty({ ...at0, limitedBy: "plan" })[0], /older than the history your plan keeps/)
  assert.match(empty({ ...at0, limitedBy: "created" })[0], /did not exist yet/)
  // No rows: paused, or from before we kept daily figures. We cannot tell which.
  assert.deepEqual(empty({}), ["We have no data for this check in this range."])
})

test("the page asks once more after a short wait, never after a long one", () => {
  assert.equal(retryDelayMs(12, false), 13_000)
  assert.equal(retryDelayMs(60, false), 61_000)
  assert.equal(retryDelayMs(12, true), null)
  assert.equal(retryDelayMs(61, false), null)
  assert.equal(retryDelayMs(undefined, false), null)
  assert.equal(retryDelayMs(0, false), null)
})
