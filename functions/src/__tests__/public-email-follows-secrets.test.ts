import test from "node:test";
import assert from "node:assert/strict";

import { publicFollow } from "../public-email-follows";

// publicFollow shipped without a secrets array on 2026-10-23. Every
// confirmation send failed with "DAY3_API_KEY is not configured", the form
// answered 502 and 0 of 58 follow requests could be confirmed. A Gen2 function
// only sees the secrets it declares, so pin the ones the email seam reads.
test("publicFollow binds the secrets the confirmation email needs", () => {
  const endpoint = (publicFollow as unknown as {
    __endpoint: { secretEnvironmentVariables?: Array<{ key: string }> };
  }).__endpoint;
  const bound = new Set((endpoint.secretEnvironmentVariables ?? []).map((s) => s.key));
  for (const key of ["DAY3_API_KEY", "DAY3_FROM", "RESEND_API_KEY", "RESEND_FROM"]) {
    assert.ok(bound.has(key), `${key} is not bound to publicFollow`);
  }
});
