// Run with: node --test src/lib/__tests__/logs-view.test.ts
// Pins what the Logs page helpers do today, odd cases included.
import test from "node:test"
import assert from "node:assert/strict"

import {
  ALLOWED_TIME_RANGES,
  CACHE_DURATION,
  LAST_EVENT_CACHE_MS,
  MANUAL_LOG_STATUS_OPTIONS,
  RANGE_DAYS,
  SLOW_STAGE_STYLES,
  SLOW_STAGE_THRESHOLDS_MS,
  formatLogDate,
  formatLogDateTime,
  formatLogTime,
  formatTimeSinceUpdate,
  formatUtcDateTimeValue,
  getCacheDuration,
  getCacheTierDescription,
  getSlowStageTags,
  getStatusBorderColor,
  noop,
  parseUtcDateTimeValue,
  utcDayRange,
} from "../logs-view.ts"

type Entry = Parameters<typeof getSlowStageTags>[0]
const entry = (timings: Record<string, unknown>) => timings as unknown as Entry

// A zone far from UTC, so a helper that falls back to local time fails here.
process.env.TZ = "America/Los_Angeles"

const MIN = 60 * 1000

test("the time range presets and the days each one spans", () => {
  assert.deepEqual([...ALLOWED_TIME_RANGES], ["1h", "24h", "7d", "30d", "60d", "90d", "1y"])
  assert.deepEqual(RANGE_DAYS, { "1h": 1 / 24, "24h": 1, "7d": 7, "30d": 30, "60d": 60, "90d": 90, "1y": 365 })
  assert.deepEqual(Object.keys(RANGE_DAYS), [...ALLOWED_TIME_RANGES])
})

test("the manual log status options, in menu order", () => {
  assert.deepEqual(MANUAL_LOG_STATUS_OPTIONS, [
    { value: "unknown", label: "Unknown" },
    { value: "online", label: "Online" },
    { value: "offline", label: "Offline" },
    { value: "disabled", label: "Paused" },
  ])
})

test("the cache windows", () => {
  assert.deepEqual(CACHE_DURATION, {
    PAGE_1: 2 * MIN,
    PAGES_2_3: 5 * MIN,
    PAGES_4_10: 15 * MIN,
    PAGES_10_PLUS: 60 * MIN,
  })
  assert.equal(LAST_EVENT_CACHE_MS, 10 * MIN)
})

test("the cache window gets longer with the page number", () => {
  assert.equal(getCacheDuration(1), 2 * MIN)
  assert.equal(getCacheDuration(2), 5 * MIN)
  assert.equal(getCacheDuration(3), 5 * MIN)
  assert.equal(getCacheDuration(4), 15 * MIN)
  assert.equal(getCacheDuration(10), 15 * MIN)
  assert.equal(getCacheDuration(11), 60 * MIN)
  assert.equal(getCacheDuration(5000), 60 * MIN)
})

test("the cache window for page numbers that should not happen", () => {
  // Page 0 and negative pages fall into the 2 to 3 tier, not the page 1 tier.
  assert.equal(getCacheDuration(0), 5 * MIN)
  assert.equal(getCacheDuration(-4), 5 * MIN)
  assert.equal(getCacheDuration(1.5), 5 * MIN)
  assert.equal(getCacheDuration(NaN), 60 * MIN)
  assert.equal(getCacheDuration(Infinity), 60 * MIN)
})

test("the cache tier text follows the same page tiers", () => {
  assert.equal(getCacheTierDescription(1), "2min cache")
  assert.equal(getCacheTierDescription(2), "5min cache")
  assert.equal(getCacheTierDescription(3), "5min cache")
  assert.equal(getCacheTierDescription(4), "15min cache")
  assert.equal(getCacheTierDescription(10), "15min cache")
  assert.equal(getCacheTierDescription(11), "1hour cache")
  assert.equal(getCacheTierDescription(0), "5min cache")
  assert.equal(getCacheTierDescription(NaN), "1hour cache")
})

test("the row border colour per status", () => {
  for (const status of ["online", "UP", "REDIRECT"]) {
    assert.equal(getStatusBorderColor(status), "border-l-green-500/50")
    assert.equal(getStatusBorderColor(status, false), "border-l-green-500/50")
  }
  for (const status of ["offline", "DOWN", "REACHABLE_WITH_ERROR"]) {
    assert.equal(getStatusBorderColor(status), "border-l-red-500/50")
    assert.equal(getStatusBorderColor(status, true), "border-l-red-500/50")
    assert.equal(getStatusBorderColor(status, false), "border-l-amber-400/70")
  }
  assert.equal(getStatusBorderColor("disabled"), "border-l-amber-500/50")
  assert.equal(getStatusBorderColor("disabled", false), "border-l-amber-500/50")
})

test("an unknown, empty or wrongly cased status gets the yellow border", () => {
  assert.equal(getStatusBorderColor("unknown"), "border-l-yellow-500/50")
  assert.equal(getStatusBorderColor(""), "border-l-yellow-500/50")
  assert.equal(getStatusBorderColor("Online"), "border-l-yellow-500/50")
  assert.equal(getStatusBorderColor("down"), "border-l-yellow-500/50")
  assert.equal(getStatusBorderColor("maintenance"), "border-l-yellow-500/50")
  assert.equal(getStatusBorderColor(undefined as unknown as string), "border-l-yellow-500/50")
})

test("time since the last update, in seconds, minutes or hours", (t) => {
  const NOW = 1_800_000_000_000
  t.mock.method(Date, "now", () => NOW)
  assert.equal(formatTimeSinceUpdate(NOW), "0s ago")
  assert.equal(formatTimeSinceUpdate(NOW - 999), "0s ago")
  assert.equal(formatTimeSinceUpdate(NOW - 59_999), "59s ago")
  assert.equal(formatTimeSinceUpdate(NOW - 60_000), "1m ago")
  assert.equal(formatTimeSinceUpdate(NOW - 59 * MIN - 59_999), "59m ago")
  assert.equal(formatTimeSinceUpdate(NOW - 60 * MIN), "1h ago")
  // There is no day unit: long gaps stay in hours.
  assert.equal(formatTimeSinceUpdate(NOW - 100 * 60 * MIN), "100h ago")
})

test("time since the last update for a future or broken timestamp", (t) => {
  const NOW = 1_800_000_000_000
  t.mock.method(Date, "now", () => NOW)
  // A timestamp ahead of the clock gives a negative count.
  assert.equal(formatTimeSinceUpdate(NOW + 5_000), "-5s ago")
  assert.equal(formatTimeSinceUpdate(NOW + 2 * 60 * MIN), "-7200s ago")
  assert.equal(formatTimeSinceUpdate(NaN), "NaNh ago")
  assert.equal(formatTimeSinceUpdate(0), `${Math.floor(NOW / (60 * MIN))}h ago`)
})

test("noop takes anything and returns nothing", () => {
  assert.equal(noop(), undefined)
})

test("the slow stage thresholds and styles", () => {
  assert.deepEqual(SLOW_STAGE_THRESHOLDS_MS, { dnsMs: 3000, connectMs: 4000, tlsMs: 4000, ttfbMs: 4000 })
  assert.deepEqual(SLOW_STAGE_STYLES, {
    DNS: "border-stage-dns/30 bg-stage-dns/10 text-stage-dns",
    CONNECT: "border-stage-connect/30 bg-stage-connect/10 text-stage-connect",
    TLS: "border-stage-tls/30 bg-stage-tls/10 text-stage-tls",
    TTFB: "border-stage-ttfb/30 bg-stage-ttfb/10 text-stage-ttfb",
  })
})

test("a stage is slow only when it is over its threshold", () => {
  assert.deepEqual(getSlowStageTags(entry({ dnsMs: 3000, connectMs: 4000, tlsMs: 4000, ttfbMs: 4000 })), [])
  assert.deepEqual(getSlowStageTags(entry({ dnsMs: 3001, connectMs: 4001, tlsMs: 4001, ttfbMs: 4001 })), [
    { label: "DNS", value: 3001, className: SLOW_STAGE_STYLES.DNS },
    { label: "CONNECT", value: 4001, className: SLOW_STAGE_STYLES.CONNECT },
    { label: "TLS", value: 4001, className: SLOW_STAGE_STYLES.TLS },
    { label: "TTFB", value: 4001, className: SLOW_STAGE_STYLES.TTFB },
  ])
  // DNS has the lower threshold: 3500 is slow for DNS and fine for the rest.
  assert.deepEqual(getSlowStageTags(entry({ dnsMs: 3500, connectMs: 3500, tlsMs: 3500, ttfbMs: 3500 })), [
    { label: "DNS", value: 3500, className: SLOW_STAGE_STYLES.DNS },
  ])
  assert.deepEqual(getSlowStageTags(entry({ ttfbMs: 9000.5 })), [
    { label: "TTFB", value: 9000.5, className: SLOW_STAGE_STYLES.TTFB },
  ])
})

test("missing, null, text and NaN timings are never slow", () => {
  assert.deepEqual(getSlowStageTags(entry({})), [])
  assert.deepEqual(getSlowStageTags(entry({ dnsMs: null, connectMs: undefined, tlsMs: "9000", ttfbMs: NaN })), [])
  assert.deepEqual(getSlowStageTags(entry({ dnsMs: -1, connectMs: 0 })), [])
  assert.deepEqual(getSlowStageTags(entry({ dnsMs: Infinity })), [
    { label: "DNS", value: Infinity, className: SLOW_STAGE_STYLES.DNS },
  ])
})

test("log times and dates are UTC, not the zone of the browser", () => {
  const ms = Date.UTC(2027, 0, 1, 2, 5, 9)
  assert.equal(new Date(ms).getDate(), 31) // still Dec 31 in the test zone
  assert.equal(formatLogTime(ms), "02:05:09")
  assert.equal(formatLogDate(ms), "Jan 1, 2027")
  assert.equal(formatLogDateTime(ms), "Jan 1, 2027, 02:05:09 UTC")
})

test("midnight is 00, not 24", () => {
  assert.equal(formatLogTime(Date.UTC(2027, 0, 1)), "00:00:00")
})

test("the manual entry time goes in and out as UTC", () => {
  const ms = Date.UTC(2026, 11, 31, 23, 59)
  assert.equal(formatUtcDateTimeValue(ms), "2026-12-31T23:59")
  assert.equal(parseUtcDateTimeValue("2026-12-31T23:59"), ms)
  assert.equal(parseUtcDateTimeValue("2026-12-31T23:59:30"), ms + 30_000)
  assert.equal(parseUtcDateTimeValue(""), null)
  assert.equal(parseUtcDateTimeValue("nonsense"), null)
  assert.equal(formatUtcDateTimeValue(NaN), "")
})

test("a custom range covers whole UTC days", () => {
  assert.deepEqual(utcDayRange("2026-12-30", "2026-12-31"), {
    start: Date.UTC(2026, 11, 30),
    end: Date.UTC(2027, 0, 1) - 1,
  })
  assert.deepEqual(utcDayRange("2026-12-30", "2026-12-30"), {
    start: Date.UTC(2026, 11, 30),
    end: Date.UTC(2026, 11, 31) - 1,
  })
  assert.equal(utcDayRange("", "2026-12-30"), null)
})
