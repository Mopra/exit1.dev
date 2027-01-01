// ============================================================================
// CLIENT REPORT EMAIL BUILDER (pure)
//
// The monthly mail of a report of kind 'client': what an agency's client got
// this month, in words a shop owner knows. Same numbers as the SLA mail
// (sla-email-html.ts, which also holds the shared building blocks), but no
// target, no verdict and no link that needs an exit1 login.
//
// The reader cannot look anything up, so the mail has to be honest by itself:
// when too much time went unmeasured it says so and shows no online figure.
// ============================================================================

import {
  BORDER,
  FONT,
  MUTED,
  SLA_EMAIL_MAX_CHECKS,
  SLA_EMAIL_MAX_INCIDENTS,
  TEXT,
  WRAP,
  bannerRow,
  brandHeader,
  emailPage,
  escapeHtml,
  note,
  renderWithinBudget,
  safeColor,
  statCell,
  type SlaEmail,
  type SlaEmailOptions,
  type SlaEmailPeriod,
  type SlaEmailReport,
  type SlaEmailRowLimits,
} from "./sla-email-html";
import { formatUptimePercent } from "./badge-svg";
import { EXPIRY_WARN_DAYS } from "./sla-client-policy";
import { computeStatus, type SlaCheckResult, type SlaTotals } from "./sla-math";
import { formatInZone, periodBounds, periodLabel } from "./sla-time";
import type { SlaClientExtras } from "./sla-types";

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;

export const CLIENT_SITE_URL = "https://exit1.dev";
/** Unmeasured time above this share of the month is mentioned. */
export const CLIENT_GAP_SHARE = 0.01;
/** Expiry rows, soonest first. Fewer than the other tables: later dates are no news. */
const MAX_EXPIRY_ROWS = 15;
const TEXT_MAX_ROWS = 25;

export type ClientEmailPeriod = SlaEmailPeriod & {
  extras?: SlaClientExtras;
  /** When the expiry dates were read. Falls back to dataThrough. */
  computedAt?: number;
};

export interface ClientEmailOptions extends Pick<SlaEmailOptions, "unsubscribeUrl" | "senderLabel" | "test"> {
  /** The sender's note for this month, plain text. */
  note?: string | null;
  /** Invented numbers: says "Example data" on top. */
  sample?: boolean;
}

// ── Words ───────────────────────────────────────────────────────────────────

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * "99.98%". Cut, not rounded, and "100%" only for a true 100. The report page
 * uses the same rule: formatClientPercent in src/lib/sla.ts.
 */
export const clientPercent = (availability: number): string => formatUptimePercent(availability * 100) ?? "No data";

/** "1 hour 23 minutes": the two largest units, in words. */
export function clientDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return plural(seconds, "second");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return plural(minutes, "minute");
  const two = (big: number, bigWord: string, small: number, smallWord: string) =>
    plural(big, bigWord) + (small ? ` ${plural(small, smallWord)}` : "");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return two(hours, "hour", minutes % 60, "minute");
  return two(Math.floor(hours / 24), "day", hours % 24, "hour");
}

const clientResponseTime = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} seconds`);

const clientDate = (ms: number, tz: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "short", day: "numeric" }).format(new Date(ms));

// ── Facts: what the mail says, once, for both the HTML and the text ──────────

type Expiry = { date: string; warning: string | null; at: number };

interface Row {
  /** No outage, and enough data to say so. */
  quiet: boolean;
  name: string;
  /** The day measuring started, when that was after the month did. */
  since: string | null;
  online: string;
  downtime: string;
  outages: string;
  response: string | null;
}

interface Facts {
  /** "website", or "monitor" when something in the report is not a web address. */
  noun: string;
  month: string;
  open: boolean;
  summary: string;
  online: string;
  onlineInSubject: string | null;
  /** Set when nothing in the report was measured from the start of the month: the first day. */
  since: string | null;
  downtime: string;
  outages: string;
  longest: string | null;
  response: string | null;
  rows: Row[];
  outageRows: Array<{ name: string; start: string; end: string; duration: string; ms: number }>;
  noOutages: string;
  expiries: Array<{ name: string; ssl: Expiry | null; domain: Expiry | null }>;
  hasSsl: boolean;
  hasDomain: boolean;
  fineprint: string[];
}

function expiryOf(at: number | null | undefined, nowMs: number, tz: string): Expiry | null {
  if (typeof at !== "number") return null;
  const days = Math.floor((at - nowMs) / DAY_MS);
  const warning = at <= nowMs
    ? "Expired"
    : days < 1
      ? "Expires within a day"
      : at - nowMs <= EXPIRY_WARN_DAYS * DAY_MS ? `Expires in ${plural(days, "day")}` : null;
  return { at, date: clientDate(at, tz), warning };
}

const spanMs = (t: SlaTotals) => t.upMs + t.downMs + t.maintenanceMs + t.blockedMs + t.noDataMs;

/**
 * The month without deleted checks that were never measured in it. They were
 * gone before it began, so to the client they are not part of it, and their
 * empty time must not make the rest look unmeasured.
 */
function withoutGoneChecks(period: ClientEmailPeriod): Pick<ClientEmailPeriod, "checks" | "overall"> {
  const checks = period.checks.filter((c) => !c.deleted || c.upMs + c.downMs > 0);
  if (checks.length === period.checks.length) return period;
  const sum = (key: keyof SlaTotals) => checks.reduce((s, c) => s + c[key], 0);
  const totals: SlaTotals = { upMs: sum("upMs"), downMs: sum("downMs"), maintenanceMs: sum("maintenanceMs"), blockedMs: sum("blockedMs"), noDataMs: sum("noDataMs") };
  const span = spanMs(totals);
  const status = computeStatus({ final: period.status === "final", targetPercent: period.targetPercent, upMs: totals.upMs, downMs: totals.downMs, spanMs: span, fullSpanMs: span });
  return { checks, overall: { ...totals, ...status } };
}

/**
 * When a check's time in the month began, when that was after its first day. A
 * month's states add up to the time since the check was created.
 */
function measuredSince(c: SlaCheckResult, period: ClientEmailPeriod): number | null {
  const span = spanMs(c);
  const from = period.dataThrough - span;
  const { startMs } = periodBounds(period.period, period.timezone);
  return span > 0 && from > startMs && clientDate(from, period.timezone) !== clientDate(startMs, period.timezone) ? from : null;
}

function gatherFacts(raw: ClientEmailPeriod): Facts {
  const period: ClientEmailPeriod = { ...raw, ...withoutGoneChecks(raw) };
  const tz = period.timezone;
  const o = period.overall;
  const open = period.status === "open";
  const month = periodLabel(period.period);
  const isWeb = (c: ClientEmailPeriod["checks"][number]) => c.deleted || /^https?:/i.test(c.url);
  const noun = period.checks.every(isWeb) ? "website" : "monitor";
  const nameOf = (c: ClientEmailPeriod["checks"][number]) => (c.deleted ? `Removed ${noun}` : c.name);
  const names = new Map(period.checks.map((c) => [c.checkId, nameOf(c)]));

  const unmeasuredMs = o.noDataMs + o.blockedMs;
  const totalMs = spanMs(o);
  const gapShare = totalMs > 0 ? unmeasuredMs / totalMs : 0;
  const hasGap = gapShare > CLIENT_GAP_SHARE;
  const nothing = o.availability === null;
  const figure = o.availability === null || o.insufficientData ? null : clientPercent(o.availability);
  const starts = period.checks.map((c) => measuredSince(c, period));
  const someLate = starts.some((s) => s !== null);
  const since = starts.length > 0 && starts.every((s) => s !== null) ? clientDate(Math.min(...starts.map(Number)), tz) : null;
  // The whole month was measured for everything, so it can be spoken of as a whole.
  const sure = figure !== null && !hasGap && !someLate;
  const outageCount = period.incidentsTotal;

  const count = period.checks.length;
  const subject = count === 1 ? `Your ${noun} was` : `Your ${count} ${noun}s were`;
  const when = `in ${month}${open ? " so far" : ""}`;
  const outageSentence = outageCount > 0
    ? `There ${outageCount === 1 ? "was" : "were"} ${plural(outageCount, "outage")}, ${clientDuration(o.downMs)} of downtime in total.`
    : sure ? "There were no outages." : "We saw no outages in the time we measured.";
  const summary = nothing
    ? `We have no measurements for ${month}${open ? " yet" : ""}.`
    : figure === null
      ? `We could measure less than half of the time ${when}, too little to give an online figure. ${outageSentence}`
      : count === 1 && since
        ? `${subject} online ${figure} of the time${hasGap ? " we measured" : ""} since we started measuring it on ${since}. ${outageSentence}`
        : `${subject} online ${figure} of the time${sure ? "" : " we measured"} ${when}. ${outageSentence}`;

  // With one site the sentence above says it.
  const sinceOf = (c: SlaCheckResult) => {
    const from = count > 1 ? measuredSince(c, period) : null;
    return from === null ? null : clientDate(from, tz);
  };
  // What needs a remark comes first, so that a cut list only leaves out the ordinary ones.
  const rows = [...period.checks]
    .sort((a, b) => Number(b.incidents > 0) - Number(a.incidents > 0)
      || Number(measuredSince(b, period) !== null) - Number(measuredSince(a, period) !== null)
      || (a.availability ?? 2) - (b.availability ?? 2) || nameOf(a).localeCompare(nameOf(b)))
    .map((c) => {
      const avg = period.extras?.checks[c.checkId]?.avgResponseMs ?? null;
      const known = c.availability !== null && !c.insufficientData;
      return {
        quiet: known && c.incidents === 0,
        name: nameOf(c),
        since: sinceOf(c),
        online: c.availability === null ? "No data" : c.insufficientData ? "Too little data" : clientPercent(c.availability),
        downtime: c.downMs > 0 ? clientDuration(c.downMs) : known ? "None" : "Unknown",
        outages: c.incidents > 0 || known ? String(c.incidents) : "Unknown",
        response: avg === null ? null : clientResponseTime(avg),
      };
    });

  const monthEnd = periodBounds(period.period, tz).endMs;
  const outageRows = period.incidents.map((i) => ({
    name: names.get(i.checkId) ?? `Removed ${noun}`,
    start: formatInZone(i.startMs, tz),
    end: i.endMs === null ? "Ongoing" : i.endMs >= monthEnd ? "Still down at the end of the month" : formatInZone(i.endMs, tz),
    duration: clientDuration(i.durationMs),
    ms: i.durationMs,
  }));

  const seenAt = period.computedAt ?? period.dataThrough;
  const expiries = period.checks
    .filter((c) => !c.deleted)
    .map((c) => {
      const extra = period.extras?.checks[c.checkId];
      return { name: nameOf(c), ssl: expiryOf(extra?.sslExpiresAt, seenAt, tz), domain: expiryOf(extra?.domainExpiresAt, seenAt, tz) };
    })
    .filter((e) => e.ssl || e.domain)
    .sort((a, b) => Math.min(a.ssl?.at ?? Infinity, a.domain?.at ?? Infinity) - Math.min(b.ssl?.at ?? Infinity, b.domain?.at ?? Infinity));

  const fineprint = [
    `Planned maintenance is not counted as downtime${o.maintenanceMs >= MIN_MS ? ` (${clientDuration(o.maintenanceMs)} this month)` : ""}.`,
  ];
  if (hasGap && !nothing) {
    fineprint.push(`We have no measurements for about ${Math.max(1, Math.round(gapShare * 100))}% of the time, so the figures cover only the rest.`);
  }

  const avgAll = period.extras?.avgResponseMs ?? null;
  const longestMs = period.incidents.reduce((m, i) => Math.max(m, i.durationMs), 0);
  return {
    noun, month, open, summary,
    online: figure ?? (nothing ? "No data" : "Too little data"),
    onlineInSubject: figure,
    since,
    downtime: o.downMs > 0 ? clientDuration(o.downMs) : figure !== null ? "None" : "Unknown",
    outages: outageCount > 0 || figure !== null ? String(outageCount) : "Unknown",
    longest: outageCount > 1 && longestMs > 0 ? clientDuration(longestMs) : null,
    response: avgAll === null ? null : clientResponseTime(avgAll),
    rows,
    outageRows,
    noOutages: nothing
      ? "We have no measurements for this month, so we cannot say."
      : sure ? "No outages this month." : "We saw no outages in the time we measured.",
    expiries,
    hasSsl: expiries.some((e) => e.ssl),
    hasDomain: expiries.some((e) => e.domain),
    fineprint,
  };
}

/** The longest outages when capped, in time order. */
function pickOutages(f: Facts, limit: number): Facts["outageRows"] {
  if (f.outageRows.length <= limit) return f.outageRows;
  const kept = new Set([...f.outageRows].sort((a, b) => b.ms - a.ms).slice(0, limit));
  return f.outageRows.filter((r) => kept.has(r));
}

const moreOutages = (n: number) => `And ${plural(n, "shorter outage")} not listed here.`;
const moreRows = (f: Facts, shown: number) =>
  `And ${plural(f.rows.length - shown, `more ${f.noun}`)}${f.rows.slice(shown).every((r) => r.quiet) ? " without outages" : " not listed here"}.`;
const noteTitle = (report: SlaEmailReport) => {
  const company = report.branding?.companyName?.trim();
  return company ? `A note from ${company}` : "A note for you";
};
/** One plain line under the expiry table, only when something in it is marked. */
function expiryHelp(report: SlaEmailReport, f: Facts): string | null {
  const soon = (e: Expiry | null) => !!e?.warning && e.warning !== "Expired";
  const marked = f.expiries.some((e) => e.ssl?.warning || e.domain?.warning);
  if (!marked) return null;
  const who = report.branding?.companyName?.trim() || "the sender of this report";
  const lines: string[] = [];
  if (f.expiries.some((e) => soon(e.ssl))) lines.push("Most certificates renew automatically.");
  if (f.expiries.some((e) => soon(e.domain))) lines.push("A domain name has to be renewed before its date, often automatically.");
  return [...lines, `Ask ${who} if you are unsure.`].join(" ");
}
const expiryTitle = (f: Facts) =>
  f.hasSsl && f.hasDomain ? "Security certificates and domain names" : f.hasSsl ? "Security certificates" : "Domain names";

// ── HTML ────────────────────────────────────────────────────────────────────

// Made for a phone first: no table has more than two columns, and the second
// has a fixed width. Nothing here depends on a media query, which some mail
// apps ignore.

const SIDE = "20px";

function block(title: string, body: string): string {
  return `<tr><td style="padding:24px ${SIDE} 0 ${SIDE}"><h2 style="margin:0 0 8px 0;font-family:${FONT};font-size:16px;color:${TEXT}">${escapeHtml(title)}</h2>${body}</td></tr>`;
}

// Wide enough for "99.97% online", and leaves a phone room for the name.
const FIGURE_PX = 92;

/** A name with an optional figure to its right, and the details beneath over the full width. All parts are HTML. */
function list(rows: Array<{ name: string; details: string[]; figure?: string }>): string {
  const base = `font-family:${FONT};line-height:20px`;
  const body = rows.map((r) => {
    const name = `style="padding:10px 8px 0 0;${base};font-size:14px;font-weight:bold;color:${TEXT};${WRAP}">${r.name}</td>`;
    const top = r.figure === undefined
      ? `<td colspan="2" ${name}`
      : `<td valign="top" ${name}<td width="${FIGURE_PX}" align="right" valign="top" style="width:${FIGURE_PX}px;padding:10px 0 0 0;${base};font-size:13px;font-weight:bold;color:${TEXT};text-align:right">${r.figure}</td>`;
    return `<tr>${top}</tr><tr><td colspan="2" style="padding:0 0 10px 0;${base};font-size:13px;color:${MUTED};border-bottom:1px solid ${BORDER}">${r.details.join("<br>")}</td></tr>`;
  }).join("");
  // Fixed layout takes its widths from the first row, hence the colgroup.
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;table-layout:fixed;border-top:2px solid ${BORDER}"><colgroup><col><col width="${FIGURE_PX}" style="width:${FIGURE_PX}px"></colgroup>${body}</table>`;
}

const expiryLine = (label: string, e: Expiry) =>
  `${label} expires ${e.date}${e.warning ? ` <strong style="color:${e.warning === "Expired" ? "#991b1b" : "#92400e"}">${e.warning}</strong>` : ""}`;

/** "9 minutes of downtime, 1 outage, 467 ms response time" */
function rowDetails(r: Row): string {
  const parts = r.downtime === "Unknown" && r.outages === "Unknown"
    ? ["Downtime and outages unknown"]
    : r.quiet
      ? ["No downtime"]
      : [r.downtime === "None" ? "No downtime" : `${r.downtime} of downtime`, `${r.outages} outage${r.outages === "1" ? "" : "s"}`];
  if (r.response) parts.push(`${r.response} response time`);
  return parts.join(", ");
}

function renderHtml(report: SlaEmailReport, f: Facts, period: ClientEmailPeriod, opts: ClientEmailOptions, limits: SlaEmailRowLimits): string {
  const tz = period.timezone;
  const brand = safeColor(report.branding?.brandColor);

  const banners: string[] = [];
  if (opts.sample) banners.push("<strong>Example data.</strong> The names and numbers below are made up.");
  if (opts.test) banners.push("Test email. Only you received it.");
  if (f.open) banners.push(`Preview, month in progress. Data through ${escapeHtml(formatInZone(period.dataThrough, tz))}.`);

  const noteHtml = opts.note
    ? block(noteTitle(report), `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:4px 0 4px 12px;border-left:3px solid ${brand};font-family:${FONT};font-size:14px;line-height:21px;color:${TEXT}">${escapeHtml(opts.note).replace(/\r?\n/g, "<br>")}</td></tr></table>`)
    : "";

  const cells = [
    statCell("Online", f.online, f.since && f.onlineInSubject ? `Since ${f.since}` : ""),
    statCell("Downtime", f.downtime),
    statCell("Outages", f.outages, f.longest ? `Longest ${f.longest}` : ""),
    f.response ? statCell("Average response time", f.response) : "<td width=\"50%\" style=\"width:50%\"></td>",
  ];
  const figures = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cells[0]}${cells[1]}</tr><tr>${cells[2]}${cells[3]}</tr></table>`;

  const shownRows = f.rows.slice(0, limits.checks);
  const sites = f.rows.length === 0
    ? note(`There are no ${f.noun}s in this report yet.`)
    : list(shownRows.map((r) => ({
      name: escapeHtml(r.name),
      details: [rowDetails(r), ...(r.since ? [`Measured since ${r.since}`] : [])],
      figure: r.online === "No data" || r.online === "Too little data" ? r.online : `${r.online} online`,
    }))) + (f.rows.length > shownRows.length ? note(moreRows(f, shownRows.length)) : "");

  const shownOutages = pickOutages(f, limits.incidents);
  const restOutages = period.incidentsTotal - shownOutages.length;
  const outages = period.incidentsTotal === 0
    ? note(f.noOutages)
    : list(shownOutages.map((r) => ({
      name: escapeHtml(r.name),
      details: [`Started ${escapeHtml(r.start)}`, r.end === "Ongoing" || r.end.startsWith("Still") ? escapeHtml(r.end) : `Ended ${escapeHtml(r.end)}`],
      figure: r.duration,
    }))) + (restOutages > 0 ? note(moreOutages(restOutages)) : "");

  const shownExpiries = f.expiries.slice(0, Math.min(MAX_EXPIRY_ROWS, limits.checks));
  const help = expiryHelp(report, f);
  const expiry = f.expiries.length === 0
    ? ""
    : block(expiryTitle(f), list(shownExpiries.map((e) => ({
      name: escapeHtml(e.name),
      details: [...(e.ssl ? [expiryLine("Certificate", e.ssl)] : []), ...(e.domain ? [expiryLine("Domain", e.domain)] : [])],
    }))) + (f.expiries.length > shownExpiries.length ? note(moreExpiries(f, shownExpiries.length)) : "") + (help ? note(escapeHtml(help)) : ""));

  return emailPage(`${report.name}: ${f.month}`, `<tr><td style="padding:24px ${SIDE} 16px ${SIDE};border-top:4px solid ${brand}">${brandHeader(report)}
<h1 style="margin:16px 0 4px 0;font-family:${FONT};font-size:22px;color:${TEXT}">${escapeHtml(report.name)}</h1>
<p style="margin:0;font-family:${FONT};font-size:14px;color:${MUTED}">Website report for ${escapeHtml(f.month)}</p></td></tr>
${bannerRow(banners, SIDE)}
<tr><td style="padding:16px ${SIDE} 0 ${SIDE}"><p style="margin:0;font-family:${FONT};font-size:16px;line-height:24px;color:${TEXT}">${escapeHtml(f.summary)}</p></td></tr>
${noteHtml}
${block("The month in numbers", figures)}
${block(f.noun === "website" ? "Your websites" : "Your monitors", sites)}
${block("Outages", outages)}
${expiry}
<tr><td style="padding:24px ${SIDE} 24px ${SIDE}">${note(escapeHtml(f.fineprint.join(" ")))}</td></tr>
<tr><td style="padding:16px ${SIDE} 32px ${SIDE};border-top:1px solid ${BORDER}">
<p style="margin:0;font-family:${FONT};font-size:12px;color:${MUTED}">Sent on behalf of ${escapeHtml(opts.senderLabel)} via <a href="${CLIENT_SITE_URL}" style="color:${MUTED}">exit1.dev</a>. All times in ${escapeHtml(tz)}.</p>
<p style="margin:8px 0 0 0;font-family:${FONT};font-size:12px;color:${MUTED}"><a href="${escapeHtml(opts.unsubscribeUrl)}" style="color:${MUTED}">Unsubscribe from this report</a></p>
</td></tr>`, true);
}

/** Rows are sorted by date, so what is left out expires later than what is shown. */
function moreExpiries(f: Facts, shown: number): string {
  return `And ${plural(f.expiries.length - shown, `more ${f.noun}`)}${f.expiries.slice(shown).some((e) => e.ssl?.warning || e.domain?.warning) ? " not listed here" : " with later dates"}.`;
}

// ── Text ────────────────────────────────────────────────────────────────────

function renderText(report: SlaEmailReport, f: Facts, period: ClientEmailPeriod, opts: ClientEmailOptions): string {
  const lines: string[] = [`${report.name}: website report for ${f.month}`];
  if (opts.sample) lines.push("Example data. The names and numbers below are made up.");
  if (opts.test) lines.push("Test email. Only you received it.");
  if (f.open) lines.push("Preview, month in progress.");
  lines.push("", f.summary, "");
  if (opts.note) lines.push(`${noteTitle(report)}:`, opts.note, "");
  lines.push(`Online: ${f.online}`, `Downtime: ${f.downtime}`, `Outages: ${f.outages}`);
  if (f.response) lines.push(`Average response time: ${f.response}`);
  lines.push("", f.noun === "website" ? "Your websites:" : "Your monitors:");
  for (const r of f.rows.slice(0, TEXT_MAX_ROWS)) {
    lines.push(`- ${r.name}${r.since ? ` (measured since ${r.since})` : ""}: online ${r.online}, downtime ${r.downtime}, outages ${r.outages}${r.response ? `, response time ${r.response}` : ""}`);
  }
  if (f.rows.length > TEXT_MAX_ROWS) lines.push(moreRows(f, TEXT_MAX_ROWS));
  lines.push("", "Outages:");
  if (period.incidentsTotal === 0) lines.push(f.noOutages);
  const outages = pickOutages(f, TEXT_MAX_ROWS);
  for (const r of outages) lines.push(`- ${r.name}: ${r.start}, lasted ${r.duration} (${r.end === "Ongoing" ? "ongoing" : `ended: ${r.end}`})`);
  if (period.incidentsTotal > outages.length) lines.push(moreOutages(period.incidentsTotal - outages.length));
  if (f.expiries.length) {
    lines.push("", `${expiryTitle(f)}:`);
    const part = (label: string, e: Expiry | null) => (e ? `${label} expires ${e.date}${e.warning ? ` (${e.warning})` : ""}` : null);
    for (const e of f.expiries.slice(0, MAX_EXPIRY_ROWS)) {
      lines.push(`- ${e.name}: ${[part("certificate", e.ssl), part("domain", e.domain)].filter(Boolean).join(", ")}`);
    }
    if (f.expiries.length > MAX_EXPIRY_ROWS) lines.push(moreExpiries(f, MAX_EXPIRY_ROWS));
    const help = expiryHelp(report, f);
    if (help) lines.push(help);
  }
  lines.push(
    "", ...f.fineprint, "",
    `Sent on behalf of ${opts.senderLabel} via exit1.dev (${CLIENT_SITE_URL}). All times in ${period.timezone}.`,
    `Unsubscribe: ${opts.unsubscribeUrl}`,
  );
  return lines.join("\n");
}

// ── Build ───────────────────────────────────────────────────────────────────

/** "Acme Corp: December 2026 website report, 99.98% online". No figure when there is too little data. */
function clientEmailSubject(report: SlaEmailReport, f: Facts, opts: ClientEmailOptions): string {
  const figure = f.onlineInSubject ? `, ${f.onlineInSubject} online${f.since ? ` since ${f.since}` : f.open ? " so far" : ""}` : "";
  return `${opts.test ? "[Test] " : ""}${report.name}: ${f.month} website report${figure}`;
}

export function buildClientEmail(report: SlaEmailReport, period: ClientEmailPeriod, opts: ClientEmailOptions): SlaEmail {
  const facts = gatherFacts(period);
  const limits = { checks: SLA_EMAIL_MAX_CHECKS, incidents: SLA_EMAIL_MAX_INCIDENTS };
  const html = renderWithinBudget(limits, (l) => renderHtml(report, facts, period, opts, l));
  return {
    subject: clientEmailSubject(report, facts, opts),
    html,
    text: renderText(report, facts, period, opts),
    shown: {
      checks: Math.min(limits.checks, facts.rows.length),
      incidents: Math.min(limits.incidents, period.incidents.length),
      exclusions: 0,
    },
  };
}
