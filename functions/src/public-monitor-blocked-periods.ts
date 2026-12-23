/**
 * Past periods in which our probe could not reach a site that was up. The
 * public status pages (exit1.dev/status) show them as "no data", not downtime:
 * failed probes count as refused (public-monitor-uptime.ts) and the outage is
 * left out when a page is read (public-monitors.ts). The history rows and the
 * stored outages stay as they are, and customers' own figures never use this.
 *
 * Only for cases checked by hand. Pure: no database, no framework.
 */

export interface BlockedPeriod {
  checkId: string;
  startMs: number;
  endMs: number;
  reason: string;
}

const REASON = "Not reachable by our probe";

const NOV_12 = {
  startMs: Date.UTC(2026, 10, 12, 5, 5, 0),
  endMs: Date.UTC(2026, 10, 12, 19, 0, 30),
  reason: REASON,
};

export const PUBLIC_BLOCKED_PERIODS: readonly BlockedPeriod[] = [
  { checkId: "QEbQOL58xVHXlEaxScAV", ...NOV_12 }, // timescale.com
  { checkId: "6hKuFlY0owaUetfDQa8F", ...NOV_12 }, // cohere.com
  { checkId: "cEqZATJ3PYXwczJH0m0N", ...NOV_12 }, // payloadcms.com
  { checkId: "tCQ4ZsBwLqJ5Uxv1oxed", ...NOV_12 }, // terraform.io
  { checkId: "NdHbf2Uq3nyt8I9oozlk", ...NOV_12 }, // clerk.com
  { checkId: "z1VI6pR8UbZZ5ZtHxfkd", ...NOV_12 }, // mintlify.com
  { checkId: "pOg6tV8BlXhXjRp2ycjZ", ...NOV_12 }, // api.vercel.com
  { checkId: "hRJ3twmMyJHDWBfbDncE", ...NOV_12 }, // insomnia.rest
  { checkId: "f2AHFoLLS1nERPWMci2X", ...NOV_12 }, // windsurf.com
  { checkId: "cYmfB2ekdPtj2WCVOhjm", ...NOV_12 }, // svix.com
  { checkId: "n6FC9DI4t0EJ7VzuFdRb", ...NOV_12 }, // pinecone.io
  { checkId: "NMslic04r0z9uaXz0KUn", ...NOV_12 }, // customer.io
  { checkId: "S4ZvQhT2CMjVA99OIkxw", ...NOV_12 }, // turso.tech
  { checkId: "9kqMvz6ocPNzyhaeKAgX", ...NOV_12 }, // upstash.com
  { checkId: "mgKGme2xeEewCQDd2QND", ...NOV_12 }, // cursor.com
  {
    checkId: "Re1d0AtStzFZutOBqQxQ", // fathom.com
    startMs: Date.UTC(2026, 10, 11, 22, 5, 0),
    endMs: Date.UTC(2026, 10, 14, 0, 41, 0),
    reason: REASON,
  },
];

/**
 * An outage ends at the first probe that got through, which can be a whole
 * 5 minute interval plus its confirmation after the site was reachable again.
 */
export const BLOCKED_PERIOD_END_TOLERANCE_MS = 10 * 60 * 1000;

interface OutageWindow {
  startedAt: number;
  /** Null while the outage is open. */
  endedAt: number | null;
}

/** True when the whole outage lies inside a listed period of that check. An open one never does. */
export function isBlockedOutage(
  checkId: string,
  outage: OutageWindow,
  periods: readonly BlockedPeriod[] = PUBLIC_BLOCKED_PERIODS,
): boolean {
  const { startedAt, endedAt } = outage;
  if (endedAt == null) return false;
  return periods.some(
    (p) => p.checkId === checkId && startedAt >= p.startMs && endedAt <= p.endMs + BLOCKED_PERIOD_END_TOLERANCE_MS,
  );
}

/** The outages a public page may show. */
export const visibleOutages = <T extends OutageWindow>(
  checkId: string,
  outages: T[],
  periods?: readonly BlockedPeriod[],
): T[] => outages.filter((o) => !isBlockedOutage(checkId, o, periods));
