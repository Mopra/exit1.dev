// Run with: node --test src/lib/__tests__/auth-redirect.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { authRedirect } from "../auth-redirect.ts"

const signedOut = (search: string, fallbackPath = "/login") =>
  authRedirect({ isSignedIn: false, search, fallbackPath })

test("mail link: a plan without a website tag goes to sign-in", () => {
  assert.equal(signedOut("?tab=plans&plan=nano&period=annual"), "/login")
  assert.equal(signedOut("?tab=plans&plan=indie&period=monthly"), "/login")
})

test("website link: a plan with the website's tag goes to sign-up", () => {
  assert.equal(
    signedOut("?tab=plans&plan=indie&period=annual&ref=pricing&ref_c=pricing_indie"),
    "/sign-up",
  )
  assert.equal(signedOut("?tab=plans&plan=pro&ref=segment_plan&ref_c=segment_agencies"), "/sign-up")
  // The website's older tag, still in bookmarks and cached pages.
  assert.equal(signedOut("?tab=plans&plan=nano&utm_source=exit1_website"), "/sign-up")
})

test("no plan: sign-in, tagged or not", () => {
  assert.equal(signedOut(""), "/login")
  assert.equal(signedOut("?tab=plans"), "/login")
  assert.equal(signedOut("?tab=plans&ref=pricing"), "/login")
})

test("already signed in: stays on the page, whatever the link", () => {
  for (const search of ["", "?plan=nano", "?plan=nano&ref=pricing"]) {
    assert.equal(authRedirect({ isSignedIn: true, search, fallbackPath: "/login" }), null)
  }
})

test("a guard with its own fallback keeps it", () => {
  assert.equal(signedOut("?plan=nano&ref=pricing", "/"), "/")
})
