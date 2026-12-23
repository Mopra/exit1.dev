/**
 * Public status, the pure part: which checks have a page on exit1.dev/status,
 * what each page should say now, and which changes the website still has to be
 * told about. No HTTP, files, timers or Firestore in here.
 *
 *  - public-status-http.ts      serves the current state (query)
 *  - public-status-notifier.ts  tells the website about changes (command)
 *  - public-status-store.ts     state file and the admin lookup
 */
import { inMaintenance } from './maintenance-wake.js';

/** The four states a public page can be in. */
export type PublicLabel = 'online' | 'offline' | 'unknown' | 'maintenance';

/** Where the signal comes from: our own probe of the site, or the vendor's status feed. */
export type PublicSource = 'probe' | 'vendor_status';

/** publicCurrentStatus from functions/src/public-monitor-blocked.ts, passed in. */
export type CurrentStatusFn = (status: string, lastError: unknown, lastStatusCode?: unknown) => string;

/** The fields read off a check in the in-memory schedule. */
export type PublicCheck = {
  id: string;
  userId?: string;
  name?: string;
  url?: string;
  publicUrl?: string;
  publicSlug?: string | null;
  publicSource?: string | null;
  public?: boolean;
  type?: string;
  disabled?: boolean;
  checkRegion?: string;
  status?: string;
  lastError?: unknown;
  lastStatusCode?: unknown;
  lastChecked?: number;
  lastStatusChange?: number;
  checkFrequency?: number;
  consecutiveFailures?: number;
  maintenanceMode?: boolean;
  maintenanceStartedAt?: number | null;
  maintenanceExpiresAt?: number | null;
  maintenanceScheduledStart?: number | null;
  maintenanceScheduledDuration?: number | null;
  maintenanceRecurring?: unknown;
  maintenanceRecurringActiveUntil?: number | null;
};

/** One page as the runner's memory has it right now. */
export type Observation = {
  slug: string;
  label: PublicLabel;
  lastChecked: number | null;
  /** When the check itself says its state began, if it does. */
  changedAt: number | null;
  intervalSeconds: number;
  source: PublicSource;
  /** What the latest probe result says, whether or not an outage is confirmed. */
  probe: 'ok' | 'refused' | 'failed';
  /**
   * checks.ts raises this only for a failure it believes. It stays flat when
   * the peer saw the site online or the runner's own network was in doubt.
   */
  failures: number;
};

/** What we remember per slug, across restarts. */
export type SlugState = {
  label: PublicLabel;
  /** When `label` began. */
  since: number | null;
  /** The label the website last confirmed for the page, and for the hub list. */
  page: PublicLabel;
  hub: PublicLabel;
  /**
   * A notice went out and was never confirmed. The site may have rendered it
   * all the same, so it is owed one even if the label has gone back to `page`.
   */
  pageOwed: boolean;
  hubOwed: boolean;
  /** When the site last confirmed a notice for this slug. */
  ackedAt: number | null;
  /** When the slug left the public set, null while it is in it. */
  goneAt: number | null;
  /** The current run of failures holds a probe the site refused. */
  refusedInRun: boolean;
  /** Believed, not refused failures in a row since the last refusal, up to 2. */
  realFailures: number;
  /**
   * When the page is owed one more notice, so it picks up the outage history
   * the hourly job writes. Null when none is owed.
   */
  followUpAt: number | null;
};

export type SlugStates = ReadonlyMap<string, SlugState>;

export type Change = { slug: string; hub: boolean };
/** A change plus the label it speaks for, so an ack is booked on what was sent. */
export type PlannedChange = Change & {
  label: PublicLabel;
  /** The due follow-up this notice settles, null when it settles none. */
  followUpAt: number | null;
};

/** Flips between online and unknown reach a page at most this often. */
export const SOFT_DEBOUNCE_MS = 10 * 60_000;
/** A state other than offline must hold this long before the hub list hears of it. */
export const HUB_SETTLE_MS = 10 * 60_000;
export const MAX_CHANGES_PER_REQUEST = 50;
/** Follow-ups go out at this minute of the hour. */
export const FOLLOW_UP_MINUTE = 15;
/**
 * And at least this long after the change. The outage history job starts at
 * minute 5 (publicMonitorsRefresh in cron.ts), so a change has to be a minute
 * ahead of that, or HH:15 comes round before a job that has seen it.
 */
export const FOLLOW_UP_LEAD_MS = 11 * 60_000;
/** Real failures in a row it takes to call a site down that refuses our probes. */
export const FAILURES_AFTER_REFUSAL = 2;
/**
 * After a restart a check keeps its remembered label until its first probe,
 * for at most this long. The Firestore copy the runner boots from can be older
 * than what we already told the website, if the previous process crashed.
 */
export const BOOT_HOLD_MS = 15 * 60_000;
/** A slug that left the public set is remembered this long, in case it returns. */
export const GONE_KEEP_MS = 7 * 24 * 60 * 60_000;

/** What the website's /api/status-refresh accepts as a slug. */
const NOTIFIABLE_SLUG_RE = /^[a-z0-9.-]{1,200}$/;

const positive = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

// ── Which checks, under which slug ─────────────────────────────────────────
//
// hostFromUrl, slugify and assignSlugs mirror buildPublicMonitors in
// functions/src/public-monitors.ts, which does not export them. Keep in step:
// a slug that differs here is a page that never updates.

export function hostFromUrl(url: string): string {
  try {
    const u = new URL(url.includes('://') ? url : `https://${url}`);
    return u.hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0].toLowerCase();
  }
}

export function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

/** publicUrl wins: it is the site the page is about when the probe goes elsewhere. */
function pageUrl(check: PublicCheck): string {
  if (typeof check.publicUrl === 'string' && check.publicUrl.trim()) return check.publicUrl.trim();
  return typeof check.url === 'string' ? check.url : '';
}

/** Flagged checks of this region that could have a page, before the admin filter. */
export function selectCandidates(checks: Iterable<PublicCheck>, region: string): PublicCheck[] {
  const out: PublicCheck[] = [];
  for (const c of checks) {
    if (c.public !== true || c.disabled === true || c.type === 'domain') continue;
    // The schedule only holds this region's checks. Say so here as well, since
    // two regions announcing one slug would undo each other.
    if (c.checkRegion && c.checkRegion !== region) continue;
    if (!c.userId || !pageUrl(c)) continue;
    out.push(c);
  }
  return out;
}

/** Unique slug per check: publicSlug, else the host, with a suffix on a clash. */
export function assignSlugs(checks: readonly PublicCheck[]): Array<{ slug: string; check: PublicCheck }> {
  // The page builder walks a Firestore query, which comes in document id order.
  const ordered = [...checks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const used = new Set<string>();
  return ordered.map((check) => {
    const url = pageUrl(check);
    const explicit = typeof check.publicSlug === 'string' && check.publicSlug.trim() ? slugify(check.publicSlug) : '';
    const name = typeof check.name === 'string' && check.name.trim() ? check.name : hostFromUrl(url);
    const base = explicit || slugify(hostFromUrl(url)) || slugify(name) || check.id;
    let slug = base;
    let n = 2;
    while (used.has(slug)) slug = `${base}-${n++}`;
    used.add(slug);
    return { slug, check };
  });
}

/**
 * The state memory gives a page. `status` only turns offline once an outage is
 * confirmed (checks.ts keeps it online until then). A site that refuses our
 * probes is the exception: its status is offline all along, so one timeout
 * would read as an outage here. `nextState` holds that back.
 *
 * Maintenance follows the window's own times, not `maintenanceMode`, which
 * only changes when the check runs.
 */
export function publicLabel(check: PublicCheck, currentStatus: CurrentStatusFn, now: number): PublicLabel {
  if (inMaintenance(check, now)) return 'maintenance';
  const status = currentStatus(
    typeof check.status === 'string' ? check.status : 'unknown',
    check.lastError,
    check.lastStatusCode,
  );
  // Only DNS checks can be "degraded", and no public page is built on one.
  return status === 'online' || status === 'offline' ? status : 'unknown';
}

function probeResult(check: PublicCheck, currentStatus: CurrentStatusFn): Observation['probe'] {
  if (check.status !== 'offline' && !positive(check.consecutiveFailures)) return 'ok';
  return currentStatus('offline', check.lastError, check.lastStatusCode) === 'unknown' ? 'refused' : 'failed';
}

export function observe(
  checks: readonly PublicCheck[],
  currentStatus: CurrentStatusFn,
  defaultIntervalMinutes: number,
  now: number,
): Observation[] {
  return assignSlugs(checks).map(({ slug, check }) => {
    const label = publicLabel(check, currentStatus, now);
    return {
      slug,
      label,
      lastChecked: positive(check.lastChecked),
      changedAt: positive(label === 'maintenance' ? check.maintenanceStartedAt : check.lastStatusChange),
      intervalSeconds: Math.round((positive(check.checkFrequency) ?? defaultIntervalMinutes) * 60),
      source: check.publicSource === 'vendor_status' ? 'vendor_status' : 'probe',
      probe: probeResult(check, currentStatus),
      failures: positive(check.consecutiveFailures) ?? 0,
    };
  });
}

// ── Following each slug ────────────────────────────────────────────────────

function mustHold(prev: SlugState, obs: Observation, bootAt: number, now: number): boolean {
  if (now - bootAt >= BOOT_HOLD_MS) return false;
  // Maintenance is set by a person and stored at once, so it is never stale.
  if (prev.label === 'maintenance' || obs.label === 'maintenance') return false;
  return obs.lastChecked === null || obs.lastChecked < bootAt;
}

/** Keep count of refusals and real failures in the current run of failures. */
function followRun(prev: SlugState, obs: Observation, before: Observation | undefined): SlugState {
  let { refusedInRun, realFailures } = prev;
  if (obs.probe === 'ok') {
    refusedInRun = false;
    realFailures = 0;
  } else if (obs.probe === 'refused') {
    refusedInRun = true;
    realFailures = 0;
  } else if (before && obs.lastChecked !== before.lastChecked && obs.failures > before.failures) {
    // A new probe that checks.ts believed. Without `before` (just booted) we
    // can not tell, so it does not count.
    realFailures = Math.min(realFailures + 1, FAILURES_AFTER_REFUSAL);
  }
  if (refusedInRun === prev.refusedInRun && realFailures === prev.realFailures) return prev;
  return { ...prev, refusedInRun, realFailures };
}

const realChange = (a: PublicLabel, b: PublicLabel): boolean => a !== b && (a === 'offline' || b === 'offline');

const needsFollowUp = (from: PublicLabel, to: PublicLabel): boolean =>
  realChange(from, to) && from !== 'maintenance' && to !== 'maintenance';

/** The first HH:15 that follows an outage history run which saw the change. */
export function followUpTime(changedAt: number): number {
  const hour = 60 * 60_000;
  const minute = FOLLOW_UP_MINUTE * 60_000;
  return Math.ceil((changedAt + FOLLOW_UP_LEAD_MS - minute) / hour) * hour + minute;
}

function nextState(
  prev: SlugState | undefined,
  obs: Observation,
  before: Observation | undefined,
  bootAt: number,
  now: number,
): SlugState {
  if (!prev) {
    // First sight: the site renders the page from current data anyway.
    return {
      label: obs.label,
      since: obs.changedAt,
      page: obs.label,
      hub: obs.label,
      pageOwed: false,
      hubOwed: false,
      ackedAt: null,
      goneAt: null,
      refusedInRun: obs.probe === 'refused',
      realFailures: 0,
      followUpAt: null,
    };
  }
  const back = followRun(prev.goneAt === null ? prev : { ...prev, goneAt: null }, obs, before);
  const unproven =
    obs.label === 'offline' &&
    back.label !== 'offline' &&
    (back.label === 'unknown' || back.refusedInRun) &&
    back.realFailures < FAILURES_AFTER_REFUSAL;
  const label = unproven ? 'unknown' : obs.label;
  if (label === back.label || mustHold(back, obs, bootAt, now)) return back;
  // The check's own time counts only when it belongs to this change. It does
  // not move when an offline check goes from "refused" to really failing.
  const own = obs.changedAt !== null && obs.changedAt > (back.since ?? 0) && obs.changedAt <= now;
  return {
    ...back,
    label,
    since: own ? obs.changedAt : now,
    // One per slug: a newer outage or recovery moves the one that is owed.
    followUpAt: needsFollowUp(back.label, label) ? followUpTime(now) : back.followUpAt,
  };
}

/**
 * `before` holds the previous observation per slug, empty after a boot.
 * Returns `states` itself when nothing worth remembering changed.
 */
export function followStates(
  states: SlugStates,
  observations: readonly Observation[],
  before: ReadonlyMap<string, Observation>,
  bootAt: number,
  now: number,
): SlugStates {
  const next = new Map<string, SlugState>();
  let changed = false;
  for (const obs of observations) {
    const prev = states.get(obs.slug);
    const state = nextState(prev, obs, before.get(obs.slug), bootAt, now);
    if (state !== prev) changed = true;
    next.set(obs.slug, state);
  }
  for (const [slug, prev] of states) {
    if (next.has(slug)) continue;
    if (prev.goneAt === null) {
      next.set(slug, { ...prev, goneAt: now });
      changed = true;
    } else if (now - prev.goneAt < GONE_KEEP_MS) {
      next.set(slug, prev);
    } else {
      changed = true;
    }
  }
  return changed ? next : states;
}

// ── What to tell the website ───────────────────────────────────────────────

function planOne(slug: string, s: SlugState, now: number): PlannedChange | null {
  if (s.goneAt !== null || !NOTIFIABLE_SLUG_RE.test(slug)) return null;
  const settled = s.since === null || now - s.since >= HUB_SETTLE_MS;
  const hub = s.hubOwed || realChange(s.hub, s.label) || (s.hub !== s.label && settled);
  const page =
    s.pageOwed ||
    realChange(s.page, s.label) ||
    (s.page !== s.label && (s.ackedAt === null || now - s.ackedAt >= SOFT_DEBOUNCE_MS));
  const followUpAt = s.followUpAt !== null && now >= s.followUpAt ? s.followUpAt : null;
  return hub || page || followUpAt !== null ? { slug, hub, label: s.label, followUpAt } : null;
}

/** Everything due now: changes to and from offline first, follow-ups last. */
export function planChanges(states: SlugStates, now: number): PlannedChange[] {
  const urgent: PlannedChange[] = [];
  const rest: PlannedChange[] = [];
  const followUps: PlannedChange[] = [];
  for (const [slug, s] of states) {
    const change = planOne(slug, s, now);
    if (!change) continue;
    if (realChange(s.page, s.label)) urgent.push(change);
    else (change.followUpAt === null ? rest : followUps).push(change);
  }
  return [...urgent, ...rest, ...followUps];
}

export function toBatches<T>(items: readonly T[], size: number = MAX_CHANGES_PER_REQUEST): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function updateEach(
  states: SlugStates,
  batch: readonly PlannedChange[],
  update: (s: SlugState, change: PlannedChange) => SlugState,
): SlugStates {
  const next = new Map(states);
  for (const change of batch) {
    const s = next.get(change.slug);
    if (s) next.set(change.slug, update(s, change));
  }
  return next;
}

/** Book a batch as sent but not confirmed. Done before the request leaves. */
export function markSent(states: SlugStates, batch: readonly PlannedChange[]): SlugStates {
  return updateEach(states, batch, (s, c) => ({ ...s, pageOwed: true, hubOwed: s.hubOwed || c.hub }));
}

/** Book a confirmed batch, on the label that was sent and not the current one. */
export function markAcked(states: SlugStates, batch: readonly PlannedChange[], now: number): SlugStates {
  return updateEach(states, batch, (s, c) => ({
    ...s,
    page: c.label,
    pageOwed: false,
    ackedAt: now,
    // A change during the request moved the follow-up: that one stays owed.
    followUpAt: s.followUpAt === c.followUpAt ? null : s.followUpAt,
    ...(c.hub ? { hub: c.label, hubOwed: false } : {}),
  }));
}

export const RETRY_BASE_MS = 5_000;
export const RETRY_MAX_MS = 60_000;

/** Wait after the nth failure in a row (1-based). */
export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

// ── What the endpoint returns ──────────────────────────────────────────────

export type PublicMonitor = {
  status: PublicLabel;
  lastChecked: number | null;
  statusChangedAt: number | null;
  intervalSeconds: number;
  source: PublicSource;
};

/**
 * After a boot memory starts from Firestore, whose check times can be a day
 * old because unchanged checks are not written. Such a time says nothing about
 * when we last looked, so it stays out until the first probe of this run.
 */
function knownCheckTime(obs: Observation, bootAt: number, now: number): number | null {
  const at = obs.lastChecked;
  if (at === null || at >= bootAt) return at;
  return now - at > 3 * obs.intervalSeconds * 1000 ? null : at;
}

/** The only fields that leave the box. */
export function toPublicMonitors(
  observations: readonly Observation[],
  states: SlugStates,
  bootAt: number,
  now: number,
): Map<string, PublicMonitor> {
  const out = new Map<string, PublicMonitor>();
  for (const obs of observations) {
    const state = states.get(obs.slug);
    out.set(obs.slug, {
      status: state?.label ?? obs.label,
      lastChecked: knownCheckTime(obs, bootAt, now),
      statusChangedAt: state ? state.since : obs.changedAt,
      intervalSeconds: obs.intervalSeconds,
      source: obs.source,
    });
  }
  return out;
}
