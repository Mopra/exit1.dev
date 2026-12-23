// Run with: node --test src/lib/__tests__/uptimerobot-api.test.ts
// No network: fetch is replaced. The key is made up.
import test, { afterEach } from "node:test"
import assert from "node:assert/strict"

import { fetchUptimeRobotMonitors, keyProblem, nextCursor, UptimeRobotError } from "../../api/uptimerobot.ts"

const KEY = "ur1234567-0123456789abcdef"
const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })

type Call = { url: URL; init: RequestInit }
function answer(...responses: Array<() => Response | Promise<Response>>): Call[] {
  const calls: Call[] = []
  globalThis.fetch = (async (url: URL, init: RequestInit) => {
    calls.push({ url: new URL(url), init })
    return responses[Math.min(calls.length, responses.length) - 1]()
  }) as typeof fetch
  return calls
}
const page = (data: unknown[], nextLink: string | null) => () => Response.json({ nextLink, data })
const failure = async (run: Promise<unknown>) => {
  const error = await run.then(() => assert.fail("should have failed"), (e: unknown) => e)
  assert.ok(error instanceof UptimeRobotError)
  assert.ok(!`${error.message}${error.stack}${JSON.stringify(error)}${String((error as { cause?: unknown }).cause)}`.includes(KEY))
  return error.message
}

test("reads every page, only from their fixed host, with the key in the header", async () => {
  // A next link to another host gives us a cursor and nothing else.
  const calls = answer(page([{ id: 1 }, { id: 2 }], "https://evil.example/v3/monitors?cursor=2"), page([{ id: 3 }], null))
  assert.deepEqual(await fetchUptimeRobotMonitors(` ${KEY}\n`), [{ id: 1 }, { id: 2 }, { id: 3 }])
  assert.deepEqual(calls.map((c) => c.url.href), [
    "https://api.uptimerobot.com/v3/monitors?limit=200",
    "https://api.uptimerobot.com/v3/monitors?limit=200&cursor=2",
  ])
  for (const { init } of calls) {
    assert.equal((init.headers as Record<string, string>).Authorization, `Bearer ${KEY}`)
    assert.equal(init.credentials, "omit")
    assert.equal(init.redirect, "error")
  }
})

test("a list that never ends is an error, not a short list", async () => {
  const calls = answer(page([{ id: 1 }], "/v3/monitors?cursor=5"))
  assert.match(await failure(fetchUptimeRobotMonitors(KEY)), /to the end/)
  assert.equal(calls.length, 2)
  assert.throws(() => nextCursor("https://api.uptimerobot.com/v3/monitors"), UptimeRobotError)
  assert.equal(nextCursor(null), null)
})

test("errors are plain and never hold the key", async () => {
  answer(() => Response.json({ message: `Invalid token ${KEY}`, code: "003-005" }, { status: 401 }))
  assert.match(await failure(fetchUptimeRobotMonitors(KEY)), /did not accept/)
  answer(() => new Response("", { status: 429, headers: { "Retry-After": "12" } }))
  assert.match(await failure(fetchUptimeRobotMonitors(KEY)), /12 seconds/)
  answer(() => new Response("", { status: 429 }))
  assert.match(await failure(fetchUptimeRobotMonitors(KEY)), /a minute/)
  answer(() => { throw new TypeError(`bad header ${KEY}`) })
  assert.match(await failure(fetchUptimeRobotMonitors(KEY)), /could not reach/)
  answer(() => new Response("<html>", { status: 200 }))
  await failure(fetchUptimeRobotMonitors(KEY))
  answer(() => Response.json({ stat: "ok" }))
  assert.match(await failure(fetchUptimeRobotMonitors(KEY)), /could not read/)
})

test("a main key, an empty field and pasted junk are stopped before anything is sent", async () => {
  const calls = answer(page([], null))
  assert.match(keyProblem("u1234567-abc") ?? "", /main API key/)
  for (const bad of ["", "u1234567-abc", "two words", "kéy"]) await failure(fetchUptimeRobotMonitors(bad))
  assert.equal(calls.length, 0)
  assert.equal(keyProblem(KEY), null)
})
