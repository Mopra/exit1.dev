// Run with: node --test src/lib/__tests__/date-range-pick.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { calendarDayKey, calendarToday, daysInRange, endDayLimits, openingMonth, pickDay, rangeShortcuts } from "../date-range-pick.ts"
import { utcDayRange } from "../logs-view.ts"

process.env.TZ = "Europe/Copenhagen"

const day = (d: number, month = 11) => new Date(2026, month, d)

test("the first click sets only the start", () => {
  assert.deepEqual(pickDay(undefined, day(5)), { from: day(5), to: undefined })
  assert.deepEqual(pickDay({ from: undefined }, day(5)), { from: day(5), to: undefined })
})

test("the second click sets the end, in either direction", () => {
  const open = pickDay(undefined, day(5))
  assert.deepEqual(pickDay(open, day(9)), { from: day(5), to: day(9) })
  assert.deepEqual(pickDay(open, day(2)), { from: day(2), to: day(5) })
})

test("the same day twice is a range of one day", () => {
  const range = pickDay(pickDay(undefined, day(5)), day(5))
  assert.deepEqual(range, { from: day(5), to: day(5) })
  assert.equal(daysInRange(range.from!, range.to!), 1)
})

test("a click on a finished range starts over", () => {
  assert.deepEqual(pickDay({ from: day(5), to: day(9) }, day(7)), { from: day(7), to: undefined })
})

test("a range over a clock change counts whole days", () => {
  // Clocks go forward on March 29 and back on October 25, 2026 in Denmark.
  assert.equal(daysInRange(day(28, 2), day(30, 2)), 3)
  assert.equal(daysInRange(day(24, 9), day(26, 9)), 3)
})

test("only an open range limits the end day", () => {
  assert.deepEqual(endDayLimits({ from: day(10) }, 7), { first: day(4), last: day(16) })
  assert.equal(endDayLimits({ from: day(10), to: day(11) }, 7), undefined)
  assert.equal(endDayLimits({ from: day(10) }, undefined), undefined)
  assert.equal(endDayLimits(undefined, 7), undefined)
})

const inZone = (tz: string, run: () => void) => {
  const before = process.env.TZ
  process.env.TZ = tz
  try {
    run()
  } finally {
    process.env.TZ = before
  }
}

const LA = { tz: "America/Los_Angeles", now: Date.UTC(2027, 0, 2, 1, 0), local: "2027-01-01", utc: "2027-01-02" } // 17:00 on Jan 1
const CPH = { tz: "Europe/Copenhagen", now: Date.UTC(2027, 0, 1, 23, 30), local: "2027-01-02", utc: "2027-01-01" } // 00:30 on Jan 2

for (const { tz, now, local, utc } of [LA, CPH]) {
  test(`today is the browser's day by default and the UTC day on request, ${tz}`, () => {
    inZone(tz, () => {
      assert.equal(calendarDayKey(calendarToday("local", now)), local)
      assert.equal(calendarDayKey(calendarToday("utc", now)), utc)
      assert.equal(calendarToday("utc", now).getHours(), 0)
    })
  })

  test(`"Last 7 days" in UTC days holds the newest row, ${tz}`, () => {
    inZone(tz, () => {
      const { range } = rangeShortcuts(calendarToday("utc", now))[0]
      const logs = utcDayRange(calendarDayKey(range.from), calendarDayKey(range.to))!
      assert.ok(logs.start < now && now <= logs.end)
      assert.equal(logs.end - logs.start + 1, 7 * 24 * 60 * 60 * 1000)
    })
  })

  test(`a day picked by name stays that UTC day, ${tz}`, () => {
    inZone(tz, () => {
      const picked = calendarDayKey(new Date(2026, 11, 24))
      assert.deepEqual(utcDayRange(picked, picked), { start: Date.UTC(2026, 11, 24), end: Date.UTC(2026, 11, 25) - 1 })
    })
  })
}

test("the shortcuts and their dates", () => {
  const keys = (max?: number) =>
    rangeShortcuts(new Date(2027, 0, 5), max).map((s) => [s.label, calendarDayKey(s.range.from), calendarDayKey(s.range.to)])
  assert.deepEqual(keys(), [
    ["Last 7 days", "2026-12-30", "2027-01-05"],
    ["Last 14 days", "2026-12-23", "2027-01-05"],
    ["Last 30 days", "2026-12-07", "2027-01-05"],
    ["This month", "2027-01-01", "2027-01-05"],
    ["Last month", "2026-12-01", "2026-12-31"],
  ])
  assert.deepEqual(keys(7).map(([label]) => label), ["Last 7 days", "This month"])
})

test("just after midnight the last N days end on the newest day with data", () => {
  const [week, , month, thisMonth] = rangeShortcuts(new Date(2027, 0, 2), 90, new Date(2027, 0, 1)).map((s) => [calendarDayKey(s.range.from), calendarDayKey(s.range.to)])
  assert.deepEqual(week, ["2026-12-26", "2027-01-01"])
  assert.deepEqual(month, ["2026-12-03", "2027-01-01"])
  assert.deepEqual(thisMonth, ["2027-01-01", "2027-01-02"])
})

test("the calendar opens on the months up to the last day", () => {
  const open = (from: Date | undefined, months: number) => calendarDayKey(openingMonth(from, new Date(2027, 0, 2), months)).slice(0, 7)
  assert.equal(open(undefined, 2), "2026-12")
  assert.equal(open(undefined, 1), "2027-01")
  assert.equal(open(new Date(2027, 0, 1), 2), "2026-12")
  assert.equal(open(new Date(2026, 9, 31), 2), "2026-10")
})
