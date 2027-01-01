/**
 * The job table of the cron host: no two jobs share a claim doc, and the
 * report rollup is a job of its own, after the SLA rollup.
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOBS, latestSlot } from '../cron.js';

const job = (name: string) => {
  const found = JOBS.find((j) => j.name === name);
  assert.ok(found, name);
  return found;
};

test('every job has its own name, because the claim doc is named after it', () => {
  assert.equal(new Set(JOBS.map((j) => j.name)).size, JOBS.length);
});

test('reportRollup runs once per slot across both boxes, at 25 past, between the SLA rollup and its mail', () => {
  const report = job('reportRollup');
  const sla = job('slaRollup');
  const mail = job('slaMonthlyEmails');
  assert.deepEqual(report.hours, [2, 8, 14, 20]);
  assert.equal(report.perHost, undefined);
  assert.equal(report.minute, 25);
  assert.ok(sla.minute < report.minute && report.minute < mail.minute);
  assert.equal(new Date(latestSlot(report, Date.parse('2027-01-02T08:24:00Z'))).toISOString(), '2027-01-02T02:25:00.000Z');
  assert.equal(new Date(latestSlot(report, Date.parse('2027-01-02T08:25:00Z'))).toISOString(), '2027-01-02T08:25:00.000Z');
});

test('the SLA jobs are where they were', () => {
  for (const [name, minute] of [['slaRollup', 10], ['slaMonthlyEmails', 40]] as const) {
    assert.deepEqual(job(name).hours, [2, 8, 14, 20]);
    assert.equal(job(name).minute, minute);
  }
});

test('the purge of deleted accounts never overlaps the nightly history purge', () => {
  const nightly = job('bigQueryHistoryPurge');
  const deleted = job('deletedAccountPurge');
  assert.deepEqual(deleted.hours, nightly.hours);
  assert.ok((deleted.minute - nightly.minute) * 60_000 >= nightly.leaseMs);
  assert.equal(deleted.perHost, undefined);
});
