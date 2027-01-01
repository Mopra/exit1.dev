// ============================================================================
// SLA REPORT VALIDATION AND SCOPE (pure)
//
// Everything a callable needs to decide before it writes an sla_reports doc,
// kept free of firebase-admin so it can be unit-tested. See
// docs/plans/sla-reporting.md, sections 3.1 and 9.
// ============================================================================

import { normalizeEmail } from "./email-suppression-policy";
import { folderMatches, folderPathError, normalizeFolderParam } from "./public-api-folder";
import type { SlaCheckInput } from "./sla-math";
import { currentPeriod, finalizeAt, isValidTimeZone } from "./sla-time";
import { reportKind, type SlaBranding, type SlaReportDoc, type SlaReportKind } from "./sla-types";

export const SLA_MAX_CHECKS_PER_REPORT = 250;
export const SLA_MAX_RECIPIENTS = 10;
export const SLA_MAX_FOLDERS = 50;
export const SLA_NAME_MIN = 2;
export const SLA_NAME_MAX = 80;
export const SLA_TARGET_MIN = 90;
export const SLA_TARGET_MAX = 99.999;
/** Stored on a client report that never had a target. Not shown to the client. */
export const SLA_CLIENT_DEFAULT_TARGET = 99.9;
/** Check types with no availability to report. */
export const SLA_EXCLUDED_CHECK_TYPES = new Set(["dns", "domain"]);

const VALID_DOC_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/;
const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

export class SlaValidationError extends Error {}

export interface SlaReportInput {
  kind: SlaReportKind;
  replyTo: string | null;
  name: string;
  targetPercent: number;
  checkIds: string[];
  folderPaths: string[];
  timezone: string;
  countBlockedAsDown: boolean;
  schedule: { enabled: boolean; recipients: string[] };
  branding: SlaBranding | null;
}

function fail(message: string): never {
  throw new SlaValidationError(message);
}

export function validateTargetPercent(raw: unknown): number {
  const t = typeof raw === "string" && raw.trim() ? Number(raw) : raw;
  if (typeof t !== "number" || !Number.isFinite(t)) fail("Enter the target as a number, like 99.9.");
  if (t < SLA_TARGET_MIN || t > SLA_TARGET_MAX) fail(`The target must be between ${SLA_TARGET_MIN} and ${SLA_TARGET_MAX} percent.`);
  const scaled = t * 1000;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-6) fail("The target can have at most 3 decimals.");
  return Math.round(scaled) / 1000;
}

export function normalizeRecipients(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail("The list of recipients is not valid.");
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string") fail("Recipients must be email addresses.");
    const email = normalizeEmail(value);
    if (!email) continue;
    if (email.length > 254 || !EMAIL_RE.test(email)) fail(`This is not a valid email address: ${value}`);
    if (!out.includes(email)) out.push(email);
  }
  if (out.length > SLA_MAX_RECIPIENTS) fail(`A report can go to at most ${SLA_MAX_RECIPIENTS} recipients.`);
  return out;
}

/** One address, or null for none. */
export function normalizeReplyTo(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") fail("The reply address must be an email address.");
  const email = normalizeEmail(raw);
  if (!email) return null;
  if (email.length > 254 || !EMAIL_RE.test(email)) fail(`The reply address must be one valid email address, not: ${raw}`);
  return email;
}

export function normalizeKind(raw: unknown): SlaReportKind {
  if (raw !== "sla" && raw !== "client") fail("Choose a client report or an SLA report.");
  return raw;
}

export function normalizeBranding(raw: unknown): SlaBranding | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) fail("The branding is not valid.");
  const b = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

  const companyName = str(b.companyName);
  if (companyName && companyName.length > 80) fail("The company name can be at most 80 characters.");

  const logoUrl = str(b.logoUrl);
  if (logoUrl) {
    if (logoUrl.length > 500) fail("The logo address can be at most 500 characters.");
    let parsed: URL;
    try {
      parsed = new URL(logoUrl);
    } catch {
      fail("The logo address is not a valid web address.");
    }
    if (parsed.protocol !== "https:") fail("The logo address must start with https.");
    if (!/\.(png|jpe?g)$/i.test(parsed.pathname)) fail("The logo must be a PNG or JPEG image. Outlook does not show SVG.");
  }

  const brandColor = str(b.brandColor);
  if (brandColor && !HEX_COLOR_RE.test(brandColor)) fail("The brand color must be a hex color like #2563eb.");

  if (!companyName && !logoUrl && !brandColor) return null;
  return { companyName, logoUrl, brandColor: brandColor ? brandColor.toLowerCase() : null };
}

/**
 * Validate and normalize a create or update payload. Throws SlaValidationError.
 * `stored` is the report being edited: browser tabs from before client reports
 * send no kind and no replyTo, so a missing one keeps its stored value.
 */
export function validateSlaReportInput(
  raw: unknown,
  stored: Pick<SlaReportDoc, "kind" | "replyTo" | "targetPercent"> | null = null,
): SlaReportInput {
  if (!raw || typeof raw !== "object") fail("The report is empty.");
  const d = raw as Record<string, unknown>;

  const name = typeof d.name === "string" ? d.name.trim().replace(/\s+/g, " ") : "";
  if (name.length < SLA_NAME_MIN || name.length > SLA_NAME_MAX) {
    fail(`The name must be ${SLA_NAME_MIN} to ${SLA_NAME_MAX} characters.`);
  }

  const isMissing = (v: unknown) => v === undefined || v === null;
  const kind = isMissing(d.kind) ? reportKind(stored ?? {}) : normalizeKind(d.kind);
  const replyTo = d.replyTo === undefined ? stored?.replyTo ?? null : normalizeReplyTo(d.replyTo);
  // A client report shows no target, but keeps one for a later switch to 'sla'.
  const targetPercent = kind === "client" && isMissing(d.targetPercent)
    ? stored?.targetPercent ?? SLA_CLIENT_DEFAULT_TARGET
    : validateTargetPercent(d.targetPercent);

  const rawIds = d.checkIds ?? [];
  if (!Array.isArray(rawIds)) fail("The list of checks is not valid.");
  const checkIds = [...new Set(rawIds.map((id) => (typeof id === "string" ? id.trim() : "")))];
  if (checkIds.some((id) => !VALID_DOC_ID.test(id))) fail("One of the chosen checks is not valid.");
  if (checkIds.length > SLA_MAX_CHECKS_PER_REPORT) fail(`A report can cover at most ${SLA_MAX_CHECKS_PER_REPORT} checks.`);

  const rawFolders = d.folderPaths ?? [];
  if (!Array.isArray(rawFolders)) fail("The list of folders is not valid.");
  const folderPaths: string[] = [];
  for (const f of rawFolders) {
    const folder = normalizeFolderParam(typeof f === "string" ? f : null);
    if (!folder) fail("One of the chosen folders has no name.");
    const err = folderPathError(folder);
    if (err) fail(`${err}.`);
    if (!folderPaths.includes(folder)) folderPaths.push(folder);
  }
  if (folderPaths.length > SLA_MAX_FOLDERS) fail(`A report can include at most ${SLA_MAX_FOLDERS} folders.`);
  if (checkIds.length === 0 && folderPaths.length === 0) fail("Pick at least one check or folder.");

  const timezone = typeof d.timezone === "string" ? d.timezone.trim() : "";
  if (!isValidTimeZone(timezone)) fail("Pick a valid time zone, like Europe/Copenhagen.");

  if (d.countBlockedAsDown !== undefined && typeof d.countBlockedAsDown !== "boolean") {
    fail("The setting for blocked time is not valid.");
  }

  const rawSchedule = (d.schedule ?? {}) as Record<string, unknown>;
  if (typeof rawSchedule !== "object") fail("The email schedule is not valid.");
  const recipients = normalizeRecipients(rawSchedule.recipients);
  const enabled = rawSchedule.enabled === true;
  if (enabled && recipients.length === 0) fail("Add at least one recipient for the monthly email.");

  return {
    kind,
    replyTo,
    name,
    targetPercent,
    checkIds,
    folderPaths,
    timezone,
    countBlockedAsDown: d.countBlockedAsDown === true,
    schedule: { enabled, recipients },
    branding: normalizeBranding(d.branding),
  };
}

export interface OwnerCheck {
  id: string;
  userId: string;
  name: string | null;
  url: string;
  folder: string | null;
  type: string | null;
  createdAt: number | null;
  /** Left out when unknown. */
  sslExpiresAt?: number;
  domainExpiresAt?: number;
  domainSeenAt?: number;
}

/**
 * Resolve a report's scope against a pool of checks: explicit ids first (a
 * missing one is kept as deleted so its history still counts), then every
 * check in a selected folder or its subfolders. DNS and domain checks have no
 * availability and are skipped. Capped at SLA_MAX_CHECKS_PER_REPORT.
 */
export function selectReportChecks(
  report: { userId: string; checkIds?: string[]; folderPaths?: string[] },
  pool: OwnerCheck[],
): { checks: SlaCheckInput[]; truncated: boolean } {
  const byId = new Map(pool.filter((c) => c.userId === report.userId).map((c) => [c.id, c]));
  const out: SlaCheckInput[] = [];
  const seen = new Set<string>();
  const add = (c: OwnerCheck) => {
    if (seen.has(c.id) || SLA_EXCLUDED_CHECK_TYPES.has(c.type ?? "")) return;
    seen.add(c.id);
    out.push({
      checkId: c.id,
      name: c.name || c.url || c.id,
      url: c.url,
      createdAtMs: c.createdAt,
      ...(c.sslExpiresAt ? { sslExpiresAt: c.sslExpiresAt } : {}),
      ...(c.domainExpiresAt ? { domainExpiresAt: c.domainExpiresAt } : {}),
      ...(c.domainSeenAt ? { domainSeenAt: c.domainSeenAt } : {}),
    });
  };

  for (const id of report.checkIds ?? []) {
    const c = byId.get(id);
    if (c) add(c);
    else if (!seen.has(id)) {
      // Only ids that were never seen in the pool at all: a check owned by
      // someone else is dropped by the userId filter above, but it would also
      // land here, so ownership is verified at write time (upsert).
      seen.add(id);
      out.push({ checkId: id, name: "Deleted check", url: "", deleted: true });
    }
  }

  const folders = report.folderPaths ?? [];
  if (folders.length > 0) {
    const inFolders = [...byId.values()]
      .filter((c) => folders.some((f) => folderMatches(c.folder, f, true)))
      .sort((a, b) => (a.name || a.url).localeCompare(b.name || b.url) || a.id.localeCompare(b.id));
    for (const c of inFolders) add(c);
  }

  const truncated = out.length > SLA_MAX_CHECKS_PER_REPORT;
  return { checks: truncated ? out.slice(0, SLA_MAX_CHECKS_PER_REPORT) : out, truncated };
}

/** When the monthly email for the current local month becomes due. */
export function nextSendAfterFor(enabled: boolean, timezone: string, nowMs: number): number | null {
  if (!enabled) return null;
  return finalizeAt(currentPeriod(nowMs, timezone), timezone);
}

/** The fields that decide which numbers a report's month holds. */
export interface SlaReportScope {
  kind?: SlaReportKind;
  timezone: string;
  targetPercent: number;
  countBlockedAsDown: boolean;
  checkIds: string[];
  folderPaths: string[];
}

/**
 * True when a saved report's current month has to be recomputed: the report is
 * new, or the edit changed the kind (only a client report holds extras), the zone, the target, how blocked time counts, or
 * which checks and folders are covered (order included). A new name, schedule
 * or branding leaves the numbers as they are.
 */
export function reportScopeChanged(existing: SlaReportScope | null, next: SlaReportScope): boolean {
  return !existing ||
    reportKind(existing) !== reportKind(next) ||
    existing.timezone !== next.timezone ||
    existing.targetPercent !== next.targetPercent ||
    existing.countBlockedAsDown !== next.countBlockedAsDown ||
    JSON.stringify(existing.checkIds) !== JSON.stringify(next.checkIds) ||
    JSON.stringify(existing.folderPaths) !== JSON.stringify(next.folderPaths);
}
