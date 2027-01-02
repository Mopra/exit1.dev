// The hourly run behind the Reports page: what it writes, what it records, and
// that SLA reports, their mail and the public SLA API do not notice it.
// BigQuery and Firestore are replaced; nothing leaves the process.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { BigQuery } from "@google-cloud/bigquery";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { runHourlyRollup } = require("../hourly-rollup") as typeof import("../hourly-rollup");
const { readRollupSettings } = require("../sla-snapshot") as typeof import("../sla-snapshot");
/* eslint-enable @typescript-eslint/no-require-imports */
import { computePeriod, isPeriodFinal, type SlaDailyRow } from "../sla-math";
import { isBigRunMissing, periodsToRefresh } from "../sla-rollup-plan";

type Row = Record<string, unknown>;
const HOUR = 60 * 60 * 1000;
const at = (s: string) => Date.parse(s);
const SLA = "system_settings/sla_rollup";
const REPORT = "system_settings/report_rollup";

const store = new Map<string, Row>();
let commits: string[][] = [];
let carryReads = 0;
let jobs: Array<{ table: string; day: string; cut: string; jobTimeoutMs?: number; carry: unknown }> = [];
/** "table day" of the MERGE that fails. */
let failOn: string | null = null;
/** Runs after each MERGE. */
let afterMerge: () => void = () => undefined;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bq = BigQuery.prototype as any;
bq.createQueryJob = async (q: { query: string; params: Row; jobTimeoutMs?: number }) => {
  const table = /MERGE `[\w-]+\.checks\.(\w+)`/.exec(q.query)?.[1] ?? "no MERGE";
  const day = (q.params.dayStart as Date).toISOString().slice(0, 10);
  if (failOn === `${table} ${day}`) {
    throw Object.assign(new Error("quota"), { response: { request: { headers: { Authorization: "secret" } } } });
  }
  jobs.push({ table, day, cut: (q.params.cut as Date).toISOString(), jobTimeoutMs: q.jobTimeoutMs, carry: q.params.carry });
  afterMerge();
  return [{
    getQueryResults: async () => [[]],
    getMetadata: async () => [{ statistics: { query: { totalBytesBilled: "10" } } }],
  }];
};
bq.dataset = () => ({ table: () => ({ exists: async () => [true] }) });

const docRef = (path: string) => ({
  path,
  get: async () => ({ exists: store.has(path), data: () => store.get(path) }),
  set: async () => assert.fail("the run writes in one batch"),
});
Object.assign(firestore, {
  doc: docRef,
  collection: (name: string) => {
    assert.equal(name, "checks", "no SLA report is read or refreshed");
    const q = {
      where: () => q, select: () => q,
      get: async () => { carryReads++; return { docs: [{ id: "slow", data: () => ({ checkFrequency: 1440 }) }] }; },
    };
    return q;
  },
  batch: () => {
    const sets: Array<[string, Row]> = [];
    return {
      set: (ref: { path: string }, data: Row, options: Row) => {
        assert.deepEqual(options, { merge: true });
        sets.push([ref.path, data]);
      },
      commit: async () => {
        commits.push(sets.map(([path, data]) => `${path}: ${Object.keys(data).join()}`));
        for (const [path, data] of sets) store.set(path, { ...store.get(path), ...data });
      },
    };
  },
});

/** What the big runs at `ms` leave behind. */
const big = (ms: number, completeThrough: string) => {
  store.set(SLA, { dataThrough: ms, ranAt: ms, completeThrough });
  store.set(REPORT, { factsThrough: ms, ranAt: ms, completeThrough });
};
const writtenDays = (table: string) => jobs.filter((j) => j.table === table).map((j) => `${j.day} to ${j.cut}`);

beforeEach(() => {
  store.clear();
  commits = [];
  carryReads = 0;
  jobs = [];
  failOn = null;
  afterMerge = () => undefined;
});

test("writes both tables to the same minute and records only how far they got", async () => {
  const before = at("2027-01-02T08:10:00Z");
  big(before, "2027-01-01");
  const result = await runHourlyRollup(at("2027-01-02T11:10:42Z"));
  const cut = at("2027-01-02T11:10:00Z");
  assert.deepEqual(result, { countedThrough: cut, factsThrough: cut, bytesBilled: 20 });
  assert.deepEqual(jobs.map((j) => [j.table, j.day, j.cut]), [
    ["check_sla_daily", "2027-01-02", "2027-01-02T11:10:00.000Z"],
    ["check_report_daily", "2027-01-02", "2027-01-02T11:10:00.000Z"],
  ]);
  assert.deepEqual(commits, [[`${SLA}: countedThrough`, `${REPORT}: factsThrough`]]);
  assert.deepEqual(store.get(SLA), { dataThrough: before, ranAt: before, completeThrough: "2027-01-01", countedThrough: cut });
  assert.deepEqual(store.get(REPORT), { factsThrough: cut, ranAt: before, completeThrough: "2027-01-01" });
});

test("the slow checks are read once, and the longest run ends inside its lease", async () => {
  big(at("2027-01-02T08:10:00Z"), "2026-12-27");
  await runHourlyRollup(at("2027-01-02T11:10:00Z"));
  assert.equal(carryReads, 1);
  assert.equal(jobs.length, 8);
  assert.ok(jobs.every((j) => JSON.stringify(j.carry) === JSON.stringify([{ website_id: "slow", carry_ms: 48 * HOUR }])));
  assert.ok(jobs.reduce((sum, j) => sum + j.jobTimeoutMs!, 0) < 30 * 60_000);
});

test("day change: yesterday is written to its end until a big run closes it", async () => {
  big(at("2027-01-01T20:10:00Z"), "2026-12-31");
  for (const now of ["2027-01-02T00:10:00Z", "2027-01-02T01:10:00Z"]) {
    jobs = [];
    await runHourlyRollup(at(now));
    for (const table of ["check_sla_daily", "check_report_daily"]) {
      assert.deepEqual(writtenDays(table), ["2027-01-01 to 2027-01-02T00:00:00.000Z", `2027-01-02 to ${new Date(at(now)).toISOString()}`]);
    }
  }
  assert.equal(store.get(SLA)!.completeThrough, "2026-12-31");
  // The 02:10 run closed it: only today is left.
  big(at("2027-01-02T02:10:00Z"), "2027-01-01");
  jobs = [];
  await runHourlyRollup(at("2027-01-02T03:10:00Z"));
  assert.deepEqual(writtenDays("check_sla_daily"), ["2027-01-02 to 2027-01-02T03:10:00.000Z"]);
});

test("a failed SLA part records nothing and does not start the report part; the error holds no request", async () => {
  big(at("2027-01-02T02:10:00Z"), "2027-01-01");
  failOn = "check_sla_daily 2027-01-02";
  await assert.rejects(runHourlyRollup(at("2027-01-02T03:10:00Z")), (e: Error) => {
    assert.equal(e.message, "quota");
    assert.deepEqual(Object.keys(e), []);
    assert.equal(e.cause, undefined);
    return true;
  });
  assert.deepEqual([commits.length, jobs.length], [0, 0]);
  failOn = null;
  await runHourlyRollup(at("2027-01-02T04:10:00Z"));
  assert.equal(store.get(SLA)!.countedThrough, at("2027-01-02T04:10:00Z"));
});

test("a failed report part still moves the SLA part, and the run fails", async () => {
  const before = at("2027-01-02T02:10:00Z");
  big(before, "2027-01-01");
  failOn = "check_report_daily 2027-01-02";
  await assert.rejects(runHourlyRollup(at("2027-01-02T03:10:00Z")), /^Error: quota$/);
  assert.deepEqual(commits, [[`${SLA}: countedThrough`]]);
  assert.equal(store.get(REPORT)!.factsThrough, before);
});

test("a table whose big run has never run is left alone", async () => {
  assert.deepEqual(await runHourlyRollup(at("2027-01-02T03:10:00Z")), { countedThrough: null, factsThrough: null, bytesBilled: 0 });
  assert.deepEqual([jobs.length, commits.length], [0, 0]);
  store.set(SLA, { dataThrough: at("2027-01-02T02:10:00Z"), ranAt: 1, completeThrough: "2027-01-01" });
  await runHourlyRollup(at("2027-01-02T03:10:00Z"));
  assert.deepEqual(jobs.map((j) => j.table), ["check_sla_daily"]);
  assert.deepEqual(commits, [[`${SLA}: countedThrough`]]);
});

test("a run that freezes writes and records nothing more once 25 minutes have passed", async (t) => {
  const real = Date.now();
  let late = 0;
  t.mock.method(Date, "now", () => real + late);
  const run = async (mergesBefore: number, minutes: number) => {
    big(at("2027-01-02T02:10:00Z"), "2027-01-01");
    jobs = [];
    commits = [];
    late = 0;
    afterMerge = () => { if (jobs.length === mergesBefore) late = minutes * 60_000; };
    await runHourlyRollup(at("2027-01-02T03:10:00Z"));
  };
  // Frozen in the last MERGE: both are written, nothing is recorded.
  await assert.rejects(run(2, 25), /took too long/);
  assert.deepEqual([jobs.length, commits.length], [2, 0]);
  // Frozen in the first: the second never starts.
  await assert.rejects(run(1, 300), /took too long/);
  assert.deepEqual([jobs.length, commits.length], [1, 0]);
  await run(1, 24);
  assert.deepEqual([jobs.length, commits.length], [2, 1]);
});

test("skips, and says so, while the latest big run is missing", async () => {
  big(at("2027-01-01T20:10:00Z"), "2026-12-31");
  const lines: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => { lines.push(String(chunk)); return true; }) as typeof write;
  try {
    assert.deepEqual(await runHourlyRollup(at("2027-01-02T03:10:00Z")), { countedThrough: null, factsThrough: null, bytesBilled: 0 });
  } finally { process.stderr.write = write; }
  assert.deepEqual([jobs.length, commits.length], [0, 0]);
  assert.ok(lines.some((l) => l.includes("[hourly] skipped")));
});

test("the latest big run is missing from its slot on, also across midnight", () => {
  const missing = (now: string, through: string) => isBigRunMissing(at(now), at(through));
  assert.equal(missing("2027-01-02T01:10:00Z", "2027-01-01T20:10:00Z"), false);
  assert.equal(missing("2027-01-02T01:10:00Z", "2027-01-01T14:10:00Z"), true);
  assert.equal(missing("2027-01-02T02:09:59Z", "2027-01-01T20:10:00Z"), false);
  assert.equal(missing("2027-01-02T02:10:00Z", "2027-01-01T20:10:00Z"), true);
  assert.equal(missing("2027-01-02T03:10:00Z", "2027-01-02T02:10:00Z"), false);
});

// ── SLA reports, client mail and the public SLA API ─────────────────────────

test("a month is not final earlier: hourly runs past its end + 2 h leave that to the big run", async () => {
  // December ends 23:00 UTC in Copenhagen, so it is final from 01:00 UTC.
  const zone = "Europe/Copenhagen";
  big(at("2026-12-31T20:10:00Z"), "2026-12-30");
  await runHourlyRollup(at("2027-01-01T00:10:00Z"));
  await runHourlyRollup(at("2027-01-01T01:10:00Z"));
  const settings = (await readRollupSettings())!;
  assert.equal(isPeriodFinal("2026-12", zone, settings.countedThrough!), true);
  assert.equal(isPeriodFinal("2026-12", zone, settings.dataThrough), false);
  const report = { timezone: zone, createdAt: 0, lastFinalPeriod: "2026-11" };
  assert.deepEqual(periodsToRefresh(report, settings.dataThrough), ["2026-12"]);
});

test("rows written past dataThrough do not change a month's numbers", () => {
  const through = at("2026-12-31T20:10:00Z");
  const dayStart = at("2026-12-31T00:00:00Z");
  const down = { state: "down" as const, startMs: at("2026-12-31T20:00:00Z") };
  const later = { state: "down" as const, startMs: at("2026-12-31T21:00:00Z"), endMs: at("2026-12-31T21:30:00Z") };
  const compute = (row: Pick<SlaDailyRow, "coveredToMs" | "segments">) => computePeriod({
    period: "2026-12", timezone: "UTC", targetPercent: 99.9, countBlockedAsDown: false, dataThroughMs: through,
    checks: [{ checkId: "c", name: "c", url: "", createdAtMs: dayStart }],
    rows: [{ checkId: "c", day: "2026-12-31", ...row }],
  });
  const big = compute({ coveredToMs: through, segments: [{ ...down, endMs: through }] });
  const hourly = compute({ coveredToMs: dayStart + 24 * HOUR, segments: [{ ...down, endMs: at("2026-12-31T20:40:00Z") }, later] });
  assert.equal(big.overall.downMs, 10 * 60_000);
  assert.deepEqual(hourly, big);
});

test("only the hourly run and the Reports page know countedThrough", () => {
  const src = join(__dirname, "../../src");
  const users = readdirSync(src).filter((f) => f.endsWith(".ts") && readFileSync(join(src, f), "utf8").includes("countedThrough"));
  assert.deepEqual(users.sort(), ["account-report.ts", "hourly-rollup.ts", "sla-types.ts"]);
});
