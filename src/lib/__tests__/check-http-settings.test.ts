// Run with: node --test src/lib/__tests__/check-http-settings.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { canFollowRedirects, httpCheckSettings, isHttpCheckType } from "../check-http-settings.ts"

test("the types that send an HTTP request, LLM checks among them", () => {
  for (const type of ["website", "rest_endpoint", "llm", "redirect"] as const) assert.equal(isHttpCheckType(type), true, type)
  for (const type of ["tcp", "udp", "ping", "websocket", "dns", "heartbeat", "domain"] as const) {
    assert.equal(isHttpCheckType(type), false, type)
  }
})

test("saving an LLM check keeps every request setting", () => {
  const settings = {
    httpMethod: "POST" as const,
    expectedStatusCodes: [200],
    requestHeaders: { Authorization: "Bearer key" },
    requestBody: '{"model":"x"}',
    responseValidation: { jsonPath: "$.choices[0].message.content", jsonPathOperator: "contains" as const, expectedValue: "pong" },
    cacheControlNoCache: true,
    ignoreSslErrors: false,
  }
  assert.deepEqual(httpCheckSettings({ type: "llm", ...settings }), settings)
})

test("an LLM check with nothing filled in gets the LLM defaults", () => {
  const settings = httpCheckSettings({ type: "llm" })
  assert.equal(settings.httpMethod, "POST")
  assert.deepEqual(settings.expectedStatusCodes, [200])
})

test("the number of redirects to follow is saved, 0 too, and left out when not given", () => {
  for (const maxRedirects of [0, 5]) {
    for (const type of ["website", "rest_endpoint", "llm"] as const) {
      assert.equal(canFollowRedirects(type), true, type)
      assert.equal(httpCheckSettings({ type, maxRedirects }).maxRedirects, maxRedirects, type)
    }
  }
  assert.equal("maxRedirects" in httpCheckSettings({ type: "website" }), false)
  assert.deepEqual(httpCheckSettings({ type: "ping", maxRedirects: 5 }), {})
})

test("a redirect check never follows: 0 is sent whatever the form holds", () => {
  assert.equal(canFollowRedirects("redirect"), false)
  for (const maxRedirects of [undefined, null, 0, 5]) {
    assert.equal(httpCheckSettings({ type: "redirect", maxRedirects }).maxRedirects, 0, String(maxRedirects))
  }
  assert.equal(canFollowRedirects("ping"), false)
})

test("a type without an HTTP request saves none of these fields", () => {
  assert.deepEqual(httpCheckSettings({ type: "tcp", httpMethod: "GET", requestBody: "x" }), {})
})
