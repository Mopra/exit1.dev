// Run with: node --test src/lib/__tests__/onboarding-progress.test.ts
// Pins what the onboarding progress store does today, odd cases included.
import test, { afterEach, beforeEach } from "node:test"
import assert from "node:assert/strict"

import {
  ALL_STEPS,
  PROGRESS_KEY_PREFIX,
  STEP_ALERTS,
  STEP_FIRST_CHECK,
  STEP_PLAN,
  STEP_SOURCES,
  STEP_TEAM_SIZE,
  STEP_USE_CASES,
  clearProgress,
  readProgress,
  writeProgress,
} from "../onboarding-progress.ts"

type FakeStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")

const setStorage = (value: unknown) => {
  Object.defineProperty(globalThis, "localStorage", { value, configurable: true, writable: true })
}

/** A storage that keeps values in a map and records every call. */
const memoryStorage = (seed: Record<string, string> = {}) => {
  const data = new Map(Object.entries(seed))
  const calls: string[] = []
  const storage: FakeStorage = {
    getItem: (key) => {
      calls.push(`get ${key}`)
      return data.has(key) ? (data.get(key) as string) : null
    },
    setItem: (key, value) => {
      calls.push(`set ${key}`)
      data.set(key, value)
    },
    removeItem: (key) => {
      calls.push(`remove ${key}`)
      data.delete(key)
    },
  }
  setStorage(storage)
  return { data, calls }
}

const throwingStorage = () => {
  const fail = () => {
    throw new Error("storage is blocked")
  }
  setStorage({ getItem: fail, setItem: fail, removeItem: fail })
}

const KEY = "exit1_onboarding_progress:user_1"
const stored = (value: unknown) => memoryStorage({ [KEY]: typeof value === "string" ? value : JSON.stringify(value) })
const answers = { sources: ["google"], useCases: ["websites", "apis"], teamSize: "solo" }

beforeEach(() => {
  memoryStorage()
})

afterEach(() => {
  if (original) Object.defineProperty(globalThis, "localStorage", original)
  else delete (globalThis as { localStorage?: unknown }).localStorage
})

test("the step ids and their order", () => {
  assert.deepEqual(
    [STEP_SOURCES, STEP_USE_CASES, STEP_TEAM_SIZE, STEP_FIRST_CHECK, STEP_ALERTS, STEP_PLAN],
    [1, 2, 3, 4, 5, 6],
  )
  assert.deepEqual([...ALL_STEPS], [1, 2, 3, 4, 5, 6])
})

test("the storage key is the prefix plus the user id", () => {
  assert.equal(PROGRESS_KEY_PREFIX, "exit1_onboarding_progress:")
  const { calls } = memoryStorage()
  writeProgress("user_1", { step: 2, answers })
  readProgress("user_1")
  clearProgress("user_1")
  assert.deepEqual(calls, [`set ${KEY}`, `get ${KEY}`, `remove ${KEY}`])
})

test("write stores the value as plain JSON, step first", () => {
  const { data } = memoryStorage()
  writeProgress("user_1", { step: 3, answers })
  assert.equal(
    data.get(KEY),
    '{"step":3,"answers":{"sources":["google"],"useCases":["websites","apis"],"teamSize":"solo"}}',
  )
})

test("what was written reads back the same", () => {
  memoryStorage()
  const value = { step: 5, answers: { sources: [], useCases: [], teamSize: null } }
  writeProgress("user_1", value)
  assert.deepEqual(readProgress("user_1"), value)
  writeProgress("user_1", { step: 6, answers })
  assert.deepEqual(readProgress("user_1"), { step: 6, answers })
})

test("write does not check the value: any step is stored as given", () => {
  const { data } = memoryStorage()
  writeProgress("user_1", { step: 99, answers })
  assert.equal(JSON.parse(data.get(KEY) as string).step, 99)
  // Read then puts an unknown step back to 1.
  assert.equal(readProgress("user_1")?.step, 1)
})

test("progress belongs to one user id", () => {
  memoryStorage()
  writeProgress("user_1", { step: 4, answers })
  assert.equal(readProgress("user_2"), null)
  assert.equal(readProgress("USER_1"), null)
  clearProgress("user_2")
  assert.deepEqual(readProgress("user_1"), { step: 4, answers })
  clearProgress("user_1")
  assert.equal(readProgress("user_1"), null)
})

test("without a user id nothing touches storage", () => {
  for (const userId of [null, undefined, ""]) {
    const { calls, data } = memoryStorage()
    assert.equal(readProgress(userId), null)
    writeProgress(userId, { step: 2, answers })
    clearProgress(userId)
    assert.deepEqual(calls, [])
    assert.equal(data.size, 0)
  }
})

test("nothing stored, or an empty string stored, reads as no progress", () => {
  memoryStorage()
  assert.equal(readProgress("user_1"), null)
  stored("")
  assert.equal(readProgress("user_1"), null)
})

test("corrupt JSON reads as no progress", () => {
  for (const raw of ["{", "not json", "undefined", '{"step":2,"answers":']) {
    stored(raw)
    assert.equal(readProgress("user_1"), null, raw)
  }
})

test("JSON of the wrong shape reads as no progress", () => {
  const cases: unknown[] = [
    "null",
    "5",
    '"text"',
    "true",
    "[]",
    {},
    { step: 2 },
    { step: 2, answers: null },
    { step: 2, answers: "x" },
    { step: 2, answers: {} },
    { step: 2, answers: { sources: ["a"] } },
    { step: 2, answers: { useCases: ["a"] } },
    { step: 2, answers: { sources: "a", useCases: [] } },
    { step: 2, answers: { sources: [], useCases: { 0: "a" } } },
  ]
  for (const value of cases) {
    stored(value)
    assert.equal(readProgress("user_1"), null, JSON.stringify(value))
  }
})

test("a step that is not one of the six goes back to step 1, the answers are kept", () => {
  for (const step of [0, 7, -1, 2.5, "3", null, true, [2]]) {
    stored({ step, answers })
    assert.deepEqual(readProgress("user_1"), { step: 1, answers }, JSON.stringify(step))
  }
  stored({ answers })
  assert.deepEqual(readProgress("user_1"), { step: 1, answers })
})

test("each of the six steps is restored as is", () => {
  for (const step of [1, 2, 3, 4, 5, 6]) {
    stored({ step, answers })
    assert.equal(readProgress("user_1")?.step, step)
  }
})

test("entries that are not text are dropped from the answer lists", () => {
  stored({ step: 2, answers: { sources: ["google", 1, null, { a: 1 }, "", ["x"]], useCases: [true, "apis"], teamSize: "solo" } })
  assert.deepEqual(readProgress("user_1"), {
    step: 2,
    answers: { sources: ["google", ""], useCases: ["apis"], teamSize: "solo" },
  })
})

test("a team size that is not text becomes null, an empty one is kept", () => {
  for (const teamSize of [5, null, ["solo"], { v: "solo" }, false]) {
    stored({ step: 3, answers: { sources: [], useCases: [], teamSize } })
    assert.equal(readProgress("user_1")?.answers.teamSize, null, JSON.stringify(teamSize))
  }
  stored({ step: 3, answers: { sources: [], useCases: [] } })
  assert.equal(readProgress("user_1")?.answers.teamSize, null)
  stored({ step: 3, answers: { sources: [], useCases: [], teamSize: "" } })
  assert.equal(readProgress("user_1")?.answers.teamSize, "")
})

test("unknown option values and extra fields: values are kept, fields are dropped", () => {
  stored({
    step: 2,
    savedAt: 1,
    userId: "someone_else",
    answers: { sources: ["no_such_option"], useCases: [], teamSize: "no_such_size", extra: 1 },
  })
  assert.deepEqual(readProgress("user_1"), {
    step: 2,
    answers: { sources: ["no_such_option"], useCases: [], teamSize: "no_such_size" },
  })
})

test("progress has no age limit: there is no timestamp in what is stored", () => {
  const { data } = memoryStorage()
  writeProgress("user_1", { step: 2, answers })
  assert.deepEqual(Object.keys(JSON.parse(data.get(KEY) as string)), ["step", "answers"])
})

test("the site count survives a reload, and anything odd in it reads as none", () => {
  memoryStorage()
  const value = { step: 6, answers, sites: { added: 250, leftOut: 150 } }
  writeProgress("user_1", value)
  assert.deepEqual(readProgress("user_1"), value)
  const withFailed = { step: 6, answers, sites: { added: 0, leftOut: 5, failed: 250 } }
  writeProgress("user_1", withFailed)
  assert.deepEqual(readProgress("user_1"), withFailed)
  stored({ step: 6, answers, sites: { added: 3, leftOut: 0, failed: "x" } })
  assert.deepEqual(readProgress("user_1"), { step: 6, answers, sites: { added: 3, leftOut: 0 } })
  for (const sites of [null, 5, "x", [], {}, { added: 3 }, { added: "3", leftOut: 0 }, { added: -1, leftOut: 2 }, { added: 1.5, leftOut: 0 }, { added: 0, leftOut: 0 }]) {
    stored({ step: 6, answers, sites })
    assert.deepEqual(readProgress("user_1"), { step: 6, answers }, JSON.stringify(sites))
  }
})

test("a storage that throws is swallowed by all three", () => {
  throwingStorage()
  assert.equal(readProgress("user_1"), null)
  assert.doesNotThrow(() => writeProgress("user_1", { step: 2, answers }))
  assert.doesNotThrow(() => clearProgress("user_1"))
})

test("a missing storage object is swallowed by all three", () => {
  setStorage(undefined)
  assert.equal(readProgress("user_1"), null)
  assert.doesNotThrow(() => writeProgress("user_1", { step: 2, answers }))
  assert.doesNotThrow(() => clearProgress("user_1"))

  delete (globalThis as { localStorage?: unknown }).localStorage
  assert.equal(readProgress("user_1"), null)
  assert.doesNotThrow(() => writeProgress("user_1", { step: 2, answers }))
  assert.doesNotThrow(() => clearProgress("user_1"))
})

test("the ids of the added checks survive a reload, and anything odd in them is dropped", () => {
  memoryStorage()
  const value = { step: 6, answers, sites: { added: 2, leftOut: 0 }, addedIds: ["a1", "b2"] }
  writeProgress("user_1", value)
  assert.deepEqual(readProgress("user_1"), value)
  stored({ step: 6, answers, addedIds: ["a1", 5, null, ""] })
  assert.deepEqual(readProgress("user_1"), { step: 6, answers, addedIds: ["a1"] })
  for (const addedIds of [null, "a1", {}, []]) {
    stored({ step: 6, answers, addedIds })
    assert.deepEqual(readProgress("user_1"), { step: 6, answers }, JSON.stringify(addedIds))
  }
})
