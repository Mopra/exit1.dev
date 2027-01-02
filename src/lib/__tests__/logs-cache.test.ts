// Run with: node --test src/lib/__tests__/logs-cache.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import type { CheckHistory } from "../../api/types"
import {
  cacheLogDetails, cacheLogPage, emptyListCoversLastDay, getCachedLogDetails, getCachedLogPage, hourIsSettled, shareRequest,
} from "../logs-cache.ts"

const MIN = 60 * 1000
const row = (id: string) => ({ id, websiteId: "c", timestamp: 1, status: "online" }) as CheckHistory
const page = (number: number, timestamp: number) => ({ rows: [row("a")], timestamp, page: number, totalPages: 1, totalLogs: -1 })

test("a page is reused while it is fresh, and older pages stay fresh longer", () => {
  cacheLogPage("fresh", page(1, 1000))
  cacheLogPage("fresh", page(5, 1000))
  assert.equal(getCachedLogPage("fresh", 1, 1000 + 2 * MIN - 1, 0)?.rows[0].id, "a")
  assert.equal(getCachedLogPage("fresh", 1, 1000 + 2 * MIN, 0), undefined)
  assert.equal(getCachedLogPage("fresh", 5, 1000 + 14 * MIN, 0)?.page, 5)
  assert.equal(getCachedLogPage("other", 1, 1000, 0), undefined)
})

test("a new page 1 drops the later pages of the same check and filters only", () => {
  cacheLogPage("check-a", page(1, 1000))
  cacheLogPage("check-a", page(2, 1000))
  cacheLogPage("check-a", page(12, 1000))
  cacheLogPage("check-a-offline", page(2, 1000))
  assert.equal(getCachedLogPage("check-a", 1, 2000, 0)?.page, 1, "reading a later page keeps page 1")
  cacheLogPage("check-a", page(1, 2000))
  assert.equal(getCachedLogPage("check-a", 1, 2000, 0)?.timestamp, 2000)
  assert.equal(getCachedLogPage("check-a", 2, 2000, 0), undefined)
  assert.equal(getCachedLogPage("check-a", 12, 2000, 0), undefined)
  assert.equal(getCachedLogPage("check-a-offline", 2, 2000, 0)?.page, 2)
})

test("opening Logs again reads page 1 again, and paging within a visit stays cached", () => {
  cacheLogPage("visit", page(1, 1000))
  assert.equal(getCachedLogPage("visit", 1, 1500, 1000)?.page, 1, "same visit")
  assert.equal(getCachedLogPage("visit", 1, 1500, 1400), undefined, "next visit")
  cacheLogPage("visit", page(1, 1500))
  cacheLogPage("visit", page(2, 1600))
  assert.equal(getCachedLogPage("visit", 1, 1700, 1400)?.timestamp, 1500)
  assert.equal(getCachedLogPage("visit", 2, 1700, 1400)?.timestamp, 1600)
})

test("details are kept per check and row, and the oldest go first", () => {
  cacheLogDetails("c", row("kept"))
  assert.equal(getCachedLogDetails("c", "kept")?.id, "kept")
  assert.equal(getCachedLogDetails("other", "kept"), undefined)
  for (let i = 0; i < 200; i++) cacheLogDetails("c", row(`r${i}`))
  assert.equal(getCachedLogDetails("c", "kept"), undefined)
  assert.equal(getCachedLogDetails("c", "r199")?.id, "r199")
})

test("the same request at the same time runs once, and again after it ended", async () => {
  let calls = 0
  const ask = async () => ++calls
  assert.deepEqual(await Promise.all([shareRequest("k", ask), shareRequest("k", ask)]), [1, 1])
  assert.equal(await shareRequest("k", ask), 2)
  await assert.rejects(shareRequest("k", async () => { throw new Error("no") }), /no/)
  assert.equal(await shareRequest("k", ask), 3)
})

test("an empty list answers for the last day only when nothing was filtered away", () => {
  const view = { dateRange: "24h", customRange: false, statusFilter: "all", searchTerm: " ", page: 1 } as const
  assert.equal(emptyListCoversLastDay(view), true)
  assert.equal(emptyListCoversLastDay({ ...view, dateRange: "30d" }), true)
  assert.equal(emptyListCoversLastDay({ ...view, dateRange: "1h" }), false)
  assert.equal(emptyListCoversLastDay({ ...view, customRange: true }), false)
  assert.equal(emptyListCoversLastDay({ ...view, statusFilter: "offline" }), false)
  assert.equal(emptyListCoversLastDay({ ...view, searchTerm: "x" }), false)
  assert.equal(emptyListCoversLastDay({ ...view, page: 2 }), false)
})

test("an hour is settled ten minutes after it ended", () => {
  assert.equal(hourIsSettled(1000, 0), false)
  assert.equal(hourIsSettled(1000, 1000 + 10 * MIN - 1), false)
  assert.equal(hourIsSettled(1000, 1000 + 10 * MIN), true)
})
