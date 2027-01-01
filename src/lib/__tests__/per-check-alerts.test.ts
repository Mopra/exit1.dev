// Run with: node --test src/lib/__tests__/per-check-alerts.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { perCheckEventsUpdate, showOwnEventsAsOn } from "../per-check-alerts.ts"

const events = ["website_up" as const]

test("changing one alert type says the check is on", () => {
  for (const entry of [undefined, {}, { enabled: true }, { events }, { recipients: ["a@example.com"] }]) {
    assert.deepEqual(perCheckEventsUpdate(entry, events), { events, enabled: true }, JSON.stringify(entry))
  }
})

test("a check switched off is not switched on by a new list", () => {
  assert.deepEqual(perCheckEventsUpdate({ enabled: false }, events), { events })
})

test("'all' mode: a stored list with no enabled shows as on, the rest is left alone", () => {
  const off = { enabled: false, events }
  const extra = { recipients: ["a@example.com"] }
  const settings = { checkFilter: { mode: "all" }, perCheck: { list: { events }, off, extra, empty: { events: [] } } }
  assert.deepEqual(showOwnEventsAsOn(settings).perCheck, { list: { events, enabled: true }, off, extra, empty: { events: [] } })
  assert.deepEqual(settings.perCheck.list, { events }, "the stored object is not changed")
})

test("'include' mode sends nothing for such an entry, so it stays off", () => {
  for (const checkFilter of [undefined, { mode: "include" }]) {
    const settings = { checkFilter, perCheck: { list: { events } } }
    assert.equal(showOwnEventsAsOn(settings), settings)
  }
})
