// Run with: node --test src/lib/__tests__/billing-copy.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import {
  cancelDialogCopy,
  cancelHelp,
  cancelledPlanCopy,
  foundersPriceNote,
  planEndsLabel,
  resubscribeHelp,
  switchPlanCopy,
  type BillingSituation,
} from "../billing-copy.ts"
import { getActivePaidSubscriptionItem, getNextPaidSubscriptionItem } from "../subscription.ts"
import { PLAN_MATRIX } from "../../components/billing/plan-matrix-data.ts"

const NANO: BillingSituation = {
  lifetime: false,
  founders: false,
  status: "active",
  trial: false,
  planName: "Nano",
  period: "annual",
  endsAt: "Jan 30, 2027",
  cancelled: false,
  nextPlan: null,
}
const FOUNDER: BillingSituation = { ...NANO, founders: true, planName: "Founders" }
const LIFETIME: BillingSituation = { ...FOUNDER, lifetime: true }
const NANO_TARGET = { name: "Nano", tier: "nano" as const, price: "$84/year" }

const allTexts = (s: BillingSituation) =>
  [
    cancelledPlanCopy(s).title,
    cancelledPlanCopy(s).body,
    cancelDialogCopy(s).title,
    cancelDialogCopy(s).body,
    planEndsLabel(s),
    resubscribeHelp(s, false),
    resubscribeHelp(s, true),
    foundersPriceNote(s),
    cancelHelp(s),
    switchPlanCopy(s, NANO_TARGET),
  ].filter((t): t is string => t !== null)

test("a lifetime account is never told it moves to Free or invited to pay", () => {
  for (const status of ["active", "past_due", "upcoming", null]) {
    for (const founders of [true, false]) {
      const s = { ...LIFETIME, status, founders }
      assert.equal(cancelledPlanCopy(s).offerResubscribe, false)
      assert.equal(resubscribeHelp(s, true), null)
      assert.equal(foundersPriceNote(s), null)
      for (const text of allTexts(s)) {
        assert.doesNotMatch(text, /\bFree\b|\$36|\$4\b|[Rr]esubscribe/)
      }
    }
  }
})

test("a lifetime account without a subscription has nothing to cancel", () => {
  assert.match(cancelHelp({ ...LIFETIME, founders: false, status: null }), /nothing to cancel/)
})

test("cancelling an active plan keeps it until the period ends", () => {
  const { body } = cancelDialogCopy(NANO)
  assert.match(body, /until the end of the billing period \(Jan 30, 2027\)/)
  assert.match(body, /Free: 50 monitors, 5-minute intervals and 60 days of history/)
})

test("cancelling a past due plan ends it at once, on every surface", () => {
  for (const base of [NANO, FOUNDER]) {
    const s = { ...base, status: "past_due" }
    assert.match(cancelDialogCopy(s).body, /ends right away/)
    assert.match(cancelDialogCopy(s).body, /asked to pay the unpaid amount/)
    assert.match(cancelHelp(s), /ends right away/)
    assert.doesNotMatch(cancelDialogCopy(s).body + cancelHelp(s), /billing period|you paid for/)
  }
  const founder = { ...FOUNDER, status: "past_due" }
  assert.match(foundersPriceNote(founder) ?? "", /ends right away/)
  assert.doesNotMatch(cancelDialogCopy(founder).body, /come back/)
})

test("a trial runs out without a charge, an upcoming plan never starts", () => {
  assert.match(cancelDialogCopy({ ...NANO, trial: true }).body, /will not be charged/)
  assert.match(cancelDialogCopy({ ...NANO, status: "upcoming" }).body, /has not started yet/)
})

test("every Founders text says the same: back while it runs, gone once it has ended", () => {
  for (const text of [
    cancelledPlanCopy(FOUNDER).body,
    cancelDialogCopy(FOUNDER).body,
    foundersPriceNote(FOUNDER) ?? "",
  ]) {
    assert.match(text, /\$36 a year/)
    assert.match(text, /[Oo]nce (it|the plan) has ended/)
  }
  assert.match(foundersPriceNote({ ...FOUNDER, period: "month" }) ?? "", /\$4 a month/)
  assert.match(switchPlanCopy(FOUNDER, NANO_TARGET), /[Oo]nce it has ended/)
  assert.equal(foundersPriceNote(NANO), null)
})

test("a Founder always has a way out of a broken checkout, others after it closed", () => {
  assert.ok(resubscribeHelp(FOUNDER, false))
  assert.match(resubscribeHelp(FOUNDER, true) ?? "", /error/)
  assert.equal(resubscribeHelp(NANO, false), null)
  assert.match(resubscribeHelp(NANO, true) ?? "", /error/)
})

test("no end date still reads as a sentence", () => {
  const s = { ...NANO, endsAt: null }
  assert.equal(cancelledPlanCopy(s).title, "Your Nano plan is cancelled")
  assert.match(cancelledPlanCopy(s).body, /until it ends/)
  assert.doesNotMatch(cancelDialogCopy(s).body, /\(\)|null/)
})

test("a plan that makes way for another paid plan is not said to move to Free", () => {
  for (const base of [NANO, FOUNDER]) {
    const s = { ...base, cancelled: true, nextPlan: "Indie, paid monthly" }
    for (const text of [cancelledPlanCopy(s).body, planEndsLabel(s), cancelHelp(s)]) {
      assert.match(text, /Indie, paid monthly/)
      assert.doesNotMatch(text, /\bFree\b/)
    }
  }
})

test("a cancelled plan is not told what happens if you cancel", () => {
  for (const base of [NANO, FOUNDER]) {
    const s = { ...base, cancelled: true }
    assert.match(cancelHelp(s), /already cancelled/)
    assert.doesNotMatch(cancelHelp(s) + (foundersPriceNote(s) ?? ""), /[Ii]f you cancel|Cancel any time/)
  }
  assert.match(foundersPriceNote({ ...FOUNDER, cancelled: true }) ?? "", /come back at \$36 a year/)
})

test("an account on Free has nothing to cancel", () => {
  assert.match(cancelHelp({ ...NANO, status: null }), /nothing to cancel/)
})

test("the running plan is shown before the one that starts later", () => {
  const item = (slug: string, status: string, planPeriod: string) => ({ status, planPeriod, plan: { slug, name: slug } })
  const yearly = item("nanov2", "active", "annual")
  const monthly = item("nanov2", "upcoming", "month")
  const change = { subscriptionItems: [monthly, yearly] }
  assert.equal(getActivePaidSubscriptionItem(change), yearly)
  assert.equal(getNextPaidSubscriptionItem(change), monthly)

  const toFree = { subscriptionItems: [yearly, item("free_user", "upcoming", "month")] }
  assert.equal(getNextPaidSubscriptionItem(toFree), null)
  const downgrade = { subscriptionItems: [item("pro", "active", "month"), monthly] }
  assert.equal(getNextPaidSubscriptionItem(downgrade), monthly)
  // Only a plan that has not started: nothing comes after it.
  assert.equal(getNextPaidSubscriptionItem({ subscriptionItems: [monthly] }), null)
})

test("plans only sell the regions that exist", () => {
  const labels = PLAN_MATRIX.flatMap((p) => p.features.map((f) => f.label))
  assert.equal(labels.filter((l) => l === "Region choice (US / EU)").length, 2)
  assert.ok(!labels.some((l) => /asia/i.test(l)))
})
