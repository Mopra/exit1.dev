// The SMS settings repository against a recording stand-in for Firestore:
// every test checks which call reached the client, with what, and what came back.
// The shared in-memory Firestore does not keep the write method or its
// options, and those are what this module promises.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FieldValue } from "firebase-admin/firestore";
import type { SmsSettings } from "../types";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const repo = require("../sms-settings-repo") as typeof import("../sms-settings-repo");
/* eslint-enable @typescript-eslint/no-require-imports */

interface Call { op: string; path: string; args: unknown[] }

const calls: Call[] = [];
/** Documents by path. A path that is not here does not exist. */
const stored = new Map<string, Record<string, unknown>>();
/** What the next collection read finds. */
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
  };
};

Object.assign(firestore, {
  collection: (name: string) => ({
    doc: (id: string) => docRef(name, id),
    get: async () => {
      record("query", name);
      return { docs: found.map((doc) => ({ id: doc.id, data: () => doc.fields })) };
    },
  }),
});

beforeEach(() => {
  calls.length = 0;
  stored.clear();
  found = [];
});

const SETTINGS: SmsSettings = {
  userId: "u1",
  enabled: true,
  recipients: ["+4512345678"],
  events: ["website_down"],
  createdAt: 1,
  updatedAt: 2,
};

// ── The reference ───────────────────────────────────────────────────────────

test("the reference points at the account's document and costs nothing", () => {
  const ref = repo.smsSettingsRef("u1");
  assert.equal(ref.path, "smsSettings/u1");
  assert.equal(repo.SMS_SETTINGS_COLLECTION, "smsSettings");
  assert.deepEqual(calls, []);
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("settings come back as stored, in one read of the account's document", async () => {
  stored.set("smsSettings/u1", { ...SETTINGS });
  assert.deepEqual(await repo.getSmsSettings("u1"), SETTINGS);
  assert.deepEqual(calls, [{ op: "get", path: "smsSettings/u1", args: [] }]);
});

test("missing settings are null, and nothing is written", async () => {
  assert.equal(await repo.getSmsSettings("gone"), null);
  assert.deepEqual(calls, [{ op: "get", path: "smsSettings/gone", args: [] }]);
});

test("a document with no fields is an empty object, not null", async () => {
  stored.set("smsSettings/u1", {});
  assert.deepEqual(await repo.getSmsSettings("u1"), {});
});

test("the full list reads the whole collection once, with no filter, and keeps id and data apart", async () => {
  found = [
    { id: "u1", fields: { ...SETTINGS } },
    { id: "u2", fields: { userId: "stored-other", enabled: false } },
  ];
  assert.deepEqual(await repo.listAllSmsSettings(), [
    { id: "u1", data: SETTINGS },
    { id: "u2", data: { userId: "stored-other", enabled: false } },
  ]);
  assert.deepEqual(calls, [{ op: "query", path: "smsSettings", args: [] }]);
});

test("the full list of an empty collection is empty", async () => {
  assert.deepEqual(await repo.listAllSmsSettings(), []);
});

// ── Writes ──────────────────────────────────────────────────────────────────

test("updating fields is one update() with the object as given, dotted keys and sentinels included", async () => {
  const fields = { "perCheck.c1.enabled": true, "perCheck.c2": FieldValue.delete(), updatedAt: 5 };
  assert.equal(await repo.updateSmsSettingsFields("u1", fields), WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "update");
  assert.equal(calls[0].path, "smsSettings/u1");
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
    await assert.rejects(repo.updateSmsSettingsFields("gone", { updatedAt: 5 }), (error) => error === missing);
  } finally {
    Object.assign(firestore, { collection });
  }
  assert.deepEqual(calls, []);
});

test("merging is one set() with merge, never an update", async () => {
  const fields = { enabled: true, checkFilter: FieldValue.delete(), updatedAt: 5 };
  assert.equal(await repo.mergeSmsSettings("u1", fields), WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "set");
  assert.equal(calls[0].path, "smsSettings/u1");
  assert.equal(calls[0].args[0], fields);
  assert.deepEqual(calls[0].args.slice(1), [{ merge: true }]);
});

test("creating is one set() with no options, so it replaces the document", async () => {
  assert.equal(await repo.createSmsSettings("u1", SETTINGS), WRITTEN);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, "set");
  assert.equal(calls[0].path, "smsSettings/u1");
  assert.equal(calls[0].args.length, 1);
  assert.equal(calls[0].args[0], SETTINGS);
});

// ── Layering ────────────────────────────────────────────────────────────────

test("the repository knows nothing of callables, errors, alert code or the handlers", () => {
  const compiled = readFileSync(join(__dirname, "..", "sms-settings-repo.js"), "utf8");
  const required = [...compiled.matchAll(/require\("([^"]+)"\)/g)].map((match) => match[1]).sort();
  assert.deepEqual(required, ["./init"]);
  assert.ok(!compiled.includes("HttpsError"));
  assert.ok(!compiled.includes("import("));
});

test("init does not load the repository", () => {
  const compiled = readFileSync(join(__dirname, "..", "init.js"), "utf8");
  assert.ok(!compiled.includes("sms-settings-repo"));
});
