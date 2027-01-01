// Client reports through the real callables and the real period writer, against
// an in-memory Firestore and a BigQuery that never leaves this process.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";
import { FakeFirestore } from "./fake-firestore";
import { installFakeClerk, item, clerk, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const sla = require("../sla-reports") as typeof import("../sla-reports");
const { addExtrasToFinalPeriod, computeAndWritePeriods } = require("../sla-snapshot") as typeof import("../sla-snapshot");
const { buildSlaEmailFor } = require("../sla-email") as typeof import("../sla-email");
const { formatSlaPeriod } = require("../public-api-sla-format") as typeof import("../public-api-sla-format");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Period = Parameters<typeof buildSlaEmailFor>[2];
type Report = Parameters<typeof buildSlaEmailFor>[1];

const OWNER = "user_owner";
const db = new FakeFirestore();
db.install(firestore);

// The shared fake knows neither update(FieldPath, value, ...) nor set() with
// mergeFields. Both replace the field they name whole.
const isDelete = (v: unknown) => v?.constructor?.name === "DeleteTransform";
const plainCollection = firestore.collection as unknown as (name: string) => { doc: (id?: string) => Doc };
Object.assign(firestore, {
  collection: (name: string) => {
    const col = plainCollection(name);
    return { ...col, doc: (id?: string) => {
      const ref = col.doc(id) as { id: string; collection: (s: string) => unknown; update: (d: Doc) => Promise<void> } & Doc;
      return { ...ref, collection: (sub: string) => firestore.collection(`${name}/${ref.id}/${sub}`), update: async (...args: unknown[]) => {
        if (args.length === 1) return ref.update(args[0] as Doc);
        const doc = structuredClone(db.peek(name, ref.id) ?? {});
        for (let i = 0; i < args.length; i += 2) {
          const path = typeof args[i] === "string" ? [args[i] as string] : (args[i] as { segments: string[] }).segments;
          const parent = path.slice(0, -1).reduce((d, k) => (d[k] ??= {}) as Doc, doc);
          if (isDelete(args[i + 1])) delete parent[path[path.length - 1]];
          else parent[path[path.length - 1]] = args[i + 1];
        }
        db.put(name, ref.id, doc);
      } };
    } };
  },
  // The shared fake cannot mask a nested field like "sslCertificate.validTo", so hand back whole documents.
  getAll: async (...args: Array<{ get?: () => Promise<unknown> }>) => Promise.all(args.flatMap((a) => (a.get ? [a.get()] : []))),
  batch: () => ({
    set: (ref: { collectionName: string; id: string }, data: Doc, options: { mergeFields: string[] }) => {
      const doc = { ...(db.peek(ref.collectionName, ref.id) ?? {}) };
      for (const f of options.mergeFields) {
        if (isDelete(data[f])) delete doc[f];
        else doc[f] = data[f];
      }
      db.put(ref.collectionName, ref.id, doc);
    },
    commit: async () => undefined,
  }),
});

let responseRows: () => Promise<unknown[]>;
const queries: Array<{ query: string; params: Record<string, { value: string } & string[]>; maximumBytesBilled?: string }> = [];
const bq = BigQuery.prototype as unknown as Record<string, unknown>;
bq.query = async (q: (typeof queries)[number]) => { queries.push(q); return [await responseRows()]; };
bq.createQueryJob = async () => [{ getQueryResults: async () => [[]], getMetadata: async () => [{}] }];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc, uid: string | null = OWNER) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: uid ? { uid, token: {} } : undefined, rawRequest: { headers: {} } }) as Promise<any>;

const setTier = (tier: "free" | "pro") => {
  clerk.items = [tier === "free" ? item("free_user", "active", { period_end: null }) : item("pro", "active")];
  db.put("users", OWNER, { tier, subscribedPlanKey: tier === "free" ? "free_user" : tier, tierSource: "clerk", tierUpdatedAt: Date.now() });
};

const input = { name: "Acme Corp", targetPercent: 99.5, checkIds: ["a"], folderPaths: [], timezone: "UTC", schedule: { enabled: false, recipients: [] } };
const stored = () => db.peek("sla_reports", "r1")!;
const thisMonth = new Date().toISOString().slice(0, 7);

beforeEach(() => {
  resetClerk();
  db.reset();
  queries.length = 0;
  responseRows = async () => [];
  setTier("pro");
  db.put("checks", "a", { userId: OWNER, name: "A", url: "https://a.example.com", type: "website" });
  db.put("sla_reports", "r1", {
    ...input, userId: OWNER, kind: "client", replyTo: "ann@acme.com", notes: { [thisMonth]: "Hello" }, countBlockedAsDown: false, branding: null,
    unsubscribed: [], nextSendAfter: null, lastSentPeriod: "2026-11", lastSentAt: 5, lastFinalPeriod: "2026-11", createdAt: 1, createdBy: OWNER, updatedAt: 1,
  });
});

test("an old tab's edit keeps kind, replyTo, notes and the sent history", async () => {
  await call(sla.upsertSlaReport, { ...input, reportId: "r1", name: "Renamed" });
  const r = stored();
  assert.deepEqual([r.name, r.kind, r.replyTo, r.notes, r.lastSentPeriod, r.lastSentAt], ["Renamed", "client", "ann@acme.com", { [thisMonth]: "Hello" }, "2026-11", 5]);
});

test("switching kind keeps the target, the notes and the sent history; replyTo null clears it", async () => {
  await call(sla.upsertSlaReport, { ...input, reportId: "r1", kind: "sla", replyTo: null });
  assert.deepEqual([stored().kind, stored().replyTo, stored().targetPercent, stored().lastSentPeriod, stored().notes], ["sla", null, 99.5, "2026-11", { [thisMonth]: "Hello" }]);
  const { targetPercent: _t, ...noTarget } = input;
  assert.ok(_t);
  await call(sla.upsertSlaReport, { ...noTarget, reportId: "r1", kind: "client" });
  assert.deepEqual([stored().kind, stored().targetPercent], ["client", 99.5]);
});

test("a new report without kind is an SLA report", async () => {
  db.data.delete("sla_reports");
  // The shared fake has no count() or create(); reuse its query and set.
  const col = firestore.collection as unknown as (n: string) => Doc;
  const patched = (name: string) => {
    const c = col(name) as { doc: (id?: string) => Doc };
    return name !== "sla_reports" ? c : {
      ...c,
      where: () => ({ count: () => ({ get: async () => ({ data: () => ({ count: 0 }) }) }) }),
      doc: (id?: string) => { const ref = c.doc(id); return { ...ref, create: ref.set }; },
    };
  };
  Object.assign(firestore, { collection: patched });
  try {
    const { reportId } = await call(sla.upsertSlaReport, input);
    assert.equal(db.peek("sla_reports", reportId)!.kind, "sla");
    assert.equal(db.peek("sla_reports", reportId)!.replyTo, null);
  } finally {
    Object.assign(firestore, { collection: col });
  }
});

test("setSlaReportNote writes one month, removes on empty and prunes old ones", async () => {
  db.put("sla_reports", "r1", { ...stored(), notes: { "2020-01": "ancient", [thisMonth]: "Hello" } });
  assert.deepEqual(await call(sla.setSlaReportNote, { reportId: "r1", period: thisMonth, note: "  New text " }), { ok: true });
  assert.deepEqual(stored().notes, { [thisMonth]: "New text" });
  assert.equal(stored().updatedBy, OWNER);
  await call(sla.setSlaReportNote, { reportId: "r1", period: thisMonth, note: "" });
  assert.deepEqual(stored().notes, {});
});

test("setSlaReportNote refuses strangers, other plans and bad input", async () => {
  const args = { reportId: "r1", period: thisMonth, note: "x" };
  const code = (p: Promise<unknown>, c: string) => assert.rejects(p, (e: { code?: string }) => e.code === c);
  await code(call(sla.setSlaReportNote, args, null), "unauthenticated");
  await code(call(sla.setSlaReportNote, { ...args, period: "2020-01" }), "invalid-argument");
  await code(call(sla.setSlaReportNote, { ...args, note: "x".repeat(1001) }), "invalid-argument");
  db.put("sla_reports", "r1", { ...stored(), userId: "someone_else" });
  await code(call(sla.setSlaReportNote, args), "not-found");
  setTier("free");
  await code(call(sla.setSlaReportNote, args), "failed-precondition");
});

test("the example preview works on Free, reads nothing and takes the caller's branding", async () => {
  setTier("free");
  db.reads.length = 0;
  const plain = await call(sla.previewSlaReportEmail, { sample: true });
  assert.ok(plain.html.includes("Example data") && plain.html.includes("Acme Studio") && plain.html.includes("www.example.com"));
  assert.equal(plain.subject, "Example Bakery: December 2026 website report, 99.99% online");
  const own = await call(sla.previewSlaReportEmail, { sample: true, draft: { name: "My <b>client", branding: { companyName: "North & Co", brandColor: "#123456" } } });
  assert.ok(own.html.includes("My &lt;b&gt;client") && own.html.includes("North &amp; Co") && own.html.includes("#123456") && own.html.includes("Example data"));
  assert.deepEqual([db.reads, queries], [[], []]);
  await assert.rejects(call(sla.previewSlaReportEmail, { sample: true }, null), /Authentication/);
  await assert.rejects(call(sla.previewSlaReportEmail, { draft: {} }), /Pro plan/);
});

test("the preview takes kind and note from the draft, else from the report", async () => {
  db.put("sla_reports/r1/periods", thisMonth, { ...(await writeMonth("client")), status: "final" });
  const saved = await call(sla.previewSlaReportEmail, { reportId: "r1", period: thisMonth });
  assert.ok(saved.html.includes("website report") || saved.subject.includes("website report"));
  assert.ok(saved.html.includes("Hello"));
  const draft = await call(sla.previewSlaReportEmail, { reportId: "r1", period: thisMonth, draft: { note: "Draft text", replyTo: "half@" } });
  assert.ok(draft.html.includes("Draft text") && !draft.html.includes("Hello"));
  const asSla = await call(sla.previewSlaReportEmail, { reportId: "r1", period: thisMonth, draft: { kind: "sla" } });
  assert.match(asSla.subject, /SLA report/);
});

/** Writes this month's period doc for a report of `kind` and returns it. */
async function writeMonth(kind: "sla" | "client", checkIds = ["a"]): Promise<Doc> {
  const job = { reportId: "r1", report: { ...stored(), kind } as unknown as Report, period: thisMonth, checks: checkIds.map((id) => ({ checkId: id, name: id, url: `https://${id}`, sslExpiresAt: 99 })) };
  await computeAndWritePeriods([job], Date.now());
  return db.peek("sla_reports/r1/periods", thisMonth)!;
}

test("extras: one bounded, capped read for a client report and none for an SLA report", async () => {
  await writeMonth("sla");
  assert.equal(queries.length, 0);
  responseRows = async () => [{ website_id: "a", day: `${thisMonth}-01`, online_checks: 10, avg_response_time: 123.4 }];
  const midMonth = Date.parse(`${thisMonth}-20T00:00:00Z`);
  const report = { ...stored(), kind: "client" } as unknown as Report;
  const jobs = ["r1", "r2"].map((reportId) => ({ reportId, report, period: thisMonth, checks: [{ checkId: "a", name: "a", url: "https://a" }] }));
  const { docs } = await computeAndWritePeriods(jobs, midMonth);
  assert.equal(queries.length, 1);
  assert.match(queries[0].query, /day >= @firstDay\s+AND day <= @lastDay/);
  assert.equal(queries[0].params.firstDay.value, `${thisMonth}-01`);
  assert.equal(queries[0].params.lastDay.value, `${thisMonth}-19`);
  assert.ok(queries[0].maximumBytesBilled);
  assert.equal(docs.get(`r1/${thisMonth}`)!.extras!.avgResponseMs, 123);
});

test("extras: a day with a failed result does not count, so an outage cannot swamp the average", async () => {
  // As stored: a failing day has many slow rows. The fake runs the query's own condition.
  const table = [
    { website_id: "a", day: `${thisMonth}-01`, online_checks: 24, total_checks: 24, avg_response_time: 200 },
    { website_id: "a", day: `${thisMonth}-02`, online_checks: 24, total_checks: 400, avg_response_time: 28_000 },
  ];
  responseRows = async () => table.filter((r) => !/online_checks = total_checks/.test(queries[queries.length - 1].query) || r.online_checks === r.total_checks);
  const doc = await writeMonth("client");
  assert.equal((doc.extras as { avgResponseMs: unknown }).avgResponseMs, 200);
});

test("extras: a failed read is tried once more, only when a month is being finalized", async () => {
  const report = { ...stored(), kind: "client" } as unknown as Report;
  const job = { reportId: "r1", report, period: "2026-11", checks: [{ checkId: "a", name: "a", url: "https://a" }] };
  let failures = 1;
  responseRows = async () => {
    if (failures-- > 0) throw new Error("blip");
    return [{ website_id: "a", day: "2026-11-05", online_checks: 5, avg_response_time: 80 }];
  };
  const { docs } = await computeAndWritePeriods([job], Date.parse("2026-12-01T03:00:00Z"));
  assert.equal(docs.get("r1/2026-11")!.extras!.avgResponseMs, 80);
  assert.equal(queries.length, 2);

  queries.length = 0;
  failures = 9;
  await computeAndWritePeriods([job], Date.parse("2026-12-01T03:00:00Z"));
  assert.equal(queries.length, 2);
  queries.length = 0;
  await computeAndWritePeriods([job], Date.parse("2026-11-20T00:00:00Z"));
  assert.equal(queries.length, 1);
});

/** November 2026 as it was stored while the report was an SLA report over two checks. */
const finalMonth = (): Doc => ({
  userId: OWNER, reportId: "r1", period: "2026-11", timezone: "UTC", status: "final", rollupVersion: 1, computedAt: 1, targetPercent: 99.5, countBlockedAsDown: false,
  overall: { availability: 0.9876, downMs: 5 }, daily: [{ day: "2026-11-01" }],
  checks: [{ checkId: "a", name: "A", url: "https://a.example.com", downMs: 5 }, { checkId: "b", name: "B", url: "https://b.example.com", downMs: 0 }],
  incidents: [{ checkId: "a", startMs: 1, endMs: 6, durationMs: 5 }], incidentsTotal: 1, exclusions: [], exclusionsTotal: 0,
  sentRecord: { sentAt: 1, timezone: "UTC", availability: 0.9876, status: "breached", recipients: 1 },
});
const november = () => db.peek("sla_reports/r1/periods", "2026-11")!;
const refreshNovember = () => call(sla.refreshSlaReport, { reportId: "r1", period: "2026-11" });

test("refresh: a finished month gets its extras once and keeps every stored figure", async () => {
  // Since then the report lost check b, counts blocked time as down and has another target.
  db.put("sla_reports", "r1", { ...stored(), kind: "sla", checkIds: ["a"], countBlockedAsDown: true, targetPercent: 95, nextSendAfter: 123 });
  db.put("checks", "a", { userId: OWNER, name: "A", url: "https://a.example.com", sslCertificate: { validTo: Date.now() + 90 * 86_400_000 } });
  db.put("sla_reports/r1/periods", "2026-11", finalMonth());
  assert.equal((await refreshNovember()).recomputed, false);
  assert.deepEqual([november(), queries], [finalMonth(), []]);

  db.put("sla_reports", "r1", { ...stored(), kind: "client" });
  const before = structuredClone(stored());
  responseRows = async () => [{ website_id: "a", day: "2026-11-05", online_checks: 5, avg_response_time: 80 }, { website_id: "b", day: "2026-11-05", online_checks: 5, avg_response_time: 120 }];
  const res = await refreshNovember();
  const extras = { avgResponseMs: 100, checks: {
    // The certificate date is known today, but was not November's.
    a: { avgResponseMs: 80, sslExpiresAt: null, domainExpiresAt: null },
    b: { avgResponseMs: 120, sslExpiresAt: null, domainExpiresAt: null },
  } };
  assert.equal(res.recomputed, true);
  assert.deepEqual(november(), { ...finalMonth(), extras });
  assert.deepEqual(res.period, { ...finalMonth(), extras });
  assert.deepEqual([queries[0].params.firstDay.value, queries[0].params.lastDay.value], ["2026-11-01", "2026-11-30"]);
  // The send bookkeeping is as it was, so no second mail.
  assert.deepEqual(stored(), before);

  assert.equal((await refreshNovember()).recomputed, false);
  assert.equal(queries.length, 1);
});

test("refresh: nothing found is stored as nulls, a failed read is not stored", async () => {
  const other = { reportId: "r1", period: "2026-11" };
  db.put("sla_reports/r1/periods", "2026-11", finalMonth());
  responseRows = async () => { throw new Error("quota"); };
  const failed = await call(sla.refreshSlaReport, other);
  assert.equal(failed.recomputed, false);
  assert.equal(failed.period.extras.avgResponseMs, null);
  assert.deepEqual(november(), finalMonth());
  responseRows = async () => [];
  await call(sla.refreshSlaReport, other);
  assert.deepEqual((november().extras as { avgResponseMs: unknown }).avgResponseMs, null);
  queries.length = 0;
  await call(sla.refreshSlaReport, other);
  assert.equal(queries.length, 0);
});

test("extras of a month that just ended hold today's expiry dates, for the owner's own checks", async () => {
  const validTo = Date.now() + 90 * 86_400_000;
  db.put("checks", "a", { userId: OWNER, url: "https://a.example.com", sslCertificate: { validTo } });
  db.put("checks", "b", { userId: "someone_else", url: "https://b.example.com", sslCertificate: { validTo } });
  db.put("sla_reports/r1/periods", "2026-11", finalMonth());
  const { doc } = await addExtrasToFinalPeriod("r1", finalMonth() as unknown as Period, Date.parse("2026-12-02T00:00:00Z"));
  assert.deepEqual([doc.extras!.checks.a.sslExpiresAt, doc.extras!.checks.b.sslExpiresAt], [validTo, null]);
});

test("refresh: the hourly limit holds for extras too", async () => {
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) {
    db.put("sla_reports/r1/periods", "2026-11", finalMonth());
    limited = (await refreshNovember()).rateLimited === true;
  }
  assert.ok(limited);
  assert.deepEqual(november(), finalMonth());
});

test("extras: a removed check does not linger, sentRecord stays, and sla drops them", async () => {
  const sentRecord = { sentAt: 1, timezone: "UTC", availability: 1, status: "met", recipients: 1 };
  db.put("sla_reports/r1/periods", thisMonth, { sentRecord });
  let doc = await writeMonth("client", ["a", "b"]);
  assert.deepEqual(Object.keys((doc.extras as { checks: Doc }).checks), ["a", "b"]);
  doc = await writeMonth("client", ["a"]);
  assert.deepEqual((doc.extras as { checks: Doc }).checks, { a: { avgResponseMs: null, sslExpiresAt: 99, domainExpiresAt: null } });
  assert.deepEqual(doc.sentRecord, sentRecord);
  doc = await writeMonth("sla", ["a"]);
  assert.ok(!("extras" in doc));
  assert.deepEqual(doc.sentRecord, sentRecord);
});

test("extras: a failing read still writes the month, with null", async () => {
  responseRows = async () => { throw new Error("quota"); };
  const doc = await writeMonth("client");
  assert.equal((doc.extras as { avgResponseMs: unknown }).avgResponseMs, null);
  assert.ok(doc.overall);
});

test("extras: a read that never answers is given up on after 15 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  responseRows = () => new Promise(() => undefined);
  const pending = writeMonth("client");
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(15_000);
  assert.equal(((await pending).extras as { avgResponseMs: unknown }).avgResponseMs, null);
});

test("the sent mail follows the kind, with the month's note", async () => {
  process.env.SLA_UNSUBSCRIBE_SECRET = "test-secret";
  const period = (await writeMonth("client")) as unknown as Period;
  const client = buildSlaEmailFor("r1", stored() as unknown as Report, period, "x@y.io", "Studio");
  assert.match(client.subject, /website report/);
  assert.ok(client.html.includes("Hello") && client.html.includes("slaReportUnsubscribe") && !client.html.includes("app.exit1.dev"));
  const { kind: _k, ...old } = stored();
  assert.ok(_k);
  const asSla = buildSlaEmailFor("r1", old as unknown as Report, period, "x@y.io", "Studio");
  assert.match(asSla.subject, /SLA report/);
  assert.ok(asSla.html.includes("View in exit1") && !asSla.html.includes("Hello"));
});

test("the public API names the kind", async () => {
  const period = (await writeMonth("client")) as unknown as Period;
  assert.equal(formatSlaPeriod("r1", { name: "A", kind: "client" }, period).kind, "client");
  assert.equal(formatSlaPeriod("r1", { name: "A" }, period).kind, "sla");
});
