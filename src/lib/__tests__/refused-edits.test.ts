// Run with: node --test src/lib/__tests__/refused-edits.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { getErrorMessage, responseError, serverReason } from "../callable-error.ts"
import { putBackFailed, undoChange } from "../optimistic-rollback.ts"
import { parseFirebaseError } from "../../utils/errorHandler.ts"

const refusal = { code: "functions/permission-denied", message: "DNS monitoring requires a paid plan." }

test("check calls show the server's own words, other calls keep the shared text", () => {
  assert.equal(getErrorMessage(refusal, "x", "server"), refusal.message)
  assert.match(getErrorMessage(refusal, "x"), /^Permission denied/)
  assert.equal(getErrorMessage(refusal, "x", { [refusal.code]: "Mine" }), "Mine")
})

test("a bare platform error is not taken for a reason", () => {
  assert.equal(serverReason({ code: "functions/resource-exhausted", message: "RESOURCE_EXHAUSTED" }), null)
  assert.equal(serverReason({ code: "functions/internal", message: "INTERNAL" }), null)
  assert.match(getErrorMessage({ code: "functions/resource-exhausted", message: "resource-exhausted" }, "x", "server"), /temporarily unavailable/)
})

test("a refused edit reaches the popup with its reason", () => {
  const thrown = responseError({ error: refusal.message, code: refusal.code }, "Failed")
  assert.deepEqual(
    [parseFirebaseError(thrown).title, parseFirebaseError(thrown).message],
    ["Not on Your Plan", refusal.message],
  )
  const invalid = parseFirebaseError({ code: "functions/invalid-argument", message: "Request body must be valid JSON" })
  assert.equal(invalid.message, "Request body must be valid JSON")
  assert.match(parseFirebaseError(new Error("boom")).message, /Something went wrong/)
})

test("only the rows whose call failed go back", () => {
  const original = [{ id: "a", on: true }, { id: "b", on: true }, { id: "c", on: true }]
  const off = (row: { id: string; on: boolean }) => ({ ...row, on: false })
  assert.deepEqual(undoChange(original.map(off), original, new Set(["b"]), off).map((r) => r.on), [false, true, false])
  // a and b were deleted on screen, b was refused, and d arrived meanwhile.
  const left = [{ id: "c", on: true }, { id: "d", on: true }]
  assert.deepEqual(putBackFailed(left, original, new Set(["b"])).map((r) => r.id), ["b", "c", "d"])
})

test("undoing a change leaves what arrived meanwhile alone", () => {
  type Row = { id: string; disabled: boolean; status: string; reason?: string }
  const before: Row = { id: "a", disabled: true, status: "offline" }
  const enable = (row: Row): Row => ({ ...row, disabled: false, reason: "changed here" })
  // A probe result came in while the call was running.
  const onScreen = { ...enable(before), status: "online" }
  const [row] = undoChange([onScreen], [before], new Set(["a"]), enable)
  assert.deepEqual(row, { id: "a", disabled: true, status: "online" })
  // A row deleted meanwhile is not brought back.
  assert.deepEqual(undoChange([], [before], new Set(["a"]), enable), [])
})
