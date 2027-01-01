// The reads of the `checks` collection behind the SLA rollup, the SLA reports
// and the public SLA API, through checks-repo. Runs against a small in-memory
// client that records every query and every getAll on `checks`.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Response } from "express";
import type { SlaPeriodDoc } from "../sla-types";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { buildCarryList } = require("../sla-rollup") as typeof import("../sla-rollup");
const { loadChecksById, loadOwnerChecks, resolveReportChecks } = require("../sla-snapshot") as typeof import("../sla-snapshot");
const { handleGetSlaReport, handleListSlaReports } = require("../public-api-sla") as typeof import("../public-api-sla");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Filter = [string, string, unknown];
type QueryState = { filters: Filter[]; select: string[] | null };

const HOUR = 60 * 60 * 1000;

const checks = new Map<string, Doc>();
const reports = new Map<string, Doc>();
/** `${reportId}/${period}` to the period doc. */
const periods = new Map<string, Doc>();
/** Every read of `checks`, in order. */
const reads: Array<
  | { op: "query"; filters: Filter[]; select: string[] | null; returned: number }
  | { op: "getAll"; ids: string[]; fieldMask: unknown }
> = [];

const project = (doc: Doc, fields: string[] | null): Doc =>
  fields ? Object.fromEntries(Object.entries(doc).filter(([key]) => fields.some((f) => f.split(".")[0] === key))) : { ...doc };

const snapshotOf = (id: string, doc: Doc | undefined, fields: string[] | null) => {
  const data = doc ? project(doc, fields) : undefined;
  return { id, exists: !!doc, data: () => data, get: (field: string) => data?.[field] };
};

const matches = (doc: Doc, [field, op, value]: Filter): boolean => {
  const stored = doc[field];
  if (op === "==") return stored === value;
  // As Firestore: a range filter only matches values of the same type.
  if (op === ">") return typeof stored === "number" && stored > (value as number);
  throw new Error(`operator ${op} is not expected here`);
};

const checksQuery = (state: QueryState): Record<string, unknown> => ({
  where: (field: string, op: string, value: unknown) => checksQuery({ ...state, filters: [...state.filters, [field, op, value]] }),
  select: (...fields: string[]) => checksQuery({ ...state, select: fields }),
  get: async () => {
    const ids = [...checks.keys()].filter((id) => state.filters.every((f) => matches(checks.get(id)!, f)));
    reads.push({ op: "query", filters: state.filters, select: state.select, returned: ids.length });
    const docs = ids.map((id) => snapshotOf(id, checks.get(id), state.select));
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});

const plainSnap = (id: string, doc: Doc | undefined) => ({ id, exists: !!doc, data: () => doc, get: (field: string) => doc?.[field] });

Object.assign(firestore, {
  collection: (name: string) => {
    if (name === "checks") return { doc: (id: string) => ({ id }), ...checksQuery({ filters: [], select: null }) };
    // A fresh Pro tier, so the tier lookup stops at the user doc.
    if (name === "users") return { doc: (id: string) => ({ id, get: async () => plainSnap(id, { tier: "pro", tierUpdatedAt: Date.now() }) }) };
    if (name === "sla_reports") {
      return {
        doc: (id: string) => ({
          id,
          get: async () => plainSnap(id, reports.get(id)),
          collection: () => ({ doc: (period: string) => ({ get: async () => plainSnap(period, periods.get(`${id}/${period}`)) }) }),
        }),
        where: (_field: string, _op: string, userId: string) => ({
          get: async () => ({
            docs: [...reports.entries()].filter(([, r]) => r.userId === userId).map(([id, r]) => ({ id, data: () => r })),
          }),
        }),
      };
    }
    throw new Error(`collection ${name} is not expected here`);
  },
  getAll: async (...args: unknown[]) => {
    const options = args[args.length - 1] as { fieldMask?: string[] };
    const hasOptions = typeof options === "object" && options !== null && "fieldMask" in options;
    const refs = (hasOptions ? args.slice(0, -1) : args) as Array<{ id: string }>;
    if (refs.length === 0) throw new Error("getAll needs at least one document");
    reads.push({ op: "getAll", ids: refs.map((ref) => ref.id), fieldMask: hasOptions ? options.fieldMask : undefined });
    return refs.map((ref) => snapshotOf(ref.id, checks.get(ref.id), hasOptions ? options.fieldMask ?? null : null));
  },
});

beforeEach(() => {
  checks.clear();
  reports.clear();
  periods.clear();
  reads.length = 0;
});

const CHECK_FIELDS = [
  "userId", "name", "url", "folder", "type", "createdAt",
  "sslCertificate.validTo", "sslCertificate.lastChecked",
  "domainExpiry.enabled", "domainExpiry.expiryDate", "domainExpiry.lastCheckedAt", "domainExpiry.consecutiveErrors",
];

// ── sla-rollup.ts: buildCarryList ───────────────────────────────────────────

test("the carry list is one query for checks slower than 60 minutes, checkFrequency only", async () => {
  checks.set("hourly", { userId: "u1", checkFrequency: 60 });
  checks.set("fast", { userId: "u1", checkFrequency: 5 });
  checks.set("none", { userId: "u1" });
  checks.set("61", { userId: "u1", checkFrequency: 61 });
  checks.set("daily", { userId: "u2", checkFrequency: 1440, id: "stale" });
  checks.set("two-hourly", { userId: "u2", checkFrequency: 120 });

  const carry = await buildCarryList();

  assert.deepEqual(reads, [{ op: "query", filters: [["checkFrequency", ">", 60]], select: ["checkFrequency"], returned: 3 }]);
  // Twice the interval, never under the default 3 hours, keyed by the document id.
  assert.deepEqual(carry, [
    { website_id: "61", carry_ms: 3 * HOUR },
    { website_id: "daily", carry_ms: 48 * HOUR },
    { website_id: "two-hourly", carry_ms: 4 * HOUR },
  ]);
});

test("no slow checks is one query and an empty carry list", async () => {
  checks.set("fast", { userId: "u1", checkFrequency: 5 });
  assert.deepEqual(await buildCarryList(), []);
  assert.equal(reads.length, 1);
});

// ── sla-snapshot.ts: loadOwnerChecks ────────────────────────────────────────

test("an owner's checks are one query by userId with the SLA and expiry fields, in that order", async () => {
  checks.set("full", { userId: "u1", name: "Site", url: "https://a", folder: "Prod", type: "website", createdAt: 1700, status: "online" });
  checks.set("bare", { userId: "u1" });
  checks.set("odd", { userId: "u1", name: null, url: 7, folder: 0, type: null, createdAt: "1700", id: "stale" });
  checks.set("zero", { userId: "u1", name: "", url: "", folder: "", type: "", createdAt: 0 });
  checks.set("other", { userId: "u2", name: "Not yours" });

  const out = await loadOwnerChecks("u1");

  assert.deepEqual(reads, [{ op: "query", filters: [["userId", "==", "u1"]], select: CHECK_FIELDS, returned: 4 }]);
  assert.deepEqual(out, [
    { id: "full", userId: "u1", name: "Site", url: "https://a", folder: "Prod", type: "website", createdAt: 1700 },
    { id: "bare", userId: "u1", name: null, url: "", folder: null, type: null, createdAt: null },
    // Wrong types fall back, and a stored `id` field never replaces the document id.
    { id: "odd", userId: "u1", name: null, url: "", folder: null, type: null, createdAt: null },
    // Empty strings and 0 are kept as they are.
    { id: "zero", userId: "u1", name: "", url: "", folder: "", type: "", createdAt: 0 },
  ]);
});

test("expiry dates come along when known, and a passed date only when it was seen after", async () => {
  const future = Date.now() + 40 * 24 * HOUR;
  const past = Date.now() - 24 * HOUR;
  const row = (id: string, sslCertificate: unknown, domainExpiry: unknown) => checks.set(id, { userId: "u1", name: id, sslCertificate, domainExpiry });
  row("both", { validTo: future }, { enabled: true, expiryDate: future + 1, consecutiveErrors: 0 });
  row("off", { validTo: "soon" }, { enabled: false, expiryDate: future });
  row("expired", { validTo: past, lastChecked: past + HOUR }, { enabled: true, expiryDate: past, lastCheckedAt: past + HOUR });
  row("stale", { validTo: past, lastChecked: past - HOUR }, { enabled: true, expiryDate: past, lastCheckedAt: past + HOUR, consecutiveErrors: 3 });
  const near = Date.now() + 10 * 24 * HOUR;
  row("paused", { validTo: near, lastChecked: Date.now() - 60 * 24 * HOUR }, { enabled: true, expiryDate: near, lastCheckedAt: Date.now() - HOUR });

  const out = (await loadOwnerChecks("u1")).map((c) => [c.id, c.sslExpiresAt, c.domainExpiresAt]);
  assert.deepEqual(out, [
    ["both", future, future + 1],
    ["off", undefined, undefined],
    ["expired", past, past],
    ["stale", undefined, undefined],
    ["paused", undefined, near],
  ]);
});

// ── sla-snapshot.ts: loadChecksById ─────────────────────────────────────────

test("checks by id are read in the order asked, with the field mask, missing ones left out", async () => {
  checks.set("b", { userId: "u1", name: "B", url: "https://b", folder: "Prod", type: "website", createdAt: 2, status: "online" });
  checks.set("a", { userId: "u2", name: "A", id: "stale" });

  const out = await loadChecksById(["b", "gone", "a"]);

  assert.deepEqual(reads, [{ op: "getAll", ids: ["b", "gone", "a"], fieldMask: CHECK_FIELDS }]);
  assert.deepEqual(out, [
    { id: "b", userId: "u1", name: "B", url: "https://b", folder: "Prod", type: "website", createdAt: 2 },
    { id: "a", userId: "u2", name: "A", url: "", folder: null, type: null, createdAt: null },
  ]);
});

test("checks by id go in chunks of 300, one round trip each", async () => {
  const ids = Array.from({ length: 650 }, (_, n) => `c${String(n).padStart(3, "0")}`);
  for (const id of ids) if (id !== "c301") checks.set(id, { userId: "u1", name: id });

  const out = await loadChecksById(ids);

  assert.deepEqual(reads.map((r) => (r.op === "getAll" ? r.ids.length : -1)), [300, 300, 50]);
  assert.deepEqual(reads.map((r) => (r.op === "getAll" ? [r.ids[0], r.fieldMask] : null)), [
    ["c000", CHECK_FIELDS],
    ["c300", CHECK_FIELDS],
    ["c600", CHECK_FIELDS],
  ]);
  assert.deepEqual(out.map((c) => c.id), ids.filter((id) => id !== "c301"));
});

test("an exact multiple of 300 ids makes no empty round trip, and no ids reads nothing", async () => {
  const ids = Array.from({ length: 300 }, (_, n) => `c${n}`);
  assert.deepEqual(await loadChecksById(ids), []);
  assert.equal(reads.length, 1);
  assert.deepEqual(await loadChecksById([]), []);
  assert.equal(reads.length, 1);
});

// ── sla-snapshot.ts: resolveReportChecks ────────────────────────────────────

test("a folder report reads the owner's checks once per owner; a check report reads its ids", async () => {
  checks.set("a", { userId: "u1", name: "A", url: "https://a", folder: "Prod", createdAt: 1 });
  checks.set("b", { userId: "u1", name: "B", url: "https://b", folder: "Prod/eu", createdAt: 2 });
  checks.set("c", { userId: "u1", name: "C", url: "https://c", folder: "Staging" });

  const cache = new Map();
  const first = await resolveReportChecks({ userId: "u1", checkIds: [], folderPaths: ["Prod"] }, cache);
  const second = await resolveReportChecks({ userId: "u1", checkIds: [], folderPaths: ["Staging"] }, cache);
  assert.deepEqual(first.checks.map((c) => c.checkId), ["a", "b"]);
  assert.deepEqual(second.checks.map((c) => c.checkId), ["c"]);
  assert.deepEqual(reads, [{ op: "query", filters: [["userId", "==", "u1"]], select: CHECK_FIELDS, returned: 3 }]);

  reads.length = 0;
  const byId = await resolveReportChecks({ userId: "u1", checkIds: ["c", "gone", "a"], folderPaths: [] });
  assert.deepEqual(reads, [{ op: "getAll", ids: ["c", "gone", "a"], fieldMask: CHECK_FIELDS }]);
  assert.deepEqual(byId.checks, [
    { checkId: "c", name: "C", url: "https://c", createdAtMs: null },
    { checkId: "gone", name: "Deleted check", url: "", deleted: true },
    { checkId: "a", name: "A", url: "https://a", createdAtMs: 1 },
  ]);
});

// ── public-api-sla.ts: checkFolders ─────────────────────────────────────────

const periodCheck = (checkId: string) => ({
  checkId, name: checkId, url: "u", upMs: 1, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0,
  availability: 1, coverage: 1, incidents: 0, longestIncidentMs: 0, status: "on_track", insufficientData: false,
});

const periodDoc = (checkIds: string[]) => ({
  userId: "u1", reportId: "r1", period: "2026-11", timezone: "UTC", status: "open",
  periodStart: Date.parse("2026-11-01T00:00:00Z"), periodEnd: Date.parse("2026-12-01T00:00:00Z"),
  dataThrough: Date.parse("2026-11-08T14:10:00Z"), computedAt: Date.parse("2026-11-08T14:11:00Z"), rollupVersion: 1,
  targetPercent: 99.9, countBlockedAsDown: false,
  overall: { upMs: 1, downMs: 0, maintenanceMs: 0, blockedMs: 0, noDataMs: 0, availability: 1, coverage: 1, budgetMs: 0, budgetUsed: 0, projectedBudgetMs: 0, status: "on_track", insufficientData: false },
  daily: [], checks: checkIds.map(periodCheck), incidents: [], incidentsTotal: 0, exclusions: [], exclusionsTotal: 0,
}) as unknown as SlaPeriodDoc & Doc;

function fakeRes() {
  const out: { status: number; body: unknown } = { status: 200, body: undefined };
  const res = {
    status(code: number) { out.status = code; return res; },
    json(body: unknown) { out.body = body; return res; },
  };
  return { res: res as unknown as Response, out };
}

const FOLDER_QUERY = (returned: number) => ({ op: "query", filters: [["userId", "==", "u1"]], select: ["folder"], returned });

function seedReport(checkIds: string[]) {
  reports.set("r1", { userId: "u1", name: "Acme", timezone: "UTC", targetPercent: 99.9, createdAt: 1 });
  periods.set("r1/2026-11", periodDoc(checkIds));
}

test("a restricted key reads the account's folders once: one query, folder only", async () => {
  checks.set("a", { userId: "u1", folder: "Prod", name: "A" });
  checks.set("b", { userId: "u1", folder: "Prod/eu" });
  checks.set("x", { userId: "u2", folder: "Prod" });
  seedReport(["a", "b"]);

  const { res, out } = fakeRes();
  await handleGetSlaReport(res, "u1", "r1", "2026-11", { checkIds: [], folders: ["Prod"] });

  assert.equal(out.status, 200);
  assert.equal((out.body as { data: { reportId: string } }).data.reportId, "r1");
  assert.deepEqual(reads, [FOLDER_QUERY(2)]);
});

test("a folder that is missing, null or not a string never matches a folder grant", async () => {
  for (const folder of [undefined, null, 0, 5, ["Prod"]]) {
    checks.clear();
    reads.length = 0;
    checks.set("a", { userId: "u1", folder: "Prod" });
    checks.set("b", folder === undefined ? { userId: "u1" } : { userId: "u1", folder });
    seedReport(["a", "b"]);

    const { res, out } = fakeRes();
    await handleGetSlaReport(res, "u1", "r1", "2026-11", { checkIds: [], folders: ["Prod"] });
    assert.equal(out.status, 404, `folder ${JSON.stringify(folder)}`);
    assert.deepEqual(out.body, { error: "SLA report not found" });
    assert.deepEqual(reads, [FOLDER_QUERY(2)]);

    // The same check granted by id is visible, whatever its folder.
    const granted = fakeRes();
    await handleGetSlaReport(granted.res, "u1", "r1", "2026-11", { checkIds: ["b"], folders: ["Prod"] });
    assert.equal(granted.out.status, 200);
  }
});

test("a check of another account or a deleted check has no folder for the key", async () => {
  checks.set("a", { userId: "u1", folder: "Prod" });
  checks.set("x", { userId: "u2", folder: "Prod" });
  seedReport(["a", "x"]);
  const foreign = fakeRes();
  await handleGetSlaReport(foreign.res, "u1", "r1", "2026-11", { checkIds: [], folders: ["Prod"] });
  assert.equal(foreign.out.status, 404);

  seedReport(["a", "gone"]);
  const deleted = fakeRes();
  await handleGetSlaReport(deleted.res, "u1", "r1", "2026-11", { checkIds: [], folders: ["Prod"] });
  assert.equal(deleted.out.status, 404);
});

test("an unrestricted key reads no checks at all", async () => {
  checks.set("a", { userId: "u1", folder: "Prod" });
  seedReport(["a", "anything"]);

  const one = fakeRes();
  await handleGetSlaReport(one.res, "u1", "r1", "2026-11", null);
  assert.equal(one.out.status, 200);

  const list = fakeRes();
  await handleListSlaReports(list.res, "u1", null);
  assert.equal((list.out.body as { meta: { total: number } }).meta.total, 1);
  assert.deepEqual(reads, []);
});

test("a report with no period doc answers before any check is read", async () => {
  checks.set("a", { userId: "u1", folder: "Prod" });
  reports.set("r1", { userId: "u1", name: "Acme", timezone: "UTC", targetPercent: 99.9, createdAt: 1 });
  const { res, out } = fakeRes();
  await handleGetSlaReport(res, "u1", "r1", "2026-10", { checkIds: [], folders: ["Prod"] });
  assert.equal(out.status, 404);
  assert.deepEqual(reads, []);
});

test("the list reads the folders once for all reports of a restricted key", async () => {
  checks.set("a", { userId: "u1", folder: "Prod" });
  checks.set("b", { userId: "u1", folder: "Staging" });
  const period = new Date().toISOString().slice(0, 7);
  reports.set("r1", { userId: "u1", name: "Inside", timezone: "UTC", targetPercent: 99.9, createdAt: 1 });
  reports.set("r2", { userId: "u1", name: "Outside", timezone: "UTC", targetPercent: 99.9, createdAt: 1 });
  reports.set("r3", { userId: "u1", name: "No data", timezone: "UTC", targetPercent: 99.9, createdAt: 1 });
  periods.set(`r1/${period}`, { ...periodDoc(["a"]), period });
  periods.set(`r2/${period}`, { ...periodDoc(["a", "b"]), period });

  const { res, out } = fakeRes();
  await handleListSlaReports(res, "u1", { checkIds: [], folders: ["Prod"] });

  const body = out.body as { data: Array<{ id: string; checkCount: number | null }>; meta: { total: number } };
  assert.deepEqual(body.data.map((r) => [r.id, r.checkCount]), [["r1", 1]]);
  assert.equal(body.meta.total, 1);
  assert.deepEqual(reads, [FOLDER_QUERY(2)]);
});
