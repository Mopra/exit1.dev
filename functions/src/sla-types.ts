// Firestore shapes for SLA reporting. See docs/plans/sla-reporting.md, 3.1.

import type { SlaPeriodComputation, SlaStatus } from "./sla-math";

export const SLA_REPORTS_COLLECTION = "sla_reports";
export const SLA_PERIODS_SUBCOLLECTION = "periods";
export const SLA_ROLLUP_SETTINGS_DOC = "system_settings/sla_rollup";

export interface SlaBranding {
  companyName?: string | null;
  logoUrl?: string | null;
  brandColor?: string | null;
}

/**
 * 'sla' says whether a contract target was met. 'client' is a plain monthly
 * mail for an agency's client, without a target.
 */
export type SlaReportKind = "sla" | "client";

export interface SlaReportDoc {
  /** Absent on reports from before client reports: 'sla'. Read it with reportKind(). */
  kind?: SlaReportKind;
  /** Reply-To of the monthly and test mail. */
  replyTo?: string | null;
  /** The sender's note per month ('YYYY-MM'), shown in the client mail. Written by setSlaReportNote only. */
  notes?: Record<string, string>;
  /** Account owner uid; team members act on it. */
  userId: string;
  name: string;
  targetPercent: number;
  checkIds: string[];
  folderPaths: string[];
  timezone: string;
  countBlockedAsDown: boolean;
  schedule: {
    enabled: boolean;
    recipients: string[];
  };
  branding?: SlaBranding | null;
  /** Normalized recipients who clicked unsubscribe. */
  unsubscribed: string[];
  /** UTC ms: current local month end + 2 h; null when the schedule is off. */
  nextSendAfter: number | null;
  lastSentPeriod?: string | null;
  lastSentAt?: number | null;
  lastSendError?: string | null;
  /** Latest month the rollup wrote as final; the cron stops recomputing it. */
  lastFinalPeriod?: string | null;
  createdAt: number;
  updatedAt: number;
  /** Signed-in uid that created it (owner or team editor). */
  createdBy: string;
  updatedBy?: string;
}

export const reportKind = (report: Pick<SlaReportDoc, "kind">): SlaReportKind => (report.kind === "client" ? "client" : "sla");

/** What a client report's month holds on top of the SLA numbers. Null: unknown. Times are UTC ms. */
export interface SlaClientExtras {
  avgResponseMs: number | null;
  checks: Record<string, {
    avgResponseMs: number | null;
    sslExpiresAt: number | null;
    domainExpiresAt: number | null;
  }>;
}

export interface SlaSentRecord {
  sentAt: number;
  timezone: string;
  availability: number | null;
  status: SlaStatus;
  recipients: number;
}

export interface SlaPeriodDoc extends SlaPeriodComputation {
  /** Denormalized so rules need no parent get(). */
  userId: string;
  reportId: string;
  computedAt: number;
  sentRecord?: SlaSentRecord | null;
  /** Only on months computed for a client report. */
  extras?: SlaClientExtras;
  /** Set when a time zone change recomputed a final month (audit). */
  previousTimezone?: string | null;
}

export interface SlaRollupSettings {
  /** Cut of the latest successful rollup: data is complete up to here. */
  dataThrough: number;
  /**
   * Cut of the latest hourly run (hourly-rollup.ts), for the Reports page only.
   * SLA reports, their mail and the API must use `dataThrough`: a month becomes
   * final by it. Absent until the first hourly run.
   */
  countedThrough?: number;
  ranAt: number;
  /** Latest UTC day ('YYYY-MM-DD') written as a complete day. */
  completeThrough?: string | null;
}
