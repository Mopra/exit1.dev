import test from "node:test";
import assert from "node:assert/strict";
import { certificateValidity } from "../certificate-validity";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2027, 0, 2);

test("valid now: no error", () => {
  assert.deepEqual(certificateValidity(NOW - DAY, NOW + 10 * DAY, NOW), { valid: true, daysUntilExpiry: 10 });
});

test("expired", () => {
  const r = certificateValidity(NOW - 100 * DAY, NOW - 3 * DAY, NOW);
  assert.equal(r.valid, false);
  assert.equal(r.error, "Certificate expired 3 days ago");
});

test("not valid yet is not called expired", () => {
  const r = certificateValidity(NOW + 3 * DAY, NOW + 90 * DAY, NOW);
  assert.equal(r.valid, false);
  assert.equal(r.daysUntilExpiry, 90);
  assert.equal(r.error, "Certificate is not valid yet, it starts on 2027-01-05");
});

test("dates that can not be read are not valid", () => {
  assert.equal(certificateValidity(NaN, NaN, NOW).valid, false);
});
