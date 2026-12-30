// The email settings callables (email.ts) against a recording stand-in for
// Firestore. These callables store who gets alert email, so every test checks
// the full list of calls that reached the client: which document, which
// method (update, set with merge, set without merge) and the exact payload.
// The shared in-memory Firestore keeps neither the method nor the arguments of
// an update, so the stub is local.
import test, { beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { HttpsError } from "firebase-functions/v2/https";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const email = require("../email") as typeof import("../email");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
interface Call { op: string; path: string; args: unknown[] }

const NOW = 1_790_000_000_000;
const UID = "u1";
const SETTINGS_PATH = `emailSettings/${UID}`;

const calls: Call[] = [];
/** Documents by path. A path that is not here does not exist. Writes are recorded, not applied. */
const stored = new Map<string, Doc>();
/** When set, the next update fails with this instead of the usual outcome. */
let updateFailure: unknown = null;
const WRITTEN = { writeTime: "stub" };

const record = (op: string, path: string, args: unknown[] = []) => {
  calls.push({ op, path, args });
};

const snapshotOf = (id: string, path: string) => {
  const fields = stored.get(path);
  return { id, exists: fields !== undefined, data: () => (fields ? structuredClone(fields) : undefined) };
};

const docRef = (collection: string, id: string) => {
  const path = `${collection}/${id}`;
  return {
    id,
    path,
    get: async () => {
      record("get", path);
      return snapshotOf(id, path);
    },
    update: async (...args: unknown[]) => {
      record("update", path, args);
      if (updateFailure) {
        const failure = updateFailure;
        updateFailure = null;
        throw failure;
      }
      if (!stored.has(path)) {
        // What the Admin SDK throws when the document is missing.
        throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${path}`), { code: 5 });
      }
      return WRITTEN;
    },
    set: async (...args: unknown[]) => { record("set", path, args); return WRITTEN; },
  };
};

type Ref = ReturnType<typeof docRef>;

Object.assign(firestore, {
  collection: (name: string) => ({
    doc: (id: string) => docRef(name, id),
    add: async (doc: Doc) => { record("add", name, [doc]); return docRef(name, "auto"); },
  }),
  getAll: async (...refs: Ref[]) => {
    record("getAll", refs.map((ref) => ref.path).join(","));
    return refs.map((ref) => snapshotOf(ref.id, ref.path));
  },
  runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    record("runTransaction", "");
    return fn({
      get: async (ref: Ref) => { record("tx.get", ref.path); return snapshotOf(ref.id, ref.path); },
      set: (ref: Ref, ...args: unknown[]) => { record("tx.set", ref.path, args); },
      update: (ref: Ref, ...args: unknown[]) => { record("tx.update", ref.path, args); },
    });
  },
});

beforeEach(() => {
  calls.length = 0;
  stored.clear();
  updateFailure = null;
  mock.restoreAll();
  mock.method(Date, "now", () => NOW);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc = {}) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid: UID, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

/** A tier fresh in the cache, so no Clerk lookup happens. */
const setTier = (tier: "free" | "pro") =>
  stored.set(`users/${UID}`, { tier, subscribedPlanKey: tier === "free" ? "free_user" : tier, tierSource: "clerk", tierUpdatedAt: NOW });

const NOTIFY: Call = {
  op: "add",
  path: "check_edits",
  args: [{ settingsUserId: UID, timestamp: NOW, expiresAt: new Date(NOW + 60 * 60 * 1000) }],
};
const GET: Call = { op: "get", path: SETTINGS_PATH, args: [] };
const TIER_GET: Call = { op: "get", path: `users/${UID}`, args: [] };
const update = (...args: unknown[]): Call => ({ op: "update", path: SETTINGS_PATH, args });
const set = (...args: unknown[]): Call => ({ op: "set", path: SETTINGS_PATH, args });

const DEFAULT_EVENTS = ["website_down", "website_up", "website_error"];
const rejectsWith = (code: string, message: string) => (error: unknown) =>
  error instanceof HttpsError && error.code === code && error.message === message;

// ── saveEmailSettings ───────────────────────────────────────────────────────

test("saveEmailSettings, reminder only: refused without a document, after one read and no write", async () => {
  await assert.rejects(
    call(email.saveEmailSettings, { downReminderIntervalMinutes: 30 }),
    rejectsWith("failed-precondition", "Add an email address before turning on reminders"),
  );
  assert.deepEqual(calls, [GET]);
});

test("saveEmailSettings, reminder only: one read, then update() of the two fields", async () => {
  stored.set(SETTINGS_PATH, { userId: UID, recipients: ["a@example.com"] });
  assert.deepEqual(await call(email.saveEmailSettings, { downReminderIntervalMinutes: 30 }), { success: true });
  assert.deepEqual(calls, [GET, update({ downReminderIntervalMinutes: 30, updatedAt: NOW }), NOTIFY]);
});

test("saveEmailSettings, reminder only: a document with no fields still counts as there", async () => {
  stored.set(SETTINGS_PATH, {});
  await call(email.saveEmailSettings, { downReminderIntervalMinutes: null });
  assert.deepEqual(calls, [GET, update({ downReminderIntervalMinutes: 0, updatedAt: NOW }), NOTIFY]);
});

test("saveEmailSettings: first save is set() with merge and carries createdAt", async () => {
  const result = await call(email.saveEmailSettings, {
    recipients: [" a@example.com ", "b@example.com"],
    enabled: true,
    events: ["website_down", "website_up"],
    checkFilter: { mode: "all" },
    emailFormat: "text",
    downReminderIntervalMinutes: 60,
  });
  assert.deepEqual(result, { success: true });
  assert.deepEqual(calls, [
    GET,
    set({
      userId: UID,
      recipients: ["a@example.com", "b@example.com"],
      enabled: true,
      events: ["website_down", "website_up"],
      updatedAt: NOW,
      checkFilter: { mode: "all" },
      emailFormat: "text",
      downReminderIntervalMinutes: 60,
      createdAt: NOW,
    }, { merge: true }),
    NOTIFY,
  ]);
});

test("saveEmailSettings: a later save has no createdAt, keeps a stored odd address and clears the filter on null", async () => {
  stored.set(SETTINGS_PATH, { userId: UID, recipients: ["Odd, Name <odd@example.com>"], createdAt: 5 });
  await call(email.saveEmailSettings, {
    recipients: ["Odd, Name <odd@example.com>", "new@example.com"],
    enabled: 0,
    events: ["website_down"],
    checkFilter: null,
  });
  assert.deepEqual(calls, [
    GET,
    set({
      userId: UID,
      recipients: ["Odd, Name <odd@example.com>", "new@example.com"],
      enabled: false,
      events: ["website_down"],
      updatedAt: NOW,
      checkFilter: FieldValue.delete(),
    }, { merge: true }),
    NOTIFY,
  ]);
});

test("saveEmailSettings: the old single recipient field counts as the stored list", async () => {
  stored.set(SETTINGS_PATH, { recipient: "Odd, Name <odd@example.com>" });
  await call(email.saveEmailSettings, { recipient: "Odd, Name <odd@example.com>", enabled: true, events: ["website_down"] });
  assert.deepEqual(calls[1], set({
    userId: UID,
    recipients: ["Odd, Name <odd@example.com>"],
    enabled: true,
    events: ["website_down"],
    updatedAt: NOW,
  }, { merge: true }));
});

test("saveEmailSettings: a document with no fields gets no createdAt", async () => {
  stored.set(SETTINGS_PATH, {});
  await call(email.saveEmailSettings, { recipients: ["a@example.com"], enabled: true, events: ["website_down"] });
  assert.deepEqual(calls[1], set({
    userId: UID, recipients: ["a@example.com"], enabled: true, events: ["website_down"], updatedAt: NOW,
  }, { merge: true }));
});

test("saveEmailSettings: a new odd address is refused after the read, with no write", async () => {
  await assert.rejects(
    call(email.saveEmailSettings, { recipients: ["Odd, Name <odd@example.com>"], enabled: true, events: ["website_down"] }),
    (error: unknown) => error instanceof HttpsError && error.code === "invalid-argument",
  );
  assert.deepEqual(calls, [GET]);
});

// ── enableEmailAlertsForAllChecks ───────────────────────────────────────────

test("enableEmailAlertsForAllChecks: reads and writes inside one transaction, first time with createdAt", async () => {
  await call(email.enableEmailAlertsForAllChecks, { recipients: ["a@example.com"], events: ["website_down"] });
  assert.deepEqual(calls, [
    { op: "runTransaction", path: "", args: [] },
    { op: "tx.get", path: SETTINGS_PATH, args: [] },
    { op: "tx.set", path: SETTINGS_PATH, args: [{
      userId: UID,
      enabled: true,
      recipients: ["a@example.com"],
      events: ["website_down"],
      checkFilter: { mode: "all", defaultEvents: ["website_down"] },
      updatedAt: NOW,
      createdAt: NOW,
    }, { merge: true }] },
    NOTIFY,
  ]);
});

test("enableEmailAlertsForAllChecks: joins what is stored with what comes in, no createdAt", async () => {
  stored.set(SETTINGS_PATH, { recipients: ["Old@example.com"], events: ["website_up"], enabled: false });
  await call(email.enableEmailAlertsForAllChecks, { recipients: ["old@example.com", "new@example.com"], events: ["website_down"] });
  assert.deepEqual(calls[2], { op: "tx.set", path: SETTINGS_PATH, args: [{
    userId: UID,
    enabled: true,
    recipients: ["Old@example.com", "new@example.com"],
    events: ["website_up", "website_down"],
    checkFilter: { mode: "all", defaultEvents: ["website_up", "website_down"] },
    updatedAt: NOW,
  }, { merge: true }] });
  assert.equal(calls.length, 4);
});

// ── updateEmailPerCheck ─────────────────────────────────────────────────────

test("updateEmailPerCheck: without recipients there is no read, only update() with dotted paths", async () => {
  stored.set(SETTINGS_PATH, { userId: UID });
  assert.deepEqual(await call(email.updateEmailPerCheck, { checkId: "c1", enabled: true, events: ["website_down"] }), { success: true });
  assert.deepEqual(calls, [
    update({ updatedAt: NOW, "perCheck.c1.enabled": true, "perCheck.c1.events": ["website_down"] }),
    NOTIFY,
  ]);
});

test("updateEmailPerCheck: recipients cost one settings read and one tier read before the update", async () => {
  setTier("pro");
  stored.set(SETTINGS_PATH, { perCheck: { c1: { recipients: ["Odd, Name <odd@example.com>"] } } });
  await call(email.updateEmailPerCheck, { checkId: "c1", recipients: ["Odd, Name <odd@example.com>", " b@example.com "], enabled: null });
  assert.deepEqual(calls, [
    GET,
    TIER_GET,
    update({
      updatedAt: NOW,
      "perCheck.c1.enabled": FieldValue.delete(),
      "perCheck.c1.recipients": ["Odd, Name <odd@example.com>", "b@example.com"],
    }),
    NOTIFY,
  ]);
});

test("updateEmailPerCheck: a missing document reads as no stored recipients, and Free may not add any", async () => {
  setTier("free");
  await assert.rejects(
    call(email.updateEmailPerCheck, { checkId: "c1", recipients: ["a@example.com"] }),
    rejectsWith("permission-denied", "Extra recipients is a Pro feature. Upgrade to add per-check recipients."),
  );
  assert.deepEqual(calls, [GET, TIER_GET]);
});

test("updateEmailPerCheck: clearing an override is one update() that deletes the entry", async () => {
  stored.set(SETTINGS_PATH, { userId: UID });
  await call(email.updateEmailPerCheck, { checkId: "c1", enabled: null, events: null, recipients: null });
  assert.deepEqual(calls, [update({ updatedAt: NOW, "perCheck.c1": FieldValue.delete() }), NOTIFY]);
});

test("updateEmailPerCheck: no document, so the failed update is followed by set() without merge", async () => {
  setTier("pro");
  await call(email.updateEmailPerCheck, { checkId: "c1", enabled: 1, events: ["website_down"], recipients: ["a@example.com"] });
  assert.deepEqual(calls, [
    GET,
    TIER_GET,
    update({
      updatedAt: NOW,
      "perCheck.c1.enabled": true,
      "perCheck.c1.events": ["website_down"],
      "perCheck.c1.recipients": ["a@example.com"],
    }),
    set({
      userId: UID,
      recipient: "",
      enabled: false,
      events: DEFAULT_EVENTS,
      perCheck: { c1: { enabled: true, events: ["website_down"], recipients: ["a@example.com"] } },
      createdAt: NOW,
      updatedAt: NOW,
    }),
    NOTIFY,
  ]);
});

test("updateEmailPerCheck: no document and nothing to store means no set() and no notice", async () => {
  assert.deepEqual(await call(email.updateEmailPerCheck, { checkId: "c1", enabled: null }), { success: true });
  assert.deepEqual(calls, [update({ updatedAt: NOW, "perCheck.c1.enabled": FieldValue.delete() })]);
});

test("updateEmailPerCheck: not-found is also known by its message alone", async () => {
  updateFailure = new Error("No document to update");
  await call(email.updateEmailPerCheck, { checkId: "c1", enabled: false });
  assert.deepEqual(calls, [
    update({ updatedAt: NOW, "perCheck.c1.enabled": false }),
    set({
      userId: UID, recipient: "", enabled: false, events: DEFAULT_EVENTS,
      perCheck: { c1: { enabled: false } }, createdAt: NOW, updatedAt: NOW,
    }),
    NOTIFY,
  ]);
});

test("updateEmailPerCheck: any other update error is passed on as it is, with no set()", async () => {
  const failure = Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
  updateFailure = failure;
  await assert.rejects(call(email.updateEmailPerCheck, { checkId: "c1", enabled: true }), (error: unknown) => error === failure);
  assert.deepEqual(calls, [update({ updatedAt: NOW, "perCheck.c1.enabled": true })]);
});

// ── bulkUpdateEmailPerCheck ─────────────────────────────────────────────────

test("bulkUpdateEmailPerCheck: without recipients there is no read, one update() for every check", async () => {
  stored.set(SETTINGS_PATH, { userId: UID });
  const result = await call(email.bulkUpdateEmailPerCheck, { updates: [
    { checkId: "c1", enabled: true },
    { checkId: "c2", enabled: null, events: null, recipients: null },
    { checkId: "c3", events: ["website_up"] },
  ] });
  assert.deepEqual(result, { success: true, updatedCount: 3 });
  assert.deepEqual(calls, [
    update({
      updatedAt: NOW,
      "perCheck.c1.enabled": true,
      "perCheck.c2": FieldValue.delete(),
      "perCheck.c3.events": ["website_up"],
    }),
    NOTIFY,
  ]);
});

test("bulkUpdateEmailPerCheck: recipients cost one settings read, and stored entries pass as they are", async () => {
  setTier("pro");
  stored.set(SETTINGS_PATH, { perCheck: { c1: { recipients: ["Odd, Name <odd@example.com>"] } } });
  await call(email.bulkUpdateEmailPerCheck, { updates: [
    { checkId: "c1", recipients: ["Odd, Name <odd@example.com>", "b@example.com"] },
    { checkId: "c2", recipients: null },
  ] });
  assert.deepEqual(calls, [
    GET,
    TIER_GET,
    update({
      updatedAt: NOW,
      "perCheck.c1.recipients": ["Odd, Name <odd@example.com>", "b@example.com"],
      "perCheck.c2.recipients": FieldValue.delete(),
    }),
    NOTIFY,
  ]);
});

test("bulkUpdateEmailPerCheck: Free may keep a stored list but not grow it", async () => {
  setTier("free");
  stored.set(SETTINGS_PATH, { perCheck: { c1: { recipients: ["a@example.com"] } } });
  await assert.rejects(
    call(email.bulkUpdateEmailPerCheck, { updates: [{ checkId: "c1", recipients: ["a@example.com", "b@example.com"] }] }),
    rejectsWith("permission-denied", "Extra recipients is a Pro feature. Upgrade to add per-check recipients."),
  );
  assert.deepEqual(calls, [GET, TIER_GET]);
});

test("bulkUpdateEmailPerCheck: no document, so the failed update is followed by set() without merge", async () => {
  setTier("pro");
  await call(email.bulkUpdateEmailPerCheck, { updates: [
    { checkId: "c1", enabled: true, recipients: ["a@example.com"] },
    { checkId: "c2", enabled: null, events: null, recipients: null },
    { checkId: "c3", enabled: null },
  ] });
  assert.deepEqual(calls, [
    GET,
    TIER_GET,
    update({
      updatedAt: NOW,
      "perCheck.c1.enabled": true,
      "perCheck.c1.recipients": ["a@example.com"],
      "perCheck.c2": FieldValue.delete(),
      "perCheck.c3.enabled": FieldValue.delete(),
    }),
    set({
      userId: UID,
      recipient: "",
      enabled: false,
      events: DEFAULT_EVENTS,
      perCheck: { c1: { enabled: true, recipients: ["a@example.com"] } },
      createdAt: NOW,
      updatedAt: NOW,
    }),
    NOTIFY,
  ]);
});

test("bulkUpdateEmailPerCheck: any other update error is passed on as it is, with no set()", async () => {
  const failure = Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
  updateFailure = failure;
  await assert.rejects(
    call(email.bulkUpdateEmailPerCheck, { updates: [{ checkId: "c1", enabled: true }] }),
    (error: unknown) => error === failure,
  );
  assert.deepEqual(calls, [update({ updatedAt: NOW, "perCheck.c1.enabled": true })]);
});

// ── updateEmailPerFolder ────────────────────────────────────────────────────

// A folder name with a dot and a slash: a dotted string path would split it or be refused.
const FOLDER = "clients/acme.com";
const folderPath = (...more: string[]) => new FieldPath("perFolder", FOLDER, ...more);

test("updateEmailPerFolder: update() gets FieldPath and value in turn, the folder name as one segment", async () => {
  setTier("pro");
  stored.set(SETTINGS_PATH, { perFolder: { [FOLDER]: { recipients: ["Odd, Name <odd@example.com>"] } } });
  const result = await call(email.updateEmailPerFolder, {
    folderPath: `\\clients//acme.com/ `,
    enabled: true,
    events: ["website_down"],
    recipients: ["Odd, Name <odd@example.com>", " b@example.com "],
  });
  assert.deepEqual(result, { success: true });
  assert.deepEqual(calls, [
    GET,
    TIER_GET,
    update(
      new FieldPath("updatedAt"), NOW,
      folderPath("enabled"), true,
      folderPath("events"), ["website_down"],
      folderPath("recipients"), ["Odd, Name <odd@example.com>", "b@example.com"],
    ),
    NOTIFY,
  ]);
  const sent = calls[2].args;
  assert.equal(sent.length, 8);
  for (const index of [0, 2, 4, 6]) assert.ok(sent[index] instanceof FieldPath);
  assert.ok((sent[2] as FieldPath).isEqual(new FieldPath("perFolder", "clients/acme.com", "enabled")));
});

test("updateEmailPerFolder: without recipients there is no read; null fields are deleted", async () => {
  stored.set(SETTINGS_PATH, { userId: UID });
  await call(email.updateEmailPerFolder, { folderPath: FOLDER, enabled: null, events: ["website_up"] });
  assert.deepEqual(calls, [
    update(
      new FieldPath("updatedAt"), NOW,
      folderPath("enabled"), FieldValue.delete(),
      folderPath("events"), ["website_up"],
    ),
    NOTIFY,
  ]);
});

test("updateEmailPerFolder: clearing an override deletes the folder entry", async () => {
  stored.set(SETTINGS_PATH, { userId: UID });
  await call(email.updateEmailPerFolder, { folderPath: FOLDER, enabled: null, events: null, recipients: null });
  assert.deepEqual(calls, [update(new FieldPath("updatedAt"), NOW, folderPath(), FieldValue.delete()), NOTIFY]);
});

test("updateEmailPerFolder: only updatedAt when nothing else is named", async () => {
  stored.set(SETTINGS_PATH, { userId: UID });
  await call(email.updateEmailPerFolder, { folderPath: FOLDER });
  assert.deepEqual(calls, [update(new FieldPath("updatedAt"), NOW), NOTIFY]);
});

test("updateEmailPerFolder: no document, so the failed update is followed by set() without merge, the folder as a plain key", async () => {
  setTier("pro");
  await call(email.updateEmailPerFolder, { folderPath: FOLDER, enabled: 1, events: ["website_down"], recipients: ["a@example.com"] });
  assert.deepEqual(calls, [
    GET,
    TIER_GET,
    update(
      new FieldPath("updatedAt"), NOW,
      folderPath("enabled"), true,
      folderPath("events"), ["website_down"],
      folderPath("recipients"), ["a@example.com"],
    ),
    set({
      userId: UID,
      recipient: "",
      enabled: false,
      events: DEFAULT_EVENTS,
      perFolder: { [FOLDER]: { enabled: true, events: ["website_down"], recipients: ["a@example.com"] } },
      createdAt: NOW,
      updatedAt: NOW,
    }),
    NOTIFY,
  ]);
});

test("updateEmailPerFolder: no document and nothing to store means no set() and no notice", async () => {
  assert.deepEqual(await call(email.updateEmailPerFolder, { folderPath: FOLDER, events: null }), { success: true });
  assert.deepEqual(calls, [update(new FieldPath("updatedAt"), NOW, folderPath("events"), FieldValue.delete())]);
});

test("updateEmailPerFolder: any other update error becomes 'internal', with no set()", async () => {
  updateFailure = Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
  await assert.rejects(
    call(email.updateEmailPerFolder, { folderPath: FOLDER, enabled: true }),
    rejectsWith("internal", "Failed to update folder settings"),
  );
  assert.deepEqual(calls, [update(new FieldPath("updatedAt"), NOW, folderPath("enabled"), true)]);
});

test("updateEmailPerFolder: Free may not add folder recipients", async () => {
  setTier("free");
  await assert.rejects(
    call(email.updateEmailPerFolder, { folderPath: FOLDER, recipients: ["a@example.com"] }),
    rejectsWith("permission-denied", "Extra recipients is a Pro feature. Upgrade to add per-folder recipients."),
  );
  assert.deepEqual(calls, [GET, TIER_GET]);
});

// ── Reads ───────────────────────────────────────────────────────────────────

test("getEmailSettings: null without a document, the stored fields with one, one read each", async () => {
  assert.deepEqual(await call(email.getEmailSettings), { success: true, data: null });
  assert.deepEqual(calls, [GET]);

  calls.length = 0;
  const settings = { userId: UID, recipients: ["a@example.com"], perFolder: { [FOLDER]: { enabled: true } } };
  stored.set(SETTINGS_PATH, settings);
  assert.deepEqual(await call(email.getEmailSettings), { success: true, data: settings });
  assert.deepEqual(calls, [GET]);

  stored.set(SETTINGS_PATH, {});
  assert.deepEqual(await call(email.getEmailSettings), { success: true, data: {} });
});

test("getEmailSuppressions: an empty list without a document, after one read", async () => {
  assert.deepEqual(await call(email.getEmailSuppressions), { success: true, data: [] });
  assert.deepEqual(calls, [GET]);
});

test("getEmailSuppressions: looks up every configured address, global, per check and per folder", async () => {
  stored.set(SETTINGS_PATH, {
    recipients: ["A@example.com"],
    perCheck: { c1: { recipients: ["b@example.com"] } },
    perFolder: { [FOLDER]: { recipients: ["c@example.com"] } },
  });
  assert.deepEqual(await call(email.getEmailSuppressions), { success: true, data: [] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], GET);
  assert.equal(calls[1].op, "getAll");
  assert.equal(calls[1].path.split(",").length, 3);
});

test("resumeSuppressedEmail: refused without a document or when the address is not in the settings", async () => {
  const refused = rejectsWith("permission-denied", "Address is not in your email settings");
  await assert.rejects(call(email.resumeSuppressedEmail, { email: "a@example.com" }), refused);
  assert.deepEqual(calls, [GET]);

  calls.length = 0;
  stored.set(SETTINGS_PATH, { recipients: ["b@example.com"] });
  await assert.rejects(call(email.resumeSuppressedEmail, { email: "a@example.com" }), refused);
  assert.deepEqual(calls, [GET]);
});

test("resumeSuppressedEmail: an address in the settings goes on to the suppression record", async () => {
  stored.set(SETTINGS_PATH, { perCheck: { c1: { recipients: [" A@Example.com "] } } });
  assert.deepEqual(await call(email.resumeSuppressedEmail, { email: "a@example.com" }), { success: true });
  assert.deepEqual(calls[0], GET);
  assert.deepEqual(calls.slice(1).map((c) => c.op), ["runTransaction", "tx.get"]);
});

test("sendTestEmail: refused without a document or without recipients, after one read", async () => {
  await assert.rejects(call(email.sendTestEmail), rejectsWith("failed-precondition", "Email settings not found"));
  assert.deepEqual(calls, [GET]);

  calls.length = 0;
  stored.set(SETTINGS_PATH, { enabled: true });
  await assert.rejects(call(email.sendTestEmail), rejectsWith("failed-precondition", "No recipient emails configured"));
  assert.deepEqual(calls, [GET]);
});
