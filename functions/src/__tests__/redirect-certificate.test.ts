import test from "node:test";
import assert from "node:assert/strict";
import https from "https";

import { checkRestEndpoint } from "../check-utils";
import { setSsrfGuardExemptionForTests } from "../ssrf-guard";
import type { Website } from "../types";
import { TEST_CERTS } from "./fixtures/test-certs";

setSsrfGuardExemptionForTests((ip) => ip === "127.0.0.1");

async function serve(cert: { key: string; cert: string }, handler: Parameters<typeof https.createServer>[1]) {
  const server = https.createServer(cert, handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `https://127.0.0.1:${(server.address() as { port: number }).port}/`, close: () => server.close() };
}

test("a followed redirect to another site: the certificate is that of the check's own host", async () => {
  const other = await serve(TEST_CERTS.other, (_req, res) => res.end("there"));
  const own = await serve(TEST_CERTS.own, (_req, res) => { res.writeHead(301, { location: other.url }); res.end(); });
  try {
    const result = await checkRestEndpoint({
      id: "c", userId: "u", name: "Site", url: own.url, type: "website", maxRedirects: 5, ignoreSslErrors: true,
      consecutiveFailures: 0,
    } as unknown as Website);
    assert.deepEqual([result.status, result.statusCode, result.redirectChain], ["online", 200, [other.url]]);
    assert.equal(result.sslCertificate?.subject, "own.test");
  } finally {
    own.close();
    other.close();
  }
});
