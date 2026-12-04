import test from "node:test";
import assert from "node:assert/strict";

import { evaluateRateLimitWindow } from "../callable-rate-limit-policy";
import { decideUserResume, USER_RESUME_COOLDOWN_MS } from "../email-resume-policy";
import { applyBounceEvent, type EmailSuppressionState } from "../email-suppression-policy";
import { clampStatsRange } from "../stats-range";
import { validateCheckName, CHECK_NAME_MAX_LENGTH } from "../check-name";
import {
  assertRecipientCount,
  isValidEmailRecipient,
  sanitizeAlertEvents,
  sanitizeEmailRecipients,
  sanitizeOptionalEvents,
  sanitizeOptionalRecipients,
} from "../alert-settings-validation";

const NOW = 1_780_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

// ── rate limit window ───────────────────────────────────────────────────────

test("rate limit: counts up to the limit, then refuses without counting", () => {
  let state = null as { windowStart: number; count: number } | null;
  for (let i = 0; i < 5; i++) {
    const v = evaluateRateLimitWindow(state, NOW + i, 5, HOUR);
    assert.equal(v.allowed, true);
    state = v.next;
  }
  const refused = evaluateRateLimitWindow(state, NOW + 10, 5, HOUR);
  assert.equal(refused.allowed, false);
  assert.equal(refused.next.count, 5);
  assert.ok(refused.retryAfterSeconds > 3500 && refused.retryAfterSeconds <= 3600);
});

test("rate limit: a new window starts once the old one has run out", () => {
  const v = evaluateRateLimitWindow({ windowStart: NOW, count: 5 }, NOW + HOUR, 5, HOUR);
  assert.equal(v.allowed, true);
  assert.deepEqual(v.next, { windowStart: NOW + HOUR, count: 1 });
});

test("rate limit: a window stamped in the future is not trusted", () => {
  const v = evaluateRateLimitWindow({ windowStart: NOW + DAY, count: 0 }, NOW, 5, HOUR);
  assert.equal(v.next.windowStart, NOW);
});

test("rate limit: cost larger than what is left is refused", () => {
  const v = evaluateRateLimitWindow({ windowStart: NOW, count: 3 }, NOW + 1, 5, HOUR, 3);
  assert.equal(v.allowed, false);
});

// ── resume of a suppressed address ──────────────────────────────────────────

const stateFor = (kind: "permanent" | "transient" | "complaint"): EmailSuppressionState =>
  applyBounceEvent(null, "a@example.com", kind, NOW).state;

test("resume: a spam complaint cannot be cleared by a user", () => {
  assert.equal(decideUserResume(stateFor("complaint"), NOW + 1), "complaint");
});

test("resume: a complaint stays refused even after a later hard bounce is not the last event", () => {
  const complained = stateFor("complaint");
  assert.equal(decideUserResume({ ...complained, userResumedAt: NOW - 30 * DAY }, NOW), "complaint");
});

test("resume: transient and first hard bounces can be cleared", () => {
  assert.equal(decideUserResume(stateFor("transient"), NOW + 1), "cleared");
  assert.equal(decideUserResume(stateFor("permanent"), NOW + 1), "cleared");
  assert.equal(decideUserResume(null, NOW), "cleared");
});

test("resume: a hard bounce soon after a resume is held for the cooldown", () => {
  const again = { ...stateFor("permanent"), userResumedAt: NOW - DAY };
  assert.equal(decideUserResume(again, NOW), "cooldown");
  const later = { ...stateFor("permanent"), userResumedAt: NOW - USER_RESUME_COOLDOWN_MS - 1 };
  assert.equal(decideUserResume(later, NOW), "cleared");
});

test("resume: the resume time survives the next bounce event", () => {
  const resumed = { ...stateFor("permanent"), permanent: false, userResumedAt: NOW };
  const next = applyBounceEvent(resumed, "a@example.com", "permanent", NOW + HOUR).state as
    EmailSuppressionState & { userResumedAt?: number };
  assert.equal(next.userResumedAt, NOW);
  assert.equal(decideUserResume(next, NOW + 2 * HOUR), "cooldown");
});

// ── stats range ─────────────────────────────────────────────────────────────

test("stats range: a zero, missing or ancient start is held at the retention floor", () => {
  const retention = 90 * DAY;
  for (const start of [0, undefined, null, "0", NaN, NOW - 5 * 365 * DAY]) {
    const r = clampStatsRange(start, NOW, NOW, retention);
    assert.equal(r.startDate, NOW - retention);
    assert.equal(r.endDate, NOW);
  }
});

test("stats range: a range inside retention is left alone", () => {
  const r = clampStatsRange(NOW - 7 * DAY, NOW - DAY, NOW, 90 * DAY);
  assert.deepEqual(r, { startDate: NOW - 7 * DAY, endDate: NOW - DAY });
});

test("stats range: end is never in the future and start never after end", () => {
  const r = clampStatsRange(NOW + DAY, NOW + 2 * DAY, NOW, 90 * DAY);
  assert.deepEqual(r, { startDate: NOW, endDate: NOW });
  const old = clampStatsRange(NOW - 400 * DAY, NOW - 300 * DAY, NOW, 90 * DAY);
  assert.equal(old.startDate, old.endDate);
});

// ── check name ──────────────────────────────────────────────────────────────

test("check name: missing or blank means no name", () => {
  for (const v of [undefined, null, "", "   "]) {
    assert.deepEqual(validateCheckName(v), { ok: true, name: undefined });
  }
});

test("check name: trimmed, and markup is allowed as plain text", () => {
  assert.deepEqual(validateCheckName("  My <b>site</b>  "), { ok: true, name: "My <b>site</b>" });
});

test("check name: non-strings, long names and control characters are refused", () => {
  assert.equal(validateCheckName({ $ne: 1 }).ok, false);
  assert.equal(validateCheckName(42).ok, false);
  assert.equal(validateCheckName("x".repeat(CHECK_NAME_MAX_LENGTH + 1)).ok, false);
  assert.equal(validateCheckName("x".repeat(CHECK_NAME_MAX_LENGTH)).ok, true);
  assert.equal(validateCheckName("line one\nline two").ok, false);
  assert.equal(validateCheckName("a\r\nSubject: hi").ok, false);
  assert.equal(validateCheckName("a" + String.fromCharCode(0x2028) + "b").ok, false);
});

// ── alert settings ──────────────────────────────────────────────────────────

test("recipients: plain and display-name forms pass", () => {
  assert.equal(isValidEmailRecipient("ops@example.com"), true);
  assert.equal(isValidEmailRecipient("Ops Team <ops@example.co.uk>"), true);
});

test("recipients: second addresses, header lines and junk are refused", () => {
  for (const bad of [
    "not-an-email",
    "a@b",
    "a@example.com, b@example.com",
    "x@evil.com, Ops <ops@example.com>",
    "ops@example.com\r\nBcc: x@evil.com",
    "Ops\n <ops@example.com>",
    "<script>@example.com",
    "a b@example.com",
    "a@example.com>",
    "x".repeat(300) + "@example.com",
  ]) {
    assert.equal(isValidEmailRecipient(bad), false, bad);
  }
});

test("recipients: sanitised list is trimmed and deduped, bad entries throw", () => {
  assert.deepEqual(
    sanitizeEmailRecipients([" a@example.com ", "A@example.com", "", 7, "b@example.com"]),
    ["a@example.com", "b@example.com"],
  );
  assert.throws(() => sanitizeEmailRecipients(["a@example.com", "nope"]));
  assert.deepEqual(sanitizeEmailRecipients("a@example.com"), []);
});

test("recipients: optional lists keep undefined and null, and enforce the cap", () => {
  assert.equal(sanitizeOptionalRecipients(undefined, 2), undefined);
  assert.equal(sanitizeOptionalRecipients(null, 2), null);
  assert.deepEqual(sanitizeOptionalRecipients(["a@example.com"], 2), ["a@example.com"]);
  assert.throws(() => sanitizeOptionalRecipients("a@example.com", 2));
  assert.throws(() => sanitizeOptionalRecipients(["a@example.com", "b@example.com", "c@example.com"], 2));
});

test("recipients: real but unusual addresses pass", () => {
  for (const good of ["o'brien@example.com", "user@bücher.de", "first.last+tag@sub.example.io"]) {
    assert.equal(isValidEmailRecipient(good), true, good);
  }
});

test("recipients: an entry already stored is accepted unchanged, new ones are still checked", () => {
  const stored = ["Doe, John <j@x.com>", "legacy address"];
  assert.deepEqual(
    sanitizeEmailRecipients(["Doe, John <j@x.com>", " LEGACY ADDRESS ", "new@example.com"], stored),
    ["Doe, John <j@x.com>", "LEGACY ADDRESS", "new@example.com"],
  );
  assert.throws(() => sanitizeEmailRecipients(["Doe, John <j@x.com>", "nope"], stored));
  // Not stored here, so it is validated like any new entry.
  assert.throws(() => sanitizeEmailRecipients(["Doe, John <j@x.com>"], []));
});

test("recipients: an override list over the cap may stay or shrink, not grow", () => {
  const stored = ["a@example.com", "b@example.com", "c@example.com"];
  assert.deepEqual(sanitizeOptionalRecipients(stored, 2, stored), stored);
  assert.deepEqual(sanitizeOptionalRecipients(stored.slice(0, 2), 2, stored), stored.slice(0, 2));
  assert.throws(() => sanitizeOptionalRecipients([...stored, "d@example.com"], 2, stored));
});

test("recipient cap: over the cap is refused unless the list is not growing", () => {
  assert.doesNotThrow(() => assertRecipientCount(10, 10, 0, "email addresses"));
  assert.throws(() => assertRecipientCount(11, 10, 0, "email addresses"));
  // An older list of 15 may be saved again or trimmed, not extended.
  assert.doesNotThrow(() => assertRecipientCount(15, 10, 15, "email addresses"));
  assert.doesNotThrow(() => assertRecipientCount(12, 10, 15, "email addresses"));
  assert.throws(() => assertRecipientCount(16, 10, 15, "email addresses"));
});

test("events: only short identifier strings survive, deduped and capped", () => {
  assert.deepEqual(
    sanitizeAlertEvents(["website_down", "website_down", " ssl_error ", 5, { a: 1 }, "<script>", "x".repeat(60)]),
    ["website_down", "ssl_error"],
  );
  assert.deepEqual(sanitizeAlertEvents("website_down"), []);
  assert.equal(sanitizeAlertEvents(Array.from({ length: 100 }, (_, i) => `event_${i}`)).length, 20);
  // Event names newer than this backend knows are kept.
  assert.deepEqual(sanitizeAlertEvents(["dns_record_changed"]), ["dns_record_changed"]);
});

test("events: optional lists keep undefined and null", () => {
  assert.equal(sanitizeOptionalEvents(undefined), undefined);
  assert.equal(sanitizeOptionalEvents(null), null);
  assert.deepEqual(sanitizeOptionalEvents(["website_up"]), ["website_up"]);
  assert.throws(() => sanitizeOptionalEvents("website_up"));
});
