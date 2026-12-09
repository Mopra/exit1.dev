// Self-connectivity guard for the peer confirmation gate.
//
// Problem (2026-12-09, vps-eu-1): the runner lost its own network for about
// 8 minutes. Every probe failed, and so did every call to the peer region.
// An unreachable peer used to mean "fall back to alerting alone", so the box
// that was itself offline sent false DOWN alerts for healthy targets.
//
// Rule: a DOWN that the peer could not confirm because the call itself failed
// (timeout, transport error, open circuit) is only trusted when this runner
// can show that its own network works. We ask a few well-known anchors, at
// boot and then on a timer, so the answer exists before the first check fails.
//
//   anchors unreachable             -> defer: we are the one who is offline
//   anchors back for under a hold   -> defer: the network is still flapping
//   this check's peer call only
//   just started failing (grace)    -> defer: too early to tell who is at fault
//   anchors healthy, grace over     -> proceed: the peer region is down, alert alone
//
// "Defer" means the caller treats the probe as if it did not happen (failure
// counter held flat, status unchanged), the same as a peer that answered
// "online". The next probe is the retry.
//
// Bounds, so a broken guard can never silence alerts for good:
//   - A trouble period starts at the first unhealthy anchor probe and ends
//     only after the anchors stayed healthy for a full hold. Self-offline
//     deferral stops SELF_OFFLINE_MAX_DEFER_MS into the period, however the
//     anchors flap in between. Anchors that never worked (blocked egress)
//     hit the same cap, counted from boot.
//   - The grace is per check and starts at that check's first deferral. Only
//     a real peer verdict for that check, or a successful probe of it, clears
//     it. Other checks and HTTP error answers from the peer do not.
//   - Any internal error means "proceed".
//
// The guard is inert until startSelfConnectivityMonitor() is called. Only the
// VPS runner calls it. In Cloud Functions no timer and no socket is ever
// created and evaluateUnconfirmedDown() always answers "proceed".
//
// Cost: no Firestore, no BigQuery. Three TCP connects per
// SELF_CONNECTIVITY_PROBE_INTERVAL_MS per runner, plus at most three per
// SELF_CONNECTIVITY_CACHE_MS while peer calls are failing.
//
// The decision logic is pure (state in, state out) and tested in
// __tests__/self-connectivity.test.ts. The socket code sits at the bottom.

import net from 'node:net';
import { logger } from 'firebase-functions/v2';
import { CONFIG } from './config.js';

export type SelfConnectivityState = {
  /** Last time the anchors were reachable. null = never since start. */
  lastHealthyAt: number | null;
  /** Last time the anchors were NOT reachable. */
  lastUnhealthyAt: number | null;
  /** Start of the current unhealthy stretch. null = healthy at the last probe. */
  unhealthySince: number | null;
  /** Start of the current healthy stretch. null = unhealthy at the last probe, or no probe yet. */
  healthySince: number | null;
  /**
   * Start of the current trouble period: the first unhealthy probe since the
   * anchors last stayed healthy for a full hold. The hard cap counts from here.
   */
  troubleSince: number | null;
};

export type SelfConnectivityLimits = {
  /** Healthy stretch needed to end a trouble period. Deferral continues meanwhile. */
  holdMs: number;
  /** Longest trouble period we believe before failing open. */
  maxDeferMs: number;
  /** Per check: defer this long from the check's first deferral. */
  peerGraceMs: number;
};

export type DeferReason = 'self_offline' | 'self_recovering' | 'peer_outage_grace';

/** Per check: when its peer call first went unanswered, and when it last did. */
export type GraceEntry = { startedAt: number; lastSeenAt: number };
export type GraceMap = Map<string, GraceEntry>;

export type PeerOutcome = { reachable: boolean; error: string | null };

export function initialSelfConnectivityState(): SelfConnectivityState {
  return {
    lastHealthyAt: null,
    lastUnhealthyAt: null,
    unhealthySince: null,
    healthySince: null,
    troubleSince: null,
  };
}

// Peer outcomes that are not a failed transport: the peer (or a proxy in
// front of it) sent an HTTP answer, or the call was never made for a
// configuration reason. These keep the old behaviour (count the failure).
// They are NOT a verdict either, so they never clear a check's grace.
const NON_TRANSPORT_ERRORS = [
  'peer_url_not_configured',
  'peer_secret_not_configured',
  'peer_rate_limited',
  'peer_self_disabled',
  'peer_returned_invalid_status',
];

/**
 * True when the peer call failed without any answer from the peer: timeout,
 * connection error, DNS failure, or the open circuit breaker.
 */
export function isPeerTransportFailure(peer: PeerOutcome | null): boolean {
  if (!peer || peer.reachable) return false;
  const error = peer.error ?? '';
  if (NON_TRANSPORT_ERRORS.includes(error)) return false;
  // "peer_http_502:..." means something answered with an HTTP status.
  if (error.startsWith('peer_http_')) return false;
  return true;
}

/** Healthy when at least `minHealthy` anchors accepted a connection. */
export function anchorsHealthy(results: boolean[], minHealthy: number): boolean {
  return results.filter(Boolean).length >= minHealthy;
}

/** A healthy stretch long enough to end the trouble period. */
function healthyForAHold(
  state: SelfConnectivityState,
  now: number,
  limits: Pick<SelfConnectivityLimits, 'holdMs'>,
): boolean {
  return state.healthySince !== null && now - state.healthySince >= limits.holdMs;
}

export function recordAnchorResult(
  state: SelfConnectivityState,
  healthy: boolean,
  now: number,
  limits: Pick<SelfConnectivityLimits, 'holdMs'>,
): SelfConnectivityState {
  if (healthy) {
    const healthySince = state.healthySince ?? now;
    const next = { ...state, lastHealthyAt: now, unhealthySince: null, healthySince };
    // One healthy probe does not end the period: only a sustained stretch.
    if (next.troubleSince !== null && now - healthySince >= limits.holdMs) {
      next.troubleSince = null;
    }
    return next;
  }
  // The previous period is over if the anchors had been healthy for a full
  // hold before this probe, even when no probe landed to record that.
  const previousPeriodOver = healthyForAHold(state, now, limits);
  return {
    ...state,
    lastUnhealthyAt: now,
    unhealthySince: state.unhealthySince ?? now,
    healthySince: null,
    troubleSince: previousPeriodOver ? now : (state.troubleSince ?? now),
  };
}

/**
 * What the anchors say about this runner's own network right now.
 * null = no reason to doubt it (or the trouble period ran past the hard cap
 * and is no longer believed).
 */
export function selfVerdict(
  state: SelfConnectivityState,
  now: number,
  limits: Pick<SelfConnectivityLimits, 'holdMs' | 'maxDeferMs'>,
): 'self_offline' | 'self_recovering' | null {
  if (state.troubleSince === null) return null;
  if (healthyForAHold(state, now, limits)) return null;
  if (now - state.troubleSince > limits.maxDeferMs) return null;
  return state.unhealthySince !== null ? 'self_offline' : 'self_recovering';
}

/**
 * Decide what to do with one check's DOWN, given the result of its peer call.
 * Returns the reason to defer, or null to proceed. Updates `grace` in place.
 */
export function decideForCheck(
  state: SelfConnectivityState,
  grace: GraceMap,
  checkId: string,
  peer: PeerOutcome,
  now: number,
  limits: SelfConnectivityLimits,
): DeferReason | null {
  if (peer.reachable) {
    // A real verdict for this check. Nothing else ends its grace early.
    grace.delete(checkId);
    return null;
  }
  if (!isPeerTransportFailure(peer)) return null;

  const entry = grace.get(checkId);
  const startedAt = entry?.startedAt ?? now;
  grace.set(checkId, { startedAt, lastSeenAt: now });

  const self = selfVerdict(state, now, limits);
  if (self) return self;
  if (now - startedAt < limits.peerGraceMs) return 'peer_outage_grace';
  return null;
}

/**
 * Keep the per-check map bounded: drop entries not touched for `ttlMs`
 * (deleted or disabled checks), then the oldest ones beyond `maxEntries`.
 */
export function pruneGrace(grace: GraceMap, now: number, ttlMs: number, maxEntries: number): void {
  for (const [id, entry] of grace) {
    if (now - entry.lastSeenAt > ttlMs) grace.delete(id);
  }
  if (grace.size <= maxEntries) return;
  // Map iterates in insertion order, so the first keys are the oldest.
  for (const id of grace.keys()) {
    if (grace.size <= maxEntries) break;
    grace.delete(id);
  }
}

// ── Anchor prober (single flight + short cache, connect injected) ───────────

export type Anchor = { host: string; port: number };
export type ConnectFn = (host: string, port: number, timeoutMs: number) => Promise<boolean>;

export function createAnchorProber(opts: {
  anchors: Anchor[];
  minHealthy: number;
  timeoutMs: number;
  cacheMs: number;
  connect: ConnectFn;
  /** Called once per real probe, never for a cached answer. */
  onResult?: (healthy: boolean, at: number) => void;
  now?: () => number;
}): { probe: (options?: { force?: boolean }) => Promise<boolean> } {
  const clock = opts.now ?? Date.now;
  let cached: { at: number; healthy: boolean } | null = null;
  let inFlight: Promise<boolean> | null = null;

  const run = async (): Promise<boolean> => {
    const results = await Promise.all(
      opts.anchors.map((a) => opts.connect(a.host, a.port, opts.timeoutMs).catch(() => false)),
    );
    const healthy = anchorsHealthy(results, opts.minHealthy);
    const at = clock();
    cached = { at, healthy };
    opts.onResult?.(healthy, at);
    return healthy;
  };

  return {
    probe(options) {
      if (!options?.force && cached && clock() - cached.at < opts.cacheMs) {
        return Promise.resolve(cached.healthy);
      }
      if (!inFlight) {
        inFlight = run().finally(() => {
          inFlight = null;
        });
      }
      return inFlight;
    },
  };
}

// ── Stateful wrapper (module state + sockets) ───────────────────────────────

/**
 * Anchors: three unrelated anycast networks, by address so the probe does not
 * depend on DNS. TCP 443 because the runner's egress rules allow it for all
 * public addresses and none of these rate-limit a bare connect.
 */
const ANCHORS: Anchor[] = [
  { host: '1.1.1.1', port: 443 }, // Cloudflare
  { host: '8.8.8.8', port: 443 }, // Google
  { host: '9.9.9.9', port: 443 }, // Quad9
];
const MIN_HEALTHY_ANCHORS = 2;
const GRACE_PRUNE_EVERY_MS = 10 * 60_000;

let state: SelfConnectivityState = initialSelfConnectivityState();
const graceByCheck: GraceMap = new Map();
let prober: ReturnType<typeof createAnchorProber> | null = null;
let monitorTimer: ReturnType<typeof setInterval> | null = null;
let lastLoggedSelf: 'self_offline' | 'self_recovering' | null = null;
let lastGracePruneAt = 0;

function limits(): SelfConnectivityLimits {
  return {
    holdMs: CONFIG.SELF_OFFLINE_HOLD_MS,
    maxDeferMs: CONFIG.SELF_OFFLINE_MAX_DEFER_MS,
    peerGraceMs: CONFIG.PEER_OUTAGE_GRACE_MS,
  };
}

const tcpConnect: ConnectFn = (host, port, timeoutMs) =>
  new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });

/** One log line per change of the box-wide verdict, not one per check. */
function logSelfVerdictChange(now: number): void {
  const verdict = selfVerdict(state, now, limits());
  if (verdict === lastLoggedSelf) return;
  if (verdict === 'self_offline') {
    logger.warn('[self-connectivity] anchors unreachable: this runner looks offline, deferring DOWN verdicts whose peer call fails');
  } else if (verdict === 'self_recovering') {
    logger.info('[self-connectivity] anchors reachable again, still deferring until they stay up');
  } else if (state.troubleSince !== null && state.unhealthySince !== null) {
    logger.warn('[self-connectivity] anchors unreachable past the hard cap: no longer deferring');
  } else {
    logger.info('[self-connectivity] own network verified');
  }
  lastLoggedSelf = verdict;
}

/**
 * Arm the guard: probe the anchors now and then on a timer. Call once, from
 * the VPS runner only. Never call this from a Cloud Function. Returns a stop
 * function for shutdown. Calling it twice is a no-op.
 */
export function startSelfConnectivityMonitor(): () => void {
  if (prober) return stopSelfConnectivityMonitor;
  const active = createAnchorProber({
    anchors: ANCHORS,
    minHealthy: MIN_HEALTHY_ANCHORS,
    timeoutMs: CONFIG.SELF_CONNECTIVITY_PROBE_TIMEOUT_MS,
    cacheMs: CONFIG.SELF_CONNECTIVITY_CACHE_MS,
    connect: tcpConnect,
    onResult: (healthy, at) => {
      state = recordAnchorResult(state, healthy, at, limits());
      logSelfVerdictChange(at);
    },
  });
  prober = active;
  void active.probe({ force: true }).catch(() => undefined);
  monitorTimer = setInterval(() => {
    void active.probe({ force: true }).catch(() => undefined);
  }, CONFIG.SELF_CONNECTIVITY_PROBE_INTERVAL_MS);
  monitorTimer.unref();
  return stopSelfConnectivityMonitor;
}

/**
 * Stops the timer only. The guard stays armed and probes on demand, so checks
 * still draining during shutdown keep their protection.
 */
export function stopSelfConnectivityMonitor(): void {
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = null;
}

/**
 * Called by the peer confirmation gate with the result of every peer call.
 * Returns why the DOWN must be deferred, or null when it may proceed.
 * Never throws: on any internal error it returns null, which is the old
 * behaviour (alert alone). Always null when the monitor was never started.
 */
export async function evaluateUnconfirmedDown(
  checkId: string,
  peer: PeerOutcome | null,
): Promise<DeferReason | null> {
  try {
    const active = prober;
    if (!active || !peer) return null;

    // Refresh the anchors when the last answer is older than the cache: a
    // failed peer call is the moment the timer's answer matters most.
    if (isPeerTransportFailure(peer)) await active.probe();

    const now = Date.now();
    const hadEntry = graceByCheck.has(checkId);
    const reason = decideForCheck(state, graceByCheck, checkId, peer, now, limits());
    if (reason === 'peer_outage_grace' && !hadEntry) {
      logger.info(`[self-connectivity] ${checkId}: peer call failed, own network fine, deferring for the grace period`);
    }
    if (now - lastGracePruneAt > GRACE_PRUNE_EVERY_MS) {
      lastGracePruneAt = now;
      pruneGrace(graceByCheck, now, CONFIG.PEER_OUTAGE_GRACE_ENTRY_TTL_MS, CONFIG.PEER_OUTAGE_GRACE_MAX_ENTRIES);
    }
    return reason;
  } catch (err) {
    logger.warn(`[self-connectivity] guard failed, not deferring: ${String(err)}`);
    return null;
  }
}

/** A successful probe of the check ends its grace. Cheap: one Map delete. */
export function clearUnconfirmedDown(checkId: string): void {
  if (graceByCheck.size > 0) graceByCheck.delete(checkId);
}

/** Read-only view for the runner's /health endpoint. */
export function getSelfConnectivitySnapshot(): SelfConnectivityState & {
  monitoring: boolean;
  verdict: 'self_offline' | 'self_recovering' | null;
  checksInGraceTracking: number;
} {
  return {
    ...state,
    monitoring: prober !== null,
    verdict: selfVerdict(state, Date.now(), limits()),
    checksInGraceTracking: graceByCheck.size,
  };
}
