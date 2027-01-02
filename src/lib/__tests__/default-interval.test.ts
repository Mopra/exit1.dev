// Run with: node --test src/lib/__tests__/default-interval.test.ts
import { registerHooks } from "node:module"
import test from "node:test"
import assert from "node:assert/strict"

import { addInBatches } from "../bulk-add.ts"
import type { TierKey } from "../subscription.ts"
import {
  DEFAULT_MINUTES,
  defaultIntervalSeconds,
  fastestIntervalSeconds,
  importSpeedLine,
  slowedLine,
  slowerAfterRefusal,
  speedLine,
  withDefaultInterval,
  withSlowerTry,
} from "../default-interval.ts"

test("every minute on each paid plan, never faster, and five on Free", () => {
  assert.equal(defaultIntervalSeconds("free"), 300)
  for (const tier of ["indie", "nano", "pro"] as const) {
    for (const type of ["website", "rest_endpoint", "redirect", "tcp", "udp", "ping", "websocket"]) {
      assert.equal(defaultIntervalSeconds(tier, type), 60, `${tier} ${type}`)
    }
  }
})

test("heartbeat, domain, DNS and LLM checks keep five minutes on every plan", () => {
  for (const type of ["heartbeat", "domain", "dns", "llm"]) {
    assert.equal(defaultIntervalSeconds("pro", type), 300, type)
  }
})

test("an import row keeps the interval it names, and only the others get the default", () => {
  const rows = [
    { url: "https://a.com", name: "a" },
    { url: "https://b.com", name: "b", checkFrequency: 15 },
    { url: "https://c.com", name: "c", checkFrequency: 5 },
  ]
  assert.deepEqual(withDefaultInterval(rows, "nano").map((r) => r.checkFrequency), [1, 15, 5])
  assert.deepEqual(withDefaultInterval(rows, "free").map((r) => r.checkFrequency), [5, 15, 5])
  assert.equal("checkFrequency" in rows[0], false)
})

// The server's own rules, not a copy.
// functions/src writes its imports without an extension, which plain node needs.
registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (!specifier.startsWith(".")) throw error
      return next(`${specifier}.ts`, context)
    }
  },
})
const serverRules = "../../../functions/src/config.ts"
const { CONFIG } = await import(serverRules)

const TIERS: TierKey[] = ["free", "indie", "nano", "pro"]

test("the server takes each default, on every plan", () => {
  for (const tier of TIERS) {
    const minutes = defaultIntervalSeconds(tier) / 60
    assert.equal(CONFIG.validateCheckFrequencyForTier(minutes, tier).valid, true, tier)
    assert.ok(DEFAULT_MINUTES.includes(minutes), tier)
    assert.ok(defaultIntervalSeconds(tier, "dns") / 60 >= CONFIG.getMinDnsCheckIntervalMinutesForTier(tier), tier)
  }
  // The free week runs on Nano at the server (REVERSE_TRIAL_TIER).
  assert.equal(CONFIG.validateCheckFrequencyForTier(fastestIntervalSeconds("nano", true) / 60, "nano").valid, true)
})

test("the server's own refusal leads to Free's speed, and nothing else does", () => {
  const refusal = CONFIG.validateCheckFrequencyForTier(1, "free").reason
  assert.equal(slowerAfterRefusal(refusal, 1), 5)
  assert.equal(slowerAfterRefusal(refusal, 5), null)
  assert.equal(slowerAfterRefusal("URL validation failed", 1), null)
  assert.equal(slowerAfterRefusal(undefined, 1), null)
  // checkIntervalError in functions/src/check-limits-policy.ts.
  assert.equal(slowerAfterRefusal("DNS check interval too short. Minimum for your plan: 5 minutes.", 1), null)
})

test("a second try without an answer is told as that, not as a refused speed", async () => {
  const refused = CONFIG.validateCheckFrequencyForTier(1, "free").reason
  const rows = [{ url: "a", name: "a", checkFrequency: 1 }, { url: "b", name: "b", checkFrequency: 10 }]
  const first = { success: true, data: { results: [{ url: "a", success: false, error: refused }, { url: "b", success: true }] } }
  const lost = async () => { throw new Error("network") }
  const noReply = async () => ({ success: false, error: "internal", code: "functions/internal" })
  const limited = async () => ({ success: false, error: "Too many requests", code: "functions/resource-exhausted" })
  for (const [second, error, noAnswer] of [
    [lost, "network", true], [noReply, "internal", true], [limited, "Too many requests", undefined],
  ] as const) {
    let calls = 0
    const send = withSlowerTry(async () => (calls++ === 0 ? first : second()), 30, () => assert.fail("nothing was slowed"))
    const results = await addInBatches(rows, send)
    assert.deepEqual(results.map((r) => [r.success, r.error, r.noAnswer]), [[false, error, noAnswer], [true, undefined, undefined]])
  }
})

test("a list sent just after the free week is added at Free's speed, in the same order", async () => {
  const sent: (number | undefined)[][] = []
  let slowed = 0
  const send = withSlowerTry(async (batch) => {
    sent.push(batch.map((row) => row.checkFrequency))
    return {
      success: true,
      data: {
        results: batch.map(({ url, checkFrequency = 5 }) => {
          if (url === "twice") return { url, success: false, error: "A check already exists for this URL" }
          const { valid, reason } = CONFIG.validateCheckFrequencyForTier(checkFrequency, "free")
          return valid ? { url, success: true, id: url } : { url, success: false, error: reason }
        }),
      },
    }
  }, fastestIntervalSeconds("nano", true), () => { slowed++ })
  const row = (url: string, checkFrequency: number) => ({ url, name: url, checkFrequency })
  const answer = await send([row("a", 1), row("twice", 1), row("slow", 10), row("b", 1), row("too-fast", 0.25)])
  assert.deepEqual(sent, [[1, 1, 10, 1, 0.25], [5, 5]])
  assert.deepEqual(answer.data?.results?.map((r) => [r.url, r.success]), [
    ["a", true], ["twice", false], ["slow", true], ["b", true], ["too-fast", false],
  ])
  assert.equal(slowed, 1)
  await send([row("slow", 10)])
  assert.equal(sent.length, 3)
  assert.equal(slowed, 1)
})

test("the end of the free week is told only in the week, and only for a speed Free does not have", () => {
  assert.equal(speedLine(60, true), "Checked every minute now. When your free week ends, it's every 5 minutes on Free.")
  assert.equal(speedLine(30, true), "Checked every 30 seconds now. When your free week ends, it's every 5 minutes on Free.")
  assert.equal(speedLine(300, true), "Checked every 5 minutes.")
  assert.equal(speedLine(60, false), "Checked every minute.")
})

test("an import tells how often each kind of row is checked", () => {
  const open = { type: "website" as const }
  const fast = { type: "website" as const, checkFrequency: 1 }
  const slow = { type: "website" as const, checkFrequency: 10 }
  const dns = { type: "dns" as const }
  const weekEnd = "When your free week ends, the faster ones run every 5 minutes on Free."
  assert.equal(importSpeedLine([open, open], "nano", true), speedLine(60, true))
  assert.equal(importSpeedLine([open], "free", false), "Checked every 5 minutes.")
  assert.equal(importSpeedLine([open, slow], "nano", true), `Rows without an interval are checked every minute. ${weekEnd}`)
  assert.equal(importSpeedLine([open, fast], "nano", false), "Rows without an interval are checked every minute.")
  assert.equal(importSpeedLine([open, dns], "nano", true), `Checked every minute. DNS checks run every 5 minutes. ${weekEnd}`)
  assert.equal(importSpeedLine([dns], "nano", true), "Checked every 5 minutes.")
  assert.equal(importSpeedLine([fast], "nano", true), weekEnd)
  assert.equal(importSpeedLine([slow], "nano", true), null)
  assert.equal(importSpeedLine([fast], "pro", false), null)
  assert.equal(importSpeedLine([], "nano", true), null)
})

test("what we say when the server only took Free's speed", () => {
  assert.equal(slowedLine(true, true), "Your free week is over, so this check runs every 5 minutes.")
  assert.equal(slowedLine(false, true), "Your free week is over, so new checks run every 5 minutes.")
  assert.equal(slowedLine(false, false), "New checks run every 5 minutes.")
})
