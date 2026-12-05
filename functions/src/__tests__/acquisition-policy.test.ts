import test from "node:test";
import assert from "node:assert/strict";

import { sanitizeAcquisition } from "../acquisition-policy";

const NOW = Date.UTC(2026, 11, 5);

test("a well formed payload is kept as is", () => {
  const touch = {
    channel: "organic_search",
    source: "google.com",
    medium: null,
    campaign: null,
    landingPath: "/tools/ssl-checker",
    referrerHost: "google.com",
    capturedAt: NOW - 1000,
  };
  const out = sanitizeAcquisition(
    { first: touch, last: touch, placement: "tool_result", placementCampaign: "tool_ssl" },
    NOW,
  );
  assert.deepEqual(out, { first: touch, last: touch, placement: "tool_result", placementCampaign: "tool_ssl" });
});

test("unknown keys are dropped and garbage becomes null", () => {
  const out = sanitizeAcquisition(
    { first: { channel: "direct", admin: true, source: 42 }, last: "nope", tier: "pro", placement: ["x"] },
    NOW,
  );
  assert.deepEqual(Object.keys(out).sort(), ["first", "last", "placement", "placementCampaign"]);
  assert.deepEqual(Object.keys(out.first!).sort(), [
    "campaign", "capturedAt", "channel", "landingPath", "medium", "referrerHost", "source",
  ]);
  assert.equal(out.first!.source, null);
  assert.equal(out.last, null);
  assert.equal(out.placement, null);
});

test("strings are capped and control characters removed", () => {
  const out = sanitizeAcquisition(
    { first: { channel: "referral", source: "a".repeat(500), landingPath: "/x\n\u0000" + "b".repeat(500) } },
    NOW,
  );
  assert.equal(out.first!.source!.length, 100);
  assert.equal(out.first!.landingPath!.length, 200);
  assert.ok(out.first!.landingPath!.startsWith("/xb"));
});

test("an unknown channel and an impossible timestamp are not trusted", () => {
  const out = sanitizeAcquisition(
    { first: { channel: "vip", capturedAt: NOW + 10 * 86_400_000 }, last: { channel: "email", capturedAt: 5 } },
    NOW,
  );
  assert.equal(out.first!.channel, "unknown");
  assert.equal(out.first!.capturedAt, null);
  assert.equal(out.last!.channel, "email");
  assert.equal(out.last!.capturedAt, null);
});

test("a missing or non object payload yields an empty record", () => {
  for (const input of [undefined, null, "x", 7, []]) {
    assert.deepEqual(sanitizeAcquisition(input, NOW), {
      first: null, last: null, placement: null, placementCampaign: null,
    });
  }
});
