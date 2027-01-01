// Run with: node --test src/lib/__tests__/bulk-add.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { addInBatches, settleLostReplies } from "../bulk-add.ts"

const items = Array.from({ length: 23 }, (_, i) => ({ url: `https://site${i}.dk`, name: `Site ${i}` }))
const allAdded = (batch: { url: string; name?: string }[]) => ({
  success: true,
  data: { results: batch.map(({ url, name }) => ({ url, name, success: true, id: url })) },
})

test("sends ten at a time, one call after another, and reports progress", async () => {
  const sizes: number[] = []
  const progress: number[] = []
  const results = await addInBatches(
    items,
    async (batch) => { sizes.push(batch.length); return allAdded(batch) },
    (soFar, done) => { assert.equal(soFar.length, done); progress.push(done) },
  )
  assert.deepEqual(sizes, [10, 10, 3])
  assert.deepEqual(progress, [10, 20, 23])
  assert.deepEqual(results.map((r) => r.url), items.map((i) => i.url))
})

test("a call that fails takes only its own rows with it", async () => {
  let call = 0
  const results = await addInBatches(items, async (batch) => {
    call++
    if (call === 1) return { success: false, error: "Too many import requests." }
    if (call === 2) throw new Error("offline")
    return allAdded(batch)
  })
  assert.deepEqual(results.map((r) => r.error), [
    ...Array(10).fill("Too many import requests."), ...Array(10).fill("offline"), ...Array(3).fill(undefined),
  ])
  assert.equal(results.filter((r) => r.success).length, 3)
})

test("nothing to add sends nothing", async () => {
  assert.deepEqual(await addInBatches([], async () => { throw new Error("called") }), [])
})

test("a lost reply, then \"already exists\": the site was added", async () => {
  const duplicate = async (batch: { url: string }[]) => ({
    success: true,
    data: { results: batch.map(({ url }) => ({ url, success: false, error: "A check already exists for this URL" })) },
  })
  const waiting = new Set<string>()
  for (const lost of [
    async () => ({ success: false, error: "internal", code: "functions/internal" }),
    async () => ({ success: false, error: "timeout", code: "functions/deadline-exceeded" }),
    async () => { throw new Error("offline") },
  ]) {
    waiting.clear()
    const first = settleLostReplies(await addInBatches(items.slice(0, 2), lost), waiting)
    assert.deepEqual(first.map((r) => [r.success, r.error]), Array(2).fill([false, "We got no answer. Try again, nothing is added twice."]))
    const second = settleLostReplies(await addInBatches(items.slice(0, 3), duplicate), waiting)
    assert.deepEqual(second.map((r) => r.success), [true, true, false])
    assert.equal(waiting.size, 0)
  }
})

test("a lost reply is remembered over several tries", async () => {
  const waiting = new Set<string>()
  const one = items.slice(0, 1)
  const answers = [
    { success: false, error: "internal", code: "functions/internal" },
    { success: false, error: "Too many", code: "functions/resource-exhausted" },
    { success: true, data: { results: [{ url: one[0].url, success: false, error: "A check already exists for this URL" }] } },
  ]
  const added: boolean[] = []
  for (const answer of answers) added.push(settleLostReplies(await addInBatches(one, async () => answer), waiting)[0].success)
  assert.deepEqual(added, [false, false, true])
})

test("a refusal is an answer, so a later duplicate is still one", async () => {
  const waiting = new Set<string>()
  const refused = await addInBatches(items.slice(0, 1), async () => ({ success: false, error: "Too many", code: "functions/resource-exhausted" }))
  assert.equal(settleLostReplies(refused, waiting)[0].error, "Too many")
  assert.equal(waiting.size, 0)
})
