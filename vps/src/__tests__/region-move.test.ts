/**
 * Moving checks between the two runners.
 *
 * Both runners hear about the edit through check_edits and read the same doc.
 * The old one must let go and the new one must pick up, with nothing lost.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Firestore } from '@google-cloud/firestore';
import { CheckSchedule } from '../check-schedule.js';

type Doc = Record<string, unknown>;
type Snapshot = { docChanges: () => Array<{ type: string; doc: { data: () => Doc } }> };

const MIN = 60_000;

/** `checks` docs plus a `check_edits` stream that both runners listen to. */
function fakeFirestore(docs: Map<string, Doc>) {
  const listeners: Array<(s: Snapshot) => void> = [];
  const firestore = {
    collection: (name: string) =>
      name === 'check_edits'
        ? {
            onSnapshot: (next: (s: Snapshot) => void) => {
              listeners.push(next);
              next({ docChanges: () => [] });
              return () => {};
            },
          }
        : {
            where: (_field: string, _op: string, region: string) => ({
              get: async () => ({
                docs: [...docs.entries()]
                  .filter(([, d]) => d.checkRegion === region)
                  .map(([id, d]) => ({ id, data: () => ({ ...d }) })),
              }),
            }),
            doc: (id: string) => ({
              get: async () => ({ id, exists: docs.has(id), data: () => ({ ...docs.get(id) }) }),
            }),
          },
  } as unknown as Firestore;
  const notify = (checkId: string) => {
    for (const next of listeners) {
      next({
        docChanges: () => [
          { type: 'added', doc: { data: () => ({ checkId, action: 'modified', timestamp: Date.now() }) } },
        ],
      });
    }
  };
  return { firestore, notify };
}

test('300 checks moved to Boston are each owned by exactly one runner and due at once', async () => {
  const info = console.info;
  console.info = () => {};
  try {
    const now = Date.now();
    const docs = new Map<string, Doc>();
    for (let i = 0; i < 300; i++) {
      docs.set(`c${i}`, {
        userId: 'u', type: 'website', checkFrequency: 5, disabled: i === 0, status: 'online',
        consecutiveFailures: 0, lastChecked: now - MIN, nextCheckAt: now + 4 * MIN, checkRegion: 'vps-eu-1',
      });
    }
    docs.set('stays', { ...docs.get('c1'), });

    const { firestore, notify } = fakeFirestore(docs);
    const eu = new CheckSchedule();
    const us = new CheckSchedule();
    const goneFromEu: string[] = [];
    eu.setCheckEditedCallback((id, gone) => { if (gone) goneFromEu.push(id); });
    await eu.init('vps-eu-1' as never, firestore);
    await us.init('vps-us-1' as never, firestore);
    eu.startRealtimeSync();
    us.startRealtimeSync();

    // What updateCheck writes for a region change.
    for (let i = 0; i < 300; i++) {
      docs.set(`c${i}`, {
        ...docs.get(`c${i}`),
        checkRegion: 'vps-us-1', checkRegionOverride: 'vps-us-1', lastChecked: 0, nextCheckAt: Date.now(),
      });
      notify(`c${i}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    const ids = (s: CheckSchedule) => [...s.allChecks()].map((c) => c.id);
    assert.deepEqual(ids(eu), ['stays']);
    assert.equal(ids(us).length, 300);
    assert.equal(goneFromEu.length, 300, 'the old runner drops what it had buffered');

    const later = Date.now() + 1;
    assert.equal(eu.getDueChecks(later).length, 0);
    assert.equal(us.getDueChecks(later).length, 299, 'all but the paused one run at once');
    // The state that decides alerts comes along, so an online check stays online.
    assert.equal(us.getCheck('c7')!.status, 'online');
    assert.equal(us.getCheck('c7')!.lastChecked, 0);
  } finally {
    console.info = info;
  }
});
