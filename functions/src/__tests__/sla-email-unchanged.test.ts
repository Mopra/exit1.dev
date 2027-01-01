// The SLA mail (kind 'sla') goes to paying customers' clients every month. It
// must not change by accident when the client report or the shared helpers do.
// The hashes were taken from the builder as it was before client reports
// existed (commit 0cb245c). Update them only for a wanted change to the mail.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { buildSlaEmail, type SlaEmailOptions, type SlaEmailPeriod, type SlaEmailReport } from "../sla-email-html";
import type { SlaCheckResult, SlaIncident } from "../sla-math";

const M = 60_000;
const H = 60 * M;
const start = Date.parse("2026-11-01T00:00:00Z");

const check = (i: number, over: Partial<SlaCheckResult> = {}): SlaCheckResult => ({
  checkId: `c${i}`, name: `Check <${i}>`, url: `https://c${i}.example`,
  upMs: 720 * H, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0,
  availability: 1, coverage: 1, incidents: 0, longestIncidentMs: 0, status: "met", insufficientData: false,
  ...over,
});

// UTC on purpose: other zone names depend on the ICU version.
const period = (over: Partial<SlaEmailPeriod> = {}): SlaEmailPeriod => ({
  period: "2026-11", timezone: "UTC", status: "final", targetPercent: 99.9,
  dataThrough: Date.parse("2026-12-01T00:00:00Z"),
  overall: {
    upMs: 720 * H, downMs: 10 * M, maintenanceMs: 30 * M, blockedMs: 5 * M, noDataMs: 2 * H,
    availability: 0.99953, coverage: 0.98, budgetMs: 43 * M, budgetUsed: 0.23, projectedBudgetMs: 44 * M,
    status: "met", insufficientData: false,
  },
  checks: [check(1), check(2, { deleted: true, downMs: 10 * M, incidents: 1, availability: 0.9995 })],
  incidents: [{ checkId: "c2", startMs: start + 5 * H, endMs: start + 5 * H + 10 * M, durationMs: 10 * M }],
  incidentsTotal: 1,
  exclusions: [{ checkId: "c1", state: "maintenance", startMs: start, endMs: start + 30 * M }],
  ...over,
});

const report: SlaEmailReport = { id: "r1", name: "Acme & Co", timezone: "UTC" };
const opts: SlaEmailOptions = { appUrl: "https://app.exit1.dev/sla/r1?period=2026-11", unsubscribeUrl: "https://u.example/?r=1&t=x", senderLabel: "Acme" };

const many: SlaIncident[] = Array.from({ length: 120 }, (_, i) => ({ checkId: `c${i}`, startMs: start + i * H, endMs: i === 119 ? null : start + i * H + M, durationMs: M + i }));

const CASES: Array<[string, SlaEmailReport, SlaEmailPeriod, SlaEmailOptions, string]> = [
  ["final month", report, period(), opts, "1e71298ad40ff04bf93e4fcbed430930d70b1e3880c8c9027451223e28ef89b7"],
  [
    "branded test of an open month",
    { ...report, branding: { companyName: "Acme \"Studio\"", logoUrl: "https://a.example/l.png", brandColor: "#ff0000" } },
    period({ status: "open", overall: { ...period().overall, status: "at_risk" } }), { ...opts, test: true }, "c11dee40210fea9b642f88ab75cb4c015d510c5fcdc7fdef16c87bb7eb0dd20a",
  ],
  [
    "no outages and nothing excluded",
    report,
    period({ incidents: [], incidentsTotal: 0, exclusions: [], overall: { ...period().overall, downMs: 0, availability: null, status: "no_data", insufficientData: true, budgetMs: 0 } }),
    opts, "5da9120a4b13e738c5ee77b479554bf4b5d9cc08e522c3a69994d600e68bb546",
  ],
  [
    "truncated to the size budget",
    report,
    period({ checks: Array.from({ length: 120 }, (_, i) => check(i, { name: `${"n".repeat(900)}${i}`, incidents: 1 })), incidents: many, incidentsTotal: 700 }),
    opts, "d6643a323122891da6e152109b2bc06d3a6a5901c92b6b51d595adb2fbe7ad70",
  ],
];

for (const [name, r, p, o, hash] of CASES) {
  test(`the SLA mail is byte for byte the same: ${name}`, () => {
    const { subject, html, text, shown } = buildSlaEmail(r, p, o);
    assert.equal(createHash("sha256").update(JSON.stringify([subject, html, text, shown])).digest("hex"), hash);
  });
}
