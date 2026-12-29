/**
 * The runner keeps an unconfirmed tier only briefly.
 *
 * The three shapes below are the ones getUserTierDetailed returns
 * (functions/src/init.ts).
 *
 * Run: npm test (in vps/)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUnconfirmedTier, tierCacheTtlMs, tierToStamp, TIMED_OUT_TIER_LOOKUP } from '../tier-cache-ttl.js';

const HOUR = 60 * 60 * 1000;
const SHORT = 2 * 60 * 1000;

test('a confirmed tier is kept for the full TTL', () => {
  assert.equal(tierCacheTtlMs({ failedOpen: false, confirmed: true }, HOUR, SHORT), HOUR);
});

test('a safe default after a failed read is kept briefly', () => {
  assert.equal(tierCacheTtlMs({ failedOpen: true, confirmed: false }, HOUR, SHORT), SHORT);
});

test('a last known tier that Clerk could not refresh is kept briefly', () => {
  const lastKnown = { failedOpen: false, confirmed: false };
  assert.equal(isUnconfirmedTier(lastKnown), true);
  assert.equal(tierCacheTtlMs(lastKnown, HOUR, SHORT), SHORT);
});

test('a result without the confirmed flag keeps the full TTL', () => {
  assert.equal(tierCacheTtlMs({ failedOpen: false }, HOUR, SHORT), HOUR);
  assert.equal(tierCacheTtlMs({}, HOUR, SHORT), HOUR);
});

test('the short TTL never extends a full TTL that is set lower', () => {
  assert.equal(tierCacheTtlMs({ failedOpen: false, confirmed: false }, 60_000, SHORT), 60_000);
});

test('a timed out read never replaces the tier stored on the check', () => {
  for (const stored of ['free', 'indie', 'nano', 'pro']) {
    assert.equal(tierToStamp(TIMED_OUT_TIER_LOOKUP, stored), stored);
  }
});

test('a timed out read is kept briefly, like a failed read', () => {
  assert.equal(isUnconfirmedTier(TIMED_OUT_TIER_LOOKUP), true);
  assert.equal(tierCacheTtlMs(TIMED_OUT_TIER_LOOKUP, HOUR, SHORT), SHORT);
});

test('a failed read never replaces the tier stored on the check', () => {
  assert.equal(tierToStamp({ tier: 'free', failedOpen: true, confirmed: false }, 'nano'), 'nano');
});

test('a check with no stored tier takes the safe default', () => {
  assert.equal(tierToStamp(TIMED_OUT_TIER_LOOKUP, undefined), 'free');
  assert.equal(tierToStamp(TIMED_OUT_TIER_LOOKUP, null), 'free');
});

test('a real answer is used as it is, up or down', () => {
  assert.equal(tierToStamp({ tier: 'pro', failedOpen: false, confirmed: true }, 'free'), 'pro');
  assert.equal(tierToStamp({ tier: 'free', failedOpen: false, confirmed: true }, 'nano'), 'free');
  assert.equal(tierToStamp({ tier: 'nano' }, 'free'), 'nano');
});

test('a last known tier that Clerk could not refresh is still used', () => {
  assert.equal(tierToStamp({ tier: 'nano', failedOpen: false, confirmed: false }, 'free'), 'nano');
});
