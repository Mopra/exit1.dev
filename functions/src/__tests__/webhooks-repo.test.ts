// The webhooks repository against the in-memory Firestore the callable tests use.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FieldValue } from "firebase-admin/firestore";
import { FakeFirestore } from "./fake-firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../webhooks-repo") as typeof import("../webhooks-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

const db = new FakeFirestore();
db.install(firestore);

beforeEach(() => {
  db.install(firestore); // the recording tests swap the client
  db.reset();
});

const webhookReads = () => db.reads.filter((name) => name === "webhooks").length;

// ── Reads ───────────────────────────────────────────────────────────────────

test("a webhook comes back as a row: the document id next to the untouched document, in one read", async () => {
  db.put("webhooks", "w1", { userId: "u1", url: "https://a.example", id: "stored" });
  assert.deepEqual(await repo.getWebhookById("w1"), {
    id: "w1",
    data: { userId: "u1", url: "https://a.example", id: "stored" },
  });
  assert.equal(webhookReads(), 1);
});

test("a missing webhook is null, not an error", async () => {
  assert.equal(await repo.getWebhookById("gone"), null);
  assert.equal(webhookReads(), 1);
});

test("the account list holds every webhook of the account, on or off, and no one else's", async () => {
  db.put("webhooks", "a", { userId: "u1", enabled: true });
  db.put("webhooks", "b", { userId: "u2", enabled: true });
  db.put("webhooks", "c", { userId: "u1", enabled: false });
  db.put("webhooks", "d", { userId: "u1" });
  assert.deepEqual(await repo.listWebhooksForAccount("u1"), [
    { id: "a", data: { userId: "u1", enabled: true } },
    { id: "c", data: { userId: "u1", enabled: false } },
    { id: "d", data: { userId: "u1" } },
  ]);
  assert.equal(webhookReads(), 1);
});

test("the enabled list leaves out a webhook that is off or has no enabled field", async () => {
  db.put("webhooks", "a", { userId: "u1", enabled: true, id: "stored" });
  db.put("webhooks", "b", { userId: "u2", enabled: true });
  db.put("webhooks", "c", { userId: "u1", enabled: false });
  db.put("webhooks", "d", { userId: "u1" });
  assert.deepEqual(await repo.listEnabledWebhooksForAccount("u1"), [
    { id: "a", data: { userId: "u1", enabled: true, id: "stored" } },
  ]);
  assert.equal(webhookReads(), 1);
});

test("the list over every account holds the enabled webhooks only", async () => {
  db.put("webhooks", "a", { userId: "u1", enabled: true });
  db.put("webhooks", "b", { userId: "u2", enabled: true });
  db.put("webhooks", "c", { userId: "u1", enabled: false });
  assert.deepEqual((await repo.listAllEnabledWebhooks()).map((row) => [row.id, row.data.userId]), [["a", "u1"], ["b", "u2"]]);
  assert.equal(webhookReads(), 1);
});

test("the list for several accounts is one query and keeps each owner in the data", async () => {
  db.put("webhooks", "a", { userId: "u1" });
  db.put("webhooks", "b", { userId: "u2" });
  db.put("webhooks", "c", { userId: "u3" });
  assert.deepEqual(await repo.listWebhooksForAccounts(["u1", "u3"]), [
    { id: "a", data: { userId: "u1" } },
    { id: "c", data: { userId: "u3" } },
  ]);
  assert.equal(webhookReads(), 1);
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("adding stores the document as given under a fresh id and hands the id back", async () => {
  const data = { userId: "u1", url: "https://a.example", secret: null, headers: {}, enabled: true };
  const first = await repo.addWebhook(data);
  const second = await repo.addWebhook(data);
  assert.notEqual(first, second);
  assert.deepEqual(db.ids("webhooks"), [first, second]);
  assert.deepEqual(db.peek("webhooks", first), data); // no id field is added
  assert.equal(webhookReads(), 0);
});

test("updating leaves the fields it does not name", async () => {
  db.put("webhooks", "w1", { userId: "u1", enabled: true, lastError: "HTTP 500" });
  await repo.updateWebhookFields("w1", { lastDeliveryStatus: "success", lastError: null });
  assert.deepEqual(db.peek("webhooks", "w1"), { userId: "u1", enabled: true, lastDeliveryStatus: "success", lastError: null });
  assert.equal(webhookReads(), 0);
});

test("an increment passes through to Firestore as a sentinel", async () => {
  db.put("webhooks", "w1", { userId: "u1", exhaustedRetryCount: 2 });
  await repo.updateWebhookFields("w1", { exhaustedRetryCount: FieldValue.increment(1) });
  await repo.updateWebhookFields("w1", { exhaustedRetryCount: FieldValue.increment(1) });
  assert.equal(db.peek("webhooks", "w1")?.exhaustedRetryCount, 4);
});

test("deleting removes the one webhook", async () => {
  db.put("webhooks", "a", { userId: "u1" });
  db.put("webhooks", "b", { userId: "u1" });
  await repo.deleteWebhookDoc("a");
  assert.deepEqual(db.ids("webhooks"), ["b"]);
  assert.equal(webhookReads(), 0);
});

test("with a batch nothing is updated or deleted until the caller commits", async () => {
  db.put("webhooks", "a", { userId: "u1", enabled: true });
  db.put("webhooks", "b", { userId: "u1", enabled: true });
  const batch = repo.newWebhookBatch();
  assert.equal(repo.updateWebhookFields("a", { enabled: false, updatedAt: 9 }, batch), undefined);
  assert.equal(repo.deleteWebhookDoc("b", batch), undefined);
  assert.deepEqual(db.peek("webhooks", "a"), { userId: "u1", enabled: true });
  assert.deepEqual(db.ids("webhooks"), ["a", "b"]);
  await batch.commit();
  assert.deepEqual(db.peek("webhooks", "a"), { userId: "u1", enabled: false, updatedAt: 9 });
  assert.deepEqual(db.ids("webhooks"), ["a"]);
});

test("a webhook reference points at the webhook and reads nothing", () => {
  const ref = repo.webhookRef("w1") as unknown as { id: string; collectionName: string };
  assert.deepEqual([ref.collectionName, ref.id], ["webhooks", "w1"]);
  assert.equal(webhookReads(), 0);
});

test("the reference works in a transaction: getAll, then update", async () => {
  db.put("webhooks", "a", { userId: "u1", enabled: false });
  db.put("webhooks", "b", { userId: "u1", enabled: false });
  await firestore.runTransaction(async (tx) => {
    for (const doc of await tx.getAll(repo.webhookRef("a"), repo.webhookRef("gone"), repo.webhookRef("b"))) {
      if (doc.exists) tx.update(doc.ref, { enabled: true });
    }
  });
  assert.deepEqual(db.ids("webhooks").map((id) => db.peek("webhooks", id)?.enabled), [true, true]);
});

// ── Query and write shapes ──────────────────────────────────────────────────
// The in-memory Firestore has no count(), reads "__name__" as a field of the
// document, and does not tell add() from set() or update(). So these record
// what each function sends: the filters are what the bill and the indexes
// depend on, and the write method decides how keys and ids are treated.

type Step = [method: string, ...args: unknown[]];
interface FakeDoc { id: string; data(): Record<string, unknown> }

const fakeDoc = (id: string, data: Record<string, unknown> = {}): FakeDoc => ({ id, data: () => data });

/** Swap in a client that records every query and write, and answers queries from `pages`, in turn. */
const record = (pages: FakeDoc[][] = [], count = 0) => {
  const ran: Step[][] = [];
  const wrote: Step[] = [];
  const committed: Step[][] = [];
  const chain = (steps: Step[]): Record<string, unknown> => {
    const next = (method: string) => (...args: unknown[]) => chain([...steps, [method, ...args]]);
    return {
      where: next("where"), orderBy: next("orderBy"), limit: next("limit"), select: next("select"), count: next("count"),
      get: async () => {
        ran.push(steps);
        const docs = pages.shift() ?? [];
        return { docs, size: docs.length, empty: docs.length === 0, data: () => ({ count }) };
      },
    };
  };
  const docRef = (collection: string, id: string) => ({
    path: `${collection}/${id}`,
    id,
    get: async () => {
      ran.push([["doc", `${collection}/${id}`]]);
      const found = (pages.shift() ?? [])[0];
      return { id, exists: !!found, data: () => found?.data() };
    },
    set: async (...args: unknown[]) => { wrote.push(["set", `${collection}/${id}`, ...args]); },
    update: async (...args: unknown[]) => { wrote.push(["update", `${collection}/${id}`, ...args]); },
    delete: async (...args: unknown[]) => { wrote.push(["delete", `${collection}/${id}`, ...args]); },
  });
  Object.assign(firestore, {
    collection: (name: string) => ({
      ...chain([["collection", name]]),
      doc: (id: string) => docRef(name, id),
      add: async (...args: unknown[]) => {
        wrote.push(["add", name, ...args]);
        return docRef(name, "generated");
      },
    }),
    batch: () => {
      const ops: Step[] = [];
      const op = (method: string) => (ref: { path: string }, ...args: unknown[]) => { ops.push([method, ref.path, ...args]); };
      return { set: op("set"), update: op("update"), delete: op("delete"), commit: async () => { committed.push([...ops]); } };
    },
  });
  return { ran, wrote, committed };
};

const all: Step[] = [["collection", "webhooks"]];
const ofAccount: Step[] = [...all, ["where", "userId", "==", "u1"]];

test("the lists send their filters and nothing else: no order, no limit, no field mask", async () => {
  const { ran } = record();
  await repo.listWebhooksForAccount("u1");
  await repo.listEnabledWebhooksForAccount("u1");
  await repo.listAllEnabledWebhooks();
  await repo.listWebhooksForAccounts(["u1", "u2"]);
  assert.deepEqual(ran, [
    ofAccount,
    [...ofAccount, ["where", "enabled", "==", true]],
    [...all, ["where", "enabled", "==", true]],
    [...all, ["where", "userId", "in", ["u1", "u2"]]],
  ]);
});

test("a list row keeps the document id apart from an id field in the document", async () => {
  record([[fakeDoc("a", { id: "stored", userId: "u1" }), fakeDoc("b", { userId: "u1" })]]);
  assert.deepEqual(await repo.listEnabledWebhooksForAccount("u1"), [
    { id: "a", data: { id: "stored", userId: "u1" } },
    { id: "b", data: { userId: "u1" } },
  ]);
});

test("the owned ids come from one query on the owner and the document ids, whole documents read", async () => {
  const { ran } = record([[fakeDoc("w2", { id: "stored" }), fakeDoc("w1")]]);
  assert.deepEqual(await repo.listOwnedWebhookIds("u1", ["w1", "w2", "other"]), ["w2", "w1"]);
  assert.deepEqual(ran, [[...ofAccount, ["where", "__name__", "in", ["w1", "w2", "other"]]]]);
});

test("the counts are one aggregation each, with their filters", async () => {
  const { ran } = record([], 7);
  assert.equal(await repo.countAllWebhooks(), 7);
  assert.equal(await repo.countEnabledWebhooks(), 7);
  assert.equal(await repo.countWebhooksForAccount("u1"), 7);
  assert.deepEqual(ran, [
    [...all, ["count"]],
    [...all, ["where", "enabled", "==", true], ["count"]],
    [...ofAccount, ["count"]],
  ]);
});

test("a count of nothing is zero", async () => {
  record([], 0);
  assert.equal(await repo.countWebhooksForAccount("u1"), 0);
});

test("one webhook is read by its document, not by a query", async () => {
  const { ran } = record([[fakeDoc("ignored", { userId: "u1" })], []]);
  assert.deepEqual(await repo.getWebhookById("w1"), { id: "w1", data: { userId: "u1" } });
  assert.equal(await repo.getWebhookById("w2"), null);
  assert.deepEqual(ran, [[["doc", "webhooks/w1"]], [["doc", "webhooks/w2"]]]);
});

test("creating uses add() and updating uses update(), each with the payload untouched", async () => {
  const { wrote, ran } = record();
  const created = { userId: "u1", url: "https://a.example", secret: null };
  const fields = { "checkFilter.mode": "all", exhaustedRetryCount: FieldValue.increment(1) };
  assert.equal(await repo.addWebhook(created), "generated");
  await repo.updateWebhookFields("w1", fields);
  await repo.deleteWebhookDoc("w1");
  assert.deepEqual(wrote.map(([method, target]) => [method, target]), [
    ["add", "webhooks"], ["update", "webhooks/w1"], ["delete", "webhooks/w1"],
  ]);
  assert.equal(wrote[0][2], created);
  assert.equal(wrote[0].length, 3);
  assert.equal(wrote[1][2], fields); // dotted key and sentinel go to update() as given
  assert.equal(wrote[1].length, 3);
  assert.equal(wrote[2].length, 2); // no precondition
  assert.equal(ran.length, 0);
});

test("a batch gets update and delete on the webhook's reference, and the repository never commits it", async () => {
  const { wrote, committed } = record();
  const batch = repo.newWebhookBatch();
  const fields = { enabled: false, updatedAt: 9 };
  repo.updateWebhookFields("a", fields, batch);
  repo.deleteWebhookDoc("b", batch);
  assert.deepEqual(wrote, []);
  assert.deepEqual(committed, []);
  await batch.commit();
  assert.deepEqual(committed, [[["update", "webhooks/a", fields], ["delete", "webhooks/b"]]]);
  assert.equal(committed[0][0][2], fields);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, alert code or the handlers", () => {
  const compiled = readFileSync(join(__dirname, "..", "webhooks-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("import("));
});

test("init does not load the repository", () => {
  const compiled = readFileSync(join(__dirname, "..", "init.js"), "utf8");
  assert.ok(!compiled.includes("webhooks-repo"));
});
