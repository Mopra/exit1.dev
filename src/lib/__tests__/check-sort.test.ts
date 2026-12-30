// Run with: node --test src/lib/__tests__/check-sort.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { sortChecks, type SortOption } from "../check-sort.ts"
import type { Website } from "../../types.ts"

// Ties, missing values (undefined and null) and mixed case names on purpose.
// The expected orders below come from the sort code as it stood inline in
// CheckTable before it moved here, run on this same fixture.
const rows: Array<Record<string, unknown>> = [
  { id: "a", name: "beta", url: "https://b.example", orderIndex: 3, status: "online", lastChecked: 500, responseTime: 120, type: "website", createdAt: 30, checkFrequency: 5 },
  { id: "b", name: "Alpha", url: "https://A.example", orderIndex: 1, status: "offline", lastChecked: 900, responseTime: 0, type: "tcp", createdAt: 10, checkFrequency: 1 },
  { id: "c", name: "alpha", url: "https://a.example", orderIndex: undefined, status: undefined, lastChecked: undefined, responseTime: undefined, type: undefined, createdAt: undefined, checkFrequency: undefined },
  { id: "d", name: "Beta", url: "https://b.example", orderIndex: 1, status: "UP", lastChecked: 900, responseTime: 120, type: "api", createdAt: 10, checkFrequency: 5 },
  { id: "e", name: "gamma", url: "https://c.example/x", orderIndex: null, status: null, lastChecked: null, responseTime: null, type: null, createdAt: null, checkFrequency: null },
  { id: "f", name: "Gamma 10", url: "https://c.example/X", orderIndex: 0, status: "DOWN", lastChecked: 0, responseTime: 45, type: "website", createdAt: 0, checkFrequency: 0 },
  { id: "g", name: "gamma 2", url: "http://c.example", orderIndex: 2, status: "REDIRECT", lastChecked: 700, responseTime: 300, type: "ping", createdAt: 20, checkFrequency: 60 },
  { id: "h", name: "alpha", url: "https://a.example", orderIndex: -1, status: "REACHABLE_WITH_ERROR", lastChecked: 500, responseTime: 45, type: "heartbeat", createdAt: 40, checkFrequency: 2 },
  { id: "i", name: "Zulu", url: "https://z.example", orderIndex: 2, status: "degraded", lastChecked: 100, responseTime: 300, type: "dns", createdAt: 20, checkFrequency: 60 },
  { id: "j", name: "zulu", url: "https://Z.example", status: "unknown", type: "website" },
]

const fixture = rows as unknown as Website[]

const ids = (list: Website[]) => list.map((c) => c.id).join("")

const expected: Record<string, string> = {
  "custom": "hcefjbdgia",
  "name-asc": "chbadefgji",
  "name-desc": "ijgfedabch",
  "url-asc": "gchbadefij",
  "url-desc": "jifeadbchg",
  "status": "adbfghceij",
  "lastChecked": "bdgahicefj",
  "createdAt": "cefjbdgiah",
  "responseTime": "bcejfhadgi",
  "type": "dihgbacefj",
  "checkFrequency": "cefjbhadgi",
  "not-an-option": "abcdefghij",
}

for (const [option, order] of Object.entries(expected)) {
  test(`sort by ${option} gives the same order as before the move`, () => {
    assert.equal(ids(sortChecks(fixture, option as SortOption)), order)
  })
}

test("every sort option is pinned", () => {
  const options: SortOption[] = [
    "custom", "name-asc", "name-desc", "url-asc", "url-desc", "status",
    "lastChecked", "createdAt", "responseTime", "type", "checkFrequency",
  ]
  assert.deepEqual(Object.keys(expected).filter((k) => k !== "not-an-option").sort(), [...options].sort())
})

test("an unknown sort option keeps the given order", () => {
  assert.equal(ids(sortChecks(fixture, "not-an-option" as SortOption)), "abcdefghij")
})

test("the input array is not changed and a new array comes back", () => {
  const input = [...fixture]
  const before = ids(input)
  for (const option of Object.keys(expected)) {
    const out = sortChecks(input, option as SortOption)
    assert.notEqual(out, input)
    assert.equal(ids(input), before)
    assert.equal(out.length, input.length)
  }
})

test("an empty list sorts to an empty list", () => {
  assert.deepEqual(sortChecks([], "name-asc"), [])
})
