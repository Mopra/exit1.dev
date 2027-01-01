// What the WHOIS parser reads from real registry answers. No network: only the
// parser runs, on saved answers.
import test from "node:test";
import assert from "node:assert/strict";
import { parseWhoisDate, parseWhoisResponse } from "../whois-client";
import { parseRdapResponse } from "../rdap-client";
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
  assert.equal(info.expiryDate, new Date("2027-09-10T04:09:21Z").getTime());
  assert.equal(info.createdDate, new Date("2014-09-10T04:09:21Z").getTime());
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

// Lines as the registries sent them on 2027-01-02, by ending.
const REAL_LINES: Array<[tld: string, lines: string, expires: string, created: string]> = [
  ["pt", "Creation Date: 30/10/2002 00:00:00\nExpiration Date: 02/11/2027 23:59:00", "2027-11-02", "2002-10-30"],
  ["rs", "Registration date: 10.03.2008 12:31:19\nModification date: 17.02.2026 22:18:21\nExpiration date: 10.03.2027 12:31:19", "2027-03-10", "2008-03-10"],
  ["cl", "Creation date: 2002-10-22 17:48:23 CLST\nExpiration date: 2027-11-20 14:48:02 CLST", "2027-11-20", "2002-10-22"],
  ["ee", "status:     ok (paid and in zone)\nregistered: 2010-07-04 04:34:46 +03:00\nchanged:    2026-10-19 19:45:09 +03:00\nexpire:     2027-11-09", "2027-11-09", "2010-07-04"],
  ["tr", "Created on..............: 2001-Aug-23.\nExpires on..............: 2027-Aug-22.\nLast Update Time: 2027-01-02T02:31:28+03:00", "2027-08-22", "2001-08-23"],
  ["is", "created:      December  7 1995\nexpires:      December  7 2027", "2027-12-07", "1995-12-07"],
  ["hk", "Domain Name Commencement Date: 14-07-2001\nExpiry Date: 20-11-2027 ", "2027-11-20", ""],
  ["im", "Expiry Date: 16/08/2027 23:59:39", "2027-08-16", ""],
  ["dk", "Registered:           1999-01-10\nExpires:              2027-03-31", "2027-03-31", "1999-01-10"],
  ["ru", "created:       2004-03-03T21:00:00Z\npaid-till:     2027-03-04T21:00:00Z", "2027-03-04", "2004-03-03"],
];
for (const [tld, lines, expires, created] of REAL_LINES) {
  test(`.${tld}: the dates are read as the registry means them`, () => {
    for (const raw of [lines, crlf(lines)]) {
      const info = parseWhoisResponse(raw, tld);
      assert.equal(day(info.expiryDate), expires);
      if (created) assert.equal(day(info.createdDate), created);
    }
  });
}

test("day and month are never guessed", () => {
  for (const tld of ["pt", "rs", "hk", "im"]) {
    assert.equal(day(parseWhoisDate("03/02/2027", tld)), "2027-02-03", tld);
    assert.equal(day(parseWhoisDate("03.02.2027", tld)), "2027-02-03", tld);
    assert.equal(day(parseWhoisDate("03-02-2027", tld)), "2027-02-03", tld);
  }
  assert.equal(parseWhoisDate("03/02/2027", "xx"), undefined, "unknown registry, either could be meant");
  assert.equal(day(parseWhoisDate("23/02/2027", "xx")), "2027-02-23");
  assert.equal(day(parseWhoisDate("02/23/2027", "xx")), "2027-02-23");
  assert.equal(parseWhoisDate("02/23/2027", "pt"), undefined, "no 23rd month");
});

test("written months, zones and nonsense", () => {
  assert.equal(day(parseWhoisDate("31-December-2025", "uk")), "2025-12-31");
  assert.equal(day(parseWhoisDate("00:00:00 31-Dec-2025", "uk")), "2025-12-31");
  assert.equal(day(parseWhoisDate("May 22 2027", "is")), "2027-05-22");
  assert.equal(day(parseWhoisDate("2027. 11. 20.", "kr")), "2027-11-20");
  assert.equal(parseWhoisDate("2027-11-20 14:48:02 CLST", "cl"), Date.parse("2027-11-20T17:48:02Z"));
  assert.equal(parseWhoisDate("2010-07-04 04:34:46 +03:00", "ee"), Date.parse("2010-07-04T01:34:46Z"));
  assert.equal(parseWhoisDate("2027-01-01T18:12:37.711066+00:00", "lv"), Date.parse("2027-01-01T18:12:37Z"));
  for (const text of ["", "-", "Not Disclosed", "2027-02-31", "31.02.2027", "never", "No expiry 12"]) {
    assert.equal(parseWhoisDate(text, "pt"), undefined, text);
  }
});

test(".is over RDAP: \"soft expiration\" is the expiry date, unless there is a plain one", () => {
  const event = (eventAction: string, eventDate: string) => ({ eventAction, eventDate });
  const parse = (...events: Array<{ eventAction: string; eventDate: string }>) =>
    day(parseRdapResponse({ objectClassName: "domain", ldhName: "example.is", status: ["active"], events }).expiryDate);
  const soft = event("soft expiration", "2027-05-22T00:00:00+00:00");
  assert.equal(parse(event("registration", "2002-05-22T00:00:01+00:00"), soft), "2027-05-22");
  assert.equal(parse(event("expiration", "2027-06-30T00:00:00Z"), soft), "2027-06-30");
  assert.equal(parse(event("expiration", "03/02/2027")), undefined);
});
