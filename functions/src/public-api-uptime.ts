// Opt-in uptime figures on GET /v1/public/checks?include=uptime.
//
// Each listed check gains uptime24h, uptime30d and avgResponseTime24h. The two
// windows come from different sources so a 100-check page stays cheap:
// - 24h: one raw history scan over the page's ids (duration-weighted, like the
//   dashboard's 24h figure).
// - 30d: time-weighted totals from check_sla_daily (time-weighted-uptime.ts),
//   null when nothing was measured.
// Results are cached per check, so a poller re-reading the same page hits
// BigQuery at most once per TTL.

import { UPTIME_RETRY_TTL_MS } from "./time-weighted-uptime-sql";

export const LIST_INCLUDE_OPTIONS = new Set(['uptime']);

/** Parses ?include=a,b. Throws on an unknown option. */
export function parseIncludeParam(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (typeof raw !== 'string' || !raw.trim()) return out;
  for (const part of raw.split(',')) {
    const name = part.trim();
    if (!name) continue;
    if (!LIST_INCLUDE_OPTIONS.has(name)) {
      throw new Error(`Invalid include: ${name}. Allowed: ${[...LIST_INCLUDE_OPTIONS].join(', ')}`);
    }
    out.add(name);
  }
  return out;
}

export interface Window24h {
  uptime: number | null;
  avgResponseTime: number | null;
}

export interface Uptime30d {
  uptime: Map<string, number>;
  incomplete: ReadonlySet<string>;
}

export interface UptimeFetchers {
  /** Raw 24h stats for the given ids. Missing ids mean no data. */
  fetch24h: (ids: string[]) => Promise<Map<string, Window24h>>;
  /**
   * 30d uptime % for the given ids. Missing ids mean no data, unless they are in
   * `incomplete`: their lookup failed, so the null is only cached briefly.
   */
  fetch30d: (ids: string[]) => Promise<Uptime30d>;
}

export interface UptimeFields {
  uptime24h: number | null;
  uptime30d: number | null;
  avgResponseTime24h: number | null;
}

// 15 min, not 5: a poller on a ~5 min cycle lands just past a 5 min TTL every
// time and re-runs the raw 24h scan on every call. A 24h figure moves very
// little in 15 min.
export const UPTIME_24H_TTL_MS = 15 * 60 * 1000;
export const UPTIME_30D_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 20000;

type Entry<T> = { value: T; expiresAt: number };

export class UptimeCache {
  private h24 = new Map<string, Entry<Window24h>>();
  private d30 = new Map<string, Entry<number | null>>();

  constructor(private now: () => number = Date.now) {}

  /** Attaches the uptime fields for each id, fetching only cache misses. */
  async lookup(userId: string, ids: string[], fetchers: UptimeFetchers): Promise<Map<string, UptimeFields>> {
    const now = this.now();
    const key = (id: string) => `${userId}::${id}`;
    const fresh = <T>(map: Map<string, Entry<T>>, id: string) => {
      const e = map.get(key(id));
      return e && e.expiresAt > now ? e : undefined;
    };

    const miss24 = ids.filter(id => !fresh(this.h24, id));
    const miss30 = ids.filter(id => !fresh(this.d30, id));

    const [got24, { uptime: got30, incomplete }] = await Promise.all([
      miss24.length ? fetchers.fetch24h(miss24) : Promise.resolve(new Map<string, Window24h>()),
      miss30.length ? fetchers.fetch30d(miss30) : Promise.resolve<Uptime30d>({ uptime: new Map(), incomplete: new Set() }),
    ]);

    for (const id of miss24) {
      this.h24.set(key(id), { value: got24.get(id) ?? { uptime: null, avgResponseTime: null }, expiresAt: now + UPTIME_24H_TTL_MS });
    }
    for (const id of miss30) {
      const ttlMs = incomplete.has(id) ? UPTIME_RETRY_TTL_MS : UPTIME_30D_TTL_MS;
      this.d30.set(key(id), { value: got30.get(id) ?? null, expiresAt: now + ttlMs });
    }
    if (this.h24.size > CACHE_MAX) this.h24.clear();
    if (this.d30.size > CACHE_MAX) this.d30.clear();

    const out = new Map<string, UptimeFields>();
    for (const id of ids) {
      const w24 = got24.get(id) ?? fresh(this.h24, id)?.value ?? { uptime: null, avgResponseTime: null };
      const u30 = got30.has(id) ? got30.get(id)! : fresh(this.d30, id)?.value ?? null;
      out.set(id, {
        uptime24h: roundPct(w24.uptime),
        uptime30d: roundPct(u30),
        avgResponseTime24h: w24.avgResponseTime === null ? null : Math.round(w24.avgResponseTime),
      });
    }
    return out;
  }
}

/** Three decimals, rounded down, so only a true 100 reads as 100. */
function roundPct(v: number | null): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  if (v >= 100) return 100;
  // The nudge absorbs floating point error (a value stored just under its third
  // decimal). It is far below 1 ms of downtime in 30 days, and the cap keeps it
  // from reaching 100.
  return Math.min(99_999, Math.floor(v * 1000 + 1e-7)) / 1000;
}
