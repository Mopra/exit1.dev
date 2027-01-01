import test from "node:test";
import assert from "node:assert/strict";

import { SLA_NOTE_MAX, computeClientExtras, knownExpiry, shareDomainExpiry, normalizeNote, noteChanges } from "../sla-client-policy";

const now = Date.parse("2027-01-01T12:00:00Z");

test("a note is trimmed plain text with its line breaks, at most 1000 characters", () => {
  assert.equal(normalizeNote("  Hi\r\nthere\u0000\u001b \n"), "Hi\nthere");
  assert.equal(normalizeNote("   "), "");
  assert.equal(normalizeNote(` ${"x".repeat(SLA_NOTE_MAX)} `).length, SLA_NOTE_MAX);
  assert.throws(() => normalizeNote("x".repeat(SLA_NOTE_MAX + 1)), /1000/);
  for (const bad of [undefined, null, 5, {}]) assert.throws(() => normalizeNote(bad), /text/);
});

test("a note can be set for the last 13 months in the report's zone", () => {
  assert.deepEqual(noteChanges({}, "2027-01", "Hi", "UTC", now), { "2027-01": "Hi" });
  assert.deepEqual(noteChanges(undefined, "2026-01", "Hi", "UTC", now), { "2026-01": "Hi" });
  assert.throws(() => noteChanges({}, "2025-12", "Hi", "UTC", now), /last 13 months/);
  assert.throws(() => noteChanges({}, "2027-02", "Hi", "UTC", now), /not started/);
  for (const bad of ["2027-13", "2027-1", null, "__proto__"]) assert.throws(() => noteChanges({}, bad, "Hi", "UTC", now), /Pick a month/);
  // 1 January 05:00 UTC is still December in New York.
  const early = Date.parse("2027-01-01T04:00:00Z");
  assert.throws(() => noteChanges({}, "2027-01", "Hi", "America/New_York", early), /not started/);
  assert.deepEqual(noteChanges({}, "2025-12", "Hi", "America/New_York", early), { "2025-12": "Hi" });
});

test("empty removes the month; notes older than the window are pruned, others are not named", () => {
  const stored = { "2025-10": "old", "2025-12": "old too", "2026-01": "kept", "2026-12": "gone" };
  assert.deepEqual(noteChanges(stored, "2026-12", " ", "UTC", now), { "2025-10": null, "2025-12": null, "2026-12": null });
});

test("a passed expiry date counts only when something looked after it", () => {
  assert.equal(knownExpiry(now - 5, now - 1, now), now - 5);
  assert.equal(knownExpiry(now - 5, now - 9, now), null);
  assert.equal(knownExpiry(now - 5, undefined, now), null);
  for (const bad of [undefined, null, 0, -1, NaN, "2027"]) assert.equal(knownExpiry(bad, now, now), null);
});

test("a date inside the warning window needs a recent lookup; a far one does not", () => {
  const D = 24 * 3600_000;
  assert.equal(knownExpiry(now + 90 * D, undefined, now), now + 90 * D);
  assert.equal(knownExpiry(now + 20 * D, now - D, now), now + 20 * D);
  assert.equal(knownExpiry(now + 20 * D, now - 7 * D, now), now + 20 * D);
  assert.equal(knownExpiry(now + 20 * D, now - 20 * D, now), null);
  assert.equal(knownExpiry(now + 20 * D, null, now), null);
  // Expired and seen expired, but that was long ago: it may be renewed by now.
  assert.equal(knownExpiry(now - 40 * D, now - 30 * D, now), null);
});

test("checks on one registrable domain share the date that was looked up last", () => {
  const at = (checkId: string, url: string, domainExpiresAt?: number, domainSeenAt?: number) => ({ checkId, name: checkId, url, domainExpiresAt, domainSeenAt });
  const out = Object.fromEntries(shareDomainExpiry([
    at("old", "https://www.acme.co.uk", 100, 1), at("new", "https://shop.acme.co.uk/x", 200, 5), at("unseen", "https://acme.co.uk", 300),
    at("none", "db.acme.co.uk:5432"), at("other", "https://other.co.uk"), at("gone", ""),
    at("v1", "https://a.vercel.app", 400, 9), at("v2", "https://b.vercel.app"), at("ip", "http://10.0.0.1"),
  ]));
  assert.deepEqual(out, { old: 200, new: 200, unseen: 200, none: 200, other: null, gone: null, v1: 400, v2: null, ip: null });
});

const site = (checkId: string) => ({ checkId, name: checkId, url: `https://${checkId}` });
const row = (checkId: string, day: string, samples: number, avgResponseMs: number) => ({ checkId, day, samples, avgResponseMs });

test("response times are weighted by sample count, per check and overall", () => {
  const extras = computeClientExtras([site("a"), { ...site("b"), sslExpiresAt: 7 }, site("c")], "2026-12", "UTC", [
    row("a", "2026-12-01", 300, 100), row("a", "2026-12-02", 100, 500),
    row("b", "2026-12-02", 400, 1000),
    row("a", "2026-12-03", 0, 9999), row("other", "2026-12-03", 50, 9999),
    row("a", "2026-11-30", 50, 9999), row("a", "2027-01-01", 50, 9999),
  ], now);
  assert.deepEqual(extras, {
    avgResponseMs: 600,
    checks: {
      a: { avgResponseMs: 200, sslExpiresAt: null, domainExpiresAt: null },
      b: { avgResponseMs: 1000, sslExpiresAt: 7, domainExpiresAt: null },
      c: { avgResponseMs: null, sslExpiresAt: null, domainExpiresAt: null },
    },
  });
});

test("a local month takes the UTC days whose middle is in it", () => {
  const rows = [row("a", "2026-11-30", 1, 50), row("a", "2026-12-01", 1, 100), row("a", "2026-12-31", 1, 300)];
  assert.equal(computeClientExtras([site("a")], "2026-12", "Europe/Copenhagen", rows, now).avgResponseMs, 200);
  // December starts at 10:00 UTC on 30 November there, and ends at 10:00 UTC on the 31st.
  assert.equal(computeClientExtras([site("a")], "2026-12", "Pacific/Kiritimati", rows, now).avgResponseMs, 75);
});

test("a failed read gives null response times and keeps the expiry dates", () => {
  const extras = computeClientExtras([{ ...site("a"), domainExpiresAt: 9 }], "2026-12", "UTC", null, now);
  assert.deepEqual(extras, { avgResponseMs: null, checks: { a: { avgResponseMs: null, sslExpiresAt: null, domainExpiresAt: 9 } } });
});

test("expiry dates are not put into a month that ended more than a few days ago", () => {
  const checks = [{ ...site("a"), sslExpiresAt: 7, domainExpiresAt: 9 }];
  const expiry = (nowMs: number) => {
    const { sslExpiresAt, domainExpiresAt } = computeClientExtras(checks, "2026-12", "UTC", [], nowMs).checks.a;
    return [sslExpiresAt, domainExpiresAt];
  };
  assert.deepEqual(expiry(Date.parse("2026-12-10T00:00:00Z")), [7, 9]);
  assert.deepEqual(expiry(Date.parse("2027-01-03T23:00:00Z")), [7, 9]);
  assert.deepEqual(expiry(Date.parse("2027-01-04T01:00:00Z")), [null, null]);
});
