/**
 * Scheduled jobs, run on the VPSes instead of as Cloud Functions.
 *
 * These used to be eight onSchedule Cloud Functions. Each run paid a ~3.5s
 * cold start (the whole functions bundle loads per instance), most of their
 * Cloud Run CPU bill, and five Cloud Scheduler jobs beyond the free three.
 * The VPSes are always on and mostly idle, so here the same code costs
 * nothing extra.
 *
 * Both regions run this host. A run is claimed per job per slot through a
 * transaction on `cron_runs/{job}`, so exactly one VPS runs each slot and the
 * other takes over when one is down. The claim carries a lease: a run that
 * dies with its VPS (crash, deploy restart) is picked up by either VPS once
 * the lease expires. A failed run is not retried before its next slot, same
 * as the Cloud Scheduler jobs it replaces.
 *
 * A `perHost` job is the exception: it is about the box itself, so each VPS
 * runs it and claims it on its own doc, `cron_runs/{job}_{owner}`.
 *
 * Firestore cost: one transaction per job per slot per VPS (~120/day), plus
 * one read a minute on the VPS that is waiting out a live lease held by the
 * other.
 *
 * Set VPS_CRON_DISABLED=1 to keep a VPS out of the rotation.
 */
import type { Firestore } from '@google-cloud/firestore';

type JobSpec = {
  name: string;
  /** UTC hours the job runs at; omitted means every hour. */
  hours?: number[];
  /** Minute past the hour. Staggered so jobs don't all start together. */
  minute: number;
  /** How long a claim holds before another VPS may take the slot over. */
  leaseMs: number;
  /** Run on every VPS instead of on one; for jobs about the box itself. */
  perHost?: boolean;
  /** `owner` is this VPS's region id, e.g. `vps-eu-1`. */
  run: (owner: string) => Promise<unknown>;
};

const every6h = [0, 6, 12, 18];
const MIN = 60_000;

// functions/lib has no .d.ts files; types are verified at the source level.
export const JOBS: readonly JobSpec[] = [
  {
    name: 'publicMonitorsRefresh', minute: 5, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/public-monitors.js')).runPublicMonitorsRefresh(),
  },
  {
    name: 'publicChecksStatsRefresh', minute: 15, leaseMs: 15 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/public-stats.js')).runPublicChecksStatsRefresh(),
  },
  {
    name: 'securityMetadataRefresh', hours: every6h, minute: 20, leaseMs: 60 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/security-refresh.js')).runSecurityMetadataRefresh(),
  },
  {
    name: 'domainExpiryCheck', hours: every6h, minute: 40, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/domain-intelligence.js')).runDomainExpiryCheck(),
  },
  {
    name: 'dailySummaryAggregation', hours: [2, 14], minute: 0, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/history.js')).runDailySummaryAggregation(),
  },
  {
    name: 'targetMetadataRefresh', hours: [3], minute: 30, leaseMs: 60 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/target-metadata-refresh.js')).runTargetMetadataRefresh(),
  },
  {
    name: 'bigQueryHistoryPurge', hours: [4], minute: 10, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/history.js')).runBigQueryHistoryPurge(),
  },
  {
    // What deleted accounts left in BigQuery. Comes by every night, works on
    // Sundays. Half an hour after the purge above, so the two never overlap.
    name: 'deletedAccountPurge', hours: [4], minute: 45, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/deleted-account-purge.js')).runDeletedAccountDataPurge(),
  },
  {
    name: 'lifecycleSweep', hours: [7], minute: 0, leaseMs: 60 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/lifecycle.js')).runScheduledLifecycleSweep(),
  },
  {
    // Ends 7-day reverse trials: drops to Free (same enforcement as a lapsed
    // plan) unless Clerk says they pay, then sends the "trial ended" email.
    // Hourly so nobody keeps Nano long past their week.
    name: 'reverseTrialExpiry', minute: 50, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/reverse-trial.js')).runReverseTrialExpiry(),
  },
  {
    // Pauses agent-created accounts left unclaimed for 7 days, deletes them at 30.
    name: 'agentSignupExpiry', hours: [5], minute: 25, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/agent-signup.js')).runAgentSignupExpiry(),
  },
  {
    // Emails when yesterday's cost per service, function or BigQuery query
    // shape jumped, or a free tier is on course to run out; Mondays also send
    // a digest. 08:40 so the billing export has most of yesterday.
    name: 'costWatch', hours: [8], minute: 40, leaseMs: 15 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/cost-watch.js')).runCostWatch(),
  },
  {
    // Custom status page domains: advances pending/verifying domains, expires
    // them at 72h, deletes Cloudflare hostnames 14 days after a disable. The
    // 03:35 run also sweeps owner tiers, orphans and Cloudflare drift.
    // Needs CLOUDFLARE_SAAS_API_TOKEN in the VPS .env.
    name: 'customDomainReconcile', minute: 35, leaseMs: 15 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/custom-domains.js')).runCustomDomainReconcile(),
  },
  {
    // SLA reporting: builds checks.check_sla_daily (complete days 2 h after
    // they end, then today up to now), then refreshes every Pro SLA report's
    // open month in its own time zone and finalizes months whose local end
    // + 2 h has passed. See docs/plans/sla-reporting.md.
    name: 'slaRollup', hours: [2, 8, 14, 20], minute: 10, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/sla-rollup.js')).runSlaRollup(),
  },
  {
    // Reports page: builds checks.check_report_daily (why outages started,
    // false alarms held back, speed). 15 min after slaRollup, and a job of its
    // own so a failure here cannot touch SLA reports or their mail.
    name: 'reportRollup', hours: [2, 8, 14, 20], minute: 25, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/report-rollup.js')).runReportRollup(),
  },
  {
    // Reports page: both tables above up to now, in every hour slaRollup does
    // not run. Moves nothing that SLA reports or their mail look at.
    name: 'hourlyRollup', hours: [0, 1, 3, 4, 5, 6, 7, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 21, 22, 23], minute: 10, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/hourly-rollup.js')).runHourlyRollup(),
  },
  {
    // Sends each SLA report's monthly email once its month is final. Runs 30
    // min after every rollup so every zone (UTC-12 to UTC+14) gets it on the
    // local 1st. Needs SLA_UNSUBSCRIBE_SECRET in the VPS .env.
    name: 'slaMonthlyEmails', hours: [2, 8, 14, 20], minute: 40, leaseMs: 30 * MIN,
    // @ts-expect-error: functions/lib has no .d.ts
    run: async () => (await import('../../functions/lib/sla-email.js')).runSlaMonthlyEmails(),
  },
  {
    // Emails when this box's kernel egress rules (vps/ops) are not loaded, the
    // runner is not the user they match, or their refuse counter rose. Each
    // box has its own rules, so each box runs it. Reads a local file only.
    name: 'egressWatch', hours: [8], minute: 45, leaseMs: 10 * MIN, perHost: true,
    run: async (owner) => (await import('./egress-watch.js')).runEgressWatch(owner),
  },
];

/** Start of the most recent slot at or before `now`, in ms. */
export function latestSlot(spec: Pick<JobSpec, 'hours' | 'minute'>, now: number): number {
  const d = new Date(now);
  const base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), spec.minute);
  for (let back = 0; back <= 48; back++) {
    const t = base - back * 60 * MIN;
    if (t > now) continue;
    if (!spec.hours || spec.hours.includes(new Date(t).getUTCHours())) return t;
  }
  throw new Error(`no slot within 48h for minute ${spec.minute}`);
}

type ClaimDoc = {
  lastSlot?: number;
  status?: 'running' | 'done';
  leaseUntil?: number;
};

type ClaimResult = 'claimed' | 'done' | 'busy' | 'seeded';

/** Pure claim decision, separated out for tests. */
export function decideClaim(doc: ClaimDoc | null, slot: number, now: number): ClaimResult {
  // First sight of a job: mark the current slot done instead of running it,
  // so a fresh deploy doesn't replay every job (the Cloud Function it
  // replaces has most likely already run this slot).
  if (!doc) return 'seeded';
  if (doc.status === 'running' && (doc.leaseUntil ?? 0) > now) return 'busy';
  if ((doc.lastSlot ?? 0) >= slot && doc.status === 'done') return 'done';
  return 'claimed';
}

export function startCronHost(firestore: Firestore, owner: string): () => void {
  if (process.env.VPS_CRON_DISABLED === '1') {
    console.info('[cron] disabled on this VPS (VPS_CRON_DISABLED=1)');
    return () => {};
  }

  const col = firestore.collection('cron_runs');
  // Slots this VPS knows are finished, so it doesn't ask Firestore again.
  const knownDone = new Map<string, number>();
  const running = new Set<string>();
  let stopped = false;
  const docFor = (job: JobSpec) => col.doc(job.perHost ? `${job.name}_${owner}` : job.name);

  const claim = (job: JobSpec, slot: number): Promise<ClaimResult> =>
    firestore.runTransaction(async (tx) => {
      const ref = docFor(job);
      const snap = await tx.get(ref);
      const now = Date.now();
      const decision = decideClaim(snap.exists ? (snap.data() as ClaimDoc) : null, slot, now);
      if (decision === 'seeded') {
        tx.set(ref, { lastSlot: slot, status: 'done', seededAt: now, owner });
      } else if (decision === 'claimed') {
        tx.set(ref, {
          lastSlot: slot, status: 'running', leaseUntil: now + job.leaseMs, owner, startedAt: now,
        }, { merge: true });
      }
      return decision;
    });

  const runJob = async (job: JobSpec, slot: number) => {
    running.add(job.name);
    const startedAt = Date.now();
    let error: string | null = null;
    console.info(`[cron] ${job.name} starting (slot ${new Date(slot).toISOString()})`);
    try {
      await job.run(owner);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      console.error(`[cron] ${job.name} failed:`, err);
    } finally {
      running.delete(job.name);
    }
    const durationMs = Date.now() - startedAt;
    console.info(`[cron] ${job.name} finished in ${Math.round(durationMs / 1000)}s${error ? ' (failed)' : ''}`);
    knownDone.set(job.name, slot);
    try {
      await docFor(job).set({
        status: 'done', leaseUntil: 0, finishedAt: Date.now(), durationMs, lastError: error, owner,
      }, { merge: true });
    } catch (err) {
      // The lease runs out on its own; the worst case is one rerun.
      console.warn(`[cron] ${job.name} could not record completion:`, err);
    }
  };

  const tick = async () => {
    const now = Date.now();
    for (const job of JOBS) {
      if (stopped) return;
      if (running.has(job.name)) continue;
      const slot = latestSlot(job, now);
      if ((knownDone.get(job.name) ?? 0) >= slot) continue;
      let decision: ClaimResult;
      try {
        decision = await claim(job, slot);
      } catch (err) {
        console.warn(`[cron] ${job.name} claim failed, retrying next tick:`, err);
        continue;
      }
      if (decision === 'claimed') {
        void runJob(job, slot);
      } else if (decision === 'done' || decision === 'seeded') {
        knownDone.set(job.name, slot);
        if (decision === 'seeded') console.info(`[cron] ${job.name} seeded at slot ${new Date(slot).toISOString()}`);
      }
      // 'busy': the other VPS holds a live lease; ask again next tick.
    }
  };

  const timer = setInterval(() => {
    tick().catch((err) => console.warn('[cron] tick failed:', err));
  }, MIN);
  console.info(`[cron] host started for ${JOBS.length} jobs as ${owner}`);

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
