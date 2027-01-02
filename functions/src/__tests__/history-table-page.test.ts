// getCheckHistoryTablePage against a recorded BigQuery client: which queries it
// sends, and that each has a lower time bound. Nothing leaves the box.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

/* eslint-disable @typescript-eslint/no-require-imports */
const { bigquery } = require("../bigquery-shared") as typeof import("../bigquery-shared");
const { getCheckHistoryTablePage } = require("../bigquery-history") as typeof import("../bigquery-history");
/* eslint-enable @typescript-eslint/no-require-imports */

type Query = { query: string; params: Record<string, unknown> };
const DAY = 24 * 60 * 60 * 1000;
const sent: Query[] = [];
let answers: unknown[][] = [];
(bigquery as unknown as { query: unknown }).query = async (query: Query) => {
  sent.push(query);
  const rows = answers.shift();
  if (!rows) throw new Error("a query too many");
  return [rows];
};

beforeEach(() => {
  sent.length = 0;
  answers = [];
});

const end = Date.now();
const at = (daysAgo: number) => ({ value: new Date(end - daysAgo * DAY).toISOString() });

test("a short period is one query with the table's columns", async () => {
  answers = [[{ id: "a", timestamp: at(0) }, { id: "b", timestamp: at(0) }]];
  const page = await getCheckHistoryTablePage("c1", "u1", 1, 0, end - DAY / 24, end);
  assert.deepEqual(page, { rows: [{ id: "a", timestamp: at(0) }], hasNext: true });
  assert.equal(sent.length, 1);
  assert.match(sent[0].query, /target_ip/);
  assert.doesNotMatch(sent[0].query, /edge_headers_json|response_body_sample|target_ips_json/);
});

test("a long period finds the timestamps first and then reads only their days", async () => {
  const times = [at(1), at(2), at(3)];
  answers = [times.map((timestamp) => ({ timestamp })), [{ id: "a" }, { id: "b" }]];
  const page = await getCheckHistoryTablePage("c1", "u1", 2, 4, end - 30 * DAY, end, "offline", " boom ");
  assert.deepEqual(page, { rows: [{ id: "a" }, { id: "b" }], hasNext: true });

  const [keys, rows] = sent;
  assert.match(keys.query, /SELECT timestamp\s+FROM/);
  assert.deepEqual([keys.params.limit, keys.params.offset], [3, 4]);
  assert.deepEqual(rows.params.timestamps, times.slice(0, 2));
  assert.deepEqual([rows.params.newest, rows.params.oldest], [times[0], times[1]]);
  assert.match(rows.query, /timestamp >= @oldest/);
  for (const { query, params } of sent) {
    assert.match(query, /website_id = @websiteId/);
    assert.match(query, /user_id = @userId/);
    assert.match(query, /timestamp >= @startDate/);
    assert.match(query, /status = @statusFilter/);
    assert.deepEqual([params.websiteId, params.userId, params.statusFilter, params.searchTerm], ["c1", "u1", "offline", "%boom%"]);
  }
});

test("an empty long period stops after the first query", async () => {
  answers = [[]];
  assert.deepEqual(await getCheckHistoryTablePage("c1", "u1", 25, 0, end - 90 * DAY, end), { rows: [], hasNext: false });
  assert.equal(sent.length, 1);
});

test("without a start the period is still bounded", async () => {
  answers = [[]];
  await getCheckHistoryTablePage("c1", "u1", 25, 0);
  const start = (sent[0].params.startDate as Date).getTime();
  assert.ok(Math.abs(start - (Date.now() - 90 * DAY)) < 60_000);
});
