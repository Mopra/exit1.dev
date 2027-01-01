// Run with: node --test src/lib/__tests__/check-form-prefill.test.ts
import test from "node:test"
import assert from "node:assert/strict"
import { createFormControl } from "react-hook-form"

import { fillCheckForm } from "../check-form-prefill.ts"
import type { CheckFormData } from "../check-form-schema.ts"

const empty: CheckFormData = { name: "", url: "", type: "website", checkFrequency: 300, expectedStatusCodes: "200,201", maxRedirects: 0 }
const stored: CheckFormData = {
  name: "Shop API (copy)", url: "acme-shop.dev/health", type: "rest_endpoint", checkFrequency: 60,
  expectedStatusCodes: "418", maxRedirects: 3, redirectExpectedTarget: "acme-shop.dev",
}

test("the form shows the stored check, and goes back to empty when it closes", () => {
  const form = createFormControl<CheckFormData>({ defaultValues: empty })
  fillCheckForm(form, stored)
  assert.deepEqual(form.getValues(), stored)
  form.reset()
  assert.deepEqual(form.getValues(), empty)
})

test("a second check opened after the first shows its own values", () => {
  const form = createFormControl<CheckFormData>({ defaultValues: empty })
  fillCheckForm(form, stored)
  form.reset()
  fillCheckForm(form, { ...stored, name: "Other" })
  assert.equal(form.getValues("name"), "Other")
  form.reset()
  assert.deepEqual(form.getValues(), empty)
})

test("the cause: a plain reset with values replaces the defaults", () => {
  const form = createFormControl<CheckFormData>({ defaultValues: empty })
  form.reset(stored)
  form.reset()
  assert.equal(form.getValues("name"), stored.name)
})
