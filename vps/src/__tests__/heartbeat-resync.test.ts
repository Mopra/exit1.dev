/**
 * Edits the listener missed are found by the full resync, for heartbeats too:
 * the ping token of a new check, and the old ping of a resumed one.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from '@google-cloud/firestore';
import { CheckSchedule } from '../check-schedule.js';
import { pingWasReset } from '../heartbeat-reset.js';

const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

type Doc = Record<string, unknown>;

const running: Doc = {
  type: 'heartbeat', userId: 'u', url: 'heartbeat://x', heartbeatToken: 'x', checkFrequency: 60, disabled: false,
  status: 'online', lastChecked: T0 - 30 * HOUR, nextCheckAt: T0 + HOUR, lastPingAt: T0 - 30 * HOUR, updatedAt: T0 - 29 * HOUR,
};
const paused: Doc = { ...running, disabled: true };
const resumed: Doc = { ...paused, disabled: false, status: 'unknown', lastChecked: 0, nextCheckAt: T0, lastPingAt: null, updatedAt: T0 };

/** A schedule that loaded `first`, with the ping the runner holds, wired as in runner.ts. */
async function runner(first: Doc | null, ping?: { at: number; stored: boolean }) {
  let doc = first;
  let duringRead = () => {};
  let notify: (checkId: string, action: string) => void = () => {};
  const firestore = {
    collection: (name: string) => ({
      where: () => ({
        get: async () => {
          const docs = doc ? [{ id: 'hb', data: () => doc }] : [];
          duringRead();
          return { docs };
        },
      }),
      onSnapshot: (cb: (snap: unknown) => void) => {
        assert.equal(name, 'check_edits');
        cb({ docChanges: () => [] });
        notify = (checkId, action) => cb({ docChanges: () => [{ type: 'added', doc: { data: () => ({ checkId, action, timestamp: 0 }) } }] });
        return () => {};
      },
    }),
  } as unknown as Firestore;
  const schedule = new CheckSchedule();
  await schedule.init('vps-eu-1', firestore, { now: T0 });
  schedule.startRealtimeSync();
  const held = { ping: ping?.at, tokens: new Set(first ? [String(first.heartbeatToken)] : []), calls: 0 };
  schedule.setHeartbeatChangeCallback((action, _id, check) => {
    held.calls++;
    held.tokens.clear();
    if (action === 'removed') return;
    held.tokens.add(check!.heartbeatToken!);
    if (pingWasReset(check!, { heldAt: held.ping, storedAt: ping?.stored ? held.ping : undefined, pending: !ping?.stored })) held.ping = undefined;
  });
  return {
    held,
    schedule,
    remove: () => notify('hb', 'removed'),
    resync: (next: Doc, during = () => {}) => { doc = next; duringRead = during; return schedule.fullResync({ now: T0 + 1000 }); },
  };
}

test('a missed "created" notice: the ping address works after the resync', async () => {
  const r = await runner(null);
  await r.resync(running);
  assert.deepEqual([...r.held.tokens], ['x']);
});

test('a check deleted while the resync was reading does not come back', async () => {
  const r = await runner(running);
  await r.resync(running, r.remove);
  assert.deepEqual([...r.held.tokens], []);
  assert.equal(r.schedule.getCheck('hb'), undefined);
});

test('a missed resume: the ping from before the pause goes', async () => {
  const r = await runner(paused, { at: T0 - 30 * HOUR, stored: true });
  await r.resync(resumed);
  assert.equal(r.held.ping, undefined);
});

test('a missed resume keeps a fresh ping, stored or not', async () => {
  for (const stored of [true, false]) {
    const r = await runner(paused, { at: T0 - 60_000, stored });
    await r.resync(resumed);
    assert.equal(r.held.ping, T0 - 60_000);
  }
});

test('a ping that came in and was stored while the resync was reading stays', async () => {
  const r = await runner(paused, { at: T0 - 30 * HOUR, stored: true });
  await r.resync(resumed, () => { r.held.ping = T0 + 500; });
  assert.equal(r.held.ping, T0 + 500);
});

test('a check nobody edited is left alone', async () => {
  const r = await runner(running, { at: T0 - 60_000, stored: true });
  await r.resync(running);
  assert.equal(r.held.calls, 0);
});

test('an edit handled during the read is not undone by the older doc', async () => {
  const r = await runner(running, { at: T0 - 60_000, stored: true });
  await r.resync(running, () => {
    // What handleCheckEdit does with the newer doc: a regenerated token.
    r.held.tokens = new Set(['new']);
    r.schedule.updateCheck('hb', { heartbeatToken: 'new', url: 'heartbeat://new', updatedAt: T0 } as never);
  });
  assert.deepEqual([...r.held.tokens], ['new']);
});
