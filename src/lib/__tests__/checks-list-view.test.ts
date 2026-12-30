// Run with: node --test src/lib/__tests__/checks-list-view.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { checksListView } from "../checks-list-view.ts"

test("before the first snapshot an empty list is loading, not empty", () => {
  assert.equal(checksListView({ loading: true, count: 0 }), "loading")
})

test("a new user with no checks sees the empty state once the snapshot is in", () => {
  assert.equal(checksListView({ loading: false, count: 0 }), "empty")
})

test("checks are shown as soon as there are any", () => {
  assert.equal(checksListView({ loading: false, count: 3 }), "list")
})

test("checks already on screen stay on screen during a reload", () => {
  assert.equal(checksListView({ loading: true, count: 3 }), "list")
})
