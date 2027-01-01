// The webhook callables (save, update, delete, test, bulk delete, bulk status)
// against an in-memory Firestore and a stubbed Clerk. Every read and write of
// the `webhooks` collection is recorded, so a change in the query, the write
// method, the payload or the order of the calls fails here.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { HttpsError } from "firebase-functions/v2/https";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, item, resetClerk } from "./fake-clerk";

installFakeClerk();

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore, getUserTierLive } = require("../init") as typeof import("../init");
const webhooks = require("../webhooks") as typeof import("../webhooks");
const { CONFIG } = require("../config") as typeof import("../config");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Fn = (...args: unknown[]) => unknown;
type Obj = Record<string, unknown>;

const db = new FakeFirestore();
db.install(firestore);

// ── A recorder around the fake ──────────────────────────────────────────────
// The shared fake reads a string field name as a document field, so the
// document id filter ("__name__") is handed to it as a non-string, which it
// reads as the id. The log keeps the filter as the code wrote it.
const RECORDED = new Set(["webhooks", "check_edits"]);
let log: unknown[] = [];
const DOCUMENT_ID = { documentId: true };

const recordQuery = (name: string, query: Obj, filters: unknown[][]): Obj => ({
  ...query,
  where: (field: unknown, op: unknown, value: unknown) =>
    recordQuery(
      name,
      (query.where as Fn)(field === "__name__" ? DOCUMENT_ID : field, op, value) as Obj,
      [...filters, [field, op, value]],
    ),
  get: async () => {
    log.push(["query", name, filters]);
    return (query.get as Fn)();
  },
});

const recordRef = (name: string, ref: Obj): Obj => ({
  ...ref,
  get: async () => {
    log.push(["get", name, ref.id]);
    return (ref.get as Fn)();
  },
  update: async (doc: Doc) => {
    log.push(["update", name, ref.id, doc]);
    return (ref.update as Fn)(doc);
  },
  set: async (doc: Doc, options?: unknown) => {
    log.push(["set", name, ref.id, doc, options ?? null]);
    return (ref.set as Fn)(doc, options);
  },
  delete: async () => {
    log.push(["delete", name, ref.id]);
    return (ref.delete as Fn)();
  },
});

const fakeCollection = firestore.collection as unknown as (name: string) => Obj;
const fakeBatch = firestore.batch as unknown as () => Obj;
Object.assign(firestore, {
  collection: (name: string) => {
    const inner = fakeCollection(name);
    if (!RECORDED.has(name)) return inner;
    return {
      ...recordQuery(name, inner, []),
      doc: (id: string) => recordRef(name, (inner.doc as Fn)(id) as Obj),
      add: async (doc: Doc) => {
        const ref = (await (inner.add as Fn)(doc)) as { id: string };
        // check_edits carries a clock: only the account is of interest.
        log.push(name === "check_edits" ? ["add", name, doc.settingsUserId] : ["add", name, ref.id, doc]);
        return ref;
      },
    };
  },
  batch: () => {
    const inner = fakeBatch();
    return {
      ...inner,
      update: (ref: { collectionName: string; id: string }, doc: Doc) => {
        log.push(["batch.update", ref.collectionName, ref.id, doc]);
        return (inner.update as Fn)(ref, doc);
      },
      delete: (ref: { collectionName: string; id: string }) => {
        log.push(["batch.delete", ref.collectionName, ref.id]);
        return (inner.delete as Fn)(ref);
      },
      commit: async () => {
        log.push(["batch.commit"]);
        return (inner.commit as Fn)();
      },
    };
  },
});

// ── Helpers ─────────────────────────────────────────────────────────────────
const USER = "user_w2";
const OTHER = "user_other";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid: USER, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

/** The callable refused with this code, and with a message the app can show. */
const refusal = (code: string, message: string) => (err: unknown) => {
  assert.ok(err instanceof HttpsError, `expected an HttpsError, got ${err}`);
  assert.deepEqual([err.code, err.message], [code, message]);
  return true;
};

const setTier = (tier: string) => {
  clerk.items = tier === "free" ? clerk.items : [item(tier, "active")];
  db.put("users", USER, { tier, subscribedPlanKey: tier === "free" ? "free_user" : tier, tierSource: "clerk", tierUpdatedAt: Date.now() });
};
const hook = (id: string, doc: Doc = {}) =>
  db.put("webhooks", id, { userId: USER, url: `https://${id}.example.com/hook`, name: id, enabled: true, events: ["website_down"], webhookType: "generic", ...doc });
const stored = (id: string) => db.peek("webhooks", id);
const NEW = { url: "https://new.example.com/hook", name: "New", events: ["website_down"] };

const realNow = Date.now;
const NOW = 1_800_000_000_000;

beforeEach(() => {
  db.reset();
  resetClerk();
  log = [];
  Date.now = realNow;
  setTier("free");
});

const frozen = async <T>(run: () => Promise<T>): Promise<T> => {
  Date.now = () => NOW;
  try { return await run(); } finally { Date.now = realNow; }
};

// ── saveWebhookSettings ─────────────────────────────────────────────────────
test("save: one account query, one add, and the reply carries the new id", async () => {
  const reply = await frozen(() => call(webhooks.saveWebhookSettings, { ...NEW, secret: "s3", headers: { A: "b" }, webhookType: "slack" }));
  const [id] = db.ids("webhooks");
  assert.deepEqual(reply, { id });
  const doc = {
    url: NEW.url, name: "New", userId: USER, enabled: true, events: ["website_down"],
    checkFilter: { mode: "all" }, secret: "s3", headers: { A: "b" }, webhookType: "slack",
    createdAt: NOW, updatedAt: NOW,
  };
  assert.deepEqual(log, [
    ["query", "webhooks", [["userId", "==", USER]]],
    ["add", "webhooks", id, doc],
    ["add", "check_edits", USER],
  ]);
  // Stored as given: no id field is added to the document.
  assert.deepEqual(stored(id), doc);
});

test("save: defaults and an include filter are stored as before", async () => {
  await call(webhooks.saveWebhookSettings, { ...NEW, checkFilter: { mode: "include", checkIds: [" a ", "a", ""], folderPaths: ["/x"] } });
  const doc = stored(db.ids("webhooks")[0])!;
  assert.deepEqual(doc.checkFilter, { mode: "include", checkIds: ["a"], folderPaths: ["/x"] });
  assert.equal(doc.secret, null);
  assert.deepEqual(doc.headers, {});
  assert.equal(doc.webhookType, "generic");
});

test("save: the plan limit counts the account's webhooks, and stops before any write", async () => {
  hook("mine"); // Free allows one
  hook("theirs", { userId: OTHER });
  await assert.rejects(
    call(webhooks.saveWebhookSettings, NEW),
    (err: HttpsError) => err instanceof HttpsError && err.code === "resource-exhausted" && /^You have reached the maximum of 1 webhook for your plan\. /.test(err.message),
  );
  assert.deepEqual(log, [["query", "webhooks", [["userId", "==", USER]]]]);
  assert.deepEqual(db.ids("webhooks"), ["mine", "theirs"]);
});

test("save: one below the limit passes, at the limit fails", async () => {
  setTier("nano");
  // Whatever tier the live lookup serves for this account, the limit is that tier's.
  const tier = await getUserTierLive(USER);
  assert.notEqual(tier, "free");
  const max = CONFIG.getMaxWebhooksForTier(tier);
  assert.ok(max > 2);
  for (let i = 0; i < max - 1; i++) hook(`mine${i}`);
  hook("theirs1", { userId: OTHER }); hook("theirs2", { userId: OTHER });
  await call(webhooks.saveWebhookSettings, NEW);
  assert.equal(db.ids("webhooks").length, max + 2);
  await assert.rejects(
    call(webhooks.saveWebhookSettings, { ...NEW, url: "https://second.example.com/hook" }),
    (err: HttpsError) => err.code === "resource-exhausted" && err.message.startsWith(`You have reached the maximum of ${max} webhooks for your plan. `),
  );
  assert.equal(db.ids("webhooks").length, max + 2);
});

test("save: a URL the account already has is refused, another account's is not", async () => {
  setTier("nano");
  hook("theirs", { userId: OTHER, url: NEW.url });
  await call(webhooks.saveWebhookSettings, NEW);
  log = [];
  await assert.rejects(
    call(webhooks.saveWebhookSettings, NEW),
    refusal("already-exists", "Webhook URL already exists in your list"),
  );
  assert.deepEqual(log, [["query", "webhooks", [["userId", "==", USER]]]]);
});

const BAD_TARGET = "At least one check or folder is required when targeting specific checks";

test("save: bad input is invalid-argument, before any read", async () => {
  const cases: [Doc, string][] = [
    [{ ...NEW, url: "not a url" }, "Invalid webhook URL"],
    [{ ...NEW, url: undefined }, "Invalid webhook URL"],
    [{ ...NEW, name: "" }, "Name and events are required"],
    [{ ...NEW, events: [] }, "Name and events are required"],
    [{ ...NEW, events: ["nonsense"] }, "At least one valid event is required"],
    [{ ...NEW, checkFilter: { mode: "include" } }, BAD_TARGET],
  ];
  for (const [data, message] of cases) {
    await assert.rejects(call(webhooks.saveWebhookSettings, data), refusal("invalid-argument", message));
  }
  assert.deepEqual(log, []);
});

test("update: bad input is invalid-argument, and nothing is written", async () => {
  hook("w1");
  const cases: [Doc, string][] = [
    [{ url: "not a url" }, "Invalid webhook URL"],
    [{ events: [] }, "At least one valid event is required"],
    [{ checkFilter: { mode: "include" } }, BAD_TARGET],
  ];
  for (const [data, message] of cases) {
    log = [];
    await assert.rejects(call(webhooks.updateWebhookSettings, { id: "w1", ...data }), refusal("invalid-argument", message));
    assert.deepEqual(log, [["get", "webhooks", "w1"]]);
  }
  await assert.rejects(call(webhooks.updateWebhookSettings, { id: 5 }), refusal("invalid-argument", "Webhook ID required"));
});

// ── updateWebhookSettings ───────────────────────────────────────────────────
test("update: one get, then update() with only the fields sent", async () => {
  hook("w1", { secret: "old", headers: { K: "v" } });
  const reply = await frozen(() => call(webhooks.updateWebhookSettings, { id: "w1", name: "Renamed", enabled: false, secret: "" }));
  assert.deepEqual(reply, { success: true });
  assert.deepEqual(log, [
    ["get", "webhooks", "w1"],
    ["update", "webhooks", "w1", { updatedAt: NOW, name: "Renamed", enabled: false, secret: null }],
    ["add", "check_edits", USER],
  ]);
  // Fields not named stay.
  assert.deepEqual(stored("w1")!.headers, { K: "v" });
  assert.equal(stored("w1")!.url, "https://w1.example.com/hook");
});

test("update: a new URL clears a permanent failure, read from the stored document", async () => {
  hook("w1", { lastDeliveryStatus: "permanent_failure", lastError: "boom", exhaustedRetryCount: 4 });
  await frozen(() => call(webhooks.updateWebhookSettings, { id: "w1", url: "https://fixed.example.com/hook" }));
  assert.deepEqual(log[1], ["update", "webhooks", "w1", {
    updatedAt: NOW, lastDeliveryStatus: null, lastError: null, lastErrorAt: null,
    exhaustedRetryCount: 0, permanentFailureNotifiedAt: null, url: "https://fixed.example.com/hook",
  }]);
});

// ── DNS record events ───────────────────────────────────────────────────────
const DNS_REFUSED = "DNS record alerts come with the paid plans, like DNS checks.";
const DNS = ["website_down", "dns_record_changed", "dns_record_missing"];

test("save: DNS events are stored on a paid plan and refused on Free", async () => {
  await assert.rejects(call(webhooks.saveWebhookSettings, { ...NEW, events: DNS }), refusal("permission-denied", DNS_REFUSED));
  assert.deepEqual(db.ids("webhooks"), []);
  setTier("nano");
  const { id } = await call(webhooks.saveWebhookSettings, { ...NEW, events: DNS });
  assert.deepEqual(stored(id)!.events, DNS);
});

test("update: adding a DNS event needs a paid plan, one that is already there stays", async () => {
  hook("w1");
  await assert.rejects(call(webhooks.updateWebhookSettings, { id: "w1", events: DNS }), refusal("permission-denied", DNS_REFUSED));
  assert.deepEqual(stored("w1")!.events, ["website_down"]);

  hook("had", { events: DNS });
  await call(webhooks.updateWebhookSettings, { id: "had", events: ["dns_record_changed"] });
  assert.deepEqual(stored("had")!.events, ["dns_record_changed"]);

  setTier("nano");
  await call(webhooks.updateWebhookSettings, { id: "w1", events: DNS });
  assert.deepEqual(stored("w1")!.events, DNS);
});

// ── The ownership checks: same errors, in the same order ────────────────────
const SINGLE = [
  ["update", () => webhooks.updateWebhookSettings, { name: "x" }],
  ["delete", () => webhooks.deleteWebhook, {}],
  ["test", () => webhooks.testWebhook, {}],
] as const;

for (const [label, fn, extra] of SINGLE) {
  test(`${label}: no id fails before any read`, async () => {
    await assert.rejects(call(fn(), { ...extra }), refusal("invalid-argument", "Webhook ID required"));
    assert.deepEqual(log, []);
  });

  test(`${label}: a missing webhook is "Webhook not found", after one get and no write`, async () => {
    await assert.rejects(call(fn(), { id: "gone", ...extra }), refusal("not-found", "Webhook not found"));
    assert.deepEqual(log, [["get", "webhooks", "gone"]]);
  });

  test(`${label}: another account's webhook is "Insufficient permissions", and nothing is written`, async () => {
    hook("theirs", { userId: OTHER });
    const before = structuredClone(stored("theirs"));
    await assert.rejects(call(fn(), { id: "theirs", ...extra }), refusal("permission-denied", "Insufficient permissions"));
    assert.deepEqual(log, [["get", "webhooks", "theirs"]]);
    assert.deepEqual(stored("theirs"), before);
  });

  test(`${label}: a webhook with no userId is "Insufficient permissions"`, async () => {
    db.put("webhooks", "orphan", { url: "https://orphan.example.com", name: "o" });
    await assert.rejects(call(fn(), { id: "orphan", ...extra }), refusal("permission-denied", "Insufficient permissions"));
    assert.deepEqual(log, [["get", "webhooks", "orphan"]]);
  });
}

// ── deleteWebhook ───────────────────────────────────────────────────────────
test("delete: one get, one delete", async () => {
  hook("w1"); hook("w2");
  assert.deepEqual(await call(webhooks.deleteWebhook, { id: "w1" }), { success: true });
  assert.deepEqual(log, [
    ["get", "webhooks", "w1"],
    ["delete", "webhooks", "w1"],
    ["add", "check_edits", USER],
  ]);
  assert.deepEqual(db.ids("webhooks"), ["w2"]);
});

// ── testWebhook ─────────────────────────────────────────────────────────────
test("test: reads the webhook once and writes nothing (a PagerDuty URL with no key stops before the network)", async () => {
  hook("pd", { webhookType: "pagerduty", url: "https://events.pagerduty.com/v2/enqueue" });
  const reply = await call(webhooks.testWebhook, { id: "pd" });
  assert.deepEqual(reply, {
    success: false,
    message: "PagerDuty webhook URL is missing the routing_key query parameter.",
    error: "missing_routing_key",
  });
  assert.deepEqual(log, [["get", "webhooks", "pd"]]);
});

// ── bulkDeleteWebhooks ──────────────────────────────────────────────────────
test("bulk delete: one owned-ids query, one batch of deletes, one commit", async () => {
  hook("a"); hook("b"); hook("keep");
  hook("theirs", { userId: OTHER });
  const ids = ["a", "theirs", "gone", "b"];
  const reply = await call(webhooks.bulkDeleteWebhooks, { ids });
  assert.deepEqual(reply, { success: true, deletedCount: 2 });
  assert.deepEqual(log, [
    ["query", "webhooks", [["userId", "==", USER], ["__name__", "in", ids]]],
    ["batch.delete", "webhooks", "a"],
    ["batch.delete", "webhooks", "b"],
    ["batch.commit"],
    ["add", "check_edits", USER],
  ]);
  assert.deepEqual(db.ids("webhooks"), ["keep", "theirs"]);
});

test("bulk delete: only the first ten ids are looked at, in one chunk", async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `w${i}`);
  ids.forEach((id) => hook(id));
  const reply = await call(webhooks.bulkDeleteWebhooks, { ids });
  assert.deepEqual(reply, { success: true, deletedCount: 10 });
  assert.deepEqual(log[0], ["query", "webhooks", [["userId", "==", USER], ["__name__", "in", ids.slice(0, 10)]]]);
  assert.equal(log.filter((entry) => (entry as unknown[])[0] === "query").length, 1);
  assert.equal(log.filter((entry) => (entry as unknown[])[0] === "batch.commit").length, 1);
  assert.deepEqual(db.ids("webhooks"), ["w10", "w11"]);
});

test("bulk delete: an empty or missing list fails before any read", async () => {
  for (const data of [{}, { ids: [] }, { ids: "a" }]) {
    await assert.rejects(call(webhooks.bulkDeleteWebhooks, data), refusal("invalid-argument", "Webhook IDs array required"));
  }
  assert.deepEqual(log, []);
});

test("bulk delete: nothing owned fails after the query, with no batch", async () => {
  hook("theirs", { userId: OTHER });
  await assert.rejects(call(webhooks.bulkDeleteWebhooks, { ids: ["theirs", "gone"] }), refusal("not-found", "No valid webhooks found to delete"));
  assert.deepEqual(log, [["query", "webhooks", [["userId", "==", USER], ["__name__", "in", ["theirs", "gone"]]]]]);
  assert.deepEqual(db.ids("webhooks"), ["theirs"]);
});

// ── bulkUpdateWebhookStatus ─────────────────────────────────────────────────
test("bulk status: one owned-ids query, one batch of updates with one clock, one commit", async () => {
  hook("a"); hook("b"); hook("keep");
  hook("theirs", { userId: OTHER });
  const ids = ["b", "theirs", "a"];
  const reply = await frozen(() => call(webhooks.bulkUpdateWebhookStatus, { ids, enabled: false }));
  assert.deepEqual(reply, { success: true, updatedCount: 2 });
  assert.deepEqual(log, [
    ["query", "webhooks", [["userId", "==", USER], ["__name__", "in", ids]]],
    // In the order the query returned them, not the order asked for.
    ["batch.update", "webhooks", "a", { enabled: false, updatedAt: NOW }],
    ["batch.update", "webhooks", "b", { enabled: false, updatedAt: NOW }],
    ["batch.commit"],
    ["add", "check_edits", USER],
  ]);
  assert.equal(stored("a")!.enabled, false);
  assert.equal(stored("a")!.name, "a");
  assert.equal(stored("keep")!.enabled, true);
  assert.equal(stored("theirs")!.enabled, true);
});

test("bulk status: switching on starts a stopped webhook again", async () => {
  hook("a", { enabled: false, lastDeliveryStatus: "permanent_failure", lastError: "HTTP 404: gone", exhaustedRetryCount: 3, permanentFailureNotifiedAt: 1 });
  await call(webhooks.bulkUpdateWebhookStatus, { ids: ["a"], enabled: true });
  const doc = stored("a")!;
  assert.deepEqual(
    [doc.enabled, doc.lastDeliveryStatus, doc.lastError, doc.exhaustedRetryCount, doc.permanentFailureNotifiedAt],
    [true, null, null, 0, null],
  );
});

test("bulk status: bad input fails before any read, nothing owned fails after the query", async () => {
  await assert.rejects(call(webhooks.bulkUpdateWebhookStatus, { ids: [], enabled: true }), refusal("invalid-argument", "Webhook IDs array required"));
  await assert.rejects(call(webhooks.bulkUpdateWebhookStatus, { ids: ["a"], enabled: "yes" }), refusal("invalid-argument", "Enabled status (boolean) required"));
  assert.deepEqual(log, []);
  await assert.rejects(call(webhooks.bulkUpdateWebhookStatus, { ids: ["gone"], enabled: true }), refusal("not-found", "No valid webhooks found to update"));
  assert.deepEqual(log, [["query", "webhooks", [["userId", "==", USER], ["__name__", "in", ["gone"]]]]]);
});
