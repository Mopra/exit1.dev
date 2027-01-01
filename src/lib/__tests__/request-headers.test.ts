// Run with: node --test src/lib/__tests__/request-headers.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { formatRequestHeaders, parseRequestHeaders } from "../request-headers.ts"

test("only the first colon splits a header line", () => {
  assert.deepEqual(parseRequestHeaders("Referer: https://acme-shop.dev:8443/a?b=c:d\nX-Time: 12:30:00"), {
    Referer: "https://acme-shop.dev:8443/a?b=c:d",
    "X-Time": "12:30:00",
  })
})

test("spaces and line ends are trimmed, half lines are left out", () => {
  assert.deepEqual(parseRequestHeaders("  Accept :  text/html \r\n\nNoColon\nEmpty:\n: value\nA:b"), { Accept: "text/html", A: "b" })
  assert.deepEqual(parseRequestHeaders(undefined), {})
  assert.deepEqual(parseRequestHeaders(""), {})
})

test("stored headers come back as the same text, and the text as the same headers", () => {
  const text = "Referer: https://acme-shop.dev\nAuthorization: Bearer a:b:c"
  const headers = parseRequestHeaders(text)
  assert.equal(formatRequestHeaders(headers), text)
  assert.deepEqual(parseRequestHeaders(formatRequestHeaders(headers)), headers)
  assert.equal(formatRequestHeaders(undefined), "")
})
