// Run with: node --test src/lib/__tests__/date-range-pick.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { daysInRange, endDayLimits, pickDay } from "../date-range-pick.ts"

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
