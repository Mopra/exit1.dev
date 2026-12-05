import test from "node:test";
import assert from "node:assert/strict";

import { checkFromDoc } from "../check-doc";
import { filterWebhooksForEvent, webhookAppliesToCheck } from "../alert-helpers";
import type { WebhookSettings } from "../types";

// Regression: the 6-hourly SSL refresh and the domain expiry job built the
// check from doc.data() alone. The id lives on the snapshot, not in the data,
// so verifyAlertable logged "read failed for undefined" and failed open, and
// per-check filters never matched.

const snap = (id: string, data: Record<string, unknown>) => ({ id, data: () => data });

test("the check carries the document id", () => {
  const check = checkFromDoc(snap("check-1", { name: "Site", url: "https://example.com", userId: "u1" }));
  assert.equal(check.id, "check-1");
  assert.equal(check.name, "Site");
  assert.equal(check.userId, "u1");
});

test("the document id wins over an id field stored in the data", () => {
  const check = checkFromDoc(snap("real-id", { id: "stale-id", url: "https://example.com" }));
  assert.equal(check.id, "real-id");
});

test("a webhook limited to chosen checks matches a check built from its document", () => {
  const webhook = {
    events: ["ssl_warning"],
    checkFilter: { mode: "include", checkIds: ["check-1"] },
  } as unknown as WebhookSettings;
  const data = { name: "Site", url: "https://example.com", userId: "u1" };

  const check = checkFromDoc(snap("check-1", data));
  assert.equal(webhookAppliesToCheck(webhook, check.id, check.folder), true);
  assert.equal(filterWebhooksForEvent([webhook], "ssl_warning", check.id, check.folder).length, 1);

  // What the jobs did before: no id, so the same webhook was filtered out.
  const bare = data as unknown as { id: string; folder?: string | null };
  assert.equal(webhookAppliesToCheck(webhook, bare.id, bare.folder), false);
});
