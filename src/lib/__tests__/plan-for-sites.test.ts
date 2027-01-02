// Run with: node --test src/lib/__tests__/plan-for-sites.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { recommendPlan, type PlanRecommendation } from "../../components/billing/plan-matrix-data.ts"
import { addMissing, chosenPlanTooSmall, NONE_MISSING, recommendForSites, stillMissing, type SiteCount } from "../plan-for-sites.ts"

const skipped = recommendPlan({ useCases: [], teamSize: null })
const soloClients = recommendPlan({ useCases: ["client_sites"], teamSize: "solo" })
const team = recommendPlan({ useCases: ["agency"], teamSize: "2_5" })
const sites = (added: number, leftOut = 0, failed = 0): SiteCount => ({ added, leftOut, failed })
const inFreeWeek = (survey: PlanRecommendation, count: SiteCount) => recommendForSites(survey, count, true)
const afterFreeWeek = (survey: PlanRecommendation, count: SiteCount) => recommendForSites(survey, count, false)

test("one site or none keeps the survey's own answer", () => {
  assert.equal(inFreeWeek(skipped, sites(0)), skipped)
  assert.equal(inFreeWeek(team, sites(1)), team)
})

test("a plan the survey picked keeps the survey's reason when the list fits Free", () => {
  for (const n of [2, 20, 50]) {
    assert.equal(inFreeWeek(team, sites(n)), team)
    assert.equal(inFreeWeek(soloClients, sites(n)), soloClients)
  }
})

test("when Indie is only the default, the sites are the reason", () => {
  assert.deepEqual(inFreeWeek(skipped, sites(20)), {
    recommended: "indie",
    reason: "You added 20 sites. Free checks them all every 5 minutes. Indie can check them every minute.",
  })
})

test("over the Free cap it says what Free will pause, with the survey's reason first", () => {
  assert.deepEqual(inFreeWeek(skipped, sites(51)), {
    recommended: "indie",
    reason:
      "You added 51 sites. Free keeps 50 of them running and pauses the rest when your free week ends. " +
      "Indie can check all 51 every minute.",
  })
  assert.deepEqual(inFreeWeek(team, sites(60)), {
    recommended: "pro",
    reason:
      `${team.reason} You added 60 sites. ` +
      "Free keeps 50 of them running and pauses the rest when your free week ends.",
  })
})

test("with the free week over, the rest are paused already and no free week is promised", () => {
  assert.deepEqual(afterFreeWeek(skipped, sites(150)), {
    recommended: "nano",
    reason:
      "You added 150 sites. On Free, 50 of them run and the rest are paused. " +
      "Nano can check all 150 every 30 seconds.",
  })
  assert.equal(
    afterFreeWeek(team, sites(60)).reason,
    `${team.reason} You added 60 sites. On Free, 50 of them run and the rest are paused.`,
  )
  for (const count of [sites(20), sites(60), sites(250, 150), sites(0, 5, 250)]) {
    assert.doesNotMatch(afterFreeWeek(skipped, count).reason, /week/)
  }
})

test("the count moves the plan up when it is too small, never down", () => {
  assert.equal(inFreeWeek(skipped, sites(100)).recommended, "indie")
  assert.equal(inFreeWeek(skipped, sites(101)).recommended, "nano")
  assert.equal(inFreeWeek(soloClients, sites(250)).recommended, "nano")
  assert.equal(inFreeWeek(team, sites(60)).recommended, "pro")
})

test("sites left out for lack of room count, and are never called added", () => {
  assert.deepEqual(inFreeWeek(soloClients, sites(250, 150)), {
    recommended: "pro",
    reason:
      "You have 400 sites, and there was room to add 250. " +
      "Free keeps 50 of them running and pauses the rest when your free week ends. " +
      "Pro can check all 400 every 15 seconds.",
  })
  // On Free itself, with the week over.
  assert.equal(
    afterFreeWeek(skipped, sites(50, 10)).reason,
    "You have 60 sites, and there was room to add 50. Free covers 50. Indie can check all 60 every minute.",
  )
})

test("a list that failed halfway is not called added, and nothing is said about room", () => {
  // 255 pasted, 250 sent, and the connection dropped at once.
  assert.equal(
    inFreeWeek(skipped, sites(0, 5, 250)).reason,
    "You have 255 sites. Free covers 50. Pro can check all 255 every 15 seconds.",
  )
  assert.equal(
    inFreeWeek(skipped, sites(100, 5, 150)).reason,
    "You have 255 sites. Free keeps 50 of them running and pauses the rest when your free week ends. " +
      "Pro can check all 255 every 15 seconds.",
  )
  assert.equal(
    chosenPlanTooSmall("nano", sites(0, 5, 250)),
    "You have 255 sites, and Nano covers 250. Pro covers 1,000.",
  )
  // A small count with sites left out is still not "added".
  assert.match(inFreeWeek(skipped, sites(2, 3)).reason, /^You have 5 sites, and there was room to add 2\./)
  // Nothing left out: the ones that got in are the count.
  assert.match(inFreeWeek(skipped, sites(20, 0, 4)).reason, /^You added 20 sites\./)
  assert.equal(inFreeWeek(skipped, sites(0, 0, 20)), skipped)
})

test("more sites than any plan holds: nothing says they all fit", () => {
  for (const survey of [skipped, team]) {
    const { recommended, reason } = inFreeWeek(survey, sites(250, 1150))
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

test("an address that is not in counts once, and not at all when it got in", () => {
  const first = stillMissing([], ["https://a.com", "https://b.com"], [])
  assert.equal(first.length, 2)
  assert.equal(stillMissing(first, ["https://B.com/", "https://c.com"], ["https://a.com/"]).length, 2)
  // The same list again: the ones already added are not missing.
  assert.deepEqual(stillMissing([], ["https://a.com"], ["https://a.com"]), [])
})

test("a site without room that fails later is counted once", () => {
  const first = addMissing(NONE_MISSING, { noRoom: ["https://a.com", "https://b.com"], failed: ["https://c.com"] }, [])
  const second = addMissing(first, { noRoom: [], failed: ["https://A.com/"] }, [])
  assert.deepEqual([second.noRoom.length, second.failed.length], [2, 1])
  // The other way round: one that failed has no room now.
  const third = addMissing(second, { noRoom: ["https://c.com"], failed: [] }, [])
  assert.deepEqual([third.noRoom.length, third.failed.length], [3, 0])
  // And none is missing once it got in.
  assert.deepEqual(addMissing(third, NONE_MISSING, ["https://a.com", "https://b.com", "https://c.com"]), NONE_MISSING)
})
