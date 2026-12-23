// Run with: node --test src/lib/__tests__/email-format.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { emailFormatError } from "../email-format.ts"

test("working addresses pass, plus signs and apostrophes included", () => {
  for (const email of [
    "anna@example.com",
    "anna+exit1@example.com",
    "o'brien@example.ie",
    "first.last@mail.example.co.uk",
    "a_b-c@my-company.io",
    " anna@example.com ",
    "a!#$%&'*+/=?^_`{|}~-b@example.com",
    "anna@xn--mller-kva.de",
    "søren@møller.dk",
    "1@2.example.museum",
  ]) {
    assert.equal(emailFormatError(email), undefined, email)
  }
})

test("an empty field and a broken address each get their own message", () => {
  assert.equal(emailFormatError(""), "Email is required")
  assert.equal(emailFormatError("   "), "Email is required")
  for (const email of [
    "anna",
    "anna@",
    "@example.com",
    "anna@example",
    "anna@example.c",
    "anna@example..com",
    "anna@@example.com",
    "an na@example.com",
    "anna@example.com,",
    "anna@mail.example,com",
    "anna@example.com;bo@example.com",
    "<anna@example.com>",
    "anna@example.com.",
    "mailto:anna@example.com",
  ]) {
    assert.equal(emailFormatError(email), "Invalid email format", email)
  }
})
