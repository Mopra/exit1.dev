// Run with: node --test src/lib/__tests__/trial-eligibility.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { accountGetsTrial } from "../trial-eligibility.ts"
import {
  checkoutNote,
  findPlanEntry,
  offersTrial,
  paidCtaLabel,
  trialPrompt,
} from "../../components/billing/plan-matrix-data.ts"

test("eligible: a free account Clerk says yes to, in the no-card week or after it", () => {
  assert.equal(accountGetsTrial({ eligibleForFreeTrial: true }, "free"), true)
})

test("not eligible: someone who paid before or used a card trial, Clerk says no", () => {
  assert.equal(accountGetsTrial({ eligibleForFreeTrial: false }, "free"), false)
})

test("not eligible while the answer is loading, missing or failed", () => {
  assert.equal(accountGetsTrial(undefined, "free"), false)
  assert.equal(accountGetsTrial(null, "free"), false)
  assert.equal(accountGetsTrial({}, "free"), false)
})

test("not eligible on a paid plan, whatever Clerk says", () => {
  for (const tier of ["indie", "nano", "pro"] as const) {
    assert.equal(accountGetsTrial({ eligibleForFreeTrial: true }, tier), false)
  }
})

test("cards: every paid plan offers the trial to an eligible account, Free never does", () => {
  for (const key of ["indie", "nano", "pro"] as const) {
    assert.equal(offersTrial(findPlanEntry(key), true), true)
    assert.equal(offersTrial(findPlanEntry(key), false), false)
  }
  assert.equal(offersTrial(findPlanEntry("free"), true), false)
})

test("cards: trial wording only for an eligible account, and it names the card", () => {
  const nano = findPlanEntry("nano")
  assert.equal(paidCtaLabel(nano, true), "Start 7-day trial")
  assert.equal(paidCtaLabel(nano, false), "Get Nano")
  assert.equal(
    checkoutNote(nano, "month", true),
    "7 days free, then $9 a month plus any tax. Card needed, $0 today.",
  )
  // Yearly names the whole first charge, not the price divided by twelve.
  assert.equal(
    checkoutNote(nano, "annual", true),
    "7 days free, then $84 a year plus any tax. Card needed, $0 today.",
  )
  // Paying at once: no trial words, and the tax is still mentioned.
  assert.equal(checkoutNote(nano, "month", false), "Tax may be added.")
  assert.equal(checkoutNote(nano, "annual", false), "Tax may be added.")
  assert.equal(checkoutNote(findPlanEntry("free"), "month", true), null)
})

test("prompts: an eligible account is offered the trial on the plan the prompt names", () => {
  assert.deepEqual(trialPrompt("nano", true), {
    label: "Try Nano free for 7 days",
    terms: "Card needed, nothing charged today.",
  })
  assert.equal(trialPrompt("indie", true)?.label, "Try Indie free for 7 days")
  assert.equal(trialPrompt("pro", true)?.label, "Try Pro free for 7 days")
})

test("prompts: no trial wording when not eligible, or when no paid plan is named", () => {
  for (const key of ["indie", "nano", "pro"] as const) assert.equal(trialPrompt(key, false), null)
  assert.equal(trialPrompt(null, true), null)
  assert.equal(trialPrompt("free", true), null)
})
