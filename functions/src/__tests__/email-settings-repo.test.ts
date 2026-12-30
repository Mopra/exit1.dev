// The email settings repository against a recording stand-in for Firestore:
// every test checks which call reached the client, with what, and what came back.
// The shared in-memory Firestore does not keep the write method or the
// arguments of an update, and those are what this module promises.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import type { EmailSettings } from "../types";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../email-settings-repo") as typeof import("../email-settings-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

interface Call { op: string; path: string; args: unknown[] }

const calls: Call[] = [];
/** Documents by path. A path that is not here does not exist. */
const stored = new Map<string, Record<string, unknown>>();
/** What the next collection read or query finds. */
let found: Array<{ id: string; fields: Record<string, unknown> }> = [];
const WRITTEN = { writeTime: "stub" };

const record = (op: string, path: string, args: unknown[] = []) => {
  calls.push({ op, path, args });
};

const docRef = (collection: string, id: string) => {
  const path = `${collection}/${id}`;
  return {
    id,
    path,
    get: async () => {
      record("get", path);
      const fields = stored.get(path);
      return { id, exists: fields !== undefined, data: () => fields };
    },
    update: async (...args: unknown[]) => { record("update", path, args); return WRITTEN; },
    set: async (...args: unknown[]) => { record("set", path, args); return WRITTEN; },
    delete: async (...args: unknown[]) => { record("delete", path, args); return WRITTEN; },
  };
};

const query = (collection: string, steps: unknown[][]): Record<string, unknown> => ({
  where: (...args: unknown[]) => query(collection, [...steps, ["where", ...args]]),
  limit: (...args: unknown[]) => query(collection, [...steps, ["limit", ...args]]),
  get: async () => {
    record("query", collection, steps);
    return { docs: found.map((doc) => ({ id: doc.id, data: () => doc.fields })) };
  },
});

Object.assign(firestore, {
  collection: (name: string) => ({ doc: (id: string) => docRef(name, id), ...query(name, []) }),
});

beforeEach(() => {
  calls.length = 0;
  stored.clear();
  found = [];
});

const SETTINGS: EmailSettings = {
  userId: "u1",
  enabled: true,
  recipients: ["a@example.com"],
  events: ["website_down"],
  createdAt: 1,
  updatedAt: 2,
};

// ── The reference ───────────────────────────────────────────────────────────

test("the reference points at the account's document and costs nothing", () => {
  const ref = repo.emailSettingsRef("u1");
  assert.equal(ref.path, "emailSettings/u1");
  assert.equal(repo.EMAIL_SETTINGS_COLLECTION, "emailSettings");
  assert.deepEqual(calls, []);
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("settings come back as stored, in one read of the account's document", async () => {
  stored.set("emailSettings/u1", { ...SETTINGS });
  assert.deepEqual(await repo.getEmailSettings("u1"), SETTINGS);
  assert.deepEqual(calls, [{ op: "get", path: "emailSettings/u1", args: [] }]);
});

test("missing settings are null, and nothing is written", async () => {
  assert.equal(await repo.getEmailSettings("gone"), null);
  assert.deepEqual(calls, [{ op: "get", path: "emailSettings/gone", args: [] }]);
});

test("a document with no fields is an empty object, not null", async () => {
  stored.set("emailSettings/u1", {});
  assert.deepEqual(await repo.getEmailSettings("u1"), {});
});

test("the full list reads the whole collection once, with no filter, and keeps id and data apart", async () => {
  found = [
    { id: "u1", fields: { ...SETTINGS } },
    { id: "u2", fields: { userId: "stored-other", enabled: false } },
  ];
  assert.deepEqual(await repo.listAllEmailSettings(), [
    { id: "u1", data: SETTINGS },
    { id: "u2", data: { userId: "stored-other", enabled: false } },
  ]);
  assert.deepEqual(calls, [{ op: "query", path: "emailSettings", args: [] }]);
});

test("the full list of an empty collection is empty", async () => {
  assert.deepEqual(await repo.listAllEmailSettings(), []);
});

test("owners of a recipient: array-contains on recipients with the limit given, ids only", async () => {
  found = [{ id: "u1", fields: { ...SETTINGS } }, { id: "u7", fields: {} }];
  assert.deepEqual(await repo.listOwnersByEmailRecipient(" A@Example.com", 20), ["u1", "u7"]);
  assert.deepEqual(calls, [{
    op: "query",
    path: "emailSettings",
    // The address goes in untouched: the caller asks once per spelling.
    args: [["where", "recipients", "array-contains", " A@Example.com"], ["limit", 20]],
  }]);
});

test("a recipient nobody has gives an empty list", async () => {
  assert.deepEqual(await repo.listOwnersByEmailRecipient("nobody@example.com", 20), []);
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("updating fields is one update() with the object as given, dotted keys and sentinels included", async () => {
  const fields = { "perCheck.c1.enabled": true, "perCheck.c2": FieldValue.delete(), updatedAt: 5 };
  assert.equal(await repo.updateEmailSettingsFields("u1", fields), WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "update");
  assert.equal(calls[0].path, "emailSettings/u1");
  assert.equal(calls[0].args.length, 1);
  assert.equal(calls[0].args[0], fields);
});

test("updating does not catch a missing document: the caller sees the error", async () => {
  const missing = Object.assign(new Error("5 NOT_FOUND: No document to update"), { code: 5 });
  const collection = firestore.collection;
  Object.assign(firestore, {
    collection: () => ({ doc: () => ({ update: async () => { throw missing; } }) }),
  });
  try {
    await assert.rejects(repo.updateEmailSettingsFields("gone", { updatedAt: 5 }), (error) => error === missing);
    await assert.rejects(
      repo.updateEmailSettingsPaths("gone", [{ path: new FieldPath("updatedAt"), value: 5 }]),
      (error) => error === missing,
    );
  } finally {
    Object.assign(firestore, { collection });
  }
  assert.deepEqual(calls, []);
});

test("updating by path is one update() with path and value in turn, in the order given", async () => {
  // A folder name with a dot and a slash: a dotted string key would split it.
  const folder = "clients/acme.dk";
  const updatedAt = new FieldPath("updatedAt");
  const enabled = new FieldPath("perFolder", folder, "enabled");
  const events = new FieldPath("perFolder", folder, "events");
  const gone = FieldValue.delete();
  const result = await repo.updateEmailSettingsPaths("u1", [
    { path: updatedAt, value: 5 },
    { path: enabled, value: true },
    { path: events, value: gone },
  ]);
  assert.equal(result, WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "update");
  assert.equal(calls[0].path, "emailSettings/u1");
  assert.equal(calls[0].args.length, 6);
  [updatedAt, 5, enabled, true, events, gone].forEach((arg, i) => assert.equal(calls[0].args[i], arg));
});

test("updating one path sends just that pair", async () => {
  const updatedAt = new FieldPath("updatedAt");
  await repo.updateEmailSettingsPaths("u1", [{ path: updatedAt, value: 5 }]);
  assert.deepEqual(calls, [{ op: "update", path: "emailSettings/u1", args: [updatedAt, 5] }]);
});

test("merging is one set() with merge, never an update", async () => {
  const fields = { enabled: true, checkFilter: { mode: "all" }, updatedAt: 5 };
  assert.equal(await repo.mergeEmailSettings("u1", fields), WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "set");
  assert.equal(calls[0].path, "emailSettings/u1");
  assert.equal(calls[0].args[0], fields);
  assert.deepEqual(calls[0].args.slice(1), [{ merge: true }]);
});

test("creating is one set() with no options, so it replaces the document", async () => {
  assert.equal(await repo.createEmailSettings("u1", SETTINGS), WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "set");
  assert.equal(calls[0].path, "emailSettings/u1");
  assert.equal(calls[0].args.length, 1);
  assert.equal(calls[0].args[0], SETTINGS);
});

test("deleting is one delete() of the account's document", async () => {
  assert.equal(await repo.deleteEmailSettings("u1"), WRITTEN);
  assert.deepEqual(calls, [{ op: "delete", path: "emailSettings/u1", args: [] }]);
});

test("with a batch the delete joins the batch and nothing is written here", () => {
  const joined: string[] = [];
  const batch = {
    delete: (ref: { path: string }) => { joined.push(ref.path); },
  } as unknown as FirebaseFirestore.WriteBatch;
  assert.equal(repo.deleteEmailSettings("u1", batch), undefined);
  assert.deepEqual(joined, ["emailSettings/u1"]);
  assert.deepEqual(calls, []);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, alert code or the handlers", () => {
  const compiled = readFileSync(join(__dirname, "..", "email-settings-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("import("));
});

test("init does not load the repository", () => {
  const compiled = readFileSync(join(__dirname, "..", "init.js"), "utf8");
  assert.ok(!compiled.includes("email-settings-repo"));
});
