// Run with: node --test src/lib/__tests__/sla.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import {
  countExpiringSoon,
  expiryMark,
  expiryState,
  formatAvailability,
  formatAvgResponse,
  formatClientPercent,
  formatSlaDuration,
  initialTarget,
  noteDelivery,
  noteDeliveryText,
  reportKind,
  targetError,
  targetToSave,
  unsavedNoteMonths,
  visibleExtraColumns,
  warnsAboutNotes,
} from "../sla.ts"

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000
const TZ = "Europe/Copenhagen"
const NOW = Date.UTC(2027, 0, 15, 12)
// January 2027 ends at 23:00 UTC on the 31st in Copenhagen; the mail is due two hours later.
const JAN_DUE = Date.UTC(2027, 0, 31, 23) + 2 * HOUR
const DEC_DUE = Date.UTC(2026, 11, 31, 23) + 2 * HOUR

const report = (over = {}) => ({
  timezone: TZ,
  schedule: { enabled: true, recipients: ["client@example.com"] },
  unsubscribed: [] as string[],
  nextSendAfter: JAN_DUE,
  lastSentPeriod: "2026-12",
  ...over,
})

const check = (checkId: string) => ({ checkId }) as never
const extras = (checks: Record<string, unknown>) => ({ avgResponseMs: null, checks }) as never

test("a report without a kind is an SLA report", () => {
  assert.equal(reportKind({}), "sla")
  assert.equal(reportKind({ kind: "sla" }), "sla")
  assert.equal(reportKind({ kind: "client" }), "client")
  assert.equal(reportKind(null), "sla")
})

test("a client report switched to SLA always saves a target", () => {
  // No target stored: the field starts at 99.9 and that is what is saved.
  assert.equal(targetToSave("sla", initialTarget(undefined), undefined), 99.9)
  assert.equal(targetToSave("sla", initialTarget(null), null), 99.9)
  assert.equal(targetToSave("sla", initialTarget(99.5), 99.5), 99.5)
  // An emptied or odd field stops the save instead of leaving the target out.
  for (const raw of ["", " ", "abc", "50", "100", "99.99999"]) assert.notEqual(targetError("sla", raw), null)
  assert.equal(targetError("sla", "99.95"), null)
})

test("a client report keeps the target it had, and never makes one up", () => {
  assert.equal(targetToSave("client", "99.9", undefined), undefined)
  assert.equal(targetToSave("client", "98", 99.5), 99.5)
  assert.equal(targetError("client", ""), null)
})

test("unsaved notes are found per month", () => {
  const notes = { "2026-12": "Old text" }
  assert.deepEqual(unsavedNoteMonths({}, notes, {}), [])
  assert.deepEqual(unsavedNoteMonths({ "2027-01": "New", "2026-12": "Changed" }, notes, {}), ["2026-12", "2027-01"])
  // Typed back to what is saved, or only spaces where there is no note.
  assert.deepEqual(unsavedNoteMonths({ "2026-12": "Old text ", "2027-01": "  " }, notes, {}), [])
  // Emptying a saved note is a change.
  assert.deepEqual(unsavedNoteMonths({ "2026-12": "" }, notes, {}), ["2026-12"])
  // Saved, but the live report does not show it yet.
  assert.deepEqual(unsavedNoteMonths({ "2027-01": "New " }, notes, { "2027-01": "New" }), [])
})

test("closing the tab asks only while the note can be saved", () => {
  const client = { kind: "client" as const }
  assert.equal(warnsAboutNotes(client, ["2027-01"], true), true)
  assert.equal(warnsAboutNotes(client, [], true), false)
  // Deleted elsewhere, access lost, still loading, read-only, or no note field.
  assert.equal(warnsAboutNotes(null, ["2027-01"], true), false)
  assert.equal(warnsAboutNotes(undefined, ["2027-01"], true), false)
  assert.equal(warnsAboutNotes(client, ["2027-01"], false), false)
  assert.equal(warnsAboutNotes({ kind: "sla" }, ["2027-01"], true), false)
})

test("a missing response time is a dash, never zero", () => {
  assert.equal(formatAvgResponse(null), "-")
  assert.equal(formatAvgResponse(undefined), "-")
  assert.equal(formatAvgResponse(Number.NaN), "-")
  assert.equal(formatAvgResponse(312.4), "312ms")
  assert.equal(formatAvgResponse(999.7), "1.0s")
  assert.equal(formatAvgResponse(1240), "1.2s")
})

test("expiry is marked inside 30 days and once expired", () => {
  assert.equal(expiryState(NOW + 31 * DAY, NOW), "ok")
  assert.equal(expiryState(NOW + 30 * DAY, NOW), "soon")
  assert.equal(expiryState(NOW, NOW), "expired")
  assert.equal(expiryMark(NOW + 31 * DAY, NOW), null)
  assert.equal(expiryMark(NOW + 12 * DAY + HOUR, NOW), "12 days left")
  assert.equal(expiryMark(NOW + DAY, NOW), "1 day left")
  assert.equal(expiryMark(NOW + HOUR, NOW), "Under a day left")
  assert.equal(expiryMark(NOW - DAY, NOW), "Expired")
})

test("columns with no value at all are hidden", () => {
  const checks = [check("a"), check("b")]
  assert.deepEqual(visibleExtraColumns({ checks }), { response: false, ssl: false, domain: false })
  assert.deepEqual(
    visibleExtraColumns({
      checks,
      extras: extras({
        a: { avgResponseMs: null, sslExpiresAt: NOW, domainExpiresAt: null },
        b: { avgResponseMs: 120, sslExpiresAt: null, domainExpiresAt: null },
        gone: { avgResponseMs: 1, sslExpiresAt: 1, domainExpiresAt: 1 },
      }),
    }),
    { response: true, ssl: true, domain: false },
  )
})

test("expiring dates are counted per certificate and domain", () => {
  const checks = [check("a"), check("b"), check("no-extras")]
  assert.equal(countExpiringSoon({ checks }, NOW), 0)
  assert.equal(
    countExpiringSoon({
      checks,
      extras: extras({
        a: { avgResponseMs: 1, sslExpiresAt: NOW + 5 * DAY, domainExpiresAt: NOW - DAY },
        b: { avgResponseMs: 1, sslExpiresAt: NOW + 90 * DAY, domainExpiresAt: null },
      }),
    }, NOW),
    2,
  )
})

test("a note for the running month goes in the next mail", () => {
  const d = noteDelivery(report(), "2027-01", null, NOW)
  assert.deepEqual(d, { kind: "scheduled", at: JAN_DUE })
  assert.equal(noteDeliveryText(d, "2027-01", TZ), "Goes in the mail on 1 February.")
})

test("a month already mailed says it is not sent again", () => {
  const d = noteDelivery(report(), "2026-12", DEC_DUE + HOUR, NOW)
  assert.deepEqual(d, { kind: "sent", at: DEC_DUE + HOUR })
  assert.match(noteDeliveryText(d, "2026-12", TZ), /^The mail for December 2026 went out on 1 January\. It will not be sent again/)
  assert.equal(noteDelivery(report(), "2026-10", 123, NOW).kind, "sent")
})

test("a month is only called mailed when it has a sent record", () => {
  const d = noteDelivery(report(), "2026-12", null, NOW)
  assert.deepEqual(d, { kind: "missed" })
  assert.doesNotMatch(noteDeliveryText(d, "2026-12", TZ), /went out/)
  // Closed by the send job, with the next date not moved on yet.
  assert.equal(noteDelivery(report({ nextSendAfter: DEC_DUE }), "2026-12", null, NOW).kind, "missed")
})

test("between month end and the send, last month's mail is due", () => {
  const owed = report({ nextSendAfter: DEC_DUE, lastSentPeriod: "2026-11" })
  const justAfter = Date.UTC(2027, 0, 1, 0)
  assert.equal(noteDelivery(owed, "2026-12", null, justAfter).kind, "scheduled")
  assert.equal(noteDelivery(owed, "2026-12", null, DEC_DUE + 1).kind, "due")
  assert.equal(noteDelivery(owed, "2027-01", null, DEC_DUE + 1).kind, "scheduled")
})

test("a note that no mail will carry says so", () => {
  assert.equal(noteDelivery(report({ lastSentPeriod: null }), "2026-12", null, NOW).kind, "missed")
  const off = report({ schedule: { enabled: false, recipients: ["a@b.dk"] }, nextSendAfter: null })
  assert.equal(noteDelivery(off, "2027-01", null, NOW).kind, "off")
  assert.equal(noteDelivery(report({ unsubscribed: ["Client@example.com"] }), "2027-01", null, NOW).kind, "no_recipients")
})

test("a client report's percent is cut to two decimals, as in the mail", () => {
  // The same cases as clientPercent in functions/src/__tests__/sla-client-email-html.test.ts.
  const cases: Array<[number, string]> = [
    [1, "100%"], [0.999999, "99.99%"], [0.9999896, "99.99%"], [1 - 1.5e-12, "99.99%"], [0.9998, "99.98%"], [0.9995, "99.95%"], [0, "0.00%"],
  ]
  for (const [value, text] of cases) assert.equal(formatClientPercent(value), text)
  for (const none of [null, undefined, Number.NaN]) assert.equal(formatClientPercent(none), "No data")
  // An SLA report keeps its three decimals.
  assert.equal(formatAvailability(0.9999896), "99.998%")
})

test("no downtime is 0m, and a split second is not none", () => {
  assert.deepEqual([0, 300, 45_000, 61_000, 72 * 60_000].map(formatSlaDuration), ["0m", "1s", "45s", "1m 1s", "1h 12m"])
})
