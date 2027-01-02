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
  cacheLogPage("first", page(1, 1000))
  cacheLogPage("fifth", page(5, 1000))
  assert.equal(getCachedLogPage("first", 1000 + 2 * MIN - 1)?.rows[0].id, "a")
  assert.equal(getCachedLogPage("first", 1000 + 2 * MIN), undefined)
  assert.equal(getCachedLogPage("fifth", 1000 + 14 * MIN)?.page, 5)
  assert.equal(getCachedLogPage("other", 1000), undefined)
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
