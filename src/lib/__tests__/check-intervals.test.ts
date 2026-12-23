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

test("the alert text covers the worst case: 2.2 intervals and the rechecks", () => {
  const says = (seconds: number, window: string) =>
    assert.equal(heartbeatAlertText(seconds), `If the calls stop, the alert comes between ${window} after the last one.`)
  says(15, "15 seconds and 3 minutes")
  says(300, "5 and 13 minutes")
  says(3600, "60 and 134 minutes")
  says(4200, "70 and 156 minutes")
  says(7200, "2 and 5 hours")
  says(43200, "12 and 27 hours")
  says(86400, "24 and 53 hours")
  says(604800, "7 and 16 days")
})

test("the alert text follows the check's own confirmation settings", () => {
  assert.match(heartbeatAlertText(300, 1), /between 5 and 12 minutes/)
  assert.match(heartbeatAlertText(300, 99), /between 5 and 17 minutes/)
  assert.match(heartbeatAlertText(300, 4, false), /between 5 and 22 minutes/)
  assert.match(heartbeatAlertText(43200, 4, false), /between 12 and 41 hours/)
  assert.match(heartbeatAlertText(43200, 1, false), /between 12 and 27 hours/)
})
