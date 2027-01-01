// Who a client report mail says it is from: the name rules, and the real test
// send and monthly send down to the request each provider gets. No network.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk, item, clerk, resetClerk } from "./fake-clerk";
import { clientSenderName } from "../sla-client-policy";
import { sampleClientPeriod } from "../sla-client-sample";

installFakeClerk();
process.env.DAY3_API_KEY = "day3-key";
process.env.RESEND_API_KEY = "re_key";
process.env.SLA_UNSUBSCRIBE_SECRET = "test-secret";
process.env.DAY3_FROM = "Exit1.dev <alerts@day3.example>";
process.env.RESEND_FROM = "Exit1.dev <alerts@resend.example>";

// Before "../init": the Clerk SDK keeps the fetch it finds when it loads.
const sent: Array<{ host: string; from: string }> = [];
let day3Fails = false;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const clerkFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "api.clerk.com") {
    const res = await clerkFetch(input, init);
    if (!/\/users\/[^/]+$/.test(url.pathname)) return res;
    return json({ ...(await res.json() as object), primary_email_address_id: "e1", email_addresses: [{ id: "e1", object: "email_address", email_address: "owner@acme.io", linked_to: [] }] });
  }
  if (!url.pathname.endsWith("/emails")) throw new Error(`unexpected request: ${url}`);
  sent.push({ host: url.hostname, from: JSON.parse(String(init?.body)).from });
  const isDay3 = !url.hostname.includes("resend");
  return isDay3 && day3Fails ? json({ error: { code: "content_blocked", message: "no" } }, 422) : json({ id: "em_1" });
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { sendSlaReportTest } = require("../sla-reports") as typeof import("../sla-reports");
const { runSlaMonthlyEmails } = require("../sla-email") as typeof import("../sla-email");
const { encodeSenderName, withSenderName } = require("../email-send") as typeof import("../email-send");
/* eslint-enable @typescript-eslint/no-require-imports */

test("the sender name is the company via exit1.dev", () => {
  assert.equal(clientSenderName(" Acme  Studio "), "Acme Studio via exit1.dev");
  assert.equal(clientSenderName("Smith, Jones & Søn's (ApS)"), "Smith, Jones & Søn's (ApS) via exit1.dev");
  assert.equal(clientSenderName("株式会社サンプル"), "株式会社サンプル via exit1.dev");
});

test("nothing unsafe reaches the header", () => {
  assert.equal(clientSenderName("Evil\r\nBcc: a@b.io\u0000"), "Evil Bcc: a b.io via exit1.dev");
  assert.equal(clientSenderName("\"Acme\" <x@y.io>\\"), "Acme x y.io via exit1.dev");
  assert.equal(clientSenderName("“Acme” ＜x＠y＞\u2028z"), "Acme x y z via exit1.dev");
  // Text that reverses what follows, and half of an emoji.
  assert.equal(clientSenderName("Ac\u202Eme\u200B \uD83D"), "Acme via exit1.dev");
});

test("long names are cut between characters, and an empty rest keeps the default sender", () => {
  assert.equal(clientSenderName("x".repeat(80)), `${"x".repeat(50)} via exit1.dev`);
  assert.equal(clientSenderName("a" + "🚀".repeat(60)), `a${"🚀".repeat(49)} via exit1.dev`);
  for (const nothing of [undefined, null, "", "  ", "\"<>@", "\u200B\n", "...", "\u200D"]) assert.equal(clientSenderName(nothing), undefined);
});

test("the name replaces only the name, never the address", () => {
  assert.equal(withSenderName("Exit1.dev <alerts@x.io>", "Acme, Inc via exit1.dev"), "\"Acme, Inc via exit1.dev\" <alerts@x.io>");
  assert.equal(withSenderName("alerts@x.io", "Acme"), "\"Acme\" <alerts@x.io>");
  assert.equal(withSenderName("Exit1.dev <alerts@x.io>", undefined), "Exit1.dev <alerts@x.io>");
});

/** What a mail app reads. The space between two encoded words is not part of the text. */
const decode = (s: string) =>
  s.replace(/\?= =\?/g, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, b64) => Buffer.from(b64, "base64").toString("utf8"));

test("non ASCII names become encoded words that read back the same", () => {
  assert.equal(encodeSenderName("Acme via exit1.dev"), "Acme via exit1.dev");
  for (const name of ["Blåbær Søn via exit1.dev", "株".repeat(50) + " via exit1.dev", "🚀".repeat(50)]) {
    const encoded = encodeSenderName(name);
    assert.match(encoded, /^[\x21-\x7e]+( [\x21-\x7e]+)*$/);
    for (const word of encoded.split(" ")) {
      assert.ok(word.length <= 75);
      assert.ok(!decode(word).includes("\ufffd"), "no character is split over two words");
    }
    assert.equal(decode(encoded), name);
  }
});

// ── Both sends ──────────────────────────────────────────────────────────────

const OWNER = "user_owner";
const db = new FakeFirestore();
db.install(firestore);

function putReport(over: Record<string, unknown>) {
  const report = {
    userId: OWNER, name: "Bakery", kind: "client", timezone: "UTC", checkIds: ["site"], folderPaths: [], targetPercent: 99.9,
    schedule: { enabled: true, recipients: ["client@shop.io"] }, "schedule.enabled": true, // the fake reads a dotted path as one key
    branding: { companyName: "Blåbær <b>" }, nextSendAfter: Date.parse("2027-01-01T02:00:00Z"), lastSentPeriod: null, ...over,
  };
  db.put("sla_reports", "r1", report);
  db.put("sla_reports/r1/periods", "2026-12", { ...sampleClientPeriod() } as unknown as Record<string, unknown>);
}
const NOW = Date.parse("2027-01-01T02:30:00Z");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sendTest = () => (sendSlaReportTest as any).run({ data: { reportId: "r1", period: "2026-12" }, auth: { uid: OWNER, token: {} }, rawRequest: { headers: {} } });

beforeEach(() => {
  resetClerk();
  db.reset();
  sent.length = 0;
  day3Fails = false;
  clerk.items = [item("pro", "active")];
  db.put("users", OWNER, { tier: "pro", subscribedPlanKey: "pro", tierSource: "clerk", tierUpdatedAt: Date.now() });
});

const ENCODED = `"${encodeSenderName("Blåbær b via exit1.dev")}" <alerts@day3.example>`;

test("a client report goes out under the company's name, test and monthly alike", async () => {
  putReport({});
  await sendTest();
  const run = await runSlaMonthlyEmails(NOW);
  assert.equal(run.sent, 1);
  assert.deepEqual(sent.map((s) => s.from), [ENCODED, ENCODED]);
  assert.ok(sent.every((s) => !s.host.includes("resend")));
});

test("the fallback keeps the name, with the fallback's own address", async () => {
  putReport({});
  day3Fails = true;
  await sendTest();
  assert.deepEqual(sent.map((s) => s.from), [ENCODED, "\"Blåbær b via exit1.dev\" <alerts@resend.example>"]);
  assert.match(sent[1].host, /resend/);
});

test("an SLA report, and a client report without a company, keep the current sender", async () => {
  for (const over of [{ kind: "sla" }, { kind: undefined }, { branding: null }, { branding: { companyName: "<>" } }]) {
    putReport(JSON.parse(JSON.stringify(over)));
    const doc = db.peek("sla_reports", "r1")!;
    if ("kind" in over && !over.kind) delete doc.kind;
    await runSlaMonthlyEmails(NOW);
  }
  assert.deepEqual(sent.map((s) => s.from), Array(4).fill("Exit1.dev <alerts@day3.example>"));
});
