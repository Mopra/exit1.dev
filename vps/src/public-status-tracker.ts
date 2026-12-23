/**
 * Holds the current public status in memory. `refresh()` is the one place it
 * changes: it reads the schedule, filters to admin owners and follows each
 * slug's label. The endpoint and the notifier both work from what it holds, so
 * the site never reads something other than what it was told about.
 *
 * Cost: one users doc read per owner per hour per region (one owner today, so
 * 24 reads a day in EU and none in US). Nothing is read per request.
 */
import {
  followStates,
  observe,
  selectCandidates,
  toPublicMonitors,
  type CurrentStatusFn,
  type Observation,
  type PublicCheck,
  type PublicMonitor,
  type SlugState,
  type SlugStates,
} from './public-status.js';

export const OWNERS_REFRESH_MS = 60 * 60_000;
export const OWNERS_RETRY_MS = 15_000;
/** A Firestore read has no deadline of its own and can hang for minutes. */
export const OWNERS_TIMEOUT_MS = 20_000;
/** Wait when the lookup worked but found no admin at all. */
export const OWNERS_NONE_RETRY_MS = 10 * 60_000;

export interface TrackerOptions {
  region: string;
  getChecks: () => Iterable<PublicCheck>;
  currentStatus: CurrentStatusFn;
  defaultIntervalMinutes: number;
  loadAdminOwners: (userIds: string[]) => Promise<Set<string>>;
  now?: () => number;
  ownersTimeoutMs?: number;
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type Snapshot = { generatedAt: number; monitors: ReadonlyMap<string, PublicMonitor> };

export function createPublicStatusTracker(opts: TrackerOptions) {
  const now = opts.now ?? Date.now;
  let bootAt = now();
  let started = false;
  let states: SlugStates = new Map();
  let snapshot: Snapshot | null = null;
  let before: ReadonlyMap<string, Observation> = new Map();

  let admins = new Set<string>();
  let asked = new Set<string>();
  let nextLookupAt = 0;
  let lookup: Promise<void> | null = null;

  async function lookUpOwners(owners: string[]): Promise<void> {
    asked = new Set(owners);
    try {
      const found = await withTimeout(opts.loadAdminOwners(owners), opts.ownersTimeoutMs ?? OWNERS_TIMEOUT_MS);
      if (found.size === 0) {
        // Far more likely a lost admin flag than every page being withdrawn.
        // The hourly page builder refuses to act on this as well.
        nextLookupAt = now() + OWNERS_NONE_RETRY_MS;
        console.warn('[public-status] no owner of a public check has admin: true, keeping the last answer');
        return;
      }
      admins = found;
      nextLookupAt = now() + OWNERS_REFRESH_MS;
    } catch (err) {
      nextLookupAt = now() + OWNERS_RETRY_MS;
      console.warn('[public-status] admin lookup failed, keeping the last answer:', (err as Error)?.message);
    }
  }

  /** Hourly, sooner after a failure, and at once for an owner not seen before. */
  const ownersDue = (owners: string[]): boolean =>
    owners.length > 0 && (now() >= nextLookupAt || owners.some((o) => !asked.has(o)));

  /** Bring the snapshot up to date with memory. Synchronous and cheap. */
  function refresh(): void {
    if (!started) return;
    const candidates = selectCandidates(opts.getChecks(), opts.region);
    const owners = [...new Set(candidates.map((c) => c.userId as string))];
    if (!lookup && ownersDue(owners)) {
      lookup = lookUpOwners(owners).finally(() => {
        lookup = null;
      });
    }
    // Until the owners are known an empty list would be a lie.
    if (owners.length > 0 && admins.size === 0) return;

    const t = now();
    const observations = observe(
      candidates.filter((c) => admins.has(c.userId as string)),
      opts.currentStatus,
      opts.defaultIntervalMinutes,
      t,
    );
    states = followStates(states, observations, before, bootAt, t);
    before = new Map(observations.map((o) => [o.slug, o]));
    snapshot = { generatedAt: t, monitors: toPublicMonitors(observations, states, bootAt, t) };
  }

  return {
    /**
     * Call once the schedule is loaded. `remembered` is the state file's
     * content. If this throws, the next refresh() picks up from here.
     */
    async start(remembered: ReadonlyMap<string, SlugState> | null): Promise<void> {
      if (remembered) states = remembered;
      bootAt = now();
      started = true;
      refresh();
      if (lookup) {
        await lookup;
        refresh();
      }
    },
    refresh,
    /** Null until the schedule and the owners are known. */
    getSnapshot: (): Snapshot | null => snapshot,
    getStates: (): SlugStates => states,
    /** The notifier books what it sent and what was confirmed. */
    setStates(next: SlugStates): void {
      states = next;
    },
  };
}

export type PublicStatusTracker = ReturnType<typeof createPublicStatusTracker>;
