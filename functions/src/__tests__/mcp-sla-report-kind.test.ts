import { test } from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS } from "../mcp-tools";

const tool = MCP_TOOLS.find((t) => t.name === "get_sla_report")!;
const api = (body: unknown) => ({ call: async () => ({ ok: true, status: 200, body }) }) as unknown as Parameters<typeof tool.handler>[1];

const month = (kind?: string) => ({
  data: {
    reportId: "r1", name: "Acme", ...(kind ? { kind } : {}), period: "2026-12", timezone: "UTC", status: "final",
    dataThrough: null, targetPercent: 99.9,
    overall: { availability: 0.99, status: "breached", downMs: 600000, budgetMs: 60000, budgetUsed: 10, coverage: 1, maintenanceMs: 0, blockedMs: 0, noDataMs: 0 },
    checks: [{ checkId: "c1", name: "Shop", availability: 0.99, downMs: 600000, incidents: 1, status: "breached" }],
    incidents: [], incidentsTotal: 1,
  },
});

test("a client report month never mentions a target, budget or breach", async () => {
  const out = JSON.stringify(await tool.handler({ report_id: "r1" }, api(month("client"))));
  assert.match(out, /"kind":"client"/);
  assert.match(out, /"availabilityPercent":99/);
  assert.doesNotMatch(out, /target|budget|breached/i);
});

test("an SLA report keeps its target, also when the API sends no kind", async () => {
  for (const kind of ["sla", undefined]) {
    const out = (await tool.handler({ report_id: "r1" }, api(month(kind)))) as Record<string, unknown>;
    assert.equal(out.kind, "sla");
    assert.equal(out.targetPercent, 99.9);
    assert.equal(out.status, "breached");
    assert.equal(out.errorBudgetUsedPercent, 1000);
  }
});

test("the list drops target, status and budget for client reports only", async () => {
  const row = (kind: string) => ({ id: kind, kind, targetPercent: 99.9, current: { availability: 1, status: "met", budgetUsed: 0, coverage: 1 } });
  const out = (await tool.handler({}, api({ data: [row("client"), row("sla")] }))) as { reports: unknown[] };
  assert.deepEqual(out.reports[0], { id: "client", kind: "client", current: { availability: 1, coverage: 1 } });
  assert.deepEqual(out.reports[1], row("sla"));
});
