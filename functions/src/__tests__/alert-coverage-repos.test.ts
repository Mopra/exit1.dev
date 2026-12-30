// The collection scans of the nightly alert-coverage job and the owner lookup
// of the suppression notice, through the data modules. Runs against a small
// recording client: every query is logged with its filters, select mask and
// limit, so a changed read shows up here. No mail is sent: the notice test
// runs without a Clerk key, which stops it before the mail seam.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";

delete process.env.CLERK_SECRET_KEY_PROD;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const { loadChecksByUser, loadWebhooksByUser, loadCoverageInputs, loadCoverageRows } =
  require("../alert-coverage") as typeof import("../alert-coverage");
const { notifyOwnersOfSuppression } =
  require("../email-suppression-notice") as typeof import("../email-suppression-notice");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Filter = [field: string, op: string, value: unknown];
type QueryState = { collection: string; filters: Filter[]; select: string[] | null; limit: number | null };
type LogEntry =
  | { op: "query"; collection: string; filters: Filter[]; select: string[] | null; limit: number | null; returned: number }
  | { op: "getAll"; paths: string[] }
  | { op: "add"; collection: string; payload: Doc };

const store = new Map<string, Map<string, Doc>>();
const log: LogEntry[] = [];

const put = (collection: string, id: string, doc: Doc): void => {
  if (!store.has(collection)) store.set(collection, new Map());
  store.get(collection)!.set(id, doc);
};

const matches = (doc: Doc, [field, op, value]: Filter): boolean => {
  const stored = doc[field];
  if (op === "==") return stored === value;
  if (op === "array-contains") return Array.isArray(stored) && stored.includes(value);
  throw new Error(`unexpected operator ${op}`);
};

const query = (state: QueryState): Record<string, unknown> => ({
  where: (field: string, op: string, value: unknown) => query({ ...state, filters: [...state.filters, [field, op, value]] }),
  select: (...fields: string[]) => query({ ...state, select: fields }),
  limit: (limit: number) => query({ ...state, limit }),
  get: async () => {
    let found = [...(store.get(state.collection) ?? new Map<string, Doc>()).entries()]
      .filter(([, doc]) => state.filters.every((f) => matches(doc, f)));
    if (state.limit !== null) found = found.slice(0, state.limit);
    log.push({ op: "query", collection: state.collection, filters: state.filters, select: state.select, limit: state.limit, returned: found.length });
    const docs = found.map(([id, doc]) => {
      // A select mask leaves only the named fields, as the real client does.
      const data: Doc = state.select
        ? Object.fromEntries(Object.entries(doc).filter(([key]) => state.select!.includes(key)))
        : { ...doc };
      return { id, exists: true, data: () => ({ ...data }), get: (field: string) => data[field] };
    });
    return { docs, empty: docs.length === 0, size: docs.length };
  },
});

Object.assign(firestore, {
  collection: (name: string) => ({
    ...query({ collection: name, filters: [], select: null, limit: null }),
    doc: (id: string) => ({ id, path: `${name}/${id}` }),
    add: async (payload: Doc) => {
      log.push({ op: "add", collection: name, payload });
      return { id: "new" };
    },
  }),
  getAll: async (...refs: Array<{ id: string; path: string }>) => {
    log.push({ op: "getAll", paths: refs.map((r) => r.path) });
    return refs.map((r) => ({ id: r.id, exists: false, data: () => undefined }));
  },
});

const CHECK_FIELDS = ["userId", "folder", "disabled", "lastDowntime"];
const USER_FIELDS = [
  "tier", "subscribedPlanKey", "onboarding", "lifecycle", "agentSignup",
  "reverseTrialStartedAt", "reverseTrialEndsAt", "reverseTrialConvertedAt",
  "reverseTrialExpiredAt", "reverseTrialOutcome", "tierSource",
];

const queryLog = () => log.filter((e) => e.op === "query").map((e) => {
  const { op: _op, ...rest } = e;
  return rest;
});

beforeEach(() => {
  store.clear();
  log.length = 0;
});

test("loadChecksByUser: one masked scan of checks, rows rebuilt as before", async () => {
  put("checks", "c1", { userId: "u1", folder: "  Prod  ", disabled: true, lastDowntime: 500, url: "https://a.example" });
  put("checks", "c2", { userId: "u1", folder: "   ", disabled: "true" });
  put("checks", "c3", { userId: "u2", folder: null, disabled: false, lastDowntime: 0 });
  put("checks", "c4", { folder: "x" });
  put("checks", "c5", { userId: "", disabled: true });
  put("checks", "c6", { userId: "u2", folder: 7, lastDowntime: null });

  const byUser = await loadChecksByUser();

  assert.deepEqual(queryLog(), [
    { collection: "checks", filters: [], select: CHECK_FIELDS, limit: null, returned: 6 },
  ]);
  assert.deepEqual([...byUser.entries()], [
    ["u1", [
      { id: "c1", userId: "u1", folder: "Prod", disabled: true, lastDowntime: 500 },
      { id: "c2", userId: "u1", folder: null, disabled: false, lastDowntime: null },
    ]],
    ["u2", [
      { id: "c3", userId: "u2", folder: null, disabled: false, lastDowntime: 0 },
      { id: "c6", userId: "u2", folder: null, disabled: false, lastDowntime: null },
    ]],
  ]);
});

test("loadWebhooksByUser: enabled == true over all accounts, document id wins over a stored id", async () => {
  put("webhooks", "w1", { userId: "u1", enabled: true, id: "stored-id", url: "https://hook.example", events: ["website_down"] });
  put("webhooks", "w2", { userId: "u1", enabled: false, url: "https://off.example" });
  put("webhooks", "w3", { enabled: true, url: "https://ownerless.example" });
  put("webhooks", "w4", { userId: "u2", enabled: true, url: "https://two.example" });
  put("webhooks", "w5", { userId: "u2", url: "https://no-flag.example" });

  const byUser = await loadWebhooksByUser();

  assert.deepEqual(queryLog(), [
    { collection: "webhooks", filters: [["enabled", "==", true]], select: null, limit: null, returned: 3 },
  ]);
  assert.deepEqual([...byUser.entries()], [
    ["u1", [{ userId: "u1", enabled: true, id: "w1", url: "https://hook.example", events: ["website_down"] }]],
    ["u2", [{ userId: "u2", enabled: true, url: "https://two.example", id: "w4" }]],
  ]);
  // Key order too: the stored `id` keeps its place, the document id replaces its value.
  assert.deepEqual(Object.keys(byUser.get("u1")![0]), ["userId", "enabled", "id", "url", "events"]);
});

test("loadCoverageInputs: four scans started together, settings keyed by document id", async () => {
  put("checks", "c1", { userId: "u1", disabled: false });
  put("emailSettings", "u1", { userId: "other", recipients: ["a@example.com"], enabled: true });
  put("emailSettings", "u2", {});
  put("smsSettings", "u1", { recipients: ["+4511111111"], enabled: true });
  put("webhooks", "w1", { userId: "u1", enabled: true });

  const inputs = await loadCoverageInputs();

  assert.deepEqual(queryLog(), [
    { collection: "checks", filters: [], select: CHECK_FIELDS, limit: null, returned: 1 },
    { collection: "emailSettings", filters: [], select: null, limit: null, returned: 2 },
    { collection: "smsSettings", filters: [], select: null, limit: null, returned: 1 },
    { collection: "webhooks", filters: [["enabled", "==", true]], select: null, limit: null, returned: 1 },
  ]);
  // One batched suppression lookup, after the scans.
  assert.equal(log.length, 5);
  const last = log[4];
  assert.ok(last.op === "getAll" && last.paths.length === 1);

  assert.deepEqual([...inputs.emailSettings.entries()], [
    ["u1", { userId: "other", recipients: ["a@example.com"], enabled: true }],
    ["u2", {}],
  ]);
  assert.deepEqual([...inputs.smsSettings.entries()], [
    ["u1", { recipients: ["+4511111111"], enabled: true }],
  ]);
  assert.deepEqual([...inputs.checksByUser.keys()], ["u1"]);
  assert.deepEqual([...inputs.webhooksByUser.keys()], ["u1"]);
  assert.equal(inputs.suppressionsApplied, 0);
});

test("loadCoverageInputs: no settings addresses means no suppression lookup", async () => {
  put("checks", "c1", { userId: "u1" });

  await loadCoverageInputs();

  assert.equal(log.length, 4);
  assert.ok(log.every((e) => e.op === "query"));
});

test("loadCoverageRows: users scan with the 11 field mask, in the same parallel batch", async () => {
  put("checks", "c1", { userId: "u1", disabled: false, lastDowntime: 900 });
  put("checks", "c2", { userId: "ghost", disabled: false });
  put("users", "u1", {
    tier: "nano",
    subscribedPlanKey: "nano_monthly",
    email: "not-in-the-mask@example.com",
    onboarding: { sources: ["search", 3], useCases: "none", teamSize: "solo" },
    lifecycle: { firstIncidentEventAt: 11, noChannelNotifiedAt: "22", activationFingerprint: "fp", trialInvite1At: null },
    reverseTrialStartedAt: 1000,
    reverseTrialEndsAt: 2000,
    reverseTrialOutcome: "paid",
    tierSource: "clerk",
  });
  put("users", "u2", { tier: "agency", subscribedPlanKey: "" });
  put("users", "u3", { tier: "pro", agentSignup: { status: "unclaimed" } });
  put("users", "u4", { agentSignup: { status: "claimed" }, onboarding: { useCases: ["x"] } });

  const result = await loadCoverageRows();

  assert.deepEqual(queryLog(), [
    { collection: "checks", filters: [], select: CHECK_FIELDS, limit: null, returned: 2 },
    { collection: "emailSettings", filters: [], select: null, limit: null, returned: 0 },
    { collection: "smsSettings", filters: [], select: null, limit: null, returned: 0 },
    { collection: "webhooks", filters: [["enabled", "==", true]], select: null, limit: null, returned: 0 },
    { collection: "users", filters: [], select: USER_FIELDS, limit: null, returned: 4 },
  ]);
  assert.equal(log.length, 5);

  assert.deepEqual([...result.users.keys()], ["u1", "u2", "u4"]);
  const u1 = result.users.get("u1")!;
  assert.equal(u1.userId, "u1");
  assert.equal(u1.tier, "nano");
  assert.equal(u1.subscribedPlanKey, "nano_monthly");
  assert.deepEqual(u1.onboarding, { sources: ["search"], useCases: [], teamSize: "solo" });
  assert.deepEqual(u1.lifecycle, {
    firstIncidentEventAt: 11,
    noChannelNotifiedAt: 22,
    activationSyncedAt: 0,
    activationFingerprint: "fp",
    trialInvite1At: 0,
    trialInvite2At: 0,
    reverseTrialReminderAt: 0,
  });
  assert.equal(u1.reverseTrial.outcome, "paid");
  assert.equal(u1.reverseTrial.tierSource, "clerk");

  const u2 = result.users.get("u2")!;
  assert.equal(u2.tier, "free");
  assert.equal(u2.subscribedPlanKey, null);
  assert.equal(u2.onboarding, null);
  assert.equal(u2.reverseTrial.outcome, null);
  assert.equal(result.users.get("u4")!.onboarding, null);

  assert.deepEqual(result.rows.map((r) => [r.userId, r.checkCount, r.enabledCheckCount, r.covered, r.firstIncidentAt]), [
    ["u1", 1, 1, false, 900],
    ["u2", 0, 0, false, null],
    ["u4", 0, 0, false, null],
  ]);
  assert.equal(result.orphanCheckOwners, 1);
  assert.equal(result.inputs.checksByUser.size, 2);
});

test("notifyOwnersOfSuppression: one limited array-contains query per candidate, owners by document id in order", async () => {
  put("emailSettings", "u1", { userId: "someone-else", recipients: ["Ops <bounce@example.com>"] });
  put("emailSettings", "u2", { recipients: ["bounce@example.com", "ok@example.com"] });
  put("emailSettings", "u3", { recipients: ["ok@example.com"] });
  put("emailSettings", "u4", { recipients: ["bounce@example.com"] });

  await notifyOwnersOfSuppression("Ops <bounce@example.com>", {
    email: "bounce@example.com",
    permanent: true,
    lastBounceKind: "hard",
  } as unknown as Parameters<typeof notifyOwnersOfSuppression>[1]);

  assert.deepEqual(queryLog(), [
    { collection: "emailSettings", filters: [["recipients", "array-contains", "Ops <bounce@example.com>"]], select: null, limit: 20, returned: 1 },
    { collection: "emailSettings", filters: [["recipients", "array-contains", "bounce@example.com"]], select: null, limit: 20, returned: 2 },
  ]);
  const adds = log.filter((e): e is Extract<LogEntry, { op: "add" }> => e.op === "add");
  assert.deepEqual(adds.map((a) => [a.collection, a.payload.userId]), [
    ["user_notifications", "u1"],
    ["user_notifications", "u2"],
    ["user_notifications", "u4"],
  ]);
  assert.equal(adds[0].payload.title, "Alert emails to bounce@example.com are bouncing");
  assert.equal(adds[0].payload.link, "/emails");
  // Two queries, three notifications, nothing else: no Clerk key, so no mail.
  assert.equal(log.length, 5);
});

test("notifyOwnersOfSuppression: a bare address is one candidate, and no owner means no write", async () => {
  put("emailSettings", "u1", { recipients: ["ok@example.com"] });

  await notifyOwnersOfSuppression("nobody@example.com", {
    email: "nobody@example.com",
    permanent: false,
    suppressedUntil: Date.now() + 3_600_000,
  } as unknown as Parameters<typeof notifyOwnersOfSuppression>[1]);

  assert.deepEqual(log, [
    { op: "query", collection: "emailSettings", filters: [["recipients", "array-contains", "nobody@example.com"]], select: null, limit: 20, returned: 0 },
  ]);
});
