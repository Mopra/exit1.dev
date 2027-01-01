// What the WHOIS parser reads from real registry answers. No network: only the
// parser runs, on saved answers.
import test from "node:test";
import assert from "node:assert/strict";
import { parseWhoisResponse } from "../whois-client";
import { CN_ANSWER, DE_ANSWER, EU_ANSWER, SK_ANSWERS } from "./fixtures/whois-answers";

const day = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString().slice(0, 10));
// A registry may answer with CRLF line ends, whichever the saved file has.
const crlf = (raw: string) => raw.replace(/\n/g, "\r\n");

const SK_DATES = [
  { created: "2026-01-31", expires: "2028-01-31", updated: "2026-03-09" },
  { created: "2020-07-13", expires: "2027-07-13", updated: "2026-02-26" },
];

SK_ANSWERS.forEach((answer, i) => {
  for (const raw of [answer, crlf(answer)]) {
    test(`.sk answer ${i + 1} (${raw === answer ? "LF" : "CRLF"}): "Valid Until" is the expiry date`, () => {
      const info = parseWhoisResponse(raw, "sk");
      assert.equal(day(info.expiryDate), SK_DATES[i].expires);
      // The domain's own dates, not those of the registrant or registrar below it.
      assert.equal(day(info.createdDate), SK_DATES[i].created);
      assert.equal(day(info.updatedDate), SK_DATES[i].updated);
      assert.equal(typeof info.daysUntilExpiry, "number");
      assert.deepEqual(info.nameservers, ["ns1.example.com", "ns2.example.com"]);
    });
  }
});

test(".cn: \"Expiration Time\" and \"Registration Time\" are read", () => {
  const info = parseWhoisResponse(CN_ANSWER, "cn");
  assert.equal(info.expiryDate, new Date("2027-09-10 04:09:21").getTime());
  assert.equal(info.createdDate, new Date("2014-09-10 04:09:21").getTime());
  assert.equal(typeof info.daysUntilExpiry, "number");
});

test(".de and .eu send no expiry date, and none is made up", () => {
  for (const [raw, tld] of [[DE_ANSWER, "de"], [EU_ANSWER, "eu"]]) {
    const info = parseWhoisResponse(raw, tld);
    assert.equal(info.expiryDate, undefined, tld);
    assert.equal(info.daysUntilExpiry, undefined, tld);
  }
});

test("the older labels still win over the new ones", () => {
  const info = parseWhoisResponse(
    "Registry Expiry Date: 2030-01-02T00:00:00Z\nUpdated Date: 2026-01-02T00:00:00Z\nValid Until: 2031-01-01\nUpdated: 2020-01-01\n",
    "com",
  );
  assert.equal(day(info.expiryDate), "2030-01-02");
  assert.equal(day(info.updatedDate), "2026-01-02");
});
