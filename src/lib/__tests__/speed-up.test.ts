// Run with: node --test src/lib/__tests__/speed-up.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { DEFAULT_MINUTES } from "../default-interval.ts"
import { getMinCheckIntervalSecondsForTier } from "../subscription.ts"
import { readInTime, sitesToSpeedUp, speedUpSites } from "../speed-up.ts"

const sites = Array.from({ length: 12 }, (_, i) => `site${i}`)
const noWait = async () => {}

test("every site gets a second try, not only the first", async () => {
  const tries = new Map<string, number>()
  const { rest } = await speedUpSites(sites, async (site) => {
    tries.set(site, (tries.get(site) ?? 0) + 1)
    if (tries.get(site) === 1) throw new Error("old plan")
    return true
  }, noWait)
  await rest
  assert.deepEqual([...tries.values()], sites.map(() => 2))
})

test("the first is done before the way out opens, and a failing first does not stop the rest", async () => {
  const done: string[] = []
  const { rest } = await speedUpSites(sites, async (site) => { done.push(site); return site !== "site0" }, noWait)
  assert.deepEqual(done.slice(0, 2), ["site0", "site0"])
  await rest
  assert.equal(done.length, 13)
})

test("at most five at a time", async () => {
  let running = 0
  let most = 0
  const { rest } = await speedUpSites(sites, async () => {
    most = Math.max(most, ++running)
    await new Promise((resolve) => setTimeout(resolve, 1))
    running--
    return true
  }, noWait)
  await rest
  assert.equal(most, 5)
  await (await speedUpSites([], async () => { throw new Error("called") }, noWait)).rest
})

test("only checks onboarding added, still at our interval, get the plan's speed", () => {
  const check = (id: string, checkFrequency?: number) =>
    ({ id, url: `https://${id}.com`, name: id, checkFrequency })
  const checks = [
    check("before-reload", 5),
    check("this-visit", 5),
    check("minute", 1),
    check("set-to-2", 2),
    check("set-to-30s", 0.5),
    check("set-to-60", 60),
    check("no-interval"),
    check("added-elsewhere", 1),
    // The end of the free week put these at 5. The first was at our minute, the others at the person's own.
    { ...check("cut", 5), planCut: { speed: { from: 1, to: 5 } } },
    { ...check("cut-own", 5), planCut: { speed: { from: 0.5, to: 5 } } },
    { ...check("cut-then-set", 10), planCut: { speed: { from: 1, to: 5 } } },
    // Paused by the same cut, at our interval all along.
    { ...check("paused", 5), planCut: { pausedAt: 1 } },
  ]
  const ours = checks.map((c) => c.id).filter((id) => id !== "added-elsewhere")
  const ids = (plan: "indie" | "nano" | "pro", added = [...ours, "deleted"]) =>
    sitesToSpeedUp(added, checks, DEFAULT_MINUTES, getMinCheckIntervalSecondsForTier(plan) / 60).map((site) => site.id)
  assert.deepEqual(ids("nano"), ["before-reload", "this-visit", "minute", "cut", "paused"])
  assert.deepEqual(ids("pro"), ids("nano"))
  // Indie's fastest is the minute they have: no write for those.
  assert.deepEqual(ids("indie"), ["before-reload", "this-visit", "cut", "paused"])
  assert.deepEqual(ids("nano", []), [])
  assert.deepEqual(sitesToSpeedUp(["minute"], checks, DEFAULT_MINUTES, 0.5), [
    { id: "minute", url: "https://minute.com", name: "minute" },
  ])
})

test("a read that fails gives the fallback, and one that answers does not", async () => {
  assert.deepEqual(await readInTime(async () => { throw new Error("unavailable") }, ["this visit"]), ["this visit"])
  assert.deepEqual(await readInTime(async () => ["all"], ["this visit"]), ["all"])
  // No checks left is an answer too.
  assert.deepEqual(await readInTime(async () => [], ["this visit"]), [])
})

test("a read that never answers gives the fallback after five seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  let result: string[] | undefined
  const waiting = readInTime(() => new Promise<string[]>(() => {}), ["this visit"]).then((r) => { result = r })
  t.mock.timers.tick(4999)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(result, undefined)
  t.mock.timers.tick(1)
  await waiting
  assert.deepEqual(result, ["this visit"])
})

test("a read that fails after the time is up does no harm", async () => {
  let fail = (_: Error) => {}
  const late = new Promise<string[]>((_, reject) => { fail = reject })
  assert.deepEqual(await readInTime(() => late, ["this visit"], 1), ["this visit"])
  fail(new Error("too late"))
  await new Promise((resolve) => setImmediate(resolve))
})
