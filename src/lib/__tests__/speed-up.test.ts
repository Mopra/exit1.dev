// Run with: node --test src/lib/__tests__/speed-up.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { speedUpSites } from "../speed-up.ts"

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
