import test from "node:test";
import assert from "node:assert/strict";

import {
  renderBadge, renderStatusBadge, renderUptimeBadge, renderResponseBadge,
  formatUptimePercent, escapeXml, badgeLabel,
} from "../badge-svg";

const PAYLOAD = `"><script src=//evil.example/x></script>`;

test("badge SVG escapes the label everywhere, attributes included", () => {
  for (const branding of [true, false]) {
    const svg = renderStatusBadge({ name: PAYLOAD, status: "online" }, branding);
    assert.equal(svg.includes("<script"), false);
    assert.equal(svg.includes(`aria-label="">`), false);
    assert.match(svg, /aria-label="&quot;&gt;&lt;script/);
  }
  const svg = renderBadge("a", `x" onload="alert(1)`, { top: "#000", bottom: "#000" });
  assert.equal(svg.includes(`onload="alert`), false);
});

test("escapeXml covers quotes, ampersands and control characters", () => {
  assert.equal(escapeXml(`a&b<c>d"e'f`), "a&amp;b&lt;c&gt;d&quot;e&#39;f");
  assert.equal(escapeXml("a\u0000b\u0008c"), "abc");
});

test("badgeLabel never prints a heartbeat token", () => {
  const token = "heartbeat://" + "ab".repeat(32);
  assert.equal(badgeLabel({ name: token, url: token, type: "heartbeat" }), "Heartbeat");
  assert.equal(badgeLabel({ url: token, type: "heartbeat" }), "Heartbeat");
  assert.equal(badgeLabel({ name: "  " + token, url: token }), "Heartbeat");
  assert.equal(badgeLabel({ name: "Nightly job", url: token, type: "heartbeat" }), "Nightly job");
  assert.equal(badgeLabel({ url: "https://example.com" }), "https://example.com");
  assert.equal(badgeLabel({}), "unknown");
  assert.equal(badgeLabel({ name: "x".repeat(200) }).length, 60);
});

test("uptime is rounded down to two decimals, 100% only for a true 100", () => {
  assert.equal(formatUptimePercent(100), "100%");
  assert.equal(formatUptimePercent(99.9966), "99.99%");
  assert.equal(formatUptimePercent(99.99), "99.99%");
  assert.equal(formatUptimePercent(99.95), "99.95%");
  assert.equal(formatUptimePercent(98.91), "98.91%");
  assert.equal(formatUptimePercent(0), "0.00%");
  assert.equal(formatUptimePercent(null), null);
  assert.equal(formatUptimePercent(undefined), null);
  // Every two-decimal value survives, and a value just below it drops one step.
  for (let c = 1; c < 10_000; c++) {
    assert.equal(formatUptimePercent(c / 100), `${(c / 100).toFixed(2)}%`);
    assert.equal(formatUptimePercent(c / 100 - 1e-7), `${((c - 1) / 100).toFixed(2)}%`);
  }
  // Averages and ratios arrive with floating point error.
  assert.equal(formatUptimePercent(99.98999999999999), "99.99%");
  // 1 ms down in 30 days, and closer still, is not 100%.
  assert.equal(formatUptimePercent(100 - 4e-8), "99.99%");
  assert.equal(formatUptimePercent(100 - 1e-12), "99.99%");
});

test("uptime badge says it covers 30 days, in the image and the accessible name", () => {
  for (const branding of [true, false]) {
    const svg = renderUptimeBadge({ name: "API", status: "online", uptimePercentage: 99.9966 }, branding);
    assert.match(svg, />API \u00b7 30d<\/text>/);
    assert.match(svg, />99\.99%<\/text>/);
    assert.match(svg, /aria-label="API: 99\.99% uptime over 30 days"/);

    for (const uptimePercentage of [null, undefined]) {
      const unknown = renderUptimeBadge({ name: "API", status: "online", uptimePercentage }, branding);
      assert.match(unknown, />N\/A<\/text>/);
      assert.match(unknown, /aria-label="API: 30-day uptime unknown"/);
      assert.equal(unknown.includes("0%"), false);
    }
  }
});

test("status and response badges carry no period", () => {
  const status = renderStatusBadge({ name: "API", status: "online" });
  const response = renderResponseBadge({ name: "API", status: "online", responseTime: 120 });
  assert.match(status, /aria-label="API: online"/);
  assert.match(response, /aria-label="API: 120ms"/);
  assert.equal((status + response).includes("30d"), false);
});
