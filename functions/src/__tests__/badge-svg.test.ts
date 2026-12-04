import test from "node:test";
import assert from "node:assert/strict";

import { renderBadge, renderStatusBadge, escapeXml, badgeLabel } from "../badge-svg";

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
