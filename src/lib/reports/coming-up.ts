// Certificates and domains that expire soon.

import type { Website } from "../../types";
import { dayKeyAt, formatCount, formatDate } from "./format.ts";
import type { ComingUpItem } from "./model-types";
import { DAY, nameOf } from "./spans.ts";

/** Running monitors look both dates up at least every 7 days, plus a day for a late run. */
const RECENT_LOOKUP_MS = 8 * DAY;

/**
 * An expiry date we can stand behind, else null. Ported from knownExpiry in
 * functions/src/sla-client-policy.ts. Every date shown here is near, so it
 * always needs a recent lookup, and a passed date a lookup after it passed: a
 * paused monitor would otherwise warn about something renewed long ago.
 */
export function knownExpiry(expiresAt: number | undefined, lastSeenAt: number | undefined, nowMs: number): number | null {
  if (!expiresAt || !Number.isFinite(expiresAt) || expiresAt < 0) return null;
  if (!lastSeenAt || nowMs - lastSeenAt > RECENT_LOOKUP_MS) return null;
  return expiresAt > nowMs || lastSeenAt > expiresAt ? expiresAt : null;
}

/** How long before the end we show it, and when it becomes urgent. A short certificate is renewed later. */
export function certificateWindows(lifetimeMs: number | null): { show: number; urgent: number } {
  const life = lifetimeMs && lifetimeMs > 0 ? lifetimeMs : Infinity;
  return { show: Math.min(30 * DAY, life / 3), urgent: Math.min(14 * DAY, life / 6) };
}
const DOMAIN_WINDOWS = { show: 60 * DAY, urgent: 14 * DAY };

/** Days on the calendar between two moments, as the reader counts them: 0 is today. */
function calendarDays(fromMs: number, toMs: number, timeZone: string): number {
  const utc = (ms: number): number => Date.parse(`${dayKeyAt(ms, timeZone)}T00:00:00Z`);
  return Math.round((utc(toMs) - utc(fromMs)) / DAY);
}

/** One monitor's date, and what it shares that date with. */
export interface Expiring { item: ComingUpItem; sharedKey: string | null; sharedName: string }

interface DomainLookup { expiryDate?: number; lastCheckedAt?: number }

/**
 * The newest lookup of each domain. Monitors on one domain are looked up at
 * different times, so after a renewal some still hold the old date. Same rule as
 * shareDomainExpiry in functions/src/sla-client-policy.ts.
 */
function newestLookups(checks: readonly Website[]): Map<string, DomainLookup> {
  const newest = new Map<string, DomainLookup>();
  for (const { domainExpiry: d } of checks) {
    if (!d?.enabled || !d.expiryDate) continue;
    const known = newest.get(d.domain.toLowerCase());
    if (!known || (d.lastCheckedAt ?? 0) > (known.lastCheckedAt ?? 0)) newest.set(d.domain.toLowerCase(), d);
  }
  return newest;
}

/** Host and port: the place a certificate is served from. */
function hostOf(check: Website): string | null {
  try {
    return new URL(check.url).host || null;
  } catch {
    return null;
  }
}

/**
 * How many monitors have a certificate or domain date that we have not been able
 * to look up lately. It is left out of the list, so the list must say so.
 */
export function unknownExpiries(checks: readonly Website[], nowMs: number): number {
  const lookups = newestLookups(checks);
  const old = (expiresAt: number | undefined, seenAt: number | undefined): boolean => !!expiresAt && knownExpiry(expiresAt, seenAt, nowMs) === null;
  return checks.filter((c) => {
    const lookup = c.domainExpiry?.enabled ? lookups.get(c.domainExpiry.domain.toLowerCase()) : undefined;
    return old(c.sslCertificate?.validTo, c.sslCertificate?.lastChecked) || old(lookup?.expiryDate, lookup?.lastCheckedAt);
  }).length;
}

/** "We have no recent date for 2 monitors, so something may expire soon without showing here." Null when there is none. */
export const unknownExpiryText = (count: number): string | null =>
  count ? `We have no recent date for ${formatCount(count, "monitor")}, so something may expire soon without showing here.` : null;

/** What an empty list says. */
export const noneComingUpText = (count: number): string =>
  count ? `Nothing we looked up lately expires soon. ${unknownExpiryText(count)}` : "No certificate or domain we know of expires soon.";

/** Every monitor with a date in its window, soonest first. */
export function expiringOf(checks: readonly Website[], nowMs: number, timeZone: string): Expiring[] {
  const out: Expiring[] = [];
  const lookups = newestLookups(checks);
  for (const check of checks) {
    const add = (kind: ComingUpItem["kind"], expiresMs: number | null, windows: { show: number; urgent: number }, shared: string | null): void => {
      if (expiresMs === null || expiresMs - nowMs > windows.show) return;
      const days = calendarDays(nowMs, expiresMs, timeZone);
      out.push({
        // Below 0 always means expired, also when that was earlier today.
        item: { checkId: check.id, name: nameOf(check), kind, expiresMs, days: expiresMs <= nowMs ? Math.min(-1, days) : days, urgent: expiresMs - nowMs <= windows.urgent },
        sharedKey: shared && `${kind} ${shared} ${expiresMs}`, sharedName: shared ?? "",
      });
    };
    const cert = check.sslCertificate;
    if (cert?.validTo) {
      add("certificate", knownExpiry(cert.validTo, cert.lastChecked, nowMs), certificateWindows(cert.validFrom ? cert.validTo - cert.validFrom : null), hostOf(check));
    }
    if (check.domainExpiry?.enabled) {
      const domain = check.domainExpiry.domain.toLowerCase();
      const lookup = lookups.get(domain);
      add("domain", knownExpiry(lookup?.expiryDate, lookup?.lastCheckedAt, nowMs), DOMAIN_WINDOWS, domain);
    }
  }
  return out.sort(({ item: a }, { item: b }) => a.expiresMs - b.expiresMs || a.name.localeCompare(b.name) || a.kind.localeCompare(b.kind));
}

/**
 * One entry for a domain, or for a certificate on one host, however many
 * monitors watch it: "fernway.example (3 monitors)". Its checkId is the first
 * of them.
 */
export function mergeShared(list: readonly Expiring[]): ComingUpItem[] {
  const groups = new Map<string, Expiring[]>();
  for (const e of list) {
    const key = e.sharedKey ?? `${e.item.kind} of ${e.item.checkId}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups.values()].map((group) => (group.length === 1 ? group[0].item : {
    ...group[0].item, name: `${group[0].sharedName} (${formatCount(group.length, "monitor")})`, urgent: group.some((e) => e.item.urgent),
  }));
}

/** "expires in 5 days, on 5 Jan", "expires tomorrow, on 1 Jan", "expired on 30 Dec". */
export function expiryText(item: ComingUpItem, nowMs: number, timeZone: string, withDate: boolean): string {
  const date = formatDate(item.expiresMs, timeZone);
  if (item.expiresMs <= nowMs) return withDate ? `expired on ${date}` : "has expired";
  if (item.days <= 0) return "expires today";
  const when = item.days === 1 ? "tomorrow" : `in ${formatCount(item.days, "day")}`;
  return `expires ${when}${withDate ? `, on ${date}` : ""}`;
}
