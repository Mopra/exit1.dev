import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { BigQuery } from "@google-cloud/bigquery";

import { FACTS_TIMEOUT_MS, getCheckStatsSkippingQuietDays, getOfflineHistory } from "../bigquery-quiet-days";

const DAY = 24 * 60 * 60 * 1000;
const TODAY = Math.floor(Date.now() / DAY) * DAY;
const iso = (ms: number) => new Date(ms).toISOString();

interface Query { query: string; params: Record<string, unknown>; types?: Record<string, unknown> }
interface Encoded { name: string; parameterValue: { value?: unknown; arrayValues?: Array<{ value?: unknown }> } }

const isFacts = (q: Query) => q.query.includes("check_daily_summaries");
/** A month of days with only online rows. */
const quietMonth = () => Array.from({ length: 31 }, (_, i) => ({
  day: { value: iso(TODAY - (i + 1) * DAY).slice(0, 10) },
  total_checks: 24, online_checks: 24, samples: 24, avg_response_time: 100, min_response_time: 90, max_response_time: 110,
}));

let queries: Query[] = [];
let answerFacts: () => Promise<unknown[]> = async () => quietMonth();
mock.method(BigQuery.prototype, "query", async (q: Query) => {
  queries.push(q);
  return isFacts(q) ? [await answerFacts()] : [[{}]];
});
beforeEach(() => {
  queries = [];
  answerFacts = async () => quietMonth();
});

/** The parameters as the client puts them on the wire. */
function encode(q: Query): Map<string, Encoded["parameterValue"]> {
  const client = new BigQuery({ projectId: "offline-test" }) as unknown as {
    buildQueryParams_(params: unknown, types: unknown): { params: Encoded[] };
  };
  return new Map(client.buildQueryParams_(q.params, q.types).params.map((p) => [p.name, p.parameterValue]));
}

test("stats from midnight: the online moments reach BigQuery as timestamps", async () => {
  await getCheckStatsSkippingQuietDays("check", "user", TODAY - 5 * DAY, TODAY + 1000);
  assert.equal(queries.length, 2);
  const sent = encode(queries[1]).get("onlineAt")?.arrayValues?.map((v) => v.value);
  // The window's own midnight first: no row before it is scanned, so this is the state it opens with.
  assert.deepEqual(sent, [5, 4, 3, 2, 1].map((d) => iso(TODAY - d * DAY)));
});

test("no parameter of any query is sent as NULL", async () => {
  await getCheckStatsSkippingQuietDays("check", "user", TODAY - 5 * DAY, TODAY + 1000);
  await getOfflineHistory("check", "user", 26, 0, TODAY - 5 * DAY, TODAY + 1000, "timeout");
  assert.equal(queries.length, 4);
  for (const q of queries) {
    for (const [name, { value, arrayValues }] of encode(q)) {
      const values = arrayValues ? arrayValues.map((v) => v.value) : [value];
      assert.ok(values.length > 0 && values.every((v) => v !== null && v !== undefined), name);
    }
  }
});

for (const [name, waitMs, answer] of [
  ["fails", 0, () => Promise.reject(new Error("no such table"))],
  ["never answers", FACTS_TIMEOUT_MS, () => new Promise<unknown[]>(() => {})],
] as const) {
  test(`a facts lookup that ${name} ends in the full scan`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    answerFacts = answer;
    const from = TODAY - 5 * DAY;
    const both = Promise.all([
      getOfflineHistory("check", "user", 26, 0, from, TODAY + 1000, ""),
      getCheckStatsSkippingQuietDays("check", "user", from, TODAY + 1000),
    ]);
    t.mock.timers.tick(waitMs);
    await both;
    const scans = queries.filter((q) => !isFacts(q));
    assert.equal(scans.length, 2);
    for (const q of scans) {
      assert.equal((q.params.startDate as Date).getTime(), from);
      assert.ok(!("from0" in q.params), "every day is read");
    }
  });
}
