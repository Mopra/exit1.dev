/**
 * fullResync must not fire a herd of probes.
 *
 * The Firestore copy of a check lags memory on purpose, so a resync that
 * trusted the doc's nextCheckAt saw most checks as overdue and ran them all
 * at once. These tests pin the merge rules that stop that.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from '@google-cloud/firestore';
import {
  CheckSchedule,
  RESYNC_SPREAD_MAX_MS,
  RESYNC_SPREAD_THRESHOLD,
  docWasChangedElsewhere,
  mergeResyncedCheck,
  resyncSpreadDelayMs,
  withFreshestDnsState,
} from '../check-schedule.js';
import type { DnsMonitoring, ScheduledCheck } from '../check-types.js';
// @ts-expect-error: functions/lib/ has no .d.ts files; types are verified at the source level
import { serverResume } from '../../../functions/lib/server-resume.js';

type Doc = Record<string, unknown>;

const MIN = 60_000;
const T0 = 1_800_000_000_000;

/** Just enough Firestore for init() and fullResync(). */
function fakeFirestore(docs: Map<string, Doc>): Firestore {
  return {
    collection: () => ({
      where: () => ({
        get: async () => ({
          docs: [...docs.entries()].map(([id, data]) => ({ id, data: () => ({ ...data }) })),
        }),
      }),
    }),
  } as unknown as Firestore;
}

function checkDoc(over: Doc = {}): Doc {
  return {
    userId: 'user_1',
    name: 'Site',
    url: 'https://example.com',
    type: 'website',
    checkFrequency: 2,
    disabled: false,
    status: 'online',
    lastChecked: T0,
    nextCheckAt: T0 + 2 * MIN,
    checkRegion: 'vps-eu-1',
    ...over,
  };
}

/** A check as the schedule holds it in memory: checkDoc() with the fields the type requires. */
function memCheck(over: Partial<ScheduledCheck> = {}): ScheduledCheck {
  return {
    id: 'a',
    userId: 'user_1',
    url: 'https://example.com',
    type: 'website',
    checkFrequency: 2,
    disabled: false,
    status: 'online',
    lastChecked: T0,
    nextCheckAt: T0 + 2 * MIN,
    checkRegion: 'vps-eu-1',
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    ...over,
  };
}

/**
 * A raw document read the way the schedule reads one. For values the type
 * does not allow but Firestore can hold, and for fields it does not list.
 */
const fromDoc = (doc: Doc): ScheduledCheck => ({ id: 'a', ...doc }) as unknown as ScheduledCheck;

/** The whole document behind a check, for fields the VPS type does not list. */
const raw = (check: ScheduledCheck): Doc => check as unknown as Doc;

async function scheduleWith(docs: Map<string, Doc>): Promise<CheckSchedule> {
  const schedule = new CheckSchedule();
  await schedule.init('vps-eu-1' as never, fakeFirestore(docs));
  return schedule;
}

const silence = () => {
  const original = console.info;
  console.info = () => {};
  return () => {
    console.info = original;
  };
};

test('resync keeps the in-memory schedule when the doc is only stale', async () => {
  const restore = silence();
  try {
    const docs = new Map<string, Doc>();
    for (let i = 0; i < 500; i++) docs.set(`c${i}`, checkDoc());
    const schedule = await scheduleWith(docs);

    // Six hours of probes land in memory. The docs are never rewritten.
    const now = T0 + 6 * 60 * MIN;
    for (let i = 0; i < 500; i++) {
      schedule.updateCheck(`c${i}`, { lastChecked: now - MIN, responseTime: 123 });
      schedule.updateNextCheckAt(`c${i}`, now + MIN + i);
    }
    assert.equal(schedule.getDueChecks(now).length, 0);

    await schedule.fullResync({ now });

    assert.equal(schedule.getDueChecks(now).length, 0, 'no stale doc may make a check due');
    const check = schedule.getCheck('c7')!;
    assert.equal(check.nextCheckAt, now + MIN + 7);
    assert.equal(check.lastChecked, now - MIN, 'lastChecked must not go back to the stale doc value');
    assert.equal(check.responseTime, 123);
    // All of them come due on their own time.
    assert.equal(schedule.getDueChecks(now + 2 * MIN).length, 500);
  } finally {
    restore();
  }
});

test('resync still takes config from the doc', async () => {
  const restore = silence();
  try {
    const docs = new Map<string, Doc>([['a', checkDoc()]]);
    const schedule = await scheduleWith(docs);
    const now = T0 + 60 * MIN;
    schedule.updateCheck('a', { lastChecked: now - MIN });
    schedule.updateNextCheckAt('a', now + MIN);

    docs.set('a', checkDoc({ name: 'Renamed', userTier: 'pro', responseTimeLimit: 900 }));
    await schedule.fullResync({ now });

    const check = schedule.getCheck('a')!;
    assert.equal(raw(check).name, 'Renamed');
    assert.equal(check.userTier, 'pro');
    assert.equal(raw(check).responseTimeLimit, 900);
    assert.equal(check.nextCheckAt, now + MIN);
  } finally {
    restore();
  }
});

test('resync takes the doc for an edit the listener missed', async () => {
  const restore = silence();
  try {
    const docs = new Map<string, Doc>([
      ['edited', checkDoc()],
      ['checkNow', checkDoc()],
      ['disabled', checkDoc()],
      ['untouched', checkDoc()],
    ]);
    const schedule = await scheduleWith(docs);
    const now = T0 + 60 * MIN;
    for (const id of docs.keys()) {
      schedule.updateCheck(id, { lastChecked: now - MIN });
      schedule.updateNextCheckAt(id, now + MIN);
    }

    docs.set('edited', checkDoc({ checkFrequency: 5, lastChecked: 0, nextCheckAt: now - 10 }));
    docs.set('checkNow', checkDoc({ lastChecked: 0, nextCheckAt: now - 10 }));
    docs.set('disabled', checkDoc({ disabled: true }));
    await schedule.fullResync({ now });

    const due = schedule.getDueChecks(now).map((c) => c.id).sort();
    assert.deepEqual(due, ['checkNow', 'edited'], 'a few real edits run at once, unspread');
    assert.equal(schedule.getCheck('edited')!.checkFrequency, 5);
    assert.equal(schedule.getCheck('edited')!.lastChecked, 0);
    assert.equal(schedule.getCheck('disabled')!.disabled, true);
    assert.equal(schedule.getDueChecks(now + 60 * MIN).some((c) => c.id === 'disabled'), false);
    assert.equal(schedule.getCheck('untouched')!.nextCheckAt, now + MIN);
  } finally {
    restore();
  }
});

test('resync adds new checks from the doc and drops deleted ones', async () => {
  const restore = silence();
  try {
    const docs = new Map<string, Doc>([
      ['old', checkDoc()],
      ['gone', checkDoc()],
    ]);
    const schedule = await scheduleWith(docs);
    const now = T0 + 60 * MIN;
    schedule.updateNextCheckAt('old', now + MIN);

    docs.delete('gone');
    docs.set('fresh', checkDoc({ lastChecked: 0, nextCheckAt: now - 5 }));
    await schedule.fullResync({ now });

    assert.equal(schedule.getCheck('gone'), undefined);
    assert.deepEqual(schedule.getDueChecks(now).map((c) => c.id), ['fresh']);
  } finally {
    restore();
  }
});

test('the resync callback still gets the raw doc', async () => {
  const restore = silence();
  try {
    const docs = new Map<string, Doc>([['a', checkDoc()]]);
    const schedule = await scheduleWith(docs);
    const now = T0 + 60 * MIN;
    schedule.updateCheck('a', { lastChecked: now - MIN });
    schedule.updateNextCheckAt('a', now + MIN);

    const seen: Doc[] = [];
    schedule.setCheckResyncedCallback((_id, doc) => seen.push({ ...doc }));
    await schedule.fullResync({ now });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].lastChecked, T0, 'reconcile needs what Firestore holds, not memory');
    assert.equal(seen[0].nextCheckAt, T0 + 2 * MIN);
  } finally {
    restore();
  }
});

test('a herd of overdue checks from Firestore is spread with jitter', async () => {
  const restore = silence();
  try {
    const schedule = await scheduleWith(new Map());
    const now = T0 + 60 * MIN;
    const count = 400;
    const docs = new Map<string, Doc>();
    for (let i = 0; i < count; i++) {
      docs.set(`n${i}`, checkDoc({ checkFrequency: i % 2 === 0 ? 2 : 60, nextCheckAt: now - 30 * MIN }));
    }
    // Swap the store under the schedule: every check is new to memory.
    (schedule as unknown as { firestoreRef: Firestore }).firestoreRef = fakeFirestore(docs);

    let n = 0;
    const random = () => (n++ % 100) / 100;
    await schedule.fullResync({ now, random });

    const dueNow = schedule.getDueChecks(now).length;
    assert.ok(dueNow <= count / 50, `only a sliver may be due at once, got ${dueNow}`);
    assert.equal(schedule.getDueChecks(now + RESYNC_SPREAD_MAX_MS).length, count, 'all run within the cap');
    for (let i = 0; i < count; i++) {
      const check = schedule.getCheck(`n${i}`)!;
      const windowMs = Math.min(check.checkFrequency! * MIN, RESYNC_SPREAD_MAX_MS);
      assert.ok(check.nextCheckAt! >= now && check.nextCheckAt! < now + windowMs);
    }
    // No minute in the window carries more than a fair share of the herd.
    const perMinute = new Map<number, number>();
    for (let i = 0; i < count; i++) {
      const minute = Math.floor((schedule.getCheck(`n${i}`)!.nextCheckAt! - now) / MIN);
      perMinute.set(minute, (perMinute.get(minute) ?? 0) + 1);
    }
    assert.ok(Math.max(...perMinute.values()) <= count * 0.4, "no minute takes more than 40% of the herd");
  } finally {
    restore();
  }
});

test('a handful of overdue checks is not delayed', async () => {
  const restore = silence();
  try {
    const schedule = await scheduleWith(new Map());
    const now = T0 + 60 * MIN;
    const docs = new Map<string, Doc>();
    for (let i = 0; i < RESYNC_SPREAD_THRESHOLD; i++) docs.set(`n${i}`, checkDoc({ nextCheckAt: now - MIN }));
    (schedule as unknown as { firestoreRef: Firestore }).firestoreRef = fakeFirestore(docs);

    await schedule.fullResync({ now, random: () => 0.99 });

    assert.equal(schedule.getDueChecks(now).length, RESYNC_SPREAD_THRESHOLD);
  } finally {
    restore();
  }
});

test('boot spreads a herd of overdue checks with jitter', async () => {
  const restore = silence();
  try {
    const now = T0 + 60 * MIN;
    const count = 400;
    const docs = new Map<string, Doc>();
    for (let i = 0; i < count; i++) {
      docs.set(`n${i}`, checkDoc({ checkFrequency: i % 2 === 0 ? 2 : 60, nextCheckAt: now - 30 * MIN }));
    }
    docs.set('future', checkDoc({ nextCheckAt: now + 7 * MIN }));
    docs.set('off', checkDoc({ disabled: true, nextCheckAt: now - 30 * MIN }));

    let n = 0;
    const schedule = new CheckSchedule();
    await schedule.init('vps-eu-1' as never, fakeFirestore(docs), { now, random: () => (n++ % 100) / 100 });

    const dueNow = schedule.getDueChecks(now).length;
    assert.ok(dueNow <= count / 50, `only a sliver may be due at once, got ${dueNow}`);
    assert.equal(schedule.getDueChecks(now + RESYNC_SPREAD_MAX_MS).length, count, 'all run within the cap');
    for (let i = 0; i < count; i++) {
      const check = schedule.getCheck(`n${i}`)!;
      const windowMs = Math.min(check.checkFrequency! * MIN, RESYNC_SPREAD_MAX_MS);
      assert.ok(check.nextCheckAt! >= now && check.nextCheckAt! < now + windowMs);
    }
    assert.equal(schedule.getCheck('future')!.nextCheckAt, now + 7 * MIN, 'a check not yet due keeps its time');
    assert.equal(schedule.getCheck('off')!.nextCheckAt, now - 30 * MIN, 'a disabled check is left alone');
  } finally {
    restore();
  }
});

test('boot does not delay a handful of overdue checks', async () => {
  const restore = silence();
  try {
    const now = T0 + 60 * MIN;
    const docs = new Map<string, Doc>();
    for (let i = 0; i < RESYNC_SPREAD_THRESHOLD; i++) docs.set(`n${i}`, checkDoc({ nextCheckAt: now - MIN }));

    const schedule = new CheckSchedule();
    await schedule.init('vps-eu-1' as never, fakeFirestore(docs), { now, random: () => 0.99 });

    assert.equal(schedule.getDueChecks(now).length, RESYNC_SPREAD_THRESHOLD);
  } finally {
    restore();
  }
});

test('docWasChangedElsewhere tells a stale doc from a foreign write', () => {
  const prev = memCheck({ lastChecked: T0 + 10 * MIN, nextCheckAt: T0 + 12 * MIN });
  assert.equal(docWasChangedElsewhere(prev, memCheck()), false, 'older doc is just stale');
  assert.equal(docWasChangedElsewhere(prev, { ...prev }), false);
  assert.equal(docWasChangedElsewhere(prev, memCheck({ lastChecked: 0 })), true, 'edit reset');
  assert.equal(docWasChangedElsewhere(prev, memCheck({ lastChecked: T0 + 11 * MIN })), true, 'doc ahead');
  assert.equal(docWasChangedElsewhere(prev, memCheck({ nextCheckAt: T0 + 20 * MIN })), true, 'doc scheduled later');
  assert.equal(docWasChangedElsewhere(prev, memCheck({ url: 'https://other.example' })), true);
  assert.equal(docWasChangedElsewhere(prev, memCheck({ maintenanceMode: true })), true);
  // Missing and false or null mean the same thing only when both are absent.
  assert.equal(docWasChangedElsewhere({ ...prev, maintenanceMode: undefined }, fromDoc(checkDoc({ maintenanceMode: null }))), false);
});

test('mergeResyncedCheck keeps probe state and pairs the certificate with its alert state', () => {
  const prev = memCheck({
    lastChecked: T0 + 10 * MIN,
    nextCheckAt: T0 + 12 * MIN,
    status: 'offline',
    consecutiveFailures: 3,
    pendingDownEmail: true,
    sslCertificate: { valid: true, lastChecked: T0 + 5 * MIN },
    sslAlertedState: 'warning',
  });

  const stale = fromDoc(checkDoc({
    name: 'Renamed',
    sslCertificate: { valid: false, lastChecked: T0 },
    sslAlertedState: 'ok',
  }));
  const merged = mergeResyncedCheck(prev, stale);
  assert.equal(merged.kept, true);
  assert.equal(raw(merged.check).name, 'Renamed');
  assert.equal(merged.check.status, 'offline');
  assert.equal(merged.check.consecutiveFailures, 3);
  assert.equal(merged.check.pendingDownEmail, true);
  assert.equal(merged.check.sslCertificate?.valid, true);
  assert.equal(merged.check.sslAlertedState, 'warning');
  assert.notEqual(merged.check, stale, 'the raw doc is not mutated');
  assert.equal(stale.status, 'online');

  // A cron refreshed the certificate after the runner last saw it.
  const cronDoc = memCheck({
    sslCertificate: { valid: false, lastChecked: T0 + 8 * MIN },
    sslAlertedState: 'error',
  });
  const fromCron = mergeResyncedCheck(prev, cronDoc);
  assert.equal(fromCron.kept, true);
  assert.equal(fromCron.check.sslCertificate?.valid, false);
  assert.equal(fromCron.check.sslAlertedState, 'error');

  assert.deepEqual(mergeResyncedCheck(undefined, stale), { check: stale, kept: false });
  assert.equal(mergeResyncedCheck(prev, memCheck({ lastChecked: 0 })).kept, false);
});

test('a stale doc does not restore an old DNS baseline over a runner re-baseline', () => {
  const oldBaseline = { A: { values: ['1.1.1.1'], capturedAt: T0 } };
  const newBaseline = { A: { values: ['2.2.2.2'], capturedAt: T0 + 10 * MIN } };
  const change: DnsMonitoring['changes'][number] = {
    recordType: 'A',
    changeType: 'changed',
    previousValues: ['1.1.1.1'],
    newValues: ['2.2.2.2'],
    detectedAt: T0 + 10 * MIN,
  };
  // Raw documents: an older one can lack `baseline` or `lastResult`.
  const dns = (over: Doc): DnsMonitoring =>
    ({ recordTypes: ['A'], autoAccept: false, changes: [], ...over }) as unknown as DnsMonitoring;

  // Memory re-baselined at T0+10; the write is still in the status buffer.
  const prev = memCheck({
    type: 'dns',
    lastChecked: T0 + 10 * MIN,
    nextCheckAt: T0 + 12 * MIN,
    dnsMonitoring: dns({
      baseline: newBaseline,
      changes: [change],
      autoAcceptConsecutiveCount: 0,
      lastResult: { A: { values: ['2.2.2.2'], queriedAt: T0 + 10 * MIN } },
    }),
  });
  const staleDns = dns({
    recordTypes: ['A', 'MX'],
    baseline: oldBaseline,
    lastResult: { A: { values: ['1.1.1.1'], queriedAt: T0 } },
  });

  // Resync over a doc that is only stale.
  const merged = mergeResyncedCheck(prev, memCheck({ type: 'dns', dnsMonitoring: staleDns }));
  assert.equal(merged.kept, true);
  assert.deepEqual(merged.check.dnsMonitoring?.baseline, newBaseline);
  assert.deepEqual(merged.check.dnsMonitoring?.changes, [change]);
  assert.equal(merged.check.dnsMonitoring?.lastResult.A.queriedAt, T0 + 10 * MIN);
  assert.deepEqual(merged.check.dnsMonitoring?.recordTypes, ['A', 'MX'], 'config still comes from the doc');

  // Same when an edit reset lastChecked, so the doc wins everything else.
  const edited = mergeResyncedCheck(prev, memCheck({ type: 'dns', lastChecked: 0, dnsMonitoring: staleDns }));
  assert.equal(edited.kept, false);
  assert.equal(edited.check.lastChecked, 0);
  assert.deepEqual(edited.check.dnsMonitoring?.baseline, newBaseline);

  // A baseline accepted through the API after the runner's is newer and wins.
  const accepted = { A: { values: ['3.3.3.3'], capturedAt: T0 + 11 * MIN } };
  const fromApi = mergeResyncedCheck(
    prev,
    memCheck({ type: 'dns', dnsMonitoring: dns({ baseline: accepted, autoAcceptConsecutiveCount: 0 }) }),
  );
  assert.deepEqual(fromApi.check.dnsMonitoring?.baseline, accepted);
  assert.deepEqual(fromApi.check.dnsMonitoring?.changes, []);
  assert.equal(fromApi.check.dnsMonitoring?.lastResult.A.queriedAt, T0 + 10 * MIN, 'only the runner writes lastResult');

  // Nothing to merge: the doc is returned untouched.
  const plain = memCheck();
  assert.equal(withFreshestDnsState(prev, plain), plain);
  assert.equal(withFreshestDnsState(undefined, plain), plain);
});

test('resyncSpreadDelayMs stays inside one interval and the cap', () => {
  assert.equal(resyncSpreadDelayMs({ checkFrequency: 2 }, () => 0), 0);
  assert.equal(resyncSpreadDelayMs({ checkFrequency: 2 }, () => 0.5), MIN);
  assert.ok(resyncSpreadDelayMs({ checkFrequency: 2 }, () => 0.999999) < 2 * MIN);
  assert.ok(resyncSpreadDelayMs({ checkFrequency: 60 }, () => 0.999999) < RESYNC_SPREAD_MAX_MS);
  assert.ok(resyncSpreadDelayMs({}, () => 0.999999) < RESYNC_SPREAD_MAX_MS);
});

test('init tells the alert rules how long the runner was away', async () => {
  // Most docs are hours old on purpose; the newest ones show when the last
  // process stopped.
  const docs = new Map<string, Doc>();
  for (let i = 0; i < 50; i++) docs.set(`c${i}`, checkDoc({ lastChecked: T0 - (i < 10 ? 3 : 600) * MIN }));
  const seen: Array<number | null> = [];
  const original = serverResume.noteLastSeen;
  serverResume.noteLastSeen = (at: number | null) => { seen.push(at); };
  try {
    await new CheckSchedule().init('vps-eu-1' as never, fakeFirestore(docs), { now: T0 });
  } finally {
    serverResume.noteLastSeen = original;
  }
  assert.deepEqual(seen, [T0 - 3 * MIN]);
});

test('the schedule and processOneCheck share one resume tracker', async () => {
  // checks.js requires the module, this side imports it.
  const { createRequire } = await import('node:module');
  const required = createRequire(import.meta.url)('../../../functions/lib/server-resume.js');
  assert.equal(required.serverResume, serverResume);
});

test('recheckNow brings a run forward, and only when the check is up, ours and enabled', async () => {
  const restore = silence();
  try {
    const schedule = await scheduleWith(new Map<string, Doc>([
      ['up', checkDoc()],
      ['down', checkDoc({ status: 'offline' })],
      ['off', checkDoc({ disabled: true })],
      ['due', checkDoc()],
    ]));
    const now = T0 + MIN;
    for (const id of ['up', 'down', 'off']) schedule.updateNextCheckAt(id, now + 10 * MIN, now);
    schedule.updateNextCheckAt('due', now - 1, now);

    assert.equal(schedule.recheckNow('up', now), true);
    for (const id of ['down', 'off', 'due', 'elsewhere']) assert.equal(schedule.recheckNow(id, now), false, id);

    assert.deepEqual(schedule.getDueChecks(now).map((c) => c.id).sort(), ['due', 'up']);
    assert.equal(schedule.getCheck('down')!.nextCheckAt, now + 10 * MIN);
  } finally {
    restore();
  }
});
