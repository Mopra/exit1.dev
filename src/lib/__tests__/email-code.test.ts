// Run with: node --test src/lib/__tests__/email-code.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import {
  awaitsEmailCode,
  cleanCode,
  emailCodeErrorMessage,
  formatWait,
  secondsLeft,
  waitAfterError,
} from "../email-code.ts"

const clerk = (code: string, extra = {}) => ({ status: 422, errors: [{ code, message: "raw" }], ...extra })

test("wrong, expired and used up codes read differently", () => {
  assert.match(emailCodeErrorMessage(clerk("form_code_incorrect"), "verify"), /not right/)
  assert.match(emailCodeErrorMessage(clerk("verification_expired"), "verify"), /expired/)
  assert.match(emailCodeErrorMessage(clerk("verification_failed"), "verify"), /Too many wrong codes/)
})

test("too many requests: by status or by code, with the wait Clerk names", () => {
  assert.match(emailCodeErrorMessage({ status: 429 }, "send"), /Too many codes requested/)
  assert.match(emailCodeErrorMessage(clerk("too_many_requests"), "verify"), /Too many tries/)
  assert.equal(waitAfterError({ status: 429, retryAfter: 12.2 }), 13)
  assert.equal(waitAfterError({ status: 429 }), 60)
  assert.equal(waitAfterError(clerk("form_code_incorrect")), 0)
  assert.equal(waitAfterError(new Error("offline")), 0)
})

test("unknown errors: Clerk's own words, else ours", () => {
  assert.equal(emailCodeErrorMessage(clerk("something_new"), "verify"), "raw")
  assert.match(emailCodeErrorMessage(new TypeError("Failed to fetch"), "send"), /could not send/)
  assert.match(emailCodeErrorMessage(null, "verify"), /could not check/)
})

test("countdown and code clean-up", () => {
  assert.equal(secondsLeft(30_000, 0), 30)
  assert.equal(secondsLeft(30_000, 29_001), 1)
  assert.equal(secondsLeft(30_000, 45_000), 0)
  assert.equal(formatWait(30), "30s")
  assert.equal(formatWait(125), "3 min")
  assert.equal(cleanCode(" 424 242\n"), "424242")
  assert.equal(cleanCode("424-242"), "424242")
})

test("a reload goes back to the code step only while a code is out", () => {
  const pending = (over = {}, email = {}) => ({
    status: "missing_requirements",
    emailAddress: "anna@example.com",
    missingFields: [],
    unverifiedFields: ["email_address"],
    ...over,
    verifications: {
      emailAddress: { status: "unverified", strategy: "email_code", expireAt: new Date(2000), ...email },
    },
  })
  assert.equal(awaitsEmailCode(pending(), 1000), true)
  assert.equal(awaitsEmailCode(pending(), 2000), false)
  assert.equal(awaitsEmailCode(pending({ status: null }), 1000), false)
  assert.equal(awaitsEmailCode(pending({ missingFields: ["password"] }), 1000), false)
  assert.equal(awaitsEmailCode(pending({ emailAddress: null }), 1000), false)
  assert.equal(awaitsEmailCode(pending({}, { status: null, strategy: null, expireAt: null }), 1000), false)
  assert.equal(awaitsEmailCode(pending({}, { status: "expired" }), 1000), false)
})
