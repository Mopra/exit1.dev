// Run with: node --test src/lib/__tests__/plan-link.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { chosenPlanFromNext, parsePlanLink } from "../plan-link.ts"

test("a pricing page link gives the plan and period that were clicked", () => {
  const link = (plan: string, period: string) =>
    `/billing?tab=plans&plan=${plan}&period=${period}&ref=pricing&ref_c=pricing_${plan}`
  assert.deepEqual(chosenPlanFromNext(link("indie", "monthly")), { plan: "indie", period: "month" })
  assert.deepEqual(chosenPlanFromNext(link("nano", "annual")), { plan: "nano", period: "annual" })
  assert.deepEqual(chosenPlanFromNext(link("pro", "month")), { plan: "pro", period: "month" })
})

test("a plan without a known period keeps the plan and leaves the period open", () => {
  assert.deepEqual(chosenPlanFromNext("/billing?plan=pro"), { plan: "pro", period: null })
  assert.deepEqual(chosenPlanFromNext("/billing?plan=pro&period=weekly#x"), {
    plan: "pro",
    period: null,
  })
})

test("no plan we sell: nothing was chosen, whatever the period says", () => {
  for (const next of [
    "/checks",
    "/billing",
    "/billing?tab=plans&period=monthly",
    "/billing?plan=&period=monthly",
    "/billing?plan=free&period=monthly",
    "/billing?plan=agency",
    "/billing?plan=INDIE",
    "/billing?plan=constructor",
    "/billing#plan=indie",
  ]) {
    assert.equal(chosenPlanFromNext(next), null, next)
  }
})

test("the domain checker link keeps its plan next to the domain it carries", () => {
  assert.deepEqual(
    chosenPlanFromNext(
      "/billing?tab=plans&plan=nano&period=monthly&ref=tool&ref_c=domain_expiry&website=https%3A%2F%2Fexample.com",
    ),
    { plan: "nano", period: "month" },
  )
})

test("only the Billing page counts, not another page with a plan in its query", () => {
  assert.equal(chosenPlanFromNext("/checks?plan=indie"), null)
  assert.equal(chosenPlanFromNext("/billing-old?plan=indie"), null)
})

test("Billing still reads a period from a link that names no plan", () => {
  assert.deepEqual(parsePlanLink(new URLSearchParams("tab=plans&period=monthly")), {
    plan: null,
    period: "month",
  })
})
