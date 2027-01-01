// Run with: node --test src/lib/__tests__/plan-for-sites.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { recommendPlan } from "../../components/billing/plan-matrix-data.ts"
import { chosenPlanTooSmall, noRoomFor, recommendForSites } from "../plan-for-sites.ts"

const skipped = recommendPlan({ useCases: [], teamSize: null })
const soloClients = recommendPlan({ useCases: ["client_sites"], teamSize: "solo" })
const team = recommendPlan({ useCases: ["agency"], teamSize: "2_5" })
const sites = (added: number, leftOut = 0) => ({ added, leftOut })

test("one site or none keeps the survey's own answer", () => {
  assert.equal(recommendForSites(skipped, sites(0)), skipped)
  assert.equal(recommendForSites(team, sites(1)), team)
})

test("a plan the survey picked keeps the survey's reason when the list fits Free", () => {
  for (const n of [2, 20, 50]) {
    assert.equal(recommendForSites(team, sites(n)), team)
    assert.equal(recommendForSites(soloClients, sites(n)), soloClients)
  }
})

test("when Indie is only the default, the sites are the reason", () => {
  assert.deepEqual(recommendForSites(skipped, sites(20)), {
    recommended: "indie",
    reason: "You added 20 sites. Free checks them all every 5 minutes. Indie can check them every minute.",
  })
})

test("over the Free cap it says what Free will pause, with the survey's reason first", () => {
  assert.deepEqual(recommendForSites(skipped, sites(51)), {
    recommended: "indie",
    reason:
      "You added 51 sites. Free keeps 50 of them running and pauses the rest when your free week ends. " +
      "Indie can check all 51 every minute.",
  })
  assert.deepEqual(recommendForSites(team, sites(60)), {
    recommended: "pro",
    reason:
      `${team.reason} You added 60 sites. ` +
      "Free keeps 50 of them running and pauses the rest when your free week ends.",
  })
})

test("the count moves the plan up when it is too small, never down", () => {
  assert.equal(recommendForSites(skipped, sites(100)).recommended, "indie")
  assert.equal(recommendForSites(skipped, sites(101)).recommended, "nano")
  assert.equal(recommendForSites(soloClients, sites(250)).recommended, "nano")
  assert.equal(recommendForSites(team, sites(60)).recommended, "pro")
})

test("sites left out for lack of room count, and are never called added", () => {
  assert.deepEqual(recommendForSites(soloClients, sites(250, 150)), {
    recommended: "pro",
    reason:
      "You have 400 sites, and there was room to add 250. " +
      "Free keeps 50 of them running and pauses the rest when your free week ends. " +
      "Pro can check all 400 every 15 seconds.",
  })
  // On Free itself, with the week over.
  assert.equal(
    recommendForSites(skipped, sites(50, 10)).reason,
    "You have 60 sites, and there was room to add 50. Free covers 50. Indie can check all 60 every minute.",
  )
})

test("more sites than any plan holds: nothing says they all fit", () => {
  for (const survey of [skipped, team]) {
    const { recommended, reason } = recommendForSites(survey, sites(250, 1150))
    assert.equal(recommended, "pro")
    assert.match(reason, /^You have 1,400 sites, .* Pro covers 1,000, the most of any plan\.$/)
    assert.doesNotMatch(reason, /\ball\b/)
  }
})

test("a plan picked on the pricing page is questioned when it is too small, and the one that fits is named", () => {
  assert.equal(chosenPlanTooSmall("indie", sites(100)), null)
  assert.equal(
    chosenPlanTooSmall("indie", sites(120)),
    "You have 120 sites, and Indie covers 100. Nano covers 250.",
  )
  assert.equal(
    chosenPlanTooSmall("nano", sites(250, 150)),
    "You have 400 sites, and Nano covers 250. Pro covers 1,000.",
  )
  assert.equal(
    chosenPlanTooSmall("nano", sites(250, 1150)),
    "You have 1,400 sites, and Nano covers 250. Pro covers the most, 1,000.",
  )
  assert.equal(
    chosenPlanTooSmall("pro", sites(250, 1150)),
    "You have 1,400 sites, and Pro covers 1,000, the most of any plan.",
  )
})

test("an address without room counts once, and not at all when it got in", () => {
  const first = noRoomFor([], ["https://a.com", "https://b.com"], [])
  assert.equal(first.length, 2)
  assert.equal(noRoomFor(first, ["https://B.com/", "https://c.com"], ["https://a.com/"]).length, 2)
  // The same list again: the ones already added are not left out.
  assert.deepEqual(noRoomFor([], ["https://a.com"], ["https://a.com"]), [])
})
