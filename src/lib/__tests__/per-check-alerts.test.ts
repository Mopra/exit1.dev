// Run with: node --test src/lib/__tests__/per-check-alerts.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { eventListAllowsCheck } from "../../../functions/src/email-gate.ts"
import { perCheckEventsUpdate, showSentEvents } from "../per-check-alerts.ts"

const events = ["website_up" as const]

test("changing one alert type says the check is on", () => {
  for (const entry of [undefined, {}, { enabled: true }, { events }, { recipients: ["a@example.com"] }]) {
    assert.deepEqual(perCheckEventsUpdate(entry, events), { events, enabled: true }, JSON.stringify(entry))
  }
})

test("a check switched off is not switched on by a new list", () => {
  assert.deepEqual(perCheckEventsUpdate({ enabled: false }, events), { events })
})

const legacy = {
  events: ["website_down" as const, "website_up" as const, "ssl_error" as const],
  checkFilter: { mode: "all" as const, defaultEvents: ["website_down" as const, "website_up" as const] },
  perCheck: {
    list: { events: ["website_up" as const] },
    extra: { recipients: ["a@example.com"] },
    off: { enabled: false, events },
    own: { enabled: true, events },
  },
}

test("'all' mode: an entry with no enabled shows the default types as on", () => {
  const shown = showSentEvents(legacy).perCheck
  const defaults = ["website_down", "website_up"]
  assert.deepEqual(shown.list, { enabled: true, events: defaults })
  assert.deepEqual(shown.extra, { recipients: ["a@example.com"], enabled: true, events: defaults })
  assert.deepEqual([shown.off, shown.own], [legacy.perCheck.off, legacy.perCheck.own])
  assert.deepEqual(legacy.perCheck.list, { events }, "the stored object is not changed")
  const noDefaults = { ...legacy, checkFilter: { mode: "all" as const } }
  assert.deepEqual(showSentEvents(noDefaults).perCheck.list.events, legacy.events)
})

test("what shows as on is what the server sends", () => {
  for (const settings of [legacy, { ...legacy, checkFilter: { mode: "all" as const } }]) {
    const shown = showSentEvents(settings)
    for (const id of Object.keys(legacy.perCheck)) for (const event of legacy.events) {
      assert.equal(eventListAllowsCheck(shown, { id }, event), eventListAllowsCheck(settings, { id }, event), `${id} ${event}`)
    }
  }
})

test("one type off on a legacy entry turns only that one off", () => {
  const entry = showSentEvents(legacy).perCheck.list
  const clicked = entry.events.filter((e) => e !== "website_up")
  const saved = { ...legacy, perCheck: { list: { ...legacy.perCheck.list, ...perCheckEventsUpdate(entry, clicked) } } }
  assert.equal(eventListAllowsCheck(saved, { id: "list" }, "website_down"), true)
  assert.equal(eventListAllowsCheck(saved, { id: "list" }, "website_up"), false)
})

test("'include' mode sends nothing for such an entry, so it stays off", () => {
  for (const checkFilter of [undefined, { mode: "include" }]) {
    const settings = { checkFilter, perCheck: { list: { events } } }
    assert.equal(showSentEvents(settings), settings)
  }
})
