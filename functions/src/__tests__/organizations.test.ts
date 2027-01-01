// Saving the company and VAT details that go on receipts, against a stubbed
// Clerk. The plan must not matter: Indie pays too, and a former customer on
// Free still downloads old receipts. Membership of the organization must.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { installFakeClerk } from "./fake-clerk";

installFakeClerk();

const members = new Set<string>();
let requests: string[] = [];
let saved: Array<Record<string, unknown>> = [];

const reply = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

// Any other Clerk call, such as a billing lookup, fails the test.
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  assert.equal(url.hostname, "api.clerk.com");
  requests.push(`${request.method} ${url.pathname}`);
  if (request.method === "GET" && url.pathname === "/v1/organizations/org_1/memberships") {
    const asked = url.searchParams.getAll("user_id");
    const data = asked.filter((id) => members.has(id)).map((id) => ({
      object: "organization_membership", id: `mem_${id}`, role: "org:member",
      organization: { object: "organization", id: "org_1" }, public_user_data: { user_id: id },
    }));
    return reply({ data, total_count: data.length });
  }
  if (request.method === "PATCH" && url.pathname === "/v1/organizations/org_1/metadata") {
    saved.push(await request.json() as Record<string, unknown>);
    return reply({ object: "organization", id: "org_1" });
  }
  throw new Error(`unexpected Clerk call: ${request.method} ${url.pathname}`);
}) as typeof fetch;

// Loaded last: the Clerk client keeps the fetch it finds when it loads.
/* eslint-disable @typescript-eslint/no-require-imports */
const { updateOrganizationBillingProfile } = require("../organizations") as typeof import("../organizations");
/* eslint-enable @typescript-eslint/no-require-imports */

beforeEach(() => {
  members.clear();
  requests = [];
  saved = [];
});

const save = (uid: string | null, profile: unknown, organizationId: unknown = "org_1") =>
  (updateOrganizationBillingProfile as unknown as { run: (request: unknown) => Promise<unknown> }).run({
    auth: uid ? { uid, token: {} } : undefined,
    data: { organizationId, profile },
  });

const PROFILE = { companyName: " Acme ApS ", taxId: "DK12345678" };

// The callable no longer asks for the plan at all, so both cases take the same
// path. The stub above refuses any plan lookup.
for (const who of ["indie_customer", "former_customer_on_free"]) {
  test(`${who} can save company and VAT details`, async () => {
    members.add(who);
    assert.deepEqual(await save(who, PROFILE), { success: true });
    assert.equal(saved.length, 1);
    const metadata = saved[0].public_metadata as { billingProfile: Record<string, unknown> };
    assert.equal(metadata.billingProfile.companyName, "Acme ApS");
    assert.equal(metadata.billingProfile.taxId, "DK12345678");
    assert.deepEqual(requests, ["GET /v1/organizations/org_1/memberships", "PATCH /v1/organizations/org_1/metadata"]);
  });
}

test("someone outside the organization cannot save", async () => {
  members.add("somebody_else");
  await assert.rejects(save("stranger", PROFILE), { code: "permission-denied" });
  assert.equal(saved.length, 0);
});

test("signed out callers and broken input are refused before Clerk is asked", async () => {
  await assert.rejects(save(null, PROFILE), { code: "unauthenticated" });
  await assert.rejects(save("u", PROFILE, ""), { code: "invalid-argument" });
  await assert.rejects(save("u", undefined), { code: "invalid-argument" });
  assert.deepEqual(requests, []);
});

test("long values are still cut to their limit", async () => {
  members.add("u");
  await save("u", { companyName: "x".repeat(500), taxId: "y".repeat(500) });
  const { billingProfile } = saved[0].public_metadata as { billingProfile: Record<string, string> };
  assert.equal(billingProfile.companyName.length, 160);
  assert.equal(billingProfile.taxId.length, 80);
});
