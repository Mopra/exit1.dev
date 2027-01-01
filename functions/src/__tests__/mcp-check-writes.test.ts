// What the MCP check tools hand on from the API: the ping URL and a raised interval.
import test from "node:test";
import assert from "node:assert/strict";
import { MCP_TOOLS_BY_NAME } from "../mcp-tools";

type Tool = NonNullable<ReturnType<typeof MCP_TOOLS_BY_NAME.get>>;
const run = async (name: string, args: Record<string, unknown>, data: unknown) => {
  const api = { call: async () => ({ ok: true, status: 200, body: { data } }) } as unknown as Parameters<Tool["handler"]>[1];
  return (await MCP_TOOLS_BY_NAME.get(name)!.handler(args, api)) as Record<string, unknown>;
};

test("create_check returns the heartbeat ping URL and says the job must call it", async () => {
  const heartbeatUrl = "https://vps.exit1.dev/heartbeat/tok";
  const out = await run("create_check", { type: "heartbeat", name: "Backup" }, { id: "c1", checkFrequency: 5, heartbeatToken: "tok", heartbeatUrl });
  assert.equal(out.heartbeatUrl, heartbeatUrl);
  assert.match(String(out.message), /heartbeatUrl/);
  assert.doesNotMatch(String(out.message), /first probe/);
});

test("create_check, update_check and toggle_check pass on a raised interval", async () => {
  const raised = { checkFrequency: 15, notice: "raised" };
  const created = await run("create_check", { url: "https://a.example", check_frequency_minutes: 5 }, { id: "c1", ...raised });
  const updated = await run("update_check", { check_id: "c1", check_frequency_minutes: 5 }, { success: true, ...raised });
  const toggled = await run("toggle_check", { check_id: "c1", disabled: false }, { success: true, disabled: false, ...raised });
  for (const out of [created, updated, toggled]) {
    assert.equal(out.checkFrequencyMinutes, 15);
    assert.equal(out.notice, "raised");
  }
  assert.match(String(created.message), /first probe within a minute/);
  assert.deepEqual(await run("update_check", { check_id: "c1", name: "x" }, { success: true }), { id: "c1", updated: true });
});
