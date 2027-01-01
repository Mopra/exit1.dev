// The example client report behind previewSlaReportEmail({ sample: true }), so
// anybody can see the mail before they have a plan or a report. All of it is
// invented, and fixed: no clock, no database.

import type { ClientEmailPeriod } from "./sla-client-email-html";
import { computePeriod, type SlaCheckInput, type SlaDailyRow, type SlaSegment } from "./sla-math";
import { finalizeAt, localDayBounds } from "./sla-time";

export const SAMPLE_COMPANY = "Acme Studio";
export const SAMPLE_REPORT_NAME = "Example Bakery";
export const SAMPLE_NOTE = "Hi! This month we moved the webshop to a faster server and updated all plugins.\nNext month we add the new spring menu.";

const PERIOD = "2026-12";
const at = (iso: string) => Date.parse(iso);

const CHECKS: SlaCheckInput[] = [
  { checkId: "site", name: "www.example.com", url: "https://www.example.com" },
  { checkId: "shop", name: "shop.example.com", url: "https://shop.example.com" },
  { checkId: "booking", name: "booking.example.com", url: "https://booking.example.com" },
];

const SEGMENTS: Record<string, SlaSegment[]> = {
  shop: [
    { state: "down", startMs: at("2026-12-09T03:12:00Z"), endMs: at("2026-12-09T03:21:00Z") },
    { state: "maintenance", startMs: at("2026-12-15T02:00:00Z"), endMs: at("2026-12-15T02:45:00Z") },
  ],
  booking: [{ state: "down", startMs: at("2026-12-21T14:05:00Z"), endMs: at("2026-12-21T14:09:00Z") }],
};

/** Runs through the same math as a real month, so the figures always add up. */
export function sampleClientPeriod(): ClientEmailPeriod {
  const rows: SlaDailyRow[] = CHECKS.flatMap((c) => localDayBounds(PERIOD, "UTC").map((d) => ({
    checkId: c.checkId,
    day: d.day,
    coveredToMs: d.endMs,
    segments: (SEGMENTS[c.checkId] ?? []).filter((s) => s.startMs >= d.startMs && s.startMs < d.endMs),
  })));
  const dataThroughMs = finalizeAt(PERIOD, "UTC");
  return {
    ...computePeriod({ period: PERIOD, timezone: "UTC", targetPercent: 99.9, countBlockedAsDown: false, checks: CHECKS, rows, dataThroughMs }),
    computedAt: dataThroughMs,
    extras: {
      avgResponseMs: 312,
      checks: {
        site: { avgResponseMs: 184, sslExpiresAt: at("2027-03-04T12:00:00Z"), domainExpiresAt: at("2027-09-18T12:00:00Z") },
        shop: { avgResponseMs: 467, sslExpiresAt: at("2027-01-19T12:00:00Z"), domainExpiresAt: at("2027-09-18T12:00:00Z") },
        booking: { avgResponseMs: 285, sslExpiresAt: at("2027-02-22T12:00:00Z"), domainExpiresAt: at("2027-09-18T12:00:00Z") },
      },
    },
  };
}
