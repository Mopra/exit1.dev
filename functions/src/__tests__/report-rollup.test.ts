// check_report_daily: the SQL that builds it, the cron job, the backfill and
// the purge calls. BigQuery and Firestore are replaced; nothing leaves the process.
// That the SQL itself finds the right outages was checked read only against
// check_sla_daily; see the commit message.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { BigQuery } from "@google-cloud/bigquery";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { backfillReportRollup, runReportRollup, REPORT_ROLLUP_SETTINGS_DOC } = require("../report-rollup") as typeof import("../report-rollup");
const { listAccountsWithOldReports, purgeOldReports } = require("../bigquery") as typeof import("../bigquery");
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  REPORT_DAILY_SCHEMA,
  REPORT_TABLE_EXPIRATION_MS,
  buildReportRollupMergeSql,
  buildReportRollupSelectSql,
  reportRollupParams,
} from "../report-rollup-sql";
import { CONFIG } from "../config";
import { buildRollupMergeSql, buildRollupSelectSql, buildRowStateCaseSql } from "../sla-rollup-sql";

const DAY = 24 * 60 * 60 * 1000;
const at = (s: string) => Date.parse(s);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type Row = Record<string, unknown>;
let jobs: Array<{ query: string; params: Row; dryRun?: boolean }> = [];
let created: Row[] = [];
let settings: Row | undefined;
let settingsWrites: Array<{ path: string; data: Row }> = [];
let tableExists = true;
/** Makes BigQuery throw for a day, or for the listing ("list"). */
let failOn: { key: string; error: unknown } | null = null;
let createError: unknown = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bq = BigQuery.prototype as any;
bq.query = async (q: { query: string; params: Row }) => {
  if (failOn?.key === "list") throw failOn.error;
  jobs.push(q);
  return [[{ user_id: "u", oldest_ms: 5 }]];
};
bq.createQueryJob = async (q: { query: string; params: Row; dryRun?: boolean }) => {
  const day = (q.params.dayStart as Date | undefined)?.toISOString().slice(0, 10);
  if (failOn && failOn.key === day) throw failOn.error;
  jobs.push(q);
  return [{
    metadata: { statistics: { totalBytesProcessed: "100" } },
    getQueryResults: async () => [[]],
    getMetadata: async () => [{ statistics: { query: { numDmlAffectedRows: "3", totalBytesBilled: "10" } } }],
  }];
};
bq.dataset = () => ({
  table: (id: string) => ({
    exists: async () => [tableExists],
    create: async (o: Row) => {
      if (createError) throw createError;
      created.push({ id, ...o });
      tableExists = true;
    },
  }),
});
Object.assign(firestore, {
  doc: (path: string) => ({
    get: async () => ({ exists: !!settings, data: () => settings }),
    set: async (data: Row) => { settingsWrites.push({ path, data }); },
  }),
  collection: () => {
    const q = {
      where: () => q, select: () => q,
      get: async () => ({ docs: [{ id: "slow", data: () => ({ checkFrequency: 1440 }) }], size: 1, empty: false }),
    };
    return q;
  },
});

beforeEach(() => {
  jobs = [];
  created = [];
  settings = undefined;
  settingsWrites = [];
  failOn = null;
  createError = null;
});

const mergedDays = () => jobs.map((j) => (j.params.dayStart as Date).toISOString().slice(0, 10));

test("the SLA rollup SQL is byte for byte what it was before the CASE was shared", () => {
  // Hashes of ab9f67b. A deliberate change to the SLA SQL updates them.
  assert.equal(sha(buildRollupSelectSql()), "6196c33a2d277af4a7f1b71eadb73902b4dd21f26bb92a0cac2431a070a6ca57");
  assert.equal(sha(buildRollupMergeSql()), "744e57eb052db31fcb721bbf15d5230f5056ca0e1eb87e526bb9b6cfc8354cf2");
});

test("the report rollup uses the same CASE, with one branch more", () => {
  const shared = buildRowStateCaseSql();
  const split = buildRowStateCaseSql({ splitUnconfirmed: true });
  assert.ok(buildRollupSelectSql().includes(shared));
  assert.ok(buildReportRollupSelectSql().includes(split));
  const extra = split.split("\n").filter((line) => !shared.split("\n").includes(line));
  assert.equal(extra.length, 1);
  assert.match(extra[0], /THEN 'unconfirmed'$/);
  // After 'down' and before the rest, so only what SLA counts as up can change name.
  assert.ok(split.indexOf("THEN 'down'") < split.indexOf("THEN 'unconfirmed'"));
  assert.ok(split.indexOf("THEN 'unconfirmed'") < split.indexOf("ELSE 'up'"));
});

test("every read of raw history is bounded and skips rows without a key", () => {
  const sql = buildReportRollupSelectSql();
  assert.equal(sql.match(/FROM `exit1-dev\.checks\.check_history_new`/g)?.length, 2);
  assert.match(sql, /timestamp >= @dayStart AND timestamp < @cut/);
  assert.match(sql, /timestamp >= TIMESTAMP_SUB\(@dayStart, INTERVAL 2 DAY\) AND timestamp < @dayStart/);
  assert.equal(sql.match(/AND website_id IS NOT NULL AND user_id IS NOT NULL/g)?.length, 2);
});

test("the MERGE touches one day, writes every column and deletes nothing", () => {
  const sql = buildReportRollupMergeSql();
  assert.match(sql, /ON target\.day = DATE\(@dayStart\)/);
  assert.doesNotMatch(sql, /DELETE/);
  for (const { name } of REPORT_DAILY_SCHEMA) {
    assert.ok(sql.includes(`source.${name}`), name);
    assert.match(sql, new RegExp(`AS ${name}\\b|s\\.${name}\\b`), name);
  }
});

test("every parameter in the SQL is sent, with a type", () => {
  const { params, types } = reportRollupParams(at("2026-12-30T00:00:00Z"), at("2026-12-31T00:00:00Z"), []);
  const code = buildReportRollupMergeSql().replace(/#.*$/gm, "");
  const used = [...new Set([...code.matchAll(/@(\w+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(used, Object.keys(params).sort());
  assert.deepEqual(Object.keys(types).sort(), Object.keys(params).sort());
});

test("rows live as long as the longest plan", () => {
  assert.ok(REPORT_TABLE_EXPIRATION_MS >= CONFIG.getMaxHistoryRetentionDays() * DAY);
});

test("first run: creates the table, heals 3 days, then records how far it got", async () => {
  tableExists = false;
  const { factsThrough } = await runReportRollup(at("2026-12-30T08:25:40Z"));
  assert.equal(created.length, 1);
  assert.equal(created[0].id, "check_report_daily");
  assert.deepEqual(created[0].clustering, { fields: ["user_id", "website_id"] });
  assert.deepEqual(created[0].timePartitioning, { type: "DAY", field: "day", expirationMs: String(1095 * DAY) });
  assert.deepEqual(mergedDays(), ["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30"]);
  assert.deepEqual(jobs[0].params.carry, [{ website_id: "slow", carry_ms: 2 * DAY }]);
  assert.equal(factsThrough, at("2026-12-30T08:25:00Z"));
  assert.deepEqual(settingsWrites.map((w) => [w.path, w.data.factsThrough, w.data.completeThrough]),
    [[REPORT_ROLLUP_SETTINGS_DOC, factsThrough, "2026-12-29"]]);
  assert.equal(REPORT_ROLLUP_SETTINGS_DOC, "system_settings/report_rollup");
});

test("a later run writes only today; a day inside the 2 h margin stays open", async () => {
  settings = { factsThrough: 1, completeThrough: "2026-12-29", ranAt: 1 };
  await runReportRollup(at("2026-12-30T14:25:00Z"));
  assert.deepEqual(mergedDays(), ["2026-12-30"]);
  jobs = [];
  await runReportRollup(at("2026-12-31T01:25:00Z"));
  assert.deepEqual(mergedDays(), ["2026-12-30", "2026-12-31"]);
  assert.equal(settingsWrites.at(-1)!.data.completeThrough, "2026-12-29");
});

test("a stop longer than the healing days names the days it skips, and how to repair them", async () => {
  const lines: string[] = [];
  const write = process.stderr.write;
  const take = (chunk: unknown) => { lines.push(String(chunk)); return true; };
  const run = async (completeThrough: string) => {
    settings = { factsThrough: 1, completeThrough, ranAt: 1 };
    lines.length = 0;
    process.stderr.write = take as typeof write;
    try { await runReportRollup(at("2026-12-30T08:25:00Z")); } finally { process.stderr.write = write; }
    return lines.filter((l) => l.includes("days skipped"));
  };
  const [line] = await run("2026-12-24");
  assert.deepEqual(JSON.parse(line).days, ["2026-12-25", "2026-12-26"]);
  assert.match(line, /--start 2026-12-25 --end 2026-12-26 --apply/);
  assert.equal(settingsWrites.at(-1)!.data.completeThrough, "2026-12-29");
  assert.deepEqual(await run("2026-12-26"), []);
  assert.deepEqual(await run("2026-12-29"), []);
});

test("outage addresses: the one the check used comes first, the stored list after it, each once", () => {
  const sql = buildReportRollupSelectSql();
  assert.match(sql, /ARRAY_CONCAT\(\[o\.target_ip\], IFNULL\(JSON_VALUE_ARRAY\(SAFE\.PARSE_JSON\(o\.target_ips_json\)\), \[\]\)\)/);
  assert.match(sql, /GROUP BY ip ORDER BY MIN\(pos\) LIMIT @maxIps/);
  assert.deepEqual([reportRollupParams(0, DAY, []).params.maxIps, reportRollupParams(0, DAY, []).params.rollupVersion], [8, 2]);
});

test("an episode gap follows the carry of the check, up to the lookback", () => {
  const sql = buildReportRollupSelectSql();
  assert.match(sql, /LEAST\(COALESCE\(c\.carry_ms, @defaultCarryMs\), @maxEpisodeGapMs\) AS gap_ms/);
  // Splitting a run, ending it, and tying it to the outage after it.
  assert.match(sql, /MILLISECOND\) >= gap_ms\)/);
  assert.match(sql, /INTERVAL gap_ms MILLISECOND\) AS gap_end/);
  assert.match(sql, /MILLISECOND\) < f\.gap_ms/);
  assert.equal(reportRollupParams(0, DAY, []).params.maxEpisodeGapMs, 2 * DAY);
});

test("backfill: where the purge may have cut raw history, a check with nothing before the day is left out", async () => {
  assert.match(buildReportRollupSelectSql(), /WHERE @rawIsWhole OR s\.seen_before$/);
  const nowMs = at("2026-12-31T12:00:00Z");
  await backfillReportRollup("2026-10-31", "2026-11-06", { nowMs });
  // 60 days back is 1 November 12:00. A day reads 2 days back, so 4 November is the first that cannot touch the cut.
  assert.deepEqual(jobs.map((j) => j.params.rawIsWhole), [false, false, false, false, true, true, true]);
  jobs = [];
  await runReportRollup(nowMs);
  assert.ok(jobs.length > 0 && jobs.every((j) => j.params.rawIsWhole === true));
});

test("backfill: a failure names its day, and onDay can stop it", async () => {
  const nowMs = at("2026-12-31T12:00:00Z");
  const done: string[] = [];
  failOn = { key: "2026-12-29", error: new Error("quota") };
  await assert.rejects(backfillReportRollup("2026-12-27", "2026-12-30", { nowMs, onDay: (d) => done.push(d.day) }), /^Error: 2026-12-29: quota$/);
  assert.deepEqual(done, ["2026-12-27", "2026-12-28"]);
  failOn = null;
  jobs = [];
  await assert.rejects(backfillReportRollup("2026-12-27", "2026-12-30", { nowMs, onDay: () => { throw new Error("enough"); } }), /2026-12-27: enough/);
  assert.equal(jobs.length, 1);
});

test("a failed day leaves the settings alone, and the error holds no request", async () => {
  failOn = { key: "2026-12-29", error: Object.assign(new Error("quota"), { response: { request: { headers: { Authorization: "secret" } } } }) };
  await assert.rejects(runReportRollup(at("2026-12-30T08:25:00Z")), (e: Error) => {
    assert.equal(e.message, "quota");
    assert.deepEqual(Object.keys(e), []);
    assert.equal(e.cause, undefined);
    return true;
  });
  assert.equal(settingsWrites.length, 0);
});

test("backfill: a dry run writes nothing, and the range is checked", async () => {
  const nowMs = at("2026-12-31T12:00:00Z");
  const dry = await backfillReportRollup("2026-12-29", "2026-12-30", { dryRun: true, nowMs });
  assert.deepEqual([dry.bytesProcessed, dry.bytesBilled], [200, 0]);
  assert.ok(jobs.every((j) => j.dryRun === true && !j.query.includes("MERGE")));
  assert.equal(created.length, 0);
  await assert.rejects(backfillReportRollup("2026-12-30", "2026-12-31", { nowMs }), /complete day/);
  await assert.rejects(backfillReportRollup("2026-11-01", "2026-12-30", { nowMs }), /31 days/);
  await assert.rejects(backfillReportRollup("2026-12-30", "2026-12-29", { nowMs }), /start <= end/);
  jobs = [];
  await backfillReportRollup("2026-12-29", "2026-12-30", { nowMs });
  assert.deepEqual(mergedDays(), ["2026-12-29", "2026-12-30"]);
  assert.ok(jobs.every((j) => j.query.includes("MERGE")));
  assert.equal(settingsWrites.length, 0);
});

test("purge: reads and deletes whole days of check_report_daily", async () => {
  const day = at("2026-12-01T00:00:00Z");
  assert.deepEqual(await listAccountsWithOldReports(day, day - 100 * DAY), [{ userId: "u", oldestMs: 5 }]);
  assert.match(jobs[0].query, /check_report_daily`\s+WHERE day >= DATE\(@floor\)\s+AND day < DATE\(@olderThan\)/);
  const deleted = await purgeOldReports({ floorMs: day - 10 * DAY, groups: [{ tier: "free", cutoffMs: day, userIds: ["u"] }] });
  assert.equal(deleted, 3);
  assert.match(jobs[1].query, /DELETE FROM `[\w-]+\.checks\.check_report_daily`\s+WHERE day >= DATE\(@floor\)/);
  assert.equal(created.length, 0);
});

test("purge: a table that does not exist yet has nothing to purge; any other error is one", async () => {
  const missing = "Not found: Table exit1-dev:checks.check_report_daily was not found in location US";
  failOn = { key: "list", error: Object.assign(new Error(missing), { code: 404 }) };
  assert.deepEqual(await listAccountsWithOldReports(2, 1), []);
  failOn = { key: "list", error: Object.assign(new Error("Not found: Dataset exit1-dev:other"), { code: 404 }) };
  await assert.rejects(listAccountsWithOldReports(2, 1), /Dataset/);
  failOn = { key: "list", error: Object.assign(new Error(`${missing}?`), { code: 500 }) };
  await assert.rejects(listAccountsWithOldReports(2, 1));
});
