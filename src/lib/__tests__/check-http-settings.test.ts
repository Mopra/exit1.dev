// Run with: node --test src/lib/__tests__/check-http-settings.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { httpCheckSettings, isHttpCheckType } from "../check-http-settings.ts"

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

test("a type without an HTTP request saves none of these fields", () => {
  assert.deepEqual(httpCheckSettings({ type: "tcp", httpMethod: "GET", requestBody: "x" }), {})
})
