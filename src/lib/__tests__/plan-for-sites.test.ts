// Run with: node --test src/lib/__tests__/plan-for-sites.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { recommendPlan } from "../../components/billing/plan-matrix-data.ts"
import { chosenPlanTooSmall, recommendForSites } from "../plan-for-sites.ts"

const skipped = recommendPlan({ useCases: [], teamSize: null })
const soloClients = recommendPlan({ useCases: ["client_sites"], teamSize: "solo" })
const team = recommendPlan({ useCases: ["agency"], teamSize: "2_5" })

test("one site or none keeps the survey's own answer", () => {
  assert.equal(recommendForSites(skipped, 0), skipped)
  assert.equal(recommendForSites(team, 1), team)
})

test("a list that fits Free says so, and the survey still picks the plan", () => {
  assert.deepEqual(recommendForSites(skipped, 20), {
    recommended: "indie",
    reason: "You added 20 sites. Free checks them all every 5 minutes. Indie can check them every minute.",
  })
  assert.equal(recommendForSites(soloClients, 50).recommended, "nano")
  assert.equal(
    recommendForSites(team, 47).reason,
    "You added 47 sites. Free checks them all every 5 minutes. Pro can check them every 15 seconds.",
  )
})

test("a list over the Free cap says what Free will pause", () => {
  assert.deepEqual(recommendForSites(skipped, 51), {
    recommended: "indie",
    reason:
      "You added 51 sites. Free keeps 50 of them running and pauses the rest when your free week ends. " +
      "Indie can check all 51 every minute.",
  })
})

test("the count moves the plan up when it is too small, never down", () => {
  assert.equal(recommendForSites(skipped, 100).recommended, "indie")
  assert.equal(recommendForSites(skipped, 101).recommended, "nano")
  assert.equal(recommendForSites(soloClients, 251).recommended, "pro")
  assert.equal(recommendForSites(team, 60).recommended, "pro")
})

test("a plan picked on the pricing page is only questioned when it is too small", () => {
  assert.equal(chosenPlanTooSmall("indie", 100), null)
  assert.equal(chosenPlanTooSmall("indie", 120), "You added 120 sites, and Indie covers 100.")
})
