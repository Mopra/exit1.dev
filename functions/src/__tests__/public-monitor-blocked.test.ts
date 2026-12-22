import test from "node:test";
import assert from "node:assert/strict";

import { describeWafBlock } from "../waf-block";
import { buildPublicDay, isProbeRefusal, isWafBlockError, publicCurrentStatus } from "../public-monitor-blocked";

const UA = "Exit1-Website-Monitor/1.0";
const DAY = Date.UTC(2026, 9, 11);
/** Measured hours of a day. */
const time = (up: number, down: number) => ({
  upMs: up * 3_600_000,
  downMs: down * 3_600_000,
  uptimePercentage: up + down > 0 ? (100 * up) / (up + down) : null,
});

test("prefixes match what describeWafBlock actually writes", () => {
  assert.equal(isWafBlockError(describeWafBlock({ vendor: "Cloudflare", kind: "challenge" }, 403, UA)), true);
  assert.equal(isWafBlockError(describeWafBlock({ vendor: "Cloudflare", kind: "block" }, 403, UA)), true);
  assert.equal(isWafBlockError("HTTP 503"), false);
  assert.equal(isWafBlockError(undefined), false);
});

test("a day of only blocked probes is unknown, not down", () => {
  const d = buildPublicDay(DAY, { totalChecks: 286, offlineChecks: 286, hasIssues: true }, 155, 286, time(0, 0));
  assert.equal(d.status, "unknown");
  assert.equal(d.totalChecks, 0);
  assert.equal(d.uptimePercentage, null);
  assert.equal(d.responseMs, null);
});

test("blocked probes leave the check count but real ones stay", () => {
  const d = buildPublicDay(DAY, { totalChecks: 197, offlineChecks: 187, hasIssues: true }, 155, 187, time(24, 0));
  assert.equal(d.status, "online");
  assert.equal(d.totalChecks, 10);
  assert.equal(d.uptimePercentage, 100);
});

test("blocked rows outside the summary's offline bucket still leave the total", () => {
  // Real 2026-10-10 openai.com summary: 197 total, 10 online, 185 offline, 187 blocked.
  const d = buildPublicDay(DAY, { totalChecks: 197, offlineChecks: 185, hasIssues: true }, 34, 187, time(24, 0));
  assert.equal(d.status, "online");
  assert.equal(d.totalChecks, 10);
  assert.equal(d.uptimePercentage, 100);
});

test("real downtime on a partly blocked day still shows red", () => {
  const d = buildPublicDay(DAY, { totalChecks: 30, offlineChecks: 10, hasIssues: true }, 200, 6, time(18, 6));
  assert.equal(d.status, "offline");
  assert.equal(d.totalChecks, 24);
  assert.equal(d.uptimePercentage, 75);
});

test("days without blocks are unchanged", () => {
  const d = buildPublicDay(DAY, { totalChecks: 26, offlineChecks: 1, hasIssues: true }, 120, 0, time(18, 6));
  assert.equal(d.status, "offline");
  assert.equal(d.uptimePercentage, 75);
  assert.equal(d.responseMs, 120);
});

test("current status is unknown only when offline because of a block", () => {
  const blocked = describeWafBlock({ vendor: "Cloudflare", kind: "challenge" }, 403, UA);
  assert.equal(publicCurrentStatus("offline", blocked), "unknown");
  assert.equal(publicCurrentStatus("offline", "CONNECT timeout after 30000ms"), "offline");
  assert.equal(publicCurrentStatus("online", blocked), "online");
});

test("a 4xx answer is a refused probe, not downtime", () => {
  assert.equal(publicCurrentStatus("offline", "HTTP 429", 429), "unknown");
  assert.equal(publicCurrentStatus("offline", "HTTP 404", 404), "unknown");
  assert.equal(publicCurrentStatus("offline", "HTTP 503", 503), "offline");
  assert.equal(publicCurrentStatus("offline", "CONNECT timeout after 30000ms", undefined), "offline");
  assert.equal(isProbeRefusal(undefined, 403), true);
  assert.equal(isProbeRefusal(undefined, 500), false);
  assert.equal(isProbeRefusal(undefined, null), false);
});

test("the colour follows measured downtime, not the counts", () => {
  // acme-staging-v02 on 2026-11-04: hasIssues only from the outage of the day before.
  const seeded = buildPublicDay(DAY, { totalChecks: 18, offlineChecks: 0, hasIssues: true }, 90, 0, time(12, 0));
  // Part of that day was never measured, so it is no data rather than fine.
  assert.equal(seeded.status, "unknown");
  assert.equal(seeded.uptimePercentage, null);
  // More refused rows than the summary's offline bucket used to hide the real outage.
  const hidden = buildPublicDay(DAY, { totalChecks: 60, offlineChecks: 5, hasIssues: true }, 90, 8, time(18, 6));
  assert.equal(hidden.status, "offline");
  assert.equal(hidden.uptimePercentage, 75);
});

test("checks but no measured time is unknown", () => {
  const d = buildPublicDay(DAY, { totalChecks: 10, offlineChecks: 4, hasIssues: true }, 90, 3, time(0, 0));
  assert.equal(d.status, "unknown");
  assert.equal(d.uptimePercentage, null);
});

test("without a measurement for the day the counts still decide", () => {
  const status = (offlineChecks: number, hasIssues: boolean, blocked: number) =>
    buildPublicDay(DAY, { totalChecks: 20, offlineChecks, hasIssues }, 90, blocked, undefined).status;
  assert.equal(status(0, false, 0), "online");
  assert.equal(status(2, true, 0), "offline");
  assert.equal(status(2, true, 2), "online");
  assert.equal(status(3, true, 2), "offline");
  assert.equal(buildPublicDay(DAY, { totalChecks: 20, offlineChecks: 2, hasIssues: true }, 90, 0, undefined).uptimePercentage, null);
});
