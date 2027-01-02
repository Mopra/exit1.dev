// Which monitors need a look, and why.

import type { Website } from "../../types";
import { expiryText, type Expiring } from "./coming-up.ts";
import { dayKeyAt, formatCount, formatDate, formatDateTime, formatTime } from "./format.ts";
import type { AttentionReason, ComingUpItem, MonitorRow, Outage } from "./model-types";
import { DAY, MINUTE, nameOf, type DownTime } from "./spans.ts";
import { began, roughly } from "./words.ts";

export const MAX_ATTENTION = 5;

/** R2 fills these in. Until then they are absent and the R1 text shows. */
export interface RowExtras {
  /** The cause most of the monitor's own outages had, in words: "Bad gateway (502)". */
  cause?: string;
  /** Most of that down time was a failure on our side, so it only counts as down. */
  ours?: boolean;
  slower?: { sinceMs: number; nowMs: number; wasMs: number };
}

export interface BlockedSpan {
  startMs: number;
  endMs: number;
  /** It was already blocked when the history began, so the first day is unknown. */
  beforeHistory: boolean;
  /** Still blocked, as far as we know. */
  still: boolean;
  /** The loaded days stop here, so the real end is unknown. */
  cut: boolean;
}

/** The checker reached a firewall, not the site. The texts come from describeWafBlock in functions/src/waf-block.ts. */
export const isFirewallError = (error: string | null | undefined): boolean => /^(.+ challenge page|Blocked by .+ firewall)/.test(error ?? "");

export const isDownNow = (check: Website): boolean =>
  check.status === "offline" && !check.disabled && !check.maintenanceMode && !isFirewallError(check.lastError);

function downNowText(sinceMs: number | undefined, nowMs: number, timeZone: string, ours: boolean): string {
  const now = ours ? "Counts as down now" : "Down now";
  if (!sinceMs) return now;
  const today = dayKeyAt(sinceMs, timeZone) === dayKeyAt(nowMs, timeZone);
  return `${now}, since ${today ? formatTime(sinceMs, timeZone) : formatDateTime(sinceMs, timeZone)}`;
}

function blockedText(b: BlockedSpan, timeZone: string): string {
  const first = formatDate(b.startMs, timeZone);
  const last = formatDate(b.endMs - 1, timeZone);
  const when = b.still ? `Has blocked our checks since ${b.beforeHistory ? "before " : ""}${first}`
    : b.cut ? `Blocked our checks from ${b.beforeHistory ? "before " : ""}${first} on`
    : b.beforeHistory ? `Blocked our checks until ${last}`
      : `Blocked our checks ${first === last ? `on ${first}` : `from ${first} to ${last}`}`;
  return `${when}, so we cannot say if it was up`;
}

/** Many outages, or much down time, for the length of the period. */
function outageText(own: readonly Outage[], down: DownTime, n: number, { cause, ours }: RowExtras, timeZone: string): string | null {
  const tail = cause ? `: ${cause.charAt(0).toLowerCase()}${cause.slice(1)}` : "";
  if (own.length >= Math.max(3, Math.ceil(n / 15))) return `${ours ? "Counts as" : down.carried ? "Was" : "Went"} down ${own.length} times${tail}`;
  if (!down.ms || down.ms < Math.max(60, 2 * n) * MINUTE) return null;
  const time = `${ours ? "Counts as down" : "Down"} ${roughly(down.ms, down.atLeast)}`;
  if (own.length > 1) return `${time} in ${formatCount(own.length, "outage")}${tail}`;
  if (down.carried) return `${time}, in an outage that ${began(down.carried.sinceMs, timeZone)}${tail}`;
  return `${time} ${down.ms > DAY ? "from" : "on"} ${formatDate(own[0].startMs, timeZone)}${tail}`;
}

export interface AttentionInput {
  n: number;
  timeZone: string;
  nowMs: number;
  /** Null when the monitor is not down now. */
  downNow: { sinceMs: number | undefined; ours: boolean } | null;
  expiring: readonly ComingUpItem[];
  blocked: BlockedSpan | null;
  /** Outages that are no part of a joint event. */
  own: readonly Outage[];
  /** Down time in the period without the joint events. */
  ownDown: DownTime;
  /** "14:10" when our checks failed after that, the last count, and it is fine again. */
  failedAfter: string | null;
  extras: RowExtras;
}

export function attentionReasons(i: AttentionInput): AttentionReason[] {
  const out: AttentionReason[] = [];
  if (i.downNow) out.push({ rank: 0, tone: "red", text: downNowText(i.downNow.sinceMs, i.nowMs, i.timeZone, i.downNow.ours) });
  for (const item of i.expiring) {
    if (item.urgent) out.push({ rank: 1, tone: "amber", text: `${item.kind === "certificate" ? "Certificate" : "Domain"} ${expiryText(item, i.nowMs, i.timeZone, true)}` });
  }
  if (i.blocked) out.push({ rank: 2, tone: "muted", text: blockedText(i.blocked, i.timeZone) });
  if (i.failedAfter) out.push({ rank: 3, tone: "amber", text: `Our checks failed after ${i.failedAfter}, not counted yet` });
  const outages = outageText(i.own, i.ownDown, i.n, i.extras, i.timeZone);
  if (outages) out.push({ rank: 3, tone: "red", text: outages });
  if (i.extras.slower) out.push({ rank: 4, tone: "muted", text: `Slower since about ${formatDate(i.extras.slower.sinceMs, i.timeZone)}` });
  return out;
}

const names = new Intl.Collator("en", { numeric: true });

/** Most urgent first, then most down time, then by name. */
export function sortRows(rows: readonly MonitorRow[]): MonitorRow[] {
  const rank = (r: MonitorRow): number => r.attention[0]?.rank ?? (r.status === "down" ? 5 : 6);
  return [...rows].sort((a, b) => rank(a) - rank(b) || b.downMs - a.downMs || names.compare(nameOf(a.check), nameOf(b.check)) || (a.check.id < b.check.id ? -1 : 1));
}

export interface FoldInput {
  /** Sorted. */
  rows: readonly MonitorRow[];
  expiring: ReadonlyMap<string, readonly Expiring[]>;
  nowMs: number;
  timeZone: string;
}

/**
 * Monitors that need a look only because of the same domain or certificate take
 * one place together. The first one speaks for all: "Domain fernway.example
 * expires in 5 days, on 5 Jan (3 monitors)". One with a reason of its own is
 * left alone. `folded` holds the ids of those that gave up their place.
 */
export function foldShared({ rows, expiring, nowMs, timeZone }: FoldInput): { rows: MonitorRow[]; folded: Set<string> } {
  const counts = new Map<string, number>();
  for (const list of expiring.values()) for (const { sharedKey } of list) if (sharedKey) counts.set(sharedKey, (counts.get(sharedKey) ?? 0) + 1);

  const groups = new Map<string, MonitorRow[]>();
  const urgentOf = (r: MonitorRow): Expiring[] => (expiring.get(r.check.id) ?? []).filter((e) => e.item.urgent);
  for (const r of rows) {
    const dates = urgentOf(r);
    if (!dates.length || dates.length !== r.attention.length || dates.some((e) => !e.sharedKey)) continue;
    const key = dates.map((e) => e.sharedKey).join("|");
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  const folded = new Set<string>();
  const leads = new Map<MonitorRow, MonitorRow>();
  for (const [lead, ...others] of groups.values()) {
    if (!others.length) continue;
    others.forEach((r) => folded.add(r.check.id));
    const attention = urgentOf(lead).map(({ item, sharedKey, sharedName }): AttentionReason => ({
      rank: 1, tone: "amber",
      text: `${item.kind === "certificate" ? "Certificate of" : "Domain"} ${sharedName} ${expiryText(item, nowMs, timeZone, true)} (${formatCount(counts.get(sharedKey!)!, "monitor")})`,
    }));
    leads.set(lead, { ...lead, attention });
  }
  return { rows: rows.map((r) => leads.get(r) ?? r), folded };
}

/** The few that need a look, the rest with something to tell, and the quiet ones. Takes sorted rows. */
export function splitRows(rows: readonly MonitorRow[], folded: ReadonlySet<string> = new Set()): { attention: MonitorRow[]; middle: MonitorRow[]; quiet: MonitorRow[] } {
  const attention = rows.filter((r) => r.attention.length > 0 && !folded.has(r.check.id)).slice(0, MAX_ATTENTION);
  const shown = new Set(attention);
  const rest = rows.filter((r) => !shown.has(r));
  const tells = (r: MonitorRow): boolean => r.attention.length > 0 || r.status === "down";
  return { attention, middle: rest.filter(tells), quiet: rest.filter((r) => !tells(r)) };
}
