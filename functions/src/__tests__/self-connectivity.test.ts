import test from "node:test";
import assert from "node:assert/strict";

import {
  anchorsHealthy,
  clearUnconfirmedDown,
  createAnchorProber,
  decideForCheck,
  evaluateUnconfirmedDown,
  getSelfConnectivitySnapshot,
  initialSelfConnectivityState,
  isPeerTransportFailure,
  pruneGrace,
  recordAnchorResult,
  selfVerdict,
  type GraceMap,
  type SelfConnectivityLimits,
  type SelfConnectivityState,
} from "../self-connectivity";

// Nothing here opens a socket: the decision logic is pure and the prober
// takes an injected connect function.

const SEC = 1_000;
const MIN = 60_000;
const LIMITS: SelfConnectivityLimits = {
  holdMs: 3 * MIN,
  maxDeferMs: 30 * MIN,
  peerGraceMs: 2 * MIN,
};
const T0 = 1_800_000_000_000;

const TIMEOUT = { reachable: false, error: "The operation was aborted due to timeout" };
const CIRCUIT_OPEN = { reachable: false, error: "circuit_open" };
const HTTP_502 = { reachable: false, error: "peer_http_502:bad gateway" };
const PEER_ANSWERED = { reachable: true, error: null };

/** Feed anchor probes every 30s over [from, to], like the runner's timer. */
function probeEvery30s(
  state: SelfConnectivityState,
  from: number,
  to: number,
  healthy: boolean,
): SelfConnectivityState {
  let s = state;
  for (let t = from; t <= to; t += 30 * SEC) s = recordAnchorResult(s, healthy, t, LIMITS);
  return s;
}

/** A runner that has been up for a while with a working network. */
const healthyRunner = (): SelfConnectivityState =>
  probeEvery30s(initialSelfConnectivityState(), T0 - 10 * MIN, T0 - 30 * SEC, true);

// ── Which peer failures count as "no answer at all" ────────────────────────

test("timeouts, connection errors and the open circuit are transport failures", () => {
  assert.equal(isPeerTransportFailure(TIMEOUT), true);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "fetch failed" }), true);
  assert.equal(isPeerTransportFailure(CIRCUIT_OPEN), true);
  assert.equal(isPeerTransportFailure({ reachable: false, error: null }), true);
});

test("an HTTP answer, or a call never made, is not a transport failure", () => {
  assert.equal(isPeerTransportFailure(null), false);
  assert.equal(isPeerTransportFailure(PEER_ANSWERED), false);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "peer_rate_limited" }), false);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "peer_self_disabled" }), false);
  assert.equal(isPeerTransportFailure(HTTP_502), false);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "peer_http_401:unauthorized" }), false);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "peer_returned_invalid_status" }), false);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "peer_url_not_configured" }), false);
  assert.equal(isPeerTransportFailure({ reachable: false, error: "peer_secret_not_configured" }), false);
});

test("anchors are healthy when enough of them answer", () => {
  assert.equal(anchorsHealthy([true, true, true], 2), true);
  assert.equal(anchorsHealthy([true, false, true], 2), true);
  assert.equal(anchorsHealthy([true, false, false], 2), false);
  assert.equal(anchorsHealthy([false, false, false], 2), false);
});

// ── The incident: this runner lost its own network ─────────────────────────

test("peer call fails and anchors are unreachable: defer, we are offline", () => {
  const grace: GraceMap = new Map();
  const s = recordAnchorResult(healthyRunner(), false, T0, LIMITS);
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0, LIMITS), "self_offline");
});

test("stays deferred for the whole of an 8 minute outage, for every check", () => {
  const grace: GraceMap = new Map();
  let s = healthyRunner();
  for (let t = T0; t <= T0 + 8 * MIN; t += 30 * SEC) {
    s = recordAnchorResult(s, false, t, LIMITS);
    for (const id of ["a", "b", "c"]) {
      assert.equal(decideForCheck(s, grace, id, TIMEOUT, t, LIMITS), "self_offline");
      assert.equal(decideForCheck(s, grace, id, CIRCUIT_OPEN, t, LIMITS), "self_offline");
    }
  }
});

test("no baseline after boot with anchors down: defer, do not fall back to the grace", () => {
  // Restart (deploy) followed by a network loss: there has never been a
  // healthy probe. This is the incident again and must not alert at minute 3.
  const grace: GraceMap = new Map();
  let s = initialSelfConnectivityState();
  for (let t = T0; t <= T0 + 8 * MIN; t += 30 * SEC) {
    s = recordAnchorResult(s, false, t, LIMITS);
    assert.equal(s.lastHealthyAt, null);
    assert.equal(decideForCheck(s, grace, "a", TIMEOUT, t, LIMITS), "self_offline");
  }
});

test("anchors that never work (blocked egress) stop deferring at the hard cap", () => {
  const grace: GraceMap = new Map();
  let s = recordAnchorResult(initialSelfConnectivityState(), false, T0, LIMITS);
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0, LIMITS), "self_offline");
  s = probeEvery30s(s, T0 + 30 * SEC, T0 + LIMITS.maxDeferMs, false);
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0 + LIMITS.maxDeferMs, LIMITS), "self_offline");

  const pastCap = T0 + LIMITS.maxDeferMs + 30 * SEC;
  s = recordAnchorResult(s, false, pastCap, LIMITS);
  assert.equal(selfVerdict(s, pastCap, LIMITS), null);
  // Check "a" used up its grace long ago, and a new check gets only the grace.
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, pastCap, LIMITS), null);
  assert.equal(decideForCheck(s, grace, "new", TIMEOUT, pastCap, LIMITS), "peer_outage_grace");
  assert.equal(decideForCheck(s, grace, "new", TIMEOUT, pastCap + LIMITS.peerGraceMs, LIMITS), null);
});

test("network comes back: keeps deferring until it stayed up for a full hold", () => {
  const grace: GraceMap = new Map();
  let s = recordAnchorResult(healthyRunner(), false, T0, LIMITS);

  const back = T0 + 30 * SEC;
  s = recordAnchorResult(s, true, back, LIMITS);
  assert.equal(decideForCheck(s, grace, "late", TIMEOUT, back, LIMITS), "self_recovering");

  const almost = back + LIMITS.holdMs - 30 * SEC;
  s = probeEvery30s(s, back + 30 * SEC, almost, true);
  assert.equal(decideForCheck(s, grace, "late", TIMEOUT, almost, LIMITS), "self_recovering");

  const held = back + LIMITS.holdMs;
  s = recordAnchorResult(s, true, held, LIMITS);
  assert.equal(s.troubleSince, null);
  assert.equal(selfVerdict(s, held, LIMITS), null);
});

test("flapping anchors hit the hard cap: single healthy probes do not restart it", () => {
  const grace: GraceMap = new Map();
  let s = healthyRunner();
  let lastDeferredAt = 0;
  // 90s down, 30s up, repeated for an hour. No healthy stretch reaches the hold.
  for (let t = T0; t <= T0 + 60 * MIN; t += 30 * SEC) {
    const healthy = ((t - T0) / (30 * SEC)) % 4 === 3;
    s = recordAnchorResult(s, healthy, t, LIMITS);
    assert.equal(s.troubleSince, T0);
    const verdict = decideForCheck(s, grace, `check-${t}`, TIMEOUT, t, LIMITS);
    if (verdict === "self_offline" || verdict === "self_recovering") lastDeferredAt = t;
    if (t - T0 > LIMITS.maxDeferMs) assert.equal(selfVerdict(s, t, LIMITS), null);
  }
  assert.equal(lastDeferredAt, T0 + LIMITS.maxDeferMs);
});

test("after the cap, a sustained healthy stretch re-arms the guard", () => {
  let s = healthyRunner();
  s = probeEvery30s(s, T0, T0 + 40 * MIN, false);
  assert.equal(selfVerdict(s, T0 + 40 * MIN, LIMITS), null);

  const up = T0 + 41 * MIN;
  s = probeEvery30s(s, up, up + LIMITS.holdMs, true);
  assert.equal(s.troubleSince, null);

  const downAgain = up + LIMITS.holdMs + 30 * SEC;
  s = recordAnchorResult(s, false, downAgain, LIMITS);
  assert.equal(s.troubleSince, downAgain);
  assert.equal(selfVerdict(s, downAgain, LIMITS), "self_offline");
});

test("without the timer, a long healthy gap still ends the old trouble period", () => {
  // Only on-demand probes: one unhealthy, one healthy, then nothing for an hour.
  let s = recordAnchorResult(initialSelfConnectivityState(), false, T0, LIMITS);
  s = recordAnchorResult(s, true, T0 + 30 * SEC, LIMITS);
  assert.equal(selfVerdict(s, T0 + 60 * MIN, LIMITS), null);
  // A new outage then starts a new period instead of landing past the old cap.
  s = recordAnchorResult(s, false, T0 + 60 * MIN, LIMITS);
  assert.equal(s.troubleSince, T0 + 60 * MIN);
  assert.equal(selfVerdict(s, T0 + 60 * MIN, LIMITS), "self_offline");
});

// ── The other side: the peer region is really down ─────────────────────────

test("peer unreachable with anchors healthy: grace, then alert alone for good", () => {
  const grace: GraceMap = new Map();
  const s = healthyRunner();
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0, LIMITS), "peer_outage_grace");
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0 + LIMITS.peerGraceMs - 1, LIMITS), "peer_outage_grace");
  for (let t = T0 + LIMITS.peerGraceMs; t <= T0 + 60 * MIN; t += 30 * SEC) {
    assert.equal(decideForCheck(s, grace, "a", TIMEOUT, t, LIMITS), null);
  }
});

test("per-check grace expires while other checks keep getting peer answers", () => {
  // Check "stuck" always times out at the peer. Other checks get verdicts all
  // the time. That must not hand "stuck" a fresh grace on every probe.
  const grace: GraceMap = new Map();
  const s = healthyRunner();
  const verdicts: Array<string | null> = [];
  for (let t = T0; t <= T0 + 5 * MIN; t += 30 * SEC) {
    assert.equal(decideForCheck(s, grace, "other-1", PEER_ANSWERED, t, LIMITS), null);
    verdicts.push(decideForCheck(s, grace, "stuck", TIMEOUT, t, LIMITS));
    assert.equal(decideForCheck(s, grace, "other-2", PEER_ANSWERED, t + 1, LIMITS), null);
  }
  assert.deepEqual(verdicts.slice(0, 4), Array(4).fill("peer_outage_grace"));
  assert.deepEqual(verdicts.slice(4), Array(verdicts.length - 4).fill(null));
});

test("peer_http answers do not clear the grace", () => {
  const grace: GraceMap = new Map();
  const s = healthyRunner();
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0, LIMITS), "peer_outage_grace");
  // An HTTP error answer is not a transport failure (proceed) and not a verdict.
  assert.equal(decideForCheck(s, grace, "a", HTTP_502, T0 + 30 * SEC, LIMITS), null);
  assert.equal(grace.get("a")?.startedAt, T0);
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0 + LIMITS.peerGraceMs, LIMITS), null);
});

test("circuit half-open cycle against a peer answering 502: grace still runs out", () => {
  // Peer crashed behind its proxy. The circuit is open, and every 60s one
  // half-open call gets a 502 and re-opens it. Deferral must end after the
  // grace instead of being renewed by each 502.
  const grace: GraceMap = new Map();
  const s = healthyRunner();
  const deferred: number[] = [];
  for (let t = T0; t <= T0 + 20 * MIN; t += 30 * SEC) {
    const halfOpenCall = (t - T0) % (60 * SEC) === 0 && t !== T0;
    const verdict = decideForCheck(s, grace, "a", halfOpenCall ? HTTP_502 : CIRCUIT_OPEN, t, LIMITS);
    if (verdict !== null) deferred.push(t - T0);
  }
  assert.deepEqual(deferred, [0, 30 * SEC, 90 * SEC]);
});

test("a real peer verdict for the check clears its grace", () => {
  const grace: GraceMap = new Map();
  const s = healthyRunner();
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0, LIMITS), "peer_outage_grace");
  assert.equal(decideForCheck(s, grace, "a", PEER_ANSWERED, T0 + 30 * SEC, LIMITS), null);
  assert.equal(grace.has("a"), false);
  // Hours later an unrelated blip gets a grace of its own.
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0 + 180 * MIN, LIMITS), "peer_outage_grace");
});

test("time spent deferred as self-offline counts against the check's grace", () => {
  const grace: GraceMap = new Map();
  let s = recordAnchorResult(healthyRunner(), false, T0, LIMITS);
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0, LIMITS), "self_offline");
  // Network back and held; the peer region is still unreachable.
  s = probeEvery30s(s, T0 + 30 * SEC, T0 + 30 * SEC + LIMITS.holdMs, true);
  assert.equal(decideForCheck(s, grace, "a", TIMEOUT, T0 + 4 * MIN, LIMITS), null);
});

test("healthy runner, healthy peer: nothing to defer and nothing tracked", () => {
  const grace: GraceMap = new Map();
  assert.equal(decideForCheck(healthyRunner(), grace, "a", PEER_ANSWERED, T0, LIMITS), null);
  assert.equal(grace.size, 0);
});

// ── The per-check map stays bounded ────────────────────────────────────────

test("pruneGrace drops stale entries, then the oldest beyond the size bound", () => {
  const grace: GraceMap = new Map();
  grace.set("stale", { startedAt: T0, lastSeenAt: T0 });
  for (let i = 0; i < 5; i++) grace.set(`fresh-${i}`, { startedAt: T0 + 50 * MIN, lastSeenAt: T0 + 59 * MIN });

  pruneGrace(grace, T0 + 60 * MIN, 30 * MIN, 100);
  assert.deepEqual([...grace.keys()], ["fresh-0", "fresh-1", "fresh-2", "fresh-3", "fresh-4"]);

  pruneGrace(grace, T0 + 60 * MIN, 30 * MIN, 2);
  assert.deepEqual([...grace.keys()], ["fresh-3", "fresh-4"]);
});

// ── Anchor prober: single flight and cache, with an injected connect ───────

function fakeProber(results: () => boolean[]) {
  let clock = T0;
  let calls = 0;
  const pending: Array<() => void> = [];
  const seen: Array<{ healthy: boolean; at: number }> = [];
  const prober = createAnchorProber({
    anchors: [
      { host: "192.0.2.1", port: 443 },
      { host: "192.0.2.2", port: 443 },
      { host: "192.0.2.3", port: 443 },
    ],
    minHealthy: 2,
    timeoutMs: 3 * SEC,
    cacheMs: 5 * SEC,
    connect: (host) => {
      calls++;
      const index = Number(host.slice(-1)) - 1;
      return new Promise<boolean>((resolve) => pending.push(() => resolve(results()[index])));
    },
    onResult: (healthy, at) => seen.push({ healthy, at }),
    now: () => clock,
  });
  return {
    prober,
    seen,
    calls: () => calls,
    advance: (ms: number) => { clock += ms; },
    release: () => { for (const resolve of pending.splice(0)) resolve(); },
  };
}

test("prober: concurrent callers share one probe", async () => {
  const f = fakeProber(() => [true, true, false]);
  const all = Promise.all([f.prober.probe(), f.prober.probe(), f.prober.probe({ force: true })]);
  assert.equal(f.calls(), 3); // three anchors, one round
  f.release();
  assert.deepEqual(await all, [true, true, true]);
  assert.equal(f.seen.length, 1);
});

test("prober: the answer is reused inside the cache window and refreshed after it", async () => {
  let up = true;
  const f = fakeProber(() => [up, up, up]);
  const first = f.prober.probe();
  f.release();
  assert.equal(await first, true);

  up = false;
  f.advance(4 * SEC);
  assert.equal(await f.prober.probe(), true); // cached
  assert.equal(f.calls(), 3);

  f.advance(2 * SEC);
  const second = f.prober.probe();
  f.release();
  assert.equal(await second, false);
  assert.equal(f.calls(), 6);
  assert.deepEqual(f.seen.map((r) => r.healthy), [true, false]);
});

test("prober: force skips the cache, and a throwing connect counts as unreachable", async () => {
  const seen: boolean[] = [];
  const prober = createAnchorProber({
    anchors: [{ host: "192.0.2.1", port: 443 }, { host: "192.0.2.2", port: 443 }],
    minHealthy: 2,
    timeoutMs: 3 * SEC,
    cacheMs: 5 * SEC,
    connect: async (host) => {
      if (host.endsWith(".2") && seen.length > 0) throw new Error("boom");
      return true;
    },
    onResult: (healthy) => seen.push(healthy),
    now: () => T0,
  });
  assert.equal(await prober.probe(), true);
  assert.equal(await prober.probe({ force: true }), false);
  assert.deepEqual(seen, [true, false]);
});

// ── Unarmed (Cloud Functions): no timer, no socket, never defers ───────────

test("guard is inert until the runner starts the monitor", async () => {
  // This test process never calls startSelfConnectivityMonitor, exactly like
  // a Cloud Function. A failed peer call must proceed and open no socket.
  assert.equal(getSelfConnectivitySnapshot().monitoring, false);
  assert.equal(await evaluateUnconfirmedDown("a", TIMEOUT), null);
  assert.equal(await evaluateUnconfirmedDown("a", CIRCUIT_OPEN), null);
  clearUnconfirmedDown("a");
  const snapshot = getSelfConnectivitySnapshot();
  assert.equal(snapshot.checksInGraceTracking, 0);
  assert.equal(snapshot.lastHealthyAt, null);
  assert.equal(snapshot.lastUnhealthyAt, null);
});
