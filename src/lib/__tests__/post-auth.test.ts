// Run with: node --test src/lib/__tests__/post-auth.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { chosenPlanFromNext } from "../plan-link.ts"
import {
  forgetDestination,
  isConsentPath,
  postAuthFrom,
  recallDestination,
  rememberDestination,
  resolvePostAuthDestination,
  startsOver,
} from "../post-auth.ts"

const LINK = "/billing?tab=plans&plan=indie&period=monthly&ref=pricing&ref_c=pricing_indie"
const STATE = { from: { pathname: "/billing", search: LINK.slice("/billing".length) } }
const NOW = 1_800_000_000_000

const at = (state: unknown, search = "") => ({ state, search })

function tab() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

/** The plan onboarding would show for a destination. */
const planAt = (destination: string) =>
  chosenPlanFromNext(new URL(destination, "https://app.exit1.dev").searchParams.get("next") ?? "")

test("mail code, reload and the sign-in link: the router state carries the plan", () => {
  assert.deepEqual(planAt(resolvePostAuthDestination(postAuthFrom(at(STATE), tab(), NOW))), {
    plan: "indie",
    period: "month",
  })
})

test("Google and Clerk's own pages: the plan survives without router state", () => {
  const storage = tab()
  rememberDestination(LINK, storage, NOW)
  for (const state of [null, undefined, {}, { message: "x" }]) {
    assert.equal(postAuthFrom(at(state), storage, NOW + 5 * 60_000), LINK)
  }
  assert.deepEqual(planAt(resolvePostAuthDestination(postAuthFrom(at(null), storage, NOW))), {
    plan: "indie",
    period: "month",
  })
})

test("a page the visitor was sent from wins over an earlier plan", () => {
  const storage = tab()
  rememberDestination(LINK, storage, NOW)
  const authorize = { from: { pathname: "/authorize/abc123" } }
  assert.equal(postAuthFrom(at(authorize), storage, NOW), "/authorize/abc123")
  assert.equal(resolvePostAuthDestination("/authorize/abc123"), "/authorize/abc123")
})

test("a fresh click on the website replaces the plan looked at before", () => {
  const storage = tab()
  rememberDestination(LINK, storage, NOW)
  // The Free button opens the sign-up page itself.
  const free = at(null, "?ref=pricing&ref_c=pricing_free")
  assert.equal(startsOver(free), true)
  assert.equal(postAuthFrom(free, storage, NOW), undefined)
  // Coming back from Google, or a guard's own redirect, is not a fresh click.
  assert.equal(startsOver(at(null, "?sso=failed")), false)
  assert.equal(startsOver(at(STATE, "?ref=pricing")), false)
  assert.equal(postAuthFrom(at(null, "?sso=failed"), storage, NOW), LINK)
})

test("other pages are not kept and do not replace the plan", () => {
  const storage = tab()
  rememberDestination("/checks", storage, NOW)
  assert.equal(recallDestination(storage, NOW), undefined)
  rememberDestination(LINK, storage, NOW)
  for (const path of ["/checks", "/billing", "/billing?plan=free", "//evil.tld?plan=indie"]) {
    rememberDestination(path, storage, NOW)
  }
  assert.equal(recallDestination(storage, NOW), LINK)
})

test("the plan is dropped once delivered, and after an hour", () => {
  const storage = tab()
  rememberDestination(LINK, storage, NOW)
  assert.equal(recallDestination(storage, NOW + 61 * 60_000), undefined)
  forgetDestination(storage)
  assert.equal(recallDestination(storage, NOW), undefined)
  assert.equal(resolvePostAuthDestination(postAuthFrom(at(null), storage, NOW)), "/onboarding")
})

test("broken or blocked storage never stops a sign-in", () => {
  const blocked = {
    getItem: () => { throw new Error("blocked") },
    setItem: () => { throw new Error("blocked") },
    removeItem: () => { throw new Error("blocked") },
  }
  rememberDestination(LINK, blocked, NOW)
  forgetDestination(blocked)
  assert.equal(postAuthFrom(at(null), blocked, NOW), undefined)
  assert.equal(postAuthFrom(at(null), null, NOW), undefined)
  for (const junk of ["{", "null", "7", '{"path":3}', '{"path":"https://evil.tld/billing?plan=pro","at":1}']) {
    const storage = tab()
    storage.setItem("exit1_chosen_plan_link", junk)
    assert.equal(recallDestination(storage, 1), undefined, junk)
  }
})

const CONSENT = "/authorize/Ab3dEf6hIj9kLmNoPqRs"

test("an AI tool's consent page survives every way through sign-in", () => {
  const storage = tab()
  rememberDestination(CONSENT, storage, NOW)
  // Mail code, password and a reload keep the router state. A cancelled Google
  // sign-in and Clerk's own pages do not.
  const ways = [at({ from: { pathname: CONSENT } }), at(null), at(null, "?sso=failed"), at({ message: "x" })]
  for (const way of ways) {
    const from = postAuthFrom(way, storage, NOW + 5 * 60_000)
    assert.equal(from, CONSENT)
    assert.equal(isConsentPath(from), true)
    // Straight there: onboarding comes the next time they open the dashboard.
    assert.equal(resolvePostAuthDestination(from), CONSENT)
  }
})

test("the consent page is dropped after an hour, once opened, and for a later choice", () => {
  const storage = tab()
  rememberDestination(CONSENT, storage, NOW)
  assert.equal(postAuthFrom(at(null), storage, NOW + 61 * 60_000), undefined)
  assert.equal(postAuthFrom(at(null, "?ref=pricing"), storage, NOW), undefined)
  rememberDestination(LINK, storage, NOW)
  assert.equal(postAuthFrom(at(null), storage, NOW), LINK)
  rememberDestination(CONSENT, storage, NOW)
  forgetDestination(storage)
  assert.equal(postAuthFrom(at(null), storage, NOW), undefined)
})

test("moving on to another page drops the consent page, but never a plan", () => {
  const storage = tab()
  rememberDestination(CONSENT, storage, NOW)
  rememberDestination("/checks", storage, NOW)
  assert.equal(postAuthFrom(at(null, "?sso=failed"), storage, NOW), undefined)
  rememberDestination(LINK, storage, NOW)
  rememberDestination("/checks", storage, NOW)
  assert.equal(postAuthFrom(at(null), storage, NOW), LINK)
})

test("nothing but our own consent page counts as one, stored or planted", () => {
  const bad = [
    "https://evil.tld/authorize/abc",
    "//evil.tld/authorize/abc",
    "/\\evil.tld/authorize/abc",
    "\\\\evil.tld",
    "javascript:alert(1)//authorize/abc",
    "authorize/abc",
    " /authorize/abc",
    "/authorize",
    "/authorize/",
    "/authorize/abc/",
    "/authorize/abc/../../x",
    "/authorize/../checks",
    "/authorize/..",
    "/authorize//evil.tld",
    "/authorize/%2F%2Fevil.tld",
    "/authorize/abc\n",
    "/authorize/abc\n//evil.tld",
    "/authorize/abc?next=//evil.tld",
    "/authorize/abc#//evil.tld",
    "/authorize/abc@evil.tld",
    "/x/authorize/abc",
    `/authorize/${"a".repeat(129)}`,
  ]
  for (const path of bad) {
    assert.equal(isConsentPath(path), false, path)
    const kept = tab()
    rememberDestination(path, kept, NOW)
    assert.equal(kept.getItem("exit1_chosen_plan_link"), null, path)
    const planted = tab()
    planted.setItem("exit1_chosen_plan_link", JSON.stringify({ path, at: NOW }))
    assert.equal(postAuthFrom(at(null), planted, NOW), undefined, path)
  }
  assert.equal(isConsentPath(undefined), false)
})
