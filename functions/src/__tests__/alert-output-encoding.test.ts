import test from "node:test";
import assert from "node:assert/strict";

import { escapeHtml, getWebhookTrackerKey, maskEmail, maskPhone } from "../alert-helpers";
import { sanitizeProbeHeaders } from "../check-utils";
import type { WebhookSettings } from "../types";

test("escapeHtml neutralises markup and attribute breakouts", () => {
  assert.equal(
    escapeHtml(`"><script src=//evil.tld/x></script>&'`),
    "&quot;&gt;&lt;script src=//evil.tld/x&gt;&lt;/script&gt;&amp;&#39;",
  );
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(42), "42");
});

test("a webhook tracker key never contains the webhook URL", () => {
  const secretUrl = "https://hooks.slack.com/services/T000/B000/SECRETTOKEN";
  const withId = getWebhookTrackerKey({ id: "wh1", userId: "u1", url: secretUrl } as WebhookSettings);
  assert.equal(withId, "webhook:u1:wh1");
  const withoutId = getWebhookTrackerKey({ userId: "u1", url: secretUrl } as WebhookSettings);
  assert.ok(!withoutId.includes("SECRETTOKEN"));
  assert.ok(!withoutId.includes("hooks.slack.com"));
  assert.match(withoutId, /^webhook:u1:url-[0-9a-f]{16}$/);
  // Stable, so backoff state still follows the same target.
  assert.equal(withoutId, getWebhookTrackerKey({ userId: "u1", url: secretUrl } as WebhookSettings));
});

test("log masks keep only a hint of the recipient", () => {
  assert.equal(maskEmail("jane.doe@example.com"), "j***@example.com");
  assert.equal(maskEmail("not-an-email"), "***");
  assert.equal(maskPhone("+45 12 34 56 78"), "***5678");
  assert.equal(maskPhone(""), "***");
});

test("probe headers: framing headers and non-string values are dropped", () => {
  assert.deepEqual(
    sanitizeProbeHeaders({
      Authorization: "Bearer x",
      "Content-Length": "0",
      "transfer-encoding": "chunked",
      Connection: "keep-alive",
      Host: "origin.example.com",
      "X-Number": 5,
      "X-Null": null,
    }),
    { Authorization: "Bearer x", Host: "origin.example.com" },
  );
  assert.deepEqual(sanitizeProbeHeaders(null), {});
  assert.deepEqual(sanitizeProbeHeaders("nope"), {});
  assert.deepEqual(sanitizeProbeHeaders(["a"]), {});
});
