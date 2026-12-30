// Run with: node --test src/lib/__tests__/check-sort.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { sortChecks, type SortOption } from "../check-sort.ts"
import type { Website } from "../../types.ts"

// Ties, missing values (undefined and null) and mixed case names on purpose.
// The expected orders for the non-text options below come from the sort code
// as it stood inline in CheckTable before it moved here, run on this same
// fixture. The name and URL options are checked further down without a frozen
// order, because pairs that differ only in case (Alpha and alpha, /x and /X)
// sort differently from one default locale to the next (da, mt and posix
// collation put them the other way round).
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

// Options whose order does not depend on the default locale. "type" also uses
// localeCompare, but only on lower-case ASCII words that are all different.
const expected: Record<string, string> = {
  "custom": "hcefjbdgia",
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

// Text options, part 1: an exact order that holds in every locale.
// Lower-case ASCII letters and digits only, every name starts with a different
// letter (or shares a whole prefix), and no letter pair that some alphabet
// treats as one letter (aa, ch, ll and the like). Names and hosts are paired
// crosswise so a name sort and a URL sort cannot be mistaken for each other.
// Rows d and h are exact duplicates in both name and URL: a tie in any locale.
const plainRows: Array<Record<string, unknown>> = [
  { id: "a", name: "papa", url: "https://delta.example" },
  { id: "b", name: "tango2", url: "https://kilo.example" },
  { id: "c", name: "delta", url: "https://tango.example" },
  { id: "d", name: "kilo", url: "https://mike.example" },
  { id: "e", name: "tango10", url: "https://papa.example/status" },
  { id: "f", name: "24seven", url: "https://romeo.example" },
  { id: "g", name: "romeo", url: "https://papa.example" },
  { id: "h", name: "kilo", url: "https://mike.example" },
  { id: "i", name: "tango", url: "https://echo.example" },
  { id: "j", name: "mike", url: "https://oscar.example" },
]

const plainFixture = plainRows as unknown as Website[]

// Ties (d and h) keep the given order in both directions, so the descending
// order is not the plain reverse of the ascending one.
const plainExpected: Record<string, string> = {
  "name-asc": "fcdhjagieb",
  "name-desc": "beigajdhcf",
  "url-asc": "aibdhjgefc",
  "url-desc": "cfegjdhbia",
}

for (const [option, order] of Object.entries(plainExpected)) {
  test(`sort by ${option} gives a fixed order for plain lower-case text`, () => {
    assert.equal(ids(sortChecks(plainFixture, option as SortOption)), order)
  })
}

// Text options, part 2: the mixed case fixture, checked by properties that
// hold whatever the default locale is.
type TextKey = "name" | "url"

const textOptions: Array<{ key: TextKey; asc: SortOption; desc: SortOption }> = [
  { key: "name", asc: "name-asc", desc: "name-desc" },
  { key: "url", asc: "url-asc", desc: "url-desc" },
]

// Splits a sorted list into runs of rows that compare as equal.
const tieGroups = (list: Website[], key: TextKey): Website[][] => {
  const groups: Website[][] = []
  for (const row of list) {
    const last = groups[groups.length - 1]
    if (last && last[0][key].localeCompare(row[key]) === 0) last.push(row)
    else groups.push([row])
  }
  return groups
}

for (const { key, asc, desc } of textOptions) {
  for (const [label, list] of [["mixed case", fixture], ["plain", plainFixture]] as const) {
    test(`${asc} on the ${label} fixture matches localeCompare in this runtime`, () => {
      const reference = [...list].sort((a, b) => a[key].localeCompare(b[key]))
      assert.equal(ids(sortChecks(list, asc)), ids(reference))
    })

    test(`${desc} on the ${label} fixture matches the swapped localeCompare in this runtime`, () => {
      const reference = [...list].sort((a, b) => b[key].localeCompare(a[key]))
      assert.equal(ids(sortChecks(list, desc)), ids(reference))
    })

    test(`${asc} and ${desc} on the ${label} fixture are ordered, complete and stable`, () => {
      const up = sortChecks(list, asc)
      const down = sortChecks(list, desc)
      const position = new Map(list.map((row, index) => [row.id, index]))

      // Same rows, none lost or doubled.
      assert.equal([...ids(up)].sort().join(""), [...ids(list)].sort().join(""))
      assert.equal([...ids(down)].sort().join(""), [...ids(list)].sort().join(""))

      for (let i = 1; i < list.length; i++) {
        const upStep = up[i - 1][key].localeCompare(up[i][key])
        const downStep = down[i - 1][key].localeCompare(down[i][key])
        assert.ok(upStep <= 0, `${asc}: ${up[i - 1][key]} before ${up[i][key]}`)
        assert.ok(downStep >= 0, `${desc}: ${down[i - 1][key]} before ${down[i][key]}`)
        // Rows that compare as equal keep the order they came in.
        if (upStep === 0) assert.ok(position.get(up[i - 1].id)! < position.get(up[i].id)!)
        if (downStep === 0) assert.ok(position.get(down[i - 1].id)! < position.get(down[i].id)!)
      }

      // Descending is ascending with the runs of equal rows in reverse order,
      // each run itself still in input order.
      assert.equal(ids(down), ids(tieGroups(up, key).reverse().flat()))
    })
  }

  test(`${asc} and ${desc} keep exact duplicates in the given order`, () => {
    // Rows c and h are the same string in both name and URL: a tie in every locale.
    for (const option of [asc, desc]) {
      const order = ids(sortChecks(fixture, option))
      assert.ok(order.indexOf("c") < order.indexOf("h"), `${option}: ${order}`)
    }
  })
}

const allOptions: SortOption[] = [
  "custom", "name-asc", "name-desc", "url-asc", "url-desc", "status",
  "lastChecked", "createdAt", "responseTime", "type", "checkFrequency",
]

test("every sort option is pinned", () => {
  const pinned = [
    ...Object.keys(expected).filter((k) => k !== "not-an-option"),
    ...Object.keys(plainExpected),
  ]
  assert.deepEqual(pinned.sort(), [...allOptions].sort())
  assert.deepEqual(textOptions.flatMap((o) => [o.asc, o.desc]).sort(), Object.keys(plainExpected).sort())
})

test("an unknown sort option keeps the given order", () => {
  assert.equal(ids(sortChecks(fixture, "not-an-option" as SortOption)), "abcdefghij")
})

test("the input array is not changed and a new array comes back", () => {
  for (const list of [fixture, plainFixture]) {
    const input = [...list]
    const before = [...input]
    for (const option of [...allOptions, "not-an-option"]) {
      const out = sortChecks(input, option as SortOption)
      assert.notEqual(out, input)
      assert.deepEqual(input, before)
      assert.equal(out.length, input.length)
    }
  }
})

test("an empty list sorts to an empty list", () => {
  assert.deepEqual(sortChecks([], "name-asc"), [])
})
