import test from "node:test";
import assert from "node:assert/strict";

import {
  DAY3_FOOTER_TEXT,
  DAY3_FOOTER_URL,
  withDay3FooterHtml,
  withDay3FooterText,
} from "../day3-footer";
import { buildSlaEmail, type SlaEmailPeriod } from "../sla-email-html";

test("link carries the exit1 ref so Day3 can count clicks", () => {
  assert.equal(DAY3_FOOTER_URL, "https://day3.app/?ref=exit1-email");
});

test("HTML fragment: footer is appended after the content", () => {
  const out = withDay3FooterHtml("<div><h2>ALERT: site is DOWN</h2><p>Manage email alerts</p></div>");
  assert.ok(out.startsWith("<div><h2>ALERT: site is DOWN</h2>"));
  assert.ok(out.indexOf(DAY3_FOOTER_URL) > out.indexOf("Manage email alerts"));
  assert.match(out, />Sent with <a href="https:\/\/day3\.app\/\?ref=exit1-email"[^>]*>Day3<\/a><\/p>$/);
});

test("HTML document: footer lands inside <body>, after the last content", () => {
  const out = withDay3FooterHtml("<!doctype html><html><body><table><tr><td>Unsubscribe</td></tr></table></BODY></html>");
  const link = out.indexOf(DAY3_FOOTER_URL);
  assert.ok(link > out.indexOf("Unsubscribe"));
  assert.ok(link < out.indexOf("</BODY>"));
  assert.ok(out.endsWith("</BODY></html>"));
});

test("footer is small, grey and never a dash", () => {
  const out = withDay3FooterHtml("<p>x</p>");
  assert.match(out, /font-size:11px/);
  assert.match(out, /color:#94a3b8/);
  assert.ok(!/[–—]/.test(out + DAY3_FOOTER_TEXT));
  assert.ok(!(out + DAY3_FOOTER_TEXT).includes("--"));
});

test("plain text: footer goes last, after one blank line", () => {
  assert.equal(withDay3FooterText("Morten\nexit1.dev\n\n"), `Morten\nexit1.dev\n\n${DAY3_FOOTER_TEXT}\n`);
});

test("both helpers are idempotent", () => {
  const html = withDay3FooterHtml("<p>x</p>");
  assert.equal(withDay3FooterHtml(html), html);
  const text = withDay3FooterText("x");
  assert.equal(withDay3FooterText(text), text);
});

test("SLA report: Day3 line sits under the unsubscribe link, in both parts", () => {
  const period: SlaEmailPeriod = {
    period: "2026-11",
    timezone: "UTC",
    status: "final",
    targetPercent: 99.9,
    dataThrough: Date.parse("2026-12-01T00:00:00Z"),
    overall: {
      upMs: 1000, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0,
      availability: 1, coverage: 1, budgetMs: 1, budgetUsed: 0, projectedBudgetMs: 1,
      status: "met", insufficientData: false,
    },
    checks: [],
    incidents: [],
    incidentsTotal: 0,
    exclusions: [],
  };
  const email = buildSlaEmail(
    { id: "r1", name: "Acme", timezone: "UTC" },
    period,
    { appUrl: "https://app.exit1.dev/sla/r1", unsubscribeUrl: "https://u.example/?t=x", senderLabel: "Acme" },
  );
  const html = withDay3FooterHtml(email.html);
  assert.ok(html.indexOf(DAY3_FOOTER_URL) > html.indexOf("Unsubscribe from this report"));
  assert.ok(html.indexOf(DAY3_FOOTER_URL) < html.indexOf("</body>"));
  const text = withDay3FooterText(email.text);
  assert.ok(text.trimEnd().endsWith(DAY3_FOOTER_TEXT));
});
