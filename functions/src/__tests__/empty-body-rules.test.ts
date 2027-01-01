import test from "node:test";
import assert from "node:assert/strict";
import http from "http";

import { checkRestEndpoint } from "../check-utils";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import type { Website } from "../types";

// An empty response on a check with text or JSON rules, against a loopback server.
setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");

const TEXT = { containsText: ["checkout"] };
const JSON_RULE = { jsonPath: "$.status", jsonPathOperator: "equals" as const, expectedValue: "ok" };

async function probe(handler: http.RequestListener, over: Partial<Website> = {}) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  try {
    return await checkRestEndpoint({
      id: "c", userId: "u", name: "Site", url: `http://127.0.0.1:${port}`, type: "website",
      consecutiveFailures: 0, sslCertificate: { valid: true, lastChecked: Date.now() }, ...over,
    } as Website);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
const answer = (status: number, headers: Record<string, string> = {}): http.RequestListener => (_req, res) => {
  res.writeHead(status, headers);
  res.end();
};

for (const [name, rule] of [["text", TEXT], ["JSON", JSON_RULE]] as const) {
  test(`200 with an empty body fails a ${name} rule, and says it was empty`, async () => {
    const r = await probe(answer(200), { responseValidation: rule });
    assert.equal(r.status, "offline");
    assert.equal(r.ruleCheck, "failed");
    assert.match(r.error ?? "", /the response was empty/);
  });
}

test("an empty body holds no forbidden text, so that rule passes", async () => {
  const r = await probe(answer(200), { responseValidation: { notContainsText: ["error"] } });
  assert.deepEqual([r.status, r.ruleCheck, r.error], ["online", undefined, undefined]);
});

test("without rules an empty body stays up, whatever shape the empty setting has", async () => {
  for (const responseValidation of [undefined, {}, { containsText: [] }]) {
    const r = await probe(answer(200), { responseValidation });
    assert.deepEqual([r.status, r.error], ["online", undefined]);
  }
});

test("HEAD can not be checked: the check stays up, with a note", async () => {
  const r = await probe(answer(200), { httpMethod: "HEAD", responseValidation: TEXT });
  assert.deepEqual([r.status, r.ruleCheck], ["online", "unsettled_limit"]);
  assert.match(r.error ?? "", /HEAD request gets no response body/);
});

test("HEAD without rules has no note", async () => {
  const r = await probe(answer(200), { httpMethod: "HEAD", responseValidation: {} });
  assert.deepEqual([r.status, r.ruleCheck, r.error], ["online", undefined, undefined]);
});

test("a GET we had to repeat as HEAD stays up too", async () => {
  const r = await probe((req, res) => { res.writeHead(req.method === "HEAD" ? 200 : 405); res.end(); }, { responseValidation: TEXT });
  assert.deepEqual([r.status, r.usedMethod, r.ruleCheck], ["online", "HEAD", "unsettled_limit"]);
});

test("204 has no body by definition: up, with a note", async () => {
  const r = await probe(answer(204), { responseValidation: JSON_RULE });
  assert.deepEqual([r.status, r.ruleCheck], ["online", "unsettled_limit"]);
  assert.match(r.error ?? "", /status 204 has no body/);
});

test("a wrong status code is still the reason, also on HEAD", async () => {
  const r = await probe(answer(500), { httpMethod: "HEAD", responseValidation: TEXT });
  assert.equal(r.status, "offline");
  assert.match(r.error ?? "", /HTTP 500/);
  assert.equal(r.ruleCheck, undefined);
});

test("a connection that breaks off right after the headers fails the rule, and is not called empty", async () => {
  const r = await probe((_req, res) => {
    res.writeHead(200, { "content-length": "500" });
    res.flushHeaders();
    setTimeout(() => res.destroy(), 30);
  }, { responseValidation: TEXT });
  assert.equal(r.status, "offline");
  assert.doesNotMatch(r.error ?? "", /was empty/);
});
