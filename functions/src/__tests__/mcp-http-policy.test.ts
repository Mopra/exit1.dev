import test from "node:test";
import assert from "node:assert/strict";

import { MCP_ALLOWED_METHODS, isMcpTransportMethod } from "../mcp-http-policy";

// The hosted MCP server bills by wall-clock. A GET that reaches the SDK
// transport opens a standalone SSE stream and holds a Cloud Run instance for
// the full function timeout (the 2026-08-30 cost spike). These tests pin the
// decision that only POST is ever handed to the transport.

test("POST reaches the transport, case-insensitively", () => {
  assert.equal(isMcpTransportMethod("POST"), true);
  assert.equal(isMcpTransportMethod("post"), true);
});

test("GET is refused so no standalone SSE stream can be opened", () => {
  assert.equal(isMcpTransportMethod("GET"), false);
  assert.equal(isMcpTransportMethod("get"), false);
});

test("DELETE and every other method are refused; the stateless server has no sessions to end", () => {
  for (const method of ["DELETE", "PUT", "PATCH", "HEAD", "OPTIONS", ""]) {
    assert.equal(isMcpTransportMethod(method), false, method || "(empty)");
  }
});

test("Allow header advertises exactly what the handler accepts", () => {
  assert.equal(MCP_ALLOWED_METHODS, "POST, OPTIONS");
});

import { InvalidTokenGuard } from "../mcp-http-policy";

test("an address is blocked after the failure limit and released when the window ends", () => {
  const guard = new InvalidTokenGuard(3, 60_000);
  const t0 = 1_000_000;
  assert.equal(guard.isBlocked("1.2.3.4", t0), false);
  guard.recordFailure("1.2.3.4", t0);
  guard.recordFailure("1.2.3.4", t0 + 1);
  assert.equal(guard.isBlocked("1.2.3.4", t0 + 2), false);
  guard.recordFailure("1.2.3.4", t0 + 3);
  assert.equal(guard.isBlocked("1.2.3.4", t0 + 4), true);
  assert.equal(guard.isBlocked("5.6.7.8", t0 + 4), false);
  assert.equal(guard.isBlocked("1.2.3.4", t0 + 60_001), false);
});
