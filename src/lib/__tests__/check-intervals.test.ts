// Run with: node --test src/lib/__tests__/check-intervals.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { CHECK_INTERVALS, formatIntervalLabel, heartbeatAlertText } from "../check-intervals.ts"

test("there are steps between 1 and 24 hours, in order", () => {
  const values = CHECK_INTERVALS.map((i) => i.value)
  for (const hours of [1, 2, 3, 6, 8, 12, 24]) assert.ok(values.includes((hours * 3600) as never), `${hours} h`)
  assert.deepEqual(values, [...values].sort((a, b) => a - b))
})

test("an interval set through the API keeps its real length in the label", () => {
  assert.equal(formatIntervalLabel(4200), "70 minutes")
  assert.equal(formatIntervalLabel(14400), "4 hours")
  assert.equal(formatIntervalLabel(90000), "25 hours")
  assert.equal(formatIntervalLabel(172800), "2 days")
  assert.equal(formatIntervalLabel(45), "45 seconds")
  assert.equal(formatIntervalLabel(604800), "7 days")
})

test("the alert text counts one interval, the grace period and the rechecks", () => {
  const says = (seconds: number, time: string) =>
    assert.equal(heartbeatAlertText(seconds), `If the calls stop, the alert comes about ${time} after the last one.`)
  says(15, "3 minutes")
  says(300, "8 minutes")
  says(3600, "74 minutes")
  says(7200, "2.5 hours")
  says(43200, "14.5 hours")
  says(86400, "29 hours")
  says(604800, "8.5 days")
})

test("the alert text follows the check's own confirmation settings", () => {
  assert.match(heartbeatAlertText(300, 1), /about 7 minutes/)
  assert.match(heartbeatAlertText(300, 99), /about 12 minutes/)
  // Quick rechecks off: the next look is an interval away, and it decides.
  assert.match(heartbeatAlertText(600, 3, false), /about 22 minutes/)
  assert.match(heartbeatAlertText(43200, 4, false), /about 26.5 hours/)
  assert.match(heartbeatAlertText(43200, 1, false), /about 14.5 hours/)
})
