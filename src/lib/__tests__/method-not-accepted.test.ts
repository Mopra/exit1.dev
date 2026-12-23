// Run with: node --test src/lib/__tests__/method-not-accepted.test.ts
import test from "node:test"
import assert from "node:assert/strict"

import { methodNotAccepted } from "../method-not-accepted.ts"

type Input = Parameters<typeof methodNotAccepted>[0]
const down = (over: Partial<Input> = {}): Input =>
  ({ type: "website", status: "offline", lastStatusCode: 405, httpMethod: "POST", requestBody: "", ...over })

test("a website that refuses POST is explained and GET is offered", () => {
  const problem = methodNotAccepted(down())
  assert.equal(problem?.title, "This page does not accept POST.")
  assert.equal(problem?.advice, "A normal visit uses GET.")
  assert.equal(problem?.offerGet, true)
})

test("HEAD and 501 count too, and a missing type is a website", () => {
  assert.equal(methodNotAccepted(down({ httpMethod: "HEAD" }))?.title, "This page does not accept HEAD.")
  assert.equal(methodNotAccepted(down({ lastStatusCode: 501 }))?.statusCode, 501)
  assert.equal(methodNotAccepted(down({ type: undefined }))?.offerGet, true)
})

test("a check that sends a body is explained, but GET is not offered", () => {
  const problem = methodNotAccepted(down({ type: "rest_endpoint", requestBody: '{"a":1}' }))
  assert.equal(problem?.title, "This address does not accept POST.")
  assert.equal(problem?.offerGet, false)
  assert.equal(methodNotAccepted(down({ type: "llm", httpMethod: undefined }))?.offerGet, false)
})

test("an API check without a body gets the offer, also with a leftover body on HEAD", () => {
  assert.equal(methodNotAccepted(down({ type: "rest_endpoint" }))?.offerGet, true)
  assert.equal(methodNotAccepted(down({ type: "rest_endpoint", requestBody: "  " }))?.offerGet, true)
  assert.equal(methodNotAccepted(down({ type: "rest_endpoint", httpMethod: "HEAD", requestBody: "{}" }))?.offerGet, true)
})

test("silent when the method is not what is wrong", () => {
  const cases: Partial<Input>[] = [
    { httpMethod: "GET" },
    { httpMethod: undefined },
    { status: "online" },
    { status: "unknown" },
    { lastStatusCode: 500 },
    { lastStatusCode: undefined },
    { expectedStatusCodes: [200, 405] },
    { disabled: true },
    { maintenanceMode: true },
    { type: "websocket" },
    { type: "tcp" },
  ]
  for (const over of cases) assert.equal(methodNotAccepted(down(over)), null, JSON.stringify(over))
})
