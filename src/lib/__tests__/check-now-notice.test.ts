import test from 'node:test';
import assert from 'node:assert/strict';

import { checkNowNotice } from '../check-now-notice.ts';

const at = { lastChecked: 1 };

test('a failed try that is being confirmed says so, with the reason', () => {
  const notice = checkNowNotice({ ...at, status: 'online', confirming: true, error: 'HTTP 500' });
  assert.match(notice?.title ?? '', /checking again/);
  assert.equal(notice?.description, 'HTTP 500');
  assert.ok(checkNowNotice({ ...at, status: 'online', confirming: true }));
});

test('a paused check or one in maintenance is not checked again', () => {
  const notice = checkNowNotice({ ...at, status: 'online', confirming: false, error: 'HTTP 500' });
  assert.deepEqual(notice, { title: 'This try failed.', description: 'HTTP 500' });
});

test('a try that never ran is not a failure of the site', () => {
  assert.match(checkNowNotice({ ...at, status: 'online', error: 'Bad url' })?.title ?? '', /could not run/);
});

test('a plain result needs no words', () => {
  assert.equal(checkNowNotice({ ...at, status: 'online' }), null);
  assert.equal(checkNowNotice({ ...at, status: 'offline' }), null);
});
