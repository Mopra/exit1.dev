// Run with: node --test src/lib/__tests__/sign-up-attempts.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { createSignUpAttempts, withLimit } from "../sign-up-attempts.ts"

const later = () => {
  let resolve!: (accountExists: boolean) => void
  const promise = new Promise<boolean>((r) => (resolve = r))
  return { promise, resolve }
}
const tick = () => new Promise((r) => setTimeout(r, 0))

test("an answer in time is done, and the next press starts afresh", async () => {
  const attempts = createSignUpAttempts(1000)
  let runs = 0
  const run = async () => (runs++, false)
  assert.equal(await attempts.press(run), "done")
  assert.equal(await attempts.press(run), "done")
  assert.equal(runs, 2)
  assert.equal(attempts.drop(), false)
})

test("a press after the limit waits for the same request and sends no second one", async () => {
  const attempts = createSignUpAttempts(20)
  const answer = later()
  let runs = 0
  let reachedCodeStep = false
  const run = async (isDropped: () => boolean) => {
    runs++
    await answer.promise
    reachedCodeStep = !isDropped()
    return false
  }
  assert.equal(await attempts.press(run), "late")
  const again = attempts.press(run)
  answer.resolve(false)
  assert.equal(await again, "done")
  assert.equal(runs, 1)
  assert.equal(reachedCodeStep, true)
})

test("a late answer with nobody pressing still goes on to the code step", async () => {
  const attempts = createSignUpAttempts(5)
  const answer = later()
  let dropped: boolean | null = null
  await attempts.press(async (isDropped) => {
    await answer.promise
    dropped = isDropped()
    return false
  })
  answer.resolve(false)
  await tick()
  assert.equal(dropped, false)
})

test("after an edit the new sign-up waits until the old one has landed", async () => {
  const attempts = createSignUpAttempts(20)
  const old = later()
  const order: string[] = []
  await attempts.press(async (isDropped) => {
    await old.promise
    order.push(`old dropped=${isDropped()}`)
    return false
  })
  assert.equal(attempts.drop(), true)
  assert.equal(attempts.drop(), false)
  const next = attempts.press(async () => (order.push("new"), false))
  await tick()
  assert.deepEqual(order, [])
  old.resolve(false)
  assert.equal(await next, "done")
  assert.deepEqual(order, ["old dropped=true", "new"])
})

test("no second account when the old sign-up turned out to have made one", async () => {
  const attempts = createSignUpAttempts(20)
  const old = later()
  let second = false
  await attempts.press(() => old.promise)
  attempts.drop()
  const next = attempts.press(async () => (second = true))
  old.resolve(true)
  assert.equal(await next, "done")
  assert.equal(second, false)
})

test("withLimit passes answers and errors on, and gives up on a hang", async () => {
  assert.equal(await withLimit(Promise.resolve(7), 50), 7)
  await assert.rejects(withLimit(Promise.reject(new Error("no")), 50), /no/)
  await assert.rejects(withLimit(new Promise(() => {}), 5), /too long/)
})
