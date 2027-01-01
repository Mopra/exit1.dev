// Run with: node --test src/lib/__tests__/leave-warning.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { warnBeforeLeaving } from "../leave-warning.ts"

test("the browser asks before leaving, until the warning is taken off", () => {
  const page = new EventTarget()
  const leave = () => {
    const event = new Event("beforeunload", { cancelable: true })
    page.dispatchEvent(event)
    return event.defaultPrevented
  }
  assert.equal(leave(), false)
  const stop = warnBeforeLeaving(page)
  assert.equal(leave(), true)
  stop()
  assert.equal(leave(), false)
})
