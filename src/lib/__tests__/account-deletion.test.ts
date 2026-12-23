// Run with: node --test src/lib/__tests__/account-deletion.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { deletionPlanNotice } from "../account-deletion.ts"

const NANO = { name: "Nano", slug: "nanov2", isDefault: false }
const FREE = { status: "active", plan: { name: "Free", slug: "free_user", isDefault: true } }

test("names the paid plan or the trial that ends", () => {
  assert.equal(
    deletionPlanNotice({ subscriptionItems: [FREE, { status: "past_due", plan: NANO }] }),
    "Deleting your account also ends your Nano plan right away.",
  )
  assert.equal(
    deletionPlanNotice({ subscriptionItems: [{ status: "active", isFreeTrial: true, plan: NANO }] }),
    "Deleting your account also ends your Nano trial right away.",
  )
})

test("names the running plan, not the one planned after it", () => {
  const items = [
    { status: "upcoming", plan: NANO },
    { status: "active", plan: { name: "Pro", slug: "pro", isDefault: false } },
  ]
  assert.match(deletionPlanNotice({ subscriptionItems: items }) ?? "", /your Pro plan/)
})

test("says nothing on the free plan or when the paid plan is over", () => {
  assert.equal(deletionPlanNotice({ subscriptionItems: [FREE, { status: "ended", plan: NANO }] }), null)
  assert.equal(deletionPlanNotice({ subscriptionItems: [] }), null)
})

test("stays conditional while the subscription is not known", () => {
  assert.match(deletionPlanNotice(undefined) ?? "", /^If you have a paid plan or trial/)
})
