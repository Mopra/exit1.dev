/**
 * Public status: the label, slug and notice rules, the endpoint's contract,
 * and that a restart neither loses a change nor announces every page.
 *
 * Run: npm test (in vps/)
 */

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BOOT_HOLD_MS,
  GONE_KEEP_MS,
  HUB_SETTLE_MS,
  MAX_CHANGES_PER_REQUEST,
  SOFT_DEBOUNCE_MS,
  assignSlugs,
  followStates,
  followUpTime,
  markAcked,
  observe,
  planChanges,
  publicLabel,
  retryDelayMs,
  selectCandidates,
  toBatches,
  toPublicMonitors,
  type Change,
  type CurrentStatusFn,
  type Observation,
  type PublicCheck,
  type SlugState,
} from '../public-status.js';
import { LIST_LIMIT, createPublicStatusHandler, etagMatches, isPublicStatusUrl } from '../public-status-http.js';
import { createPublicStatusNotifier, createSender, readSecret, REFRESH_URL, type SendChanges } from '../public-status-notifier.js';
import { createStateFile, parseStates, serializeStates } from '../public-status-store.js';
import { OWNERS_NONE_RETRY_MS, OWNERS_RETRY_MS, createPublicStatusTracker } from '../public-status-tracker.js';

// The real rule, from the functions source. The path sits in a variable so
// tsc does not pull functions/ into this project.
const blockedModule = '../../../functions/src/public-monitor-blocked.ts';
const { publicCurrentStatus } = (await import(blockedModule)) as { publicCurrentStatus: CurrentStatusFn };

const MIN = 60_000;
const T0 = 1_800_000_000_000;
const EU = 'vps-eu-1';

const check = (id: string, over: Partial<PublicCheck> = {}): PublicCheck => ({
  id,
  userId: 'owner',
  public: true,
  type: 'website',
  url: `https://${id}.com`,
  checkRegion: EU,
  status: 'online',
  lastChecked: T0 - MIN,
  lastStatusChange: T0 - 100 * MIN,
  checkFrequency: 5,
  ...over,
});

let dir: string;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'public-status-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });
let files = 0;

/** One runner process: tracker plus notifier on a clock and a check list. */
async function boot(world: { t: number; checks: PublicCheck[]; path: string; send: SendChanges }) {
  const now = () => world.t;
  const file = createStateFile(world.path);
  const tracker = createPublicStatusTracker({
    region: EU,
    getChecks: () => world.checks,
    currentStatus: publicCurrentStatus,
    defaultIntervalMinutes: 2,
    loadAdminOwners: async (ids) => new Set(ids.filter((i) => i === 'owner')),
    now,
  });
  await tracker.start(await file.load());
  const notifier = createPublicStatusNotifier({ tracker, delivery: { file, send: world.send }, now });
  return { tracker, notifier };
}

function world(checks: PublicCheck[]) {
  const sent: Change[][] = [];
  const w = {
    t: T0,
    checks,
    path: join(dir, `state-${files++}.json`),
    fail: null as Error | null,
    sent,
    send: (async (changes) => {
      sent.push(changes);
      if (w.fail) throw w.fail;
    }) as SendChanges,
    /** What was sent since the last call. */
    take: () => sent.splice(0).flat(),
    /** A probe result, the way the status hook patches the schedule. */
    set(id: string, status: string, over: Partial<PublicCheck> = {}) {
      const c = w.checks.find((x) => x.id === id)!;
      if (c.status !== status) c.lastStatusChange = w.t;
      Object.assign(c, { status, lastChecked: w.t, lastError: null, lastStatusCode: 200, ...over });
    },
  };
  return w;
}
const REFUSED = { lastStatusCode: 403 };
const NONE = new Map<string, Observation>();
const OBS: Observation = {
  slug: 'a', label: 'online', changedAt: 1, lastChecked: T0, intervalSeconds: 300, source: 'probe', probe: 'ok', failures: 0,
};

// ── Labels and slugs ───────────────────────────────────────────────────────

test('label: refused probes are unknown, maintenance wins, degraded is unknown', () => {
  const label = (over: Partial<PublicCheck>) => publicLabel(check('a', over), publicCurrentStatus, T0);
  assert.equal(label({}), 'online');
  assert.equal(label({ status: 'offline', lastStatusCode: 503 }), 'offline');
  assert.equal(label({ status: 'offline', lastStatusCode: 429 }), 'unknown');
  assert.equal(label({ status: 'offline', lastError: 'Blocked by Cloudflare firewall (HTTP 403)' }), 'unknown');
  // An unconfirmed first failure: memory still says online.
  assert.equal(label({ status: 'online', lastStatusCode: 503, lastError: 'boom' }), 'online');
  assert.equal(label({ status: 'offline', maintenanceMode: true }), 'maintenance');
  assert.equal(label({ status: 'degraded' }), 'unknown');
  assert.equal(label({ status: undefined }), 'unknown');
});

test('candidates: flagged, enabled, of this region, not a domain check', () => {
  const picked = selectCandidates(
    [
      check('ok'),
      check('private', { public: false }),
      check('off', { disabled: true }),
      check('domain', { type: 'domain' }),
      check('boston', { checkRegion: 'vps-us-1' }),
      check('orphan', { userId: undefined }),
    ],
    EU,
  );
  assert.deepEqual(picked.map((c) => c.id), ['ok']);
});

test('slugs: publicSlug, then publicUrl, then url, clashes numbered in id order', () => {
  const slugs = assignSlugs([
    check('d', { url: 'https://www.GitHub.com/x' }),
    check('c', { url: 'https://github.com' }),
    check('b', { url: 'https://api.vendor.com/status', publicUrl: 'https://www.openai.com/' }),
    check('a', { publicSlug: 'My Site!' }),
  ]);
  assert.deepEqual(
    slugs.map(({ slug, check: c }) => [c.id, slug]),
    [['a', 'my-site'], ['b', 'openai.com'], ['c', 'github.com'], ['d', 'github.com-2']],
  );
});

test('since: the check time when it is part of the change, else the moment it was seen', () => {
  const obs = (label: SlugState['label'], changedAt: number) => [
    { ...OBS, label, changedAt },
  ];
  let s = followStates(new Map(), obs('online', T0 - 50), NONE, 0, T0);
  assert.equal(s.get('a')!.since, T0 - 50);
  s = followStates(s, obs('unknown', T0 + 100), NONE, 0, T0 + 200);
  assert.equal(s.get('a')!.since, T0 + 100);
  // Refused turning into a real failure does not move lastStatusChange.
  const same = { ...obs('offline', T0 + 100)[0], probe: 'failed' as const };
  s = followStates(new Map([['a', { ...s.get('a')!, realFailures: 2 }]]), [same], NONE, 0, T0 + 900);
  assert.equal(s.get('a')!.since, T0 + 900);
  assert.equal(followStates(s, [same], NONE, 0, T0 + 999), s, 'nothing changed: same object');
});

test('a slug that disappears is remembered, stays quiet, and is dropped after a week', () => {
  const obs = [OBS];
  const gone = followStates(followStates(new Map(), obs, NONE, 0, T0), [], NONE, 0, T0);
  assert.equal(gone.get('a')!.goneAt, T0);
  assert.deepEqual(planChanges(gone, T0), []);
  const back = followStates(gone, [{ ...obs[0], label: 'offline' }], NONE, 0, T0 + 5);
  assert.deepEqual(planChanges(back, T0 + 5), [{ slug: 'a', hub: true, label: 'offline', followUpAt: null }]);
  assert.equal(followStates(gone, [], NONE, 0, T0 + GONE_KEEP_MS).size, 0);
});

test('batches of 50 and a bounded retry wait', () => {
  assert.deepEqual(toBatches(Array.from({ length: 120 }, (_, i) => i)).map((b) => b.length), [50, 50, 20]);
  assert.equal(MAX_CHANGES_PER_REQUEST, 50);
  assert.deepEqual([1, 2, 3, 4, 5, 50].map(retryDelayMs), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
});

// ── Notifier ───────────────────────────────────────────────────────────────

test('first ever run is quiet, and an outage and its end go out at once with hub', async () => {
  const w = world([check('a'), check('b', { status: 'offline', lastStatusCode: 500 })]);
  const { notifier } = await boot(w);
  await notifier.sweep();
  assert.deepEqual(w.take(), []);

  w.t += MIN;
  w.set('a', 'offline', { lastStatusCode: 500 });
  await notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
  await notifier.sweep();
  assert.deepEqual(w.take(), [], 'confirmed: no more traffic');

  w.t += MIN;
  w.set('a', 'online');
  await notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }], 'recovery is not debounced');
});

test('online/unknown flapping: one page notice per 10 minutes, hub never, ends on the latest state', async () => {
  const w = world([check('a')]);
  const { notifier } = await boot(w);
  const times: number[] = [];
  let up = true;
  for (let i = 0; i < 12; i++) {
    w.t += 5 * MIN;
    up = !up;
    if (up) w.set('a', 'online');
    else w.set('a', 'offline', REFUSED);
    for (let s = 0; s < 3; s++) {
      await notifier.sweep();
      for (const c of w.take()) {
        assert.equal(c.hub, false);
        times.push(w.t);
      }
      w.t += 5_000;
    }
    w.t -= 15_000;
  }
  assert.ok(times.length >= 1);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= SOFT_DEBOUNCE_MS);

  // It stops flapping: page and hub both end on the state it settled in.
  w.t += SOFT_DEBOUNCE_MS;
  await notifier.sweep();
  w.take();
  w.t += HUB_SETTLE_MS;
  await notifier.sweep();
  w.take();
  await notifier.sweep();
  assert.deepEqual(w.take(), []);
  assert.equal(notifier.stats().due, 0);
});

test('unknown that settles reaches the hub after 10 minutes, and so does the way back', async () => {
  const w = world([check('a')]);
  const { notifier } = await boot(w);
  for (const [status, over] of [['offline', REFUSED], ['online', {}]] as const) {
    w.t += 60 * MIN;
    w.set('a', status, over);
    await notifier.sweep();
    assert.deepEqual(w.take(), [{ slug: 'a.com', hub: false }]);
    w.t += HUB_SETTLE_MS - 1;
    await notifier.sweep();
    assert.deepEqual(w.take(), []);
    w.t += 1;
    await notifier.sweep();
    assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
  }
});

test('maintenance is caught without any alert', async () => {
  const w = world([check('a')]);
  const { notifier } = await boot(w);
  w.t += MIN;
  Object.assign(w.checks[0], { maintenanceMode: true, maintenanceStartedAt: w.t });
  await notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: false }]);
});

test('maintenance follows the window times, not the flag of a check that runs once a day', async () => {
  const HOUR = 60 * MIN;
  const w = world([
    // The flag is still on, but the window ends at T0 + 1h.
    check('late', { checkFrequency: 1440, maintenanceMode: true, maintenanceStartedAt: T0 - HOUR, maintenanceExpiresAt: T0 + HOUR }),
    // The flag never came on for a window from T0 + 1h to T0 + 2h.
    check('missed', { checkFrequency: 1440, maintenanceScheduledStart: T0 + HOUR, maintenanceScheduledDuration: HOUR }),
  ]);
  const { tracker } = await boot(w);
  const seen = (t: number) => {
    w.t = t;
    tracker.refresh();
    return ['late.com', 'missed.com'].map((slug) => tracker.getSnapshot()!.monitors.get(slug)!.status);
  };
  assert.deepEqual(seen(T0 + HOUR - 1), ['maintenance', 'online']);
  assert.deepEqual(seen(T0 + HOUR), ['online', 'maintenance']);
  assert.equal(tracker.getSnapshot()!.monitors.get('late.com')!.statusChangedAt, T0 + HOUR);
  assert.deepEqual(seen(T0 + 2 * HOUR), ['online', 'online']);
});

test('not confirmed: retried with a growing wait, then once more and quiet', async () => {
  const w = world([check('a')]);
  const { notifier } = await boot(w);
  w.fail = new Error('HTTP 503');
  w.set('a', 'offline', { lastStatusCode: 500 });
  await notifier.sweep();
  assert.equal(w.take().length, 1);
  w.t += 4_999;
  await notifier.sweep();
  assert.equal(w.take().length, 0, 'waiting');
  w.t += 1;
  await notifier.sweep();
  assert.equal(w.take().length, 1);
  w.t += 9_999;
  await notifier.sweep();
  assert.equal(w.take().length, 0, 'the wait doubled');
  w.fail = null;
  w.t += 1;
  await notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
  assert.equal(notifier.stats().failuresInARow, 0);
  await notifier.sweep();
  assert.deepEqual(w.take(), []);
});

test('a notice that may have landed is followed up even when the state went back', async () => {
  const w = world([check('a')]);
  const { notifier } = await boot(w);
  // The site rendered "offline" but the answer got lost.
  w.fail = new Error('timeout');
  w.set('a', 'offline', { lastStatusCode: 500 });
  await notifier.sweep();
  w.take();
  w.fail = null;
  w.t += MIN;
  w.set('a', 'online');
  await notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
});

test('a change during a slow request is booked on what was sent and sent after it', async () => {
  const w = world([check('a')]);
  let release = () => {};
  const plain = w.send;
  w.send = async (c, signal) => {
    await plain(c, signal);
    await new Promise<void>((r) => { release = r; });
  };
  const { notifier } = await boot(w);
  w.set('a', 'offline', { lastStatusCode: 500 });
  const first = notifier.sweep();
  while (w.sent.length === 0) await new Promise((r) => setTimeout(r, 1));
  w.t += MIN;
  w.set('a', 'online');
  void notifier.sweep();
  assert.equal(w.sent.length, 1, 'one request at a time');
  release();
  await first;
  const second = notifier.sweep();
  while (w.sent.length < 2) await new Promise((r) => setTimeout(r, 1));
  release();
  await second;
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }, { slug: 'a.com', hub: true }]);
});

test('restart: a change made while down is sent, the other pages are not', async () => {
  const w = world(Array.from({ length: 612 }, (_, i) => check(`s${i}`)));
  const first = await boot(w);
  await first.notifier.sweep();
  await first.notifier.stop();

  w.t += 5 * MIN;
  const second = await boot(w);
  w.t += MIN;
  for (const c of w.checks) w.set(c.id, 'online');
  w.set('s7', 'offline', { lastStatusCode: 500 });
  await second.notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 's7.com', hub: true }]);
  assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('.tmp')), []);
});

test('restart in the middle of a request: it is sent again', async () => {
  const w = world([check('a')]);
  const first = await boot(w);
  w.set('a', 'offline', { lastStatusCode: 500 });
  w.fail = new Error('process died');
  await first.notifier.sweep();
  w.take();
  w.fail = null;
  w.t += MIN;
  w.set('a', 'online');
  const second = await boot(w);
  w.set('a', 'online');
  await second.notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
});

test('restart with a stale Firestore copy: the old state is not announced or served', async () => {
  const w = world([check('a')]);
  const first = await boot(w);
  w.set('a', 'offline', { lastStatusCode: 500 });
  await first.notifier.sweep();
  w.take();

  // Crash: the doc still says online, last probed before the boot.
  w.t += MIN;
  w.checks = [check('a')];
  const { tracker, notifier } = await boot(w);
  await notifier.sweep();
  assert.deepEqual(w.take(), []);
  assert.equal(tracker.getSnapshot()!.monitors.get('a.com')!.status, 'offline');
  // Not for ever: a check that is never probed falls back to the doc.
  w.t += BOOT_HOLD_MS;
  await notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
});

test('without delivery nothing is sent or written, and the tracker still moves', async () => {
  const w = world([check('a')]);
  const { tracker } = await boot(w);
  const notifier = createPublicStatusNotifier({ tracker, delivery: null, now: () => w.t });
  w.set('a', 'offline', { lastStatusCode: 500 });
  await notifier.sweep();
  assert.equal(tracker.getSnapshot()!.monitors.get('a.com')!.status, 'offline');
  assert.deepEqual(w.take(), []);
  await assert.rejects(readFile(w.path));
});

test('state file: round trip, a broken file starts fresh', async () => {
  const w = world([check('a'), check('b')]);
  const { tracker } = await boot(w);
  assert.deepEqual(parseStates(serializeStates(tracker.getStates())), new Map(tracker.getStates()));
  assert.equal(parseStates('{"version":1,"slugs":'), null);
  assert.equal(parseStates('[]'), null);
  const path = join(dir, 'broken.json');
  await writeFile(path, 'nope');
  assert.equal(await createStateFile(path).load(), null);
});

test('sender: the contract on the wire, and only 2xx with ok: true confirms', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let answer = new Response('{"ok":true}');
  const send = createSender('s3cret', (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer;
  }) as unknown as typeof fetch);
  const signal = new AbortController().signal;
  await send([{ slug: 'a.com', hub: true }], signal);
  assert.equal(calls[0].url, REFRESH_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bearer s3cret');
  assert.deepEqual(JSON.parse(calls[0].init.body as string), { changes: [{ slug: 'a.com', hub: true }] });
  for (const bad of [
    new Response('{"ok":true}', { status: 500 }),
    new Response('{"ok":false}'),
    new Response('<html>'),
    new Response(null, { status: 308 }),
  ]) {
    answer = bad;
    await assert.rejects(send([{ slug: 'a.com', hub: true }], signal));
  }
});

// ── Sites that refuse our probes ───────────────────────────────────────────

/** A site refused for a long time: raw status is offline throughout. */
async function refusedSite() {
  const w = world([check('a', { status: 'offline', ...REFUSED, consecutiveFailures: 9 })]);
  let run = await boot(w);
  const c = () => w.checks[0];
  return {
    w,
    /** One probe result. `believed` false: the peer or the own-network guard disagreed. */
    async probe(code: number, believed = true) {
      w.t += 5 * MIN;
      w.set('a', 'offline', { lastStatusCode: code, consecutiveFailures: c().consecutiveFailures! + (believed ? 1 : 0) });
      await run.notifier.sweep();
      await run.notifier.sweep();
      return run.tracker.getSnapshot()!.monitors.get('a.com')!.status;
    },
    async restart() {
      await run.notifier.stop();
      w.t += MIN;
      w.checks = [{ ...c() }];
      run = await boot(w);
      await run.notifier.sweep();
      return run.tracker.getSnapshot()!.monitors.get('a.com')!.status;
    },
  };
}
const TIMEOUT = 0;

test('refused site: 403, timeout, 403 and alternating failures never read offline', async () => {
  const s = await refusedSite();
  for (const code of [403, TIMEOUT, 403, 500, 403, TIMEOUT, 403]) assert.equal(await s.probe(code), 'unknown');
  assert.deepEqual(s.w.take(), []);
});

test('refused site: 403, 500, 500 reads offline on the second failure', async () => {
  const s = await refusedSite();
  assert.equal(await s.probe(403), 'unknown');
  assert.equal(await s.probe(500), 'unknown');
  assert.equal(await s.probe(500), 'offline');
  assert.deepEqual(s.w.take(), [{ slug: 'a.com', hub: true }]);
  assert.equal(await s.probe(403), 'unknown');
  assert.equal(await s.probe(TIMEOUT), 'unknown', 'the count starts over');
});

test('refused site: failures the peer or the network guard doubted do not count', async () => {
  const s = await refusedSite();
  assert.equal(await s.probe(500), 'unknown');
  for (let i = 0; i < 5; i++) assert.equal(await s.probe(TIMEOUT, false), 'unknown');
  assert.equal(await s.probe(500), 'offline');
});

test('refused site: the count survives a restart, and a restart is not a failure', async () => {
  const s = await refusedSite();
  assert.equal(await s.probe(500), 'unknown');
  assert.equal(await s.restart(), 'unknown');
  assert.equal(await s.restart(), 'unknown');
  assert.equal(await s.probe(500), 'offline');

  const flaky = await refusedSite();
  assert.equal(await flaky.probe(TIMEOUT), 'unknown');
  assert.equal(await flaky.restart(), 'unknown');
  assert.equal(await flaky.probe(403), 'unknown');
  assert.equal(await flaky.probe(TIMEOUT), 'unknown');
});

test('confirmation made of refusals plus one timeout is unknown, one of real failures is offline', async () => {
  const w = world([check('a', { consecutiveFailures: 0 })]);
  const { tracker, notifier } = await boot(w);
  const run = async (codes: number[]) => {
    for (const [i, code] of codes.entries()) {
      w.t += 30_000;
      w.set('a', i < 2 ? 'online' : 'offline', { lastStatusCode: code, consecutiveFailures: i + 1 });
      await notifier.sweep();
    }
    return tracker.getSnapshot()!.monitors.get('a.com')!.status;
  };
  assert.equal(await run([403, 403, TIMEOUT]), 'unknown');
  w.set('a', 'online', { consecutiveFailures: 0 });
  await notifier.sweep();
  assert.equal(await run([500, 500, 500]), 'offline');
});

// ── Follow-up after the hourly history job ─────────────────────────────────

const at = (hhmm: string, day = 1) => Date.parse(`2027-01-0${day}T${hhmm}:00Z`);

test('follow-up time: the first HH:15 after a history run that saw the change', () => {
  for (const [changed, due] of [
    ['10:16', '11:15'], ['10:59', '11:15'], ['11:00', '11:15'], ['11:04', '11:15'],
    // The 11:05 run may have missed these, so 11:15 would be too soon.
    ['11:05', '12:15'], ['11:08', '12:15'], ['11:15', '12:15'],
  ]) {
    assert.equal(followUpTime(at(changed)), at(due), changed);
  }
  assert.equal(followUpTime(at('23:30')), at('00:15', 2));
});

/** A quiet site at 10:20, one sweep per step. */
async function quietSite(label: Partial<PublicCheck> = {}) {
  const w = world([check('a', label), check('b')]);
  w.t = at('10:20');
  const run = await boot(w);
  await run.notifier.sweep();
  return { w, run, sweepAt: async (t: number) => { w.t = t; await run.notifier.sweep(); return w.take(); } };
}
const FOLLOW_UP = [{ slug: 'a.com', hub: false }];

test('follow-up: one after a real change, and a newer change moves it', async () => {
  const { w, sweepAt } = await quietSite();
  w.set('a', 'offline', { lastStatusCode: 500 });
  assert.deepEqual(await sweepAt(at('10:21')), [{ slug: 'a.com', hub: true }]);
  assert.deepEqual(await sweepAt(at('11:15') - 1), []);
  assert.deepEqual(await sweepAt(at('11:15')), FOLLOW_UP);
  assert.deepEqual(await sweepAt(at('11:16')), [], 'once');

  w.t = at('11:20');
  w.set('a', 'online');
  assert.equal((await sweepAt(at('11:20'))).length, 1);
  w.t = at('12:10');
  w.set('a', 'offline', { lastStatusCode: 500 });
  assert.equal((await sweepAt(at('12:10'))).length, 1);
  assert.deepEqual(await sweepAt(at('12:15')), [], 'moved');
  assert.deepEqual(await sweepAt(at('13:15')), FOLLOW_UP);
  assert.deepEqual(await sweepAt(at('14:15')), []);
});

test('follow-up: none for online/unknown flips or maintenance', async () => {
  const { w, run, sweepAt } = await quietSite();
  const none = () => assert.equal(run.tracker.getStates().get('a.com')!.followUpAt, null);
  w.set('a', 'offline', REFUSED);
  await sweepAt(at('10:21'));
  none();
  w.set('a', 'online');
  await sweepAt(at('10:40'));
  none();
  Object.assign(w.checks[0], { maintenanceMode: true, maintenanceStartedAt: w.t });
  await sweepAt(at('10:50'));
  none();
  Object.assign(w.checks[0], { status: 'offline', lastStatusCode: 500 });
  await sweepAt(at('10:55'));
  Object.assign(w.checks[0], { maintenanceMode: false });
  await sweepAt(at('10:56'));
  assert.equal(run.tracker.getSnapshot()!.monitors.get('a.com')!.status, 'offline');
  none();
});

test('follow-up: survives a restart, is retried, and old state files load', async () => {
  const { w, run, sweepAt } = await quietSite();
  w.set('a', 'offline', { lastStatusCode: 500 });
  await sweepAt(at('10:21'));
  await run.notifier.stop();
  w.t = at('11:14');
  const next = await boot(w);
  const again = async (t: number) => { w.t = t; await next.notifier.sweep(); return w.take(); };
  assert.deepEqual(await again(at('11:14')), []);
  w.fail = new Error('HTTP 503');
  assert.deepEqual(await again(at('11:15')), FOLLOW_UP);
  w.fail = null;
  assert.deepEqual(await again(at('11:15') + 5_000), FOLLOW_UP);
  assert.deepEqual(await again(at('11:16')), []);

  const old = JSON.parse(await readFile(w.path, 'utf8'));
  for (const s of Object.values<Record<string, unknown>>(old.slugs)) delete s.followUpAt;
  const loaded = parseStates(JSON.stringify(old))!;
  assert.equal(loaded.size, 2);
  assert.equal(loaded.get('a.com')!.followUpAt, null);
});

test('follow-up: urgent notices go first, and a change during the request keeps its own', async () => {
  const { w, run, sweepAt } = await quietSite();
  w.set('a', 'offline', { lastStatusCode: 500 });
  await sweepAt(at('10:21'));
  w.t = at('11:15');
  w.set('b', 'offline', { lastStatusCode: 500 });
  assert.deepEqual(await sweepAt(at('11:15')), [{ slug: 'b.com', hub: true }, ...FOLLOW_UP]);

  // b's follow-up is out when b recovers.
  w.t = at('12:15');
  const planned = planChanges(run.tracker.getStates(), w.t);
  assert.deepEqual(planned.map((c) => c.slug), ['b.com']);
  w.set('b', 'online');
  run.tracker.refresh();
  const states = markAcked(run.tracker.getStates(), planned, w.t);
  assert.equal(states.get('b.com')!.followUpAt, at('13:15'));
  assert.deepEqual(planChanges(states, w.t).map((c) => c.hub), [true], 'the recovery itself is still due');
});

// ── Secret, shutdown, bad starts ───────────────────────────────────────────

test('secret: a malformed one turns delivery off and is not quoted', () => {
  assert.deepEqual(readSecret(' abc123\n'), { secret: 'abc123' });
  assert.equal(readSecret(undefined).secret, null);
  for (const bad of ['hush\nhush', 'hush hush', 'hush\u00e9']) {
    const r = readSecret(bad);
    assert.equal(r.secret, null);
    assert.ok(!JSON.stringify(r).includes('hush'));
  }
});

test('secret: a fetch error that quotes the header is not passed on', async () => {
  // The real fetch, with a value only a bug could let through.
  const send = createSender('hush\nhush');
  await assert.rejects(send([], new AbortController().signal), (err: Error) => {
    assert.ok(!`${err.stack} ${JSON.stringify(err)} ${String(err.cause)}`.includes('hush'));
    assert.match(err.message, /^request failed \(\w+/);
    return true;
  });
});

test('stop cuts off the request, and the change goes out after the boot', async () => {
  const w = world([check('a')]);
  const plain = w.send;
  w.send = async (c, signal) => {
    await plain(c, signal);
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  };
  const first = await boot(w);
  w.set('a', 'offline', { lastStatusCode: 500 });
  void first.notifier.sweep();
  while (w.sent.length === 0) await new Promise((r) => setTimeout(r, 1));
  await first.notifier.stop();
  assert.equal(w.take().length, 1);
  assert.equal(parseStates(await readFile(w.path, 'utf8'))!.get('a.com')!.pageOwed, true);

  w.send = plain;
  w.t += MIN;
  const second = await boot(w);
  await second.notifier.sweep();
  assert.deepEqual(w.take(), [{ slug: 'a.com', hub: true }]);
});

test('a hanging admin lookup is given up and tried again, and a failed start recovers', async () => {
  let t = T0;
  let hang = true;
  let broken = true;
  const tracker = createPublicStatusTracker({
    region: EU,
    getChecks: () => { if (broken) throw new Error('boom'); return [check('a')]; },
    currentStatus: publicCurrentStatus,
    defaultIntervalMinutes: 2,
    loadAdminOwners: () => (hang ? new Promise(() => {}) : Promise.resolve(new Set(['owner']))),
    ownersTimeoutMs: 10,
    now: () => t,
  });
  const notifier = createPublicStatusNotifier({ tracker, delivery: null, now: () => t });
  await assert.rejects(tracker.start(null));
  broken = false;
  await notifier.sweep();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(tracker.getSnapshot(), null);
  hang = false;
  t += OWNERS_RETRY_MS;
  await notifier.sweep();
  await new Promise((r) => setTimeout(r, 5));
  await notifier.sweep();
  assert.equal(tracker.getSnapshot()!.monitors.size, 1);
});

// ── Admin owners ───────────────────────────────────────────────────────────

test('only admin owners are shown, and a failed lookup is not an empty list', async () => {
  let t = T0;
  let calls = 0;
  let result: () => Promise<Set<string>> = async () => { throw new Error('firestore down'); };
  const tracker = createPublicStatusTracker({
    region: EU,
    getChecks: () => [check('a'), check('b', { userId: 'customer' })],
    currentStatus: publicCurrentStatus,
    defaultIntervalMinutes: 2,
    loadAdminOwners: () => { calls++; return result(); },
    now: () => t,
  });
  const settle = async () => {
    tracker.refresh();
    await new Promise((r) => setImmediate(r));
    tracker.refresh();
  };
  tracker.refresh();
  assert.equal(calls, 0, 'nothing before start');
  await tracker.start(null);
  assert.equal(tracker.getSnapshot(), null);

  result = async () => new Set();
  await settle();
  assert.equal(calls, 1, 'a failed lookup waits');
  t += OWNERS_RETRY_MS;
  await settle();
  assert.equal(calls, 2);
  assert.equal(tracker.getSnapshot(), null, 'no admin at all is a lost flag');

  result = async () => new Set(['owner']);
  t += OWNERS_NONE_RETRY_MS;
  await settle();
  assert.deepEqual([...tracker.getSnapshot()!.monitors.keys()], ['a.com']);
  for (let i = 0; i < 50; i++) await settle();
  assert.equal(calls, 3, 'no read per refresh');
});

test('a region with no public checks answers an empty list and reads nothing', async () => {
  const tracker = createPublicStatusTracker({
    region: 'vps-us-1',
    getChecks: () => [check('a')],
    currentStatus: publicCurrentStatus,
    defaultIntervalMinutes: 2,
    loadAdminOwners: () => assert.fail('no lookup'),
  });
  await tracker.start(null);
  assert.equal(tracker.getSnapshot()!.monitors.size, 0);
});

// ── Endpoint ───────────────────────────────────────────────────────────────

async function serve(getSnapshot: Parameters<typeof createPublicStatusHandler>[0]['getSnapshot'], run: (base: string) => Promise<void>) {
  const handler = createPublicStatusHandler({ getSnapshot, clientIp: (req) => String(req.headers['x-test-ip'] ?? 'x') });
  const server: Server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}/public/status`);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('endpoint: exact shapes, no private field, headers, 404, 405, 304', async () => {
  const w = world([
    check('a', { lastError: 'secret 10.0.0.1', url: 'https://internal.example/x', publicUrl: 'https://a.com' }),
    check('b', { lastChecked: 0, lastStatusChange: undefined, checkFrequency: undefined, publicSource: 'vendor_status' }),
  ]);
  const { tracker } = await boot(w);
  await serve(tracker.getSnapshot, async (base) => {
    const res = await fetch(base);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=15');
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await res.json(), {
      generatedAt: T0,
      monitors: {
        'a.com': { status: 'online', lastChecked: T0 - MIN, statusChangedAt: T0 - 100 * MIN, intervalSeconds: 300, source: 'probe' },
        'b.com': { status: 'online', lastChecked: null, statusChangedAt: null, intervalSeconds: 120, source: 'vendor_status' },
      },
    });

    const one = await fetch(`${base}/a.com`);
    assert.deepEqual(await one.json(), {
      generatedAt: T0, slug: 'a.com', status: 'online', lastChecked: T0 - MIN, statusChangedAt: T0 - 100 * MIN, intervalSeconds: 300, source: 'probe',
    });

    for (const [url, r] of [[base, res], [`${base}/a.com`, one]] as const) {
      const etag = r.headers.get('etag')!;
      w.t += 5_000;
      tracker.refresh();
      const again = await fetch(url, { headers: { 'If-None-Match': etag } });
      assert.equal(again.status, 304);
      assert.equal(await again.text(), '');
    }

    for (const path of ['/nope.com', '/__proto__', '/a.com/x', '/%']) {
      const miss = await fetch(base + path);
      assert.equal(miss.status, 404, path);
      assert.deepEqual(await miss.json(), { error: 'not_found' });
    }
    const head = await fetch(base, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.ok(Number(head.headers.get('content-length')) > 0);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(base, { method: 'OPTIONS' })).status, 204);
    assert.equal((await fetch(base, { method: 'POST' })).status, 405);
  });
});

test('endpoint: 503 before the schedule is loaded, 429 for one hasty sender only', async () => {
  await serve(() => null, async (base) => {
    assert.equal((await fetch(base)).status, 503);
    assert.equal((await fetch(`${base}/a.com`)).status, 503);
    for (let i = 1; i < LIST_LIMIT; i++) await (await fetch(base)).arrayBuffer();
    assert.equal((await fetch(base)).status, 429);
    assert.equal((await fetch(base, { headers: { 'x-test-ip': 'other' } })).status, 503);
  });
});

test('check time: an old saved one is hidden after a boot until the first probe', () => {
  const boot = Date.parse('2027-01-01T12:00:00Z');
  const minute = 60_000;
  const shown = (lastChecked: number, now: number) => {
    const obs = observe([check('a', { url: 'https://a.com', checkFrequency: 5, lastChecked })], (s) => s, 5, T0);
    return toPublicMonitors(obs, new Map(), boot, now).get('a.com')!.lastChecked;
  };
  assert.equal(shown(boot - 20 * 60 * minute, boot + minute), null);
  assert.equal(shown(boot - 2 * minute, boot + minute), boot - 2 * minute);
  assert.equal(shown(boot + minute, boot + 2 * minute), boot + minute);
  // Probes that stop during a run keep their real, old time.
  assert.equal(shown(boot + minute, boot + 60 * minute), boot + minute);
});

test('routing and tag matching', () => {
  assert.deepEqual(
    ['/public/status', '/public/status/', '/public/status?x=1', '/public/status/a.com', '/public/statuses', '/health', undefined].map(isPublicStatusUrl),
    [true, true, true, true, false, false, false],
  );
  assert.equal(etagMatches('"x", W/"y"', 'W/"y"'), true);
  assert.equal(etagMatches('*', 'W/"y"'), true);
  assert.equal(etagMatches('"z"', 'W/"y"'), false);
  assert.equal(etagMatches(undefined, 'W/"y"'), false);
});
