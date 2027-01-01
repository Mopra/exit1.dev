// Run with: node --test src/lib/__tests__/public-status-view.test.ts
// Pins what the public status page helpers do today, odd cases included.
import test from "node:test"
import assert from "node:assert/strict"

import {
  DAY_MS,
  FAVICON_MARKER_ID,
  FAVICON_PATH,
  HEARTBEAT_DAYS,
  buildDownDotSvg,
  buildFallbackHeartbeat,
  buildFaviconDataUrl,
  formatRelativeTime,
  getDayStart,
  getFolderColor,
  getHealthChipClasses,
  getHealthLabel,
  getHealthTone,
  getHeartbeatLabel,
  getHeartbeatTone,
  getStatusLayoutConfig,
  normalizeBrandColor,
  normalizeFolder,
  toMapChecks,
} from "../public-status-view.ts"

type HeartbeatArg = Parameters<typeof getHeartbeatTone>[0]
type LayoutArg = Parameters<typeof getStatusLayoutConfig>[0]

const GARBAGE = ["", "Online", "up", "down", "OFFLINE", "nonsense"]

test("the constants", () => {
  assert.equal(HEARTBEAT_DAYS, 60)
  assert.equal(DAY_MS, 86_400_000)
  assert.equal(FAVICON_PATH, "/e_.svg")
  assert.equal(FAVICON_MARKER_ID, "exit1-down-marker")
})

test("the health label per status", () => {
  assert.equal(getHealthLabel("online"), "Online")
  assert.equal(getHealthLabel("UP"), "Online")
  assert.equal(getHealthLabel("offline"), "Offline")
  assert.equal(getHealthLabel("DOWN"), "Offline")
  assert.equal(getHealthLabel("REACHABLE_WITH_ERROR"), "Degraded")
  assert.equal(getHealthLabel("REDIRECT"), "Redirect")
  assert.equal(getHealthLabel("maintenance"), "Under maintenance")
  assert.equal(getHealthLabel("disabled"), "Paused")
  assert.equal(getHealthLabel("unknown"), "Unknown")
  assert.equal(getHealthLabel(), "Unknown")
  assert.equal(getHealthLabel(null as unknown as string), "Unknown")
  for (const status of GARBAGE) assert.equal(getHealthLabel(status), "Unknown", status)
})

test("the health tone per status", () => {
  assert.equal(getHealthTone("online"), "bg-success")
  assert.equal(getHealthTone("UP"), "bg-success")
  assert.equal(getHealthTone("offline"), "bg-destructive")
  assert.equal(getHealthTone("DOWN"), "bg-destructive")
  assert.equal(getHealthTone("REACHABLE_WITH_ERROR"), "bg-warning")
  assert.equal(getHealthTone("REDIRECT"), "bg-primary")
  assert.equal(getHealthTone("maintenance"), "bg-warning")
  assert.equal(getHealthTone("disabled"), "bg-warning/70")
  assert.equal(getHealthTone("unknown"), "bg-muted-foreground/40")
  assert.equal(getHealthTone(), "bg-muted-foreground/40")
  for (const status of GARBAGE) assert.equal(getHealthTone(status), "bg-muted-foreground/40", status)
})

test("the health chip classes per status", () => {
  assert.equal(getHealthChipClasses("online"), "bg-success/10 text-success")
  assert.equal(getHealthChipClasses("UP"), "bg-success/10 text-success")
  assert.equal(getHealthChipClasses("offline"), "bg-destructive/10 text-destructive")
  assert.equal(getHealthChipClasses("DOWN"), "bg-destructive/10 text-destructive")
  assert.equal(getHealthChipClasses("REACHABLE_WITH_ERROR"), "bg-warning/10 text-warning")
  assert.equal(getHealthChipClasses("REDIRECT"), "bg-primary/10 text-primary")
  assert.equal(getHealthChipClasses("maintenance"), "bg-warning/10 text-warning")
  // Paused has its own tone (bg-warning/70) but shares the maintenance chip.
  assert.equal(getHealthChipClasses("disabled"), "bg-warning/10 text-warning")
  assert.equal(getHealthChipClasses("unknown"), "bg-muted text-muted-foreground")
  assert.equal(getHealthChipClasses(), "bg-muted text-muted-foreground")
  for (const status of GARBAGE) assert.equal(getHealthChipClasses(status), "bg-muted text-muted-foreground", status)
})

test("the heartbeat tone and label per day status", () => {
  assert.equal(getHeartbeatTone("online"), "bg-success")
  assert.equal(getHeartbeatTone("offline"), "bg-destructive")
  assert.equal(getHeartbeatTone("unknown"), "bg-muted")
  assert.equal(getHeartbeatLabel("online"), "Healthy")
  assert.equal(getHeartbeatLabel("offline"), "Issues")
  assert.equal(getHeartbeatLabel("unknown"), "No data")
  // The check statuses UP, DOWN and maintenance are not day statuses here.
  for (const status of ["UP", "DOWN", "maintenance", "", undefined]) {
    assert.equal(getHeartbeatTone(status as HeartbeatArg), "bg-muted")
    assert.equal(getHeartbeatLabel(status as HeartbeatArg), "No data")
  }
})

test("relative time: just now under 45 seconds, then seconds, minutes, hours, days", () => {
  const NOW = 1_800_000_000_000
  const ago = (ms: number) => formatRelativeTime(NOW - ms, NOW)
  assert.equal(ago(0), "just now")
  assert.equal(ago(44_999), "just now")
  assert.equal(ago(45_000), "45s ago")
  assert.equal(ago(59_999), "59s ago")
  assert.equal(ago(60_000), "1m ago")
  assert.equal(ago(59 * 60_000 + 59_999), "59m ago")
  assert.equal(ago(60 * 60_000), "1h ago")
  assert.equal(ago(24 * 60 * 60_000 - 1), "23h ago")
  assert.equal(ago(DAY_MS), "1d ago")
  // No week, month or year unit.
  assert.equal(ago(400 * DAY_MS), "400d ago")
})

test("relative time for a future or broken timestamp", () => {
  const NOW = 1_800_000_000_000
  assert.equal(formatRelativeTime(NOW + 5 * DAY_MS, NOW), "just now")
  assert.equal(formatRelativeTime(NaN, NOW), "NaNd ago")
  assert.equal(formatRelativeTime(NOW, NaN), "NaNd ago")
  assert.equal(formatRelativeTime(0, NOW), `${Math.floor(NOW / DAY_MS)}d ago`)
})

test("the start of a day is local midnight", () => {
  const midnight = new Date(2026, 5, 15, 0, 0, 0, 0).getTime()
  assert.equal(getDayStart(new Date(2026, 5, 15, 13, 45, 12, 345).getTime()), midnight)
  assert.equal(getDayStart(midnight), midnight)
  assert.equal(getDayStart(new Date(2026, 5, 15, 23, 59, 59, 999).getTime()), midnight)
  assert.equal(getDayStart(midnight - 1), new Date(2026, 5, 14).getTime())
  assert.ok(Number.isNaN(getDayStart(NaN)))
})

test("the fallback heartbeat is 60 unknown days ending on the end date's day", () => {
  const end = new Date(2026, 5, 15, 13, 45).getTime()
  const days = buildFallbackHeartbeat(end)
  assert.equal(days.length, 60)
  const start = getDayStart(end - 59 * DAY_MS)
  assert.equal(days[0].day, start)
  days.forEach((entry, index) => {
    assert.deepEqual(entry, {
      day: start + index * DAY_MS,
      status: "unknown",
      totalChecks: 0,
      issueCount: 0,
      onlineChecks: 0,
      offlineChecks: 0,
    })
  })
  // Days are 24 hour steps from the first local midnight, so the last one is
  // within an hour of the end date's own midnight (off by the DST shift, if any).
  assert.ok(Math.abs(days[59].day - getDayStart(end)) <= 60 * 60 * 1000)
})

test("the fallback heartbeat for a broken end date is 60 days with NaN", () => {
  const days = buildFallbackHeartbeat(NaN)
  assert.equal(days.length, 60)
  assert.ok(days.every((entry) => Number.isNaN(entry.day) && entry.status === "unknown"))
})

test("the favicon data URL is the URL-encoded svg", () => {
  assert.equal(buildFaviconDataUrl(""), "data:image/svg+xml,")
  assert.equal(
    buildFaviconDataUrl('<svg fill="#fff">a b</svg>'),
    "data:image/svg+xml,%3Csvg%20fill%3D%22%23fff%22%3Ea%20b%3C%2Fsvg%3E",
  )
  assert.equal(buildFaviconDataUrl("not svg"), "data:image/svg+xml,not%20svg")
})

test("a folder is trimmed, a blank one is null, nothing else is cleaned", () => {
  assert.equal(normalizeFolder(), null)
  assert.equal(normalizeFolder(null), null)
  assert.equal(normalizeFolder(""), null)
  assert.equal(normalizeFolder("   "), null)
  assert.equal(normalizeFolder(" Team A "), "Team A")
  assert.equal(normalizeFolder("/a//b\\c/"), "/a//b\\c/")
  assert.equal(normalizeFolder("a   b"), "a   b")
})

test("the folder colour is looked up by the cleaned folder path", () => {
  const colors = { "Team A": "blue", "a/b": "red", plain: "default", empty: "" }
  assert.equal(getFolderColor(colors, "Team A"), "blue")
  assert.equal(getFolderColor(colors, "  Team   A  "), "blue")
  assert.equal(getFolderColor(colors, "a/b"), "red")
  assert.equal(getFolderColor(colors, "\\a\\\\b\\"), "red")
  assert.equal(getFolderColor(colors, "//a///b//"), "red")
  // Spaces around a slash are kept, so this is another key.
  assert.equal(getFolderColor(colors, "a / b"), undefined)
  assert.equal(getFolderColor(colors, "team a"), undefined)
})

test("no folder, no colour, the default colour and an empty colour all give undefined", () => {
  const colors = { plain: "default", empty: "" }
  assert.equal(getFolderColor(colors), undefined)
  assert.equal(getFolderColor(colors, null), undefined)
  assert.equal(getFolderColor(colors, ""), undefined)
  assert.equal(getFolderColor(colors, "   "), undefined)
  assert.equal(getFolderColor(colors, "/"), undefined)
  assert.equal(getFolderColor(colors, " \\ / "), undefined)
  assert.equal(getFolderColor(colors, "missing"), undefined)
  assert.equal(getFolderColor(colors, "plain"), undefined)
  assert.equal(getFolderColor(colors, "empty"), undefined)
  assert.equal(getFolderColor({}, "Team A"), undefined)
})

test("a folder named like a built-in object property returns that property", () => {
  // The lookup is a plain property read on the colours object.
  assert.equal(typeof getFolderColor({}, "toString"), "function")
  assert.equal(typeof getFolderColor({}, "constructor"), "function")
})

test("a hex brand colour gets a leading hash, its case is kept", () => {
  assert.equal(normalizeBrandColor("fff"), "#fff")
  assert.equal(normalizeBrandColor("#fff"), "#fff")
  assert.equal(normalizeBrandColor("A1B2C3"), "#A1B2C3")
  assert.equal(normalizeBrandColor("  #a1b2c3  "), "#a1b2c3")
})

test("a missing or blank brand colour is null, without throwing", () => {
  assert.equal(normalizeBrandColor(), null)
  assert.equal(normalizeBrandColor(null), null)
  assert.equal(normalizeBrandColor(undefined), null)
  assert.equal(normalizeBrandColor(""), null)
  assert.equal(normalizeBrandColor("   "), null)
})

test("a brand colour that is not 3 or 6 hex digits is returned trimmed and unchecked", () => {
  assert.equal(normalizeBrandColor("red"), "red")
  assert.equal(normalizeBrandColor(" rgb(1, 2, 3) "), "rgb(1, 2, 3)")
  assert.equal(normalizeBrandColor("ffff"), "ffff")
  assert.equal(normalizeBrandColor("#12345678"), "#12345678")
  assert.equal(normalizeBrandColor("ggg"), "ggg")
  assert.equal(normalizeBrandColor("javascript:alert(1)"), "javascript:alert(1)")
})

test("a brand colour that is not text throws", () => {
  assert.throws(() => normalizeBrandColor(123 as unknown as string), TypeError)
})

test("the layout config per layout", () => {
  assert.deepEqual(getStatusLayoutConfig("grid-2"), {
    gridClassName: "grid gap-4 md:grid-cols-2",
    wrapperClassName: "w-full",
    isCustom: false,
  })
  assert.deepEqual(getStatusLayoutConfig("grid-3"), {
    gridClassName: "grid gap-4 md:grid-cols-3",
    wrapperClassName: "w-full",
    isCustom: false,
  })
  assert.deepEqual(getStatusLayoutConfig("single-5xl"), {
    gridClassName: "grid gap-4 grid-cols-1",
    wrapperClassName: "w-full max-w-5xl mx-auto",
    isCustom: false,
  })
  assert.deepEqual(getStatusLayoutConfig("custom"), {
    gridClassName: "",
    wrapperClassName: "w-full",
    isCustom: true,
  })
})

test("a missing or unknown layout is the two column grid", () => {
  const twoColumns = getStatusLayoutConfig("grid-2")
  assert.deepEqual(getStatusLayoutConfig(), twoColumns)
  assert.deepEqual(getStatusLayoutConfig(undefined), twoColumns)
  assert.deepEqual(getStatusLayoutConfig(null as unknown as LayoutArg), twoColumns)
  assert.deepEqual(getStatusLayoutConfig("grid-4" as unknown as LayoutArg), twoColumns)
  assert.deepEqual(getStatusLayoutConfig("" as unknown as LayoutArg), twoColumns)
})

test("the down dot for a custom favicon is a complete svg in the given color", () => {
  const svg = buildDownDotSvg("red")
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg".*fill="red".*<\/svg>$/)
})

test("a visitor's map has the checks with a location, with their status and region", () => {
  const base = { name: "Shop", url: "https://shop.example", lastChecked: 5, responseTime: 120 }
  const map = { latitude: 42.3, longitude: -71, city: "Boston", country: "US", checkRegion: "vps-us-1", statusCode: 200 }
  const checks = toMapChecks([
    { ...base, checkId: "a", status: "online", map },
    { ...base, checkId: "b", status: "online" },
    { ...base, checkId: "c", status: "maintenance", map },
    { ...base, checkId: "d", status: "disabled", map: { ...map, city: null } },
  ])
  assert.deepEqual(checks.map((c) => c.id), ["a", "c", "d"])
  assert.equal(checks[0].targetLatitude, 42.3)
  assert.equal(checks[0].checkRegion, "vps-us-1")
  assert.equal(checks[0].maintenanceMode, false)
  assert.equal(checks[1].maintenanceMode, true)
  assert.equal(checks[2].disabled, true)
  assert.equal(checks[2].targetCity, undefined)
})
