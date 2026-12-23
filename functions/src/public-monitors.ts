import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { createBigQuery } from "./bigquery-client";
import { firestore } from "./init";
import {
  WAF_BLOCK_ERROR_PREFIXES,
  buildPublicDay,
  publicCurrentStatus,
} from "./public-monitor-blocked";
import { visibleOutages } from "./public-monitor-blocked-periods";

/**
 * Public monitors — powers the curated uptime landing pages on the marketing
 * site (exit1.dev/status/<slug>). Mirrors the public-stats.ts pattern: a cron
 * precomputes everything into Firestore so the unauthenticated HTTP endpoints
 * never touch BigQuery on the request path (critical at hundreds of pages).
 *
 * Only checks flagged `public: true` (curated under an admin
 * account) are surfaced. Two Firestore artifacts are produced each run:
 *   - public_monitors/index           → lightweight list for the hub + sitemap
 *   - public_monitor_pages/{slug}      → full per-monitor page payload
 */

import {
  deriveIncidents,
  mergeIncidentHistory,
  normalizeStoredIncidents,
  type IncidentIsland,
  type PublicIncident,
} from "./public-incidents";
import { applyIndexFreshness, planPageWrite, stalePageSlugs } from "./public-monitor-persist";
import {
  buildPublicSummarySql,
  buildPublicUptimeSql,
  measureKey,
  mergeUptimeScan,
  outageReadStart,
  pageOutageWindow,
  publicSummaryParams,
  publicUptime,
  publicUptimeParams,
  readPublicUptimeRows,
  storedMeasurement,
  uptimeScanStart,
  uptimeSince,
  type MeasuredDay,
  type PublicDayMeasures,
  type PublicUptimeCache,
} from "./public-monitor-uptime";
import { carryMsForFrequency, SLA_DEFAULT_CARRY_MS, type CarryEntry } from "./sla-rollup-sql";

const bigquery = createBigQuery();
const DATASET_ID = "checks";
const HISTORY_TABLE_ID = "check_history_new";

const INDEX_DOC = "public_monitors/index";
const PAGES_COLLECTION = "public_monitor_pages";

const DAY_MS = 24 * 60 * 60 * 1000;
const FIRESTORE_BATCH_LIMIT = 450; // under the 500 hard cap, leaves headroom

// HTTP response cache headers — CDN caches for s-maxage; cron refreshes hourly.
const CACHE_CONTROL = "public, max-age=600, s-maxage=3600, stale-while-revalidate=86400";
// One page is what exit1.dev re-reads when a monitor changes state
// (public-monitor-freshness.ts), so it must not hide behind an hour of CDN.
// Its only caller is the site's ISR, so a short TTL costs next to nothing.
const PAGE_CACHE_CONTROL = "public, max-age=60, s-maxage=60, stale-while-revalidate=300";
// In-memory cache survives within a warm instance between requests.
const MEM_TTL_MS = 10 * 60 * 1000;
const PAGE_MEM_TTL_MS = 60 * 1000;
// How old the cached index may be when getPublicMonitor takes a page's clock
// from it. Costs at most one index read per 5 minutes per warm instance.
const INDEX_FRESHNESS_TTL_MS = 5 * 60 * 1000;

type HeartbeatDay = {
  day: number;            // start-of-day UTC, ms
  status: 'online' | 'offline' | 'unknown';
  uptimePercentage: number | null;
  totalChecks: number;
  responseMs: number | null;
};

type MonitorStats = {
  uptime7d: number | null;
  uptime30d: number | null;
  uptime90d: number | null;
  avgResponseMs: number | null;   // 30-day average
  totalChecks30d: number;
};

type MonitorIndexEntry = {
  slug: string;
  name: string;
  url: string;
  host: string;
  type: string;
  status: string;
  lastChecked: number;
  uptime30d: number | null;
  // Count of days (in the 90-day window) that have at least one recorded check.
  // The marketing site uses this as a data-maturity signal: pages below a
  // threshold are kept out of the sitemap and noindexed until they have enough
  // history to be worth ranking (prevents thin/near-empty pages at scale).
  daysWithData: number;
};

/**
 * Where a public page's up/down signal comes from. "direct" probes the site.
 * "vendor_status" reads the vendor's own status API, for sites whose bot
 * firewall refuses every datacenter probe (openai.com, medium.com, ...).
 * Those pages carry no response time: we would only be timing the status API.
 */
type MonitorSource = 'direct' | 'vendor_status';

type MonitorPage = MonitorIndexEntry & {
  checkId: string;
  source: MonitorSource;
  stats: MonitorStats;
  heartbeat: HeartbeatDay[];      // oldest → newest, up to 90 entries
  updatedAt: number;
  /** Outage windows, newest first, last 365 days. Merged into the stored list by persistPublicMonitors. */
  incidents?: PublicIncident[];
  /** When the status last changed, ms, and to what. Written on transitions by public-monitor-freshness.ts. */
  statusChangedAt?: number;
  statusChangedTo?: string;
};

type DailyRow = {
  website_id: string;
  day: { value: string } | string;
  total_checks: number | null;
  offline_checks: number | null;
  has_issues: boolean | null;
  avg_response_time: number | null;
  aggregated_at: { value: string } | string;
};

/** Normalize a check URL into a hostname-based slug (e.g. https://www.GitHub.com/x → github.com). */
function hostFromUrl(url: string): string {
  try {
    const u = new URL(url.includes('://') ? url : `https://${url}`);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
  }
}

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

/**
 * The days a page shows (publicHistoryStart to today) per user. Returns a map of
 * checkId → ordered days. Bars and check counts come from
 * check_daily_summaries (~30 MB); the uptime of the same days is measured from
 * the history, see fetchDayMeasures. Throws when either read fails or comes
 * back empty: the caller then keeps the figures the pages already have.
 */
async function fetchDailyBatch(
  websiteIds: string[],
  userId: string,
  now: number,
  carry: CarryEntry[],
): Promise<Map<string, MeasuredDay[]>> {
  const result = new Map<string, MeasuredDay[]>();
  if (!websiteIds.length) return result;

  const [rows] = await bigquery.query({
    query: buildPublicSummarySql(),
    params: publicSummaryParams(websiteIds, userId, now),
  });

  const days = (rows as DailyRow[]).flatMap((row) => {
    const dayValue = typeof row.day === 'string' ? row.day : row.day?.value;
    if (!dayValue) return [];
    const builtAt = typeof row.aggregated_at === 'string' ? row.aggregated_at : row.aggregated_at?.value;
    return [{ row, dayValue, dayMs: Date.parse(`${dayValue}T00:00:00Z`), builtAt: Date.parse(builtAt) }];
  });
  if (!days.length) throw new Error('no daily summaries');

  // Measure the days the summaries cover, up to when the newest was built.
  let firstDay = Infinity;
  let lastDay = -Infinity;
  for (const d of days) {
    firstDay = Math.min(firstDay, d.dayMs);
    lastDay = Math.max(lastDay, d.dayMs);
  }
  let cut = -Infinity;
  for (const d of days) if (d.dayMs === lastDay) cut = Math.max(cut, d.builtAt);
  if (!Number.isFinite(cut)) throw new Error('daily summaries carry no build time');
  const measures = await fetchDayMeasures(websiteIds, userId, firstDay, Math.min(cut, now), carry);

  for (const { row, dayValue, dayMs } of days) {
    const id = String(row.website_id);
    const responseMs = row.avg_response_time != null ? Math.round(Number(row.avg_response_time)) : null;
    const counts = {
      totalChecks: Number(row.total_checks) || 0,
      offlineChecks: Number(row.offline_checks) || 0,
      hasIssues: Boolean(row.has_issues),
    };
    const measure = measures.get(measureKey(id, dayValue));
    const { upMs, downMs, refused } = measure ?? { upMs: 0, downMs: 0, refused: 0 };
    const time = measure && { upMs, downMs, uptimePercentage: publicUptime(upMs, downMs) };

    const arr = result.get(id) ?? [];
    arr.push({
      bar: buildPublicDay(dayMs, counts, responseMs, refused, time),
      time: { upMs, downMs },
    });
    result.set(id, arr);
  }

  return result;
}

// The whole window scans ~0.55 GB of raw history (the daily partitions are too
// small for clustering to prune) and finished days never change. The refresh
// runs in the long-lived VPS process, so keep what was measured per user: a
// process scans the window once, then ~40 MB after each rebuild of the daily
// summaries (twice a day), and nothing on the runs in between.
const uptimeCache = new Map<string, PublicUptimeCache>();

/** Measured time and refused probes per check per day over [fromMs, cutMs). Throws when the read fails. */
async function fetchDayMeasures(
  websiteIds: string[],
  userId: string,
  fromMs: number,
  cutMs: number,
  carry: CarryEntry[],
): Promise<PublicDayMeasures> {
  const cached = uptimeCache.get(userId);
  const scanStart = uptimeScanStart(cached, websiteIds, fromMs, cutMs);
  if (cached && scanStart === null) return cached.days;

  const start = scanStart ?? fromMs;
  const [rows] = await bigquery.query({
    query: buildPublicUptimeSql(),
    ...publicUptimeParams(websiteIds, userId, start, cutMs, carry),
  });
  if (!rows.length) throw new Error('no history rows');
  const next = mergeUptimeScan(cached, readPublicUptimeRows(rows, start), start, websiteIds, fromMs, cutMs);
  uptimeCache.set(userId, next);
  return next.days;
}

// How far back to look for a check's last probe. Public checks run every few
// minutes, so anything older than this means the check has stalled and the
// Firestore value is as good as anything.
const LAST_PROBE_LOOKBACK_MS = 6 * 60 * 60 * 1000;

/**
 * Latest probe timestamp per check, from the raw history. The checks doc's
 * lastChecked is not usable for this: the runner defers routine writes of it
 * (status-buffer.ts heartbeat defer), so it lags by hours while the status is
 * current. Scans a few hours of one partition range, clustered on
 * user_id/website_id. A failure is logged and the caller keeps the doc value.
 */
async function fetchLastProbed(
  websiteIds: string[],
  userId: string,
  now: number,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (!websiteIds.length) return result;

  const query = `
    SELECT website_id, MAX(timestamp) AS last_probe
    FROM \`${bigquery.projectId}.${DATASET_ID}.${HISTORY_TABLE_ID}\`
    WHERE user_id = @userId
      AND website_id IN UNNEST(@websiteIds)
      AND timestamp >= @since
    GROUP BY website_id
  `;

  try {
    const [rows] = await bigquery.query({
      query,
      params: { userId, websiteIds, since: new Date(now - LAST_PROBE_LOOKBACK_MS) },
    });
    for (const row of rows as Array<{ website_id: string; last_probe: { value: string } | string | null }>) {
      const raw = typeof row.last_probe === 'string' ? row.last_probe : row.last_probe?.value;
      const ms = raw ? new Date(raw).getTime() : NaN;
      if (Number.isFinite(ms)) result.set(String(row.website_id), ms);
    }
  } catch (err) {
    logger.error('[public-monitors] last-probe query failed:', err);
  }
  return result;
}

/**
 * How much history each hourly run re-reads for outage windows. Long enough to
 * close any outage that ends within it; older incidents stay as stored. A
 * one-off backfill may pass more, up to the oldest day a page shows.
 */
export const INCIDENT_LOOKBACK_MS = 3 * DAY_MS;

/**
 * Islands of confirmed-offline history rows per check since `since`
 * (gaps-and-islands over the raw history), each closed by the next row of any
 * kind. Offline here matches the app's own incident calc (bigquery.ts):
 * confirmed, not in maintenance, legacy DOWN/REACHABLE_WITH_ERROR included.
 * On top of that, firewall blocks and 4xx answers are not offline: a 429 or
 * 404 means the service answered and refused our probe (homebrew.sh and
 * producthunt.com rate-limit us, a wrong path 404s). Those rows still count as
 * the row after an island, so a 503 followed by hours of 429 ends at the
 * first 429. Returns null on failure so stored incidents stay untouched.
 */
async function fetchIncidentIslands(
  websiteIds: string[],
  userId: string,
  since: number,
): Promise<Map<string, IncidentIsland[]> | null> {
  const result = new Map<string, IncidentIsland[]>();
  if (!websiteIds.length) return result;

  const wafClause = WAF_BLOCK_ERROR_PREFIXES.map((_, i) => `STARTS_WITH(IFNULL(error, ''), @prefix${i})`).join(' OR ');
  const query = `
    WITH probes AS (
      SELECT website_id, timestamp, status_code, error, peer_status,
        (UPPER(status) IN ('OFFLINE', 'DOWN', 'REACHABLE_WITH_ERROR')
          AND COALESCE(confirmed, TRUE) = TRUE
          AND COALESCE(maintenance, FALSE) = FALSE
          AND NOT (${wafClause})
          AND NOT (IFNULL(status_code, 0) BETWEEN 400 AND 499)) AS off
      FROM \`${bigquery.projectId}.${DATASET_ID}.${HISTORY_TABLE_ID}\`
      WHERE user_id = @userId
        AND website_id IN UNNEST(@websiteIds)
        AND timestamp >= @since
    ),
    marked AS (
      SELECT *,
        LAG(off) OVER w AS prev_off,
        LEAD(timestamp) OVER w AS next_ts
      FROM probes
      WINDOW w AS (PARTITION BY website_id ORDER BY timestamp)
    ),
    grouped AS (
      SELECT *,
        COUNTIF(prev_off IS NULL OR off != prev_off)
          OVER (PARTITION BY website_id ORDER BY timestamp ROWS UNBOUNDED PRECEDING) AS grp
      FROM marked
    )
    SELECT
      website_id,
      MIN(timestamp) AS started_at,
      MAX(timestamp) AS last_failed_at,
      ARRAY_AGG(next_ts ORDER BY timestamp DESC LIMIT 1)[OFFSET(0)] AS next_probe_at,
      COUNT(*) AS probes,
      ARRAY_AGG(STRUCT(status_code, error)
        ORDER BY (status_code IS NULL AND error IS NULL), timestamp LIMIT 1)[OFFSET(0)] AS first_failure,
      COUNTIF(peer_status = 'offline') AS peer_offline
    FROM grouped
    WHERE off
    GROUP BY website_id, grp
  `;
  const params: Record<string, unknown> = { userId, websiteIds, since: new Date(since) };
  WAF_BLOCK_ERROR_PREFIXES.forEach((p, i) => { params[`prefix${i}`] = p; });

  type Row = {
    website_id: string;
    started_at: { value: string } | string;
    last_failed_at: { value: string } | string;
    next_probe_at: { value: string } | string | null;
    probes: number;
    first_failure: { status_code: number | null; error: string | null } | null;
    peer_offline: number;
  };
  const ms = (v: { value: string } | string | null): number | null => {
    const raw = typeof v === 'string' ? v : v?.value;
    const t = raw ? new Date(raw).getTime() : NaN;
    return Number.isFinite(t) ? t : null;
  };

  try {
    const [rows] = await bigquery.query({ query, params });
    for (const row of rows as Row[]) {
      const startedAt = ms(row.started_at);
      const lastFailedAt = ms(row.last_failed_at);
      if (startedAt == null || lastFailedAt == null) continue;
      const id = String(row.website_id);
      const arr = result.get(id) ?? [];
      arr.push({
        startedAt,
        lastFailedAt,
        nextProbeAt: ms(row.next_probe_at),
        probes: Number(row.probes) || 0,
        statusCode: row.first_failure?.status_code != null ? Number(row.first_failure.status_code) : null,
        error: typeof row.first_failure?.error === 'string' ? row.first_failure.error : null,
        peerOfflineProbes: Number(row.peer_offline) || 0,
      });
      result.set(id, arr);
    }
    return result;
  } catch (err) {
    logger.error('[public-monitors] incident query failed:', err);
    return null;
  }
}

/** Freshly derived incidents per slug over [windowStart, now], or null when the read failed. */
type FreshIncidents = { windowStart: number; bySlug: Map<string, PublicIncident[]> } | null;

/** Page docs as read during the build, by slug. A slug with no doc is absent. */
type StoredPages = Map<string, Record<string, unknown>>;
// The hourly refresh lists the whole pages collection in this UTC hour only.
const FULL_PRUNE_SWEEP_UTC_HOUR = 3;

/**
 * The owners among `userIds` whose synced users doc carries `admin: true`, the
 * same flag the Firestore rules and syncAdminStatus read. A missing doc or a
 * failed read counts as not admin.
 */
async function loadAdminOwners(userIds: string[]): Promise<Set<string>> {
  const distinct = [...new Set(userIds)];
  const admins = new Set<string>();
  if (!distinct.length) return admins;
  const snaps = await firestore.getAll(...distinct.map((uid) => firestore.collection('users').doc(uid)));
  for (const snap of snaps) {
    if (snap.exists && snap.data()?.admin === true) admins.add(snap.id);
  }
  return admins;
}

/**
 * Build the full set of public monitor pages + index from Firestore + BigQuery.
 * Pure-ish: returns the artifacts so both the cron and the cold-start fallback
 * can persist them. `stored` is the one read of the page docs per run: the
 * persist step diffs against it, so it must not read them again.
 */
export async function buildPublicMonitors(
  incidentLookbackMs: number = INCIDENT_LOOKBACK_MS,
): Promise<{ index: MonitorIndexEntry[]; pages: MonitorPage[]; incidents: FreshIncidents; stored: StoredPages }> {
  const snap = await firestore.collection('checks').where('public', '==', true).get();

  type CheckMeta = {
    id: string;
    userId: string;
    name: string;
    url: string;
    type: string;
    status: string;
    lastChecked: number;
    responseTime: number | null;
    carryMs: number;
    explicitSlug: string | null;
    source: MonitorSource;
  };

  const allChecks: CheckMeta[] = [];
  for (const doc of snap.docs) {
    const d = doc.data() as Record<string, unknown>;
    if (d.type === 'domain') continue; // domain-only checks have no uptime data
    if (d.disabled === true) continue;
    const userId = typeof d.userId === 'string' ? d.userId : '';
    // publicUrl is the site the page is about when the check probes a
    // different URL (robots.txt, or a vendor status API). The slug, host and
    // shown link all follow it, so switching the probe never moves the page.
    const probeUrl = typeof d.url === 'string' ? d.url : '';
    const url = typeof d.publicUrl === 'string' && d.publicUrl.trim() ? d.publicUrl.trim() : probeUrl;
    if (!userId || !url) continue;
    const source: MonitorSource = d.publicSource === 'vendor_status' ? 'vendor_status' : 'direct';
    allChecks.push({
      id: doc.id,
      userId,
      url,
      name: typeof d.name === 'string' && d.name.trim() ? d.name : hostFromUrl(url),
      type: typeof d.type === 'string' ? d.type : 'website',
      status: publicCurrentStatus(typeof d.status === 'string' ? d.status : 'unknown', d.lastError, d.lastStatusCode),
      lastChecked: typeof d.lastChecked === 'number' ? d.lastChecked : 0,
      responseTime: source === 'direct' && typeof d.responseTime === 'number' ? d.responseTime : null,
      carryMs: carryMsForFrequency(d.checkFrequency),
      source,
      explicitSlug: typeof d.publicSlug === 'string' && d.publicSlug.trim() ? slugify(d.publicSlug) : null,
    });
  }

  // Only admin accounts may publish. The `public` flag alone is not proof:
  // this is the server-side backstop for the Firestore rules, so a flag that
  // reaches a customer's check by any route still never gets a page on the
  // marketing site. One read per distinct owner (one account today).
  const adminOwners = await loadAdminOwners(allChecks.map((c) => c.userId));
  const checks = allChecks.filter((c) => adminOwners.has(c.userId));
  if (checks.length !== allChecks.length) {
    logger.warn(
      `[public-monitors] ignored ${allChecks.length - checks.length} public-flagged check(s) owned by non-admin accounts`,
    );
  }

  // Public checks exist but none survived the admin filter. That is far more
  // likely a lost or unsynced admin flag than a real unpublish of everything,
  // and persisting an empty index would prune every page. Abort the build:
  // both callers leave the stored pages untouched when this throws. (A failed
  // users read throws out of loadAdminOwners with the same effect.)
  if (allChecks.length > 0 && checks.length === 0) {
    throw new Error(
      `[public-monitors] ${allChecks.length} public-flagged check(s) but no owner has admin: true. ` +
        'Build aborted, nothing persisted. Check the admin flag on the owning users doc.',
    );
  }

  if (!checks.length) {
    return { index: [], pages: [], incidents: null, stored: new Map() };
  }

  // Resolve unique slugs (explicit publicSlug wins; else hostname; suffix on collision).
  const usedSlugs = new Set<string>();
  const slugOf = new Map<string, string>();
  for (const c of checks) {
    const base = c.explicitSlug || slugify(hostFromUrl(c.url)) || slugify(c.name) || c.id;
    let slug = base;
    let n = 2;
    while (usedSlugs.has(slug)) {
      slug = `${base}-${n++}`;
    }
    usedSlugs.add(slug);
    slugOf.set(c.id, slug);
  }

  // Batch the BigQuery scan per user (all curated checks share one account today,
  // but group defensively in case the public set ever spans accounts).
  const endDate = Date.now();
  const byUser = new Map<string, string[]>();
  for (const c of checks) {
    const arr = byUser.get(c.userId) ?? [];
    arr.push(c.id);
    byUser.set(c.userId, arr);
  }

  // Owners whose figures could not be read this run. Their pages keep the ones
  // they have; status, last probe and outages are still refreshed.
  const unmeasuredOwners = new Set<string>();
  const carry = checks
    .filter((c) => c.carryMs > SLA_DEFAULT_CARRY_MS)
    .map((c) => ({ website_id: c.id, carry_ms: c.carryMs }));
  const dailyByCheck = new Map<string, MeasuredDay[]>();
  for (const [userId, ids] of byUser) {
    try {
      const batch = await fetchDailyBatch(ids, userId, endDate, carry);
      for (const [id, days] of batch) dailyByCheck.set(id, days);
    } catch (err) {
      unmeasuredOwners.add(userId);
      logger.error(`[public-monitors] daily batch failed for user ${userId}, keeping stored figures:`, err);
    }
  }

  // The probe time the pages print as "last checked". Take the later of the
  // history and the doc, since a transition push writes the doc at once.
  const lastProbed = new Map<string, number>();
  for (const [userId, ids] of byUser) {
    for (const [id, ms] of await fetchLastProbed(ids, userId, endDate)) lastProbed.set(id, ms);
  }
  for (const c of checks) {
    c.lastChecked = Math.max(c.lastChecked, lastProbed.get(c.id) ?? 0);
  }

  // Outage windows. One failed read leaves every stored list untouched. No
  // rows are written while a check stays down, so an outage still open began
  // with a row that may sit before the lookback: read back to its start.
  const storedOutages: PublicIncident[] = [];
  const stored: StoredPages = new Map();
  for (let i = 0; i < checks.length; i += FIRESTORE_BATCH_LIMIT) {
    const refs = checks
      .slice(i, i + FIRESTORE_BATCH_LIMIT)
      .map((c) => firestore.collection(PAGES_COLLECTION).doc(slugOf.get(c.id)!));
    for (const doc of await firestore.getAll(...refs)) {
      const data = doc.data();
      if (data) stored.set(doc.id, data);
      storedOutages.push(...normalizeStoredIncidents(doc.get("incidents")));
    }
  }
  const windowStart = outageReadStart(storedOutages, incidentLookbackMs, endDate);
  const islandsByCheck = new Map<string, IncidentIsland[]>();
  let incidentsOk = true;
  for (const [userId, ids] of byUser) {
    const islands = await fetchIncidentIslands(ids, userId, windowStart);
    if (!islands) {
      incidentsOk = false;
      break;
    }
    for (const [id, list] of islands) islandsByCheck.set(id, list);
  }
  const incidentsBySlug = new Map<string, PublicIncident[]>();
  if (incidentsOk) {
    for (const c of checks) {
      // A vendor_status page reads the vendor's own status API; its "outages"
      // would be that API's, which the outage pages can't present as ours.
      const islands = c.source === 'vendor_status' ? [] : islandsByCheck.get(c.id) ?? [];
      incidentsBySlug.set(slugOf.get(c.id)!, deriveIncidents(islands, c.status === 'offline'));
    }
  }

  const sevenDaysAgo = endDate - 7 * DAY_MS;
  const thirtyDaysAgo = endDate - 30 * DAY_MS;
  const ninetyDaysAgo = endDate - 90 * DAY_MS;

  const pages: MonitorPage[] = [];
  const index: MonitorIndexEntry[] = [];

  for (const c of checks) {
    const slug = slugOf.get(c.id)!;
    const daily = dailyByCheck.get(c.id) ?? [];
    const measured: HeartbeatDay[] = daily.map(({ bar }) =>
      c.source === 'vendor_status' ? { ...bar, responseMs: null } : bar,
    );

    // 30-day average response + total checks from the daily series.
    let respSum = 0;
    let respDays = 0;
    let totalChecks30d = 0;
    let measuredDays = 0;
    for (const d of measured) {
      if (d.totalChecks > 0) measuredDays += 1;
      if (d.day < thirtyDaysAgo) continue;
      totalChecks30d += d.totalChecks;
      if (d.responseMs != null && d.totalChecks > 0) {
        respSum += d.responseMs;
        respDays += 1;
      }
    }
    const avgResponseMs = respDays > 0 ? Math.round(respSum / respDays) : c.responseTime;
    const kept = unmeasuredOwners.has(c.userId) ? storedMeasurement<MonitorStats>(stored.get(slug), c.id) : null;
    const { heartbeat, stats, daysWithData } = kept ?? {
      heartbeat: measured,
      stats: {
        uptime7d: uptimeSince(daily, sevenDaysAgo),
        uptime30d: uptimeSince(daily, thirtyDaysAgo),
        uptime90d: uptimeSince(daily, ninetyDaysAgo),
        avgResponseMs,
        totalChecks30d,
      },
      daysWithData: measuredDays,
    };

    const host = hostFromUrl(c.url);
    const indexEntry: MonitorIndexEntry = {
      slug,
      name: c.name,
      url: c.url,
      host,
      type: c.type,
      status: c.status,
      lastChecked: c.lastChecked,
      uptime30d: stats.uptime30d,
      daysWithData,
    };
    index.push(indexEntry);

    pages.push({
      ...indexEntry,
      checkId: c.id,
      source: c.source,
      stats,
      heartbeat,
      updatedAt: endDate,
    });
  }

  index.sort((a, b) => a.name.localeCompare(b.name));
  return { index, pages, incidents: incidentsOk ? { windowStart, bySlug: incidentsBySlug } : null, stored };
}

/**
 * Persist the index doc + the page docs that changed, pruning stale page docs.
 * Firestore cost per run: 1 read (previous index) + 1 write (index) + 1 read
 * and 1 write per changed page, plus one listing of the collection a day.
 * See public-monitor-persist.ts for the rules.
 */
async function persistPublicMonitors(
  index: MonitorIndexEntry[],
  pages: MonitorPage[],
  buildStartedAt: number,
  incidents: FreshIncidents,
  stored: StoredPages,
): Promise<{ written: number; pruned: number }> {
  const updatedAt = Date.now();
  const indexRef = firestore.doc(INDEX_DOC);
  const pagesRef = firestore.collection(PAGES_COLLECTION);
  const previousIndex = await indexRef.get();

  const plan = (page: MonitorPage, existing: Record<string, unknown> | undefined) => {
    if (incidents) {
      const shown = normalizeStoredIncidents(existing?.incidents);
      const from = pageOutageWindow(shown, incidents.windowStart, buildStartedAt);
      const fresh = (incidents.bySlug.get(page.slug) ?? []).filter((i) => i.startedAt >= from);
      page.incidents = mergeIncidentHistory(shown, fresh, from, updatedAt);
    }
    return planPageWrite(existing, page, buildStartedAt, updatedAt);
  };

  // First pass against the docs read at the start of the build: most pages
  // need no write. `stored` is minutes old by now (the incident queries ran in
  // between), so the few pages that do need one are read again and planned
  // against the fresh doc. A transition push that landed during the build
  // then keeps its status and lastChecked. Costs 1 read per written page.
  const candidates = pages.filter((page) => plan(page, stored.get(page.slug)) !== null);

  // Merge keeps statusChangedAt/To, which only the transition push writes.
  let written = 0;
  for (let i = 0; i < candidates.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = candidates.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const fresh = await firestore.getAll(...chunk.map((page) => pagesRef.doc(page.slug)));
    const batch = firestore.batch();
    let pending = 0;
    chunk.forEach((page, j) => {
      const patch = plan(page, fresh[j].data());
      if (!patch) return;
      batch.set(pagesRef.doc(page.slug), patch, { merge: true });
      pending += 1;
    });
    if (pending > 0) await batch.commit();
    written += pending;
  }

  // Prune page docs whose slug no longer appears (unflagged / deleted checks):
  // whatever the previous index listed and this one does not. Without a
  // readable previous index, list the collection (one read per page doc).
  // The index diff misses a page written by a run that died before its index
  // write, so one run a day lists the collection as well.
  const liveSlugs = new Set(pages.map((p) => p.slug));
  const fullSweep = new Date(updatedAt).getUTCHours() === FULL_PRUNE_SWEEP_UTC_HOUR;
  const staleSlugs =
    (fullSweep
      ? null
      : stalePageSlugs(previousIndex.exists ? previousIndex.get("monitors") : undefined, liveSlugs)) ??
    (await pagesRef.listDocuments()).map((ref) => ref.id).filter((id) => !liveSlugs.has(id));
  for (let i = 0; i < staleSlugs.length; i += FIRESTORE_BATCH_LIMIT) {
    const pruneBatch = firestore.batch();
    for (const slug of staleSlugs.slice(i, i + FIRESTORE_BATCH_LIMIT)) pruneBatch.delete(pagesRef.doc(slug));
    await pruneBatch.commit();
  }

  // The index goes last. It is what the next run prunes against, so a run that
  // dies before this point leaves the old index and the next run retries the
  // same prune. It also carries the clock for every page this run left alone.
  await indexRef.set({ monitors: index, count: index.length, updatedAt });
  return { written, pruned: staleSlugs.length };
}

export async function runPublicMonitorsRefresh(incidentLookbackMs: number = INCIDENT_LOOKBACK_MS): Promise<void> {
  try {
    const buildStartedAt = Date.now();
    const { index, pages, incidents, stored } = await buildPublicMonitors(incidentLookbackMs);
    const { written, pruned } = await persistPublicMonitors(index, pages, buildStartedAt, incidents, stored);
    logger.info(
      `[public-monitors] refreshed ${index.length} public monitors (${written} page docs written, ${pruned} pruned)`,
    );
  } catch (error) {
    logger.error("[public-monitors] refresh failed:", error);
  }
}

type IndexSnapshot = {
  monitors: MonitorIndexEntry[];
  bySlug: Map<string, MonitorIndexEntry>;
  updatedAt: unknown;
  fetchedAt: number;
};
let indexMemCache: IndexSnapshot | null = null;

function cacheIndex(monitors: MonitorIndexEntry[], updatedAt: unknown, fetchedAt: number): IndexSnapshot {
  indexMemCache = { monitors, bySlug: new Map(monitors.map((m) => [m.slug, m])), updatedAt, fetchedAt };
  return indexMemCache;
}

/** The index doc, from memory when younger than `maxAgeMs`. Null when the doc does not exist. */
async function loadIndex(now: number, maxAgeMs: number): Promise<IndexSnapshot | null> {
  if (indexMemCache && now - indexMemCache.fetchedAt < maxAgeMs) return indexMemCache;
  const snap = await firestore.doc(INDEX_DOC).get();
  if (!snap.exists) return null;
  const monitors = snap.get("monitors");
  return cacheIndex(Array.isArray(monitors) ? (monitors as MonitorIndexEntry[]) : [], snap.get("updatedAt"), now);
}

export const getPublicMonitors = onRequest(
  { cors: true, memory: "256MiB", timeoutSeconds: 30 },
  async (_req, res) => {
    try {
      const now = Date.now();
      let snapshot = await loadIndex(now, MEM_TTL_MS);

      // Cold path: index doc missing (first deploy before cron runs).
      if (!snapshot) {
        const buildStartedAt = Date.now();
        const built = await buildPublicMonitors();
        await persistPublicMonitors(built.index, built.pages, buildStartedAt, built.incidents, built.stored);
        snapshot = cacheIndex(built.index, Date.now(), now);
      }

      res.set("Cache-Control", CACHE_CONTROL);
      res.json({ monitors: snapshot.monitors, count: snapshot.monitors.length });
    } catch (error) {
      logger.error("[public-monitors] getPublicMonitors failed:", error);
      res.status(500).json({ error: "Failed to load monitors" });
    }
  }
);

const pageMemCache = new Map<string, { data: MonitorPage; expiresAt: number }>();

export const getPublicMonitor = onRequest(
  { cors: true, memory: "256MiB", timeoutSeconds: 30, maxInstances: 20 },
  async (req, res) => {
    try {
      const slugParam = (req.query.slug ?? req.path.replace(/^\/+/, '')) as string;
      const slug = slugify(String(slugParam || ''));
      if (!slug) {
        res.status(400).json({ error: "slug is required" });
        return;
      }

      const now = Date.now();
      // ?fresh=<anything> is the site's status-refresh route checking a
      // transition push: skip this cache and the CDN's (the value varies).
      const fresh = req.query.fresh != null;
      const cached = fresh ? undefined : pageMemCache.get(slug);
      if (cached && cached.expiresAt > now) {
        res.set("Cache-Control", PAGE_CACHE_CONTROL);
        res.json({ monitor: cached.data });
        return;
      }

      const doc = await firestore.collection(PAGES_COLLECTION).doc(slug).get();
      if (!doc.exists) {
        res.status(404).json({ error: "Monitor not found" });
        return;
      }

      // The refresh only rewrites a page doc when its content changed, so the
      // doc's own updatedAt/lastChecked can be hours old. The index doc is
      // written every run and holds the current values.
      let monitor = doc.data() as MonitorPage;
      // Hidden here and not in the refresh, so the stored list stays complete.
      if (Array.isArray(monitor.incidents)) {
        monitor = { ...monitor, incidents: visibleOutages(monitor.checkId, monitor.incidents) };
      }
      try {
        const index = await loadIndex(now, INDEX_FRESHNESS_TTL_MS);
        if (index) monitor = applyIndexFreshness(monitor, index.bySlug.get(slug), index.updatedAt);
      } catch (error) {
        logger.warn("[public-monitors] index freshness read failed:", error);
      }
      pageMemCache.set(slug, { data: monitor, expiresAt: now + PAGE_MEM_TTL_MS });
      res.set("Cache-Control", fresh ? "no-store" : PAGE_CACHE_CONTROL);
      res.json({ monitor });
    } catch (error) {
      logger.error("[public-monitors] getPublicMonitor failed:", error);
      res.status(500).json({ error: "Failed to load monitor" });
    }
  }
);
