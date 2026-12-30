// The SMS settings callables against an in-memory Firestore that records every
// read and write, a stubbed Clerk and a stubbed Twilio. These callables store
// who gets alert texts, so every write payload is checked in full.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { FakeFirestore } from "./fake-firestore";
import { clerk, installFakeClerk, resetClerk } from "./fake-clerk";

installFakeClerk();
process.env.TWILIO_ACCOUNT_SID = "AC_test";
process.env.TWILIO_AUTH_TOKEN = "token_test";
process.env.TWILIO_FROM_NUMBER = "+15550000000";
process.env.TWILIO_MESSAGING_SERVICE_SID = "";
process.env.WHATSAPP_ACCESS_TOKEN = "";
process.env.WHATSAPP_PHONE_NUMBER_ID = "";

// Twilio never leaves the process: its calls are kept here, everything else
// goes on to the fake Clerk (which refuses any other host).
const clerkFetch = globalThis.fetch;
const twilio: Array<{ url: string; to: string | null; body: string | null; from: string | null }> = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (new URL(url).hostname !== "api.twilio.com") return clerkFetch(input, init);
  const params = new URLSearchParams(String(init?.body ?? ""));
  twilio.push({ url, to: params.get("To"), body: params.get("Body"), from: params.get("From") });
  return new Response(JSON.stringify({ sid: "SM_test" }), { status: 201, headers: { "content-type": "application/json" } });
}) as typeof fetch;

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const sms = require("../sms") as typeof import("../sms");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
interface Op { op: "get" | "set" | "update"; collection: string; id: string; payload?: Doc; options?: unknown }
interface FakeRef {
  id: string;
  get: () => Promise<unknown>;
  set: (doc: Doc, options?: unknown) => Promise<unknown>;
  update: (doc: Doc) => Promise<unknown>;
}
type FakeCollection = Record<string, unknown> & { doc: (id?: string) => FakeRef };

const db = new FakeFirestore();
db.install(firestore);

/** FieldValue.delete() as a word, so payloads compare with deepEqual. */
const plain = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === "object") {
    if (value.constructor.name === "DeleteTransform") return "<delete>";
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  }
  return value;
};

// Every document get, set and update, in order. Unlike the shared fake, an
// update of a missing smsSettings or users document fails the way Firestore does.
const ops: Op[] = [];
let updateError: Error | null = null;
const fakeCollection = firestore.collection as unknown as (name: string) => FakeCollection;
Object.assign(firestore, {
  collection: (name: string) => {
    const col = fakeCollection(name);
    return {
      ...col,
      doc: (id?: string) => {
        const ref = col.doc(id);
        return {
          ...ref,
          get: () => { ops.push({ op: "get", collection: name, id: ref.id }); return ref.get(); },
          set: (doc: Doc, options?: unknown) => {
            ops.push({ op: "set", collection: name, id: ref.id, payload: plain(doc) as Doc, options });
            return ref.set(doc, options);
          },
          update: async (doc: Doc) => {
            ops.push({ op: "update", collection: name, id: ref.id, payload: plain(doc) as Doc });
            if (updateError) throw updateError;
            if (!db.peek(name, ref.id)) {
              throw Object.assign(new Error(`5 NOT_FOUND: No document to update: ${name}/${ref.id}`), { code: 5 });
            }
            // Dotted keys are paths in update().
            const next = structuredClone(db.peek(name, ref.id)!);
            for (const [key, value] of Object.entries(doc)) {
              const path = key.split(".");
              let at = next;
              for (const part of path.slice(0, -1)) at = (at[part] ??= {}) as Doc;
              const last = path[path.length - 1];
              if (value && typeof value === "object" && value.constructor.name === "DeleteTransform") delete at[last];
              else at[last] = value;
            }
            db.put(name, ref.id, next);
          },
        };
      },
    };
  },
});

const USER = "user_sms";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = (fn: { run: (request: any) => unknown }, data: Doc = {}, uid: string = USER) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn.run({ data, auth: { uid, token: {} }, rawRequest: { headers: {} } }) as Promise<any>;

/** What the callable did to smsSettings, in order. */
const smsOps = () => ops.filter((o) => o.collection === "smsSettings");
const userOps = () => ops.filter((o) => o.collection === "users");
const stored = () => db.peek("smsSettings", USER);
const notified = () => db.ids("check_edits").map((id) => db.peek("check_edits", id)!.settingsUserId);
const stamp = (o: Op, field: string): number => {
  const value = o.payload?.[field];
  assert.equal(typeof value, "number", `${field} is a time`);
  return value as number;
};

beforeEach(() => {
  db.reset();
  resetClerk();
  ops.length = 0;
  twilio.length = 0;
  updateError = null;
  // A fresh admin flag on the user document: the gate passes on one read, without Clerk.
  db.put("users", USER, { admin: true, updatedAt: Date.now() });
});

// ── the admin gate (users document) ─────────────────────────────────────────

test("gate: a fresh cached admin flag is one users read, no write and no Clerk", async () => {
  await call(sms.getSmsSettings);
  assert.deepEqual(userOps(), [{ op: "get", collection: "users", id: USER }]);
  assert.equal(clerk.calls, 0);
});

test("gate: without a user document Clerk is asked and the answer is merged onto the user", async () => {
  db.reset();
  clerk.metadata = { admin: true };
  const before = Date.now();
  const result = await call(sms.getSmsSettings);
  assert.deepEqual(result, { success: true, data: null, whatsappAvailable: false });

  const [read, write, ...rest] = userOps();
  assert.deepEqual(read, { op: "get", collection: "users", id: USER });
  assert.equal(write.op, "set");
  assert.deepEqual(write.options, { merge: true });
  assert.deepEqual(Object.keys(write.payload!).sort(), ["admin", "updatedAt"]);
  assert.equal(write.payload!.admin, true);
  assert.ok(stamp(write, "updatedAt") >= before);
  assert.deepEqual(rest, [], "an admin needs no tier lookup");
});

test("gate: a stale cached flag is refreshed from Clerk and other user fields stay", async () => {
  db.put("users", USER, { admin: false, updatedAt: Date.now() - 2 * 60 * 60 * 1000, email: "a@example.com" });
  clerk.metadata = { admin: true };
  await call(sms.getSmsSettings);
  assert.deepEqual(userOps().map((o) => o.op), ["get", "set"]);
  assert.equal(db.peek("users", USER)!.admin, true);
  assert.equal(db.peek("users", USER)!.email, "a@example.com");
});

test("gate: when Clerk does not know the user a stale cached flag still counts", async () => {
  db.put("users", USER, { admin: true, updatedAt: 1 });
  clerk.users = "not_found";
  await call(sms.getSmsSettings);
  assert.deepEqual(userOps(), [{ op: "get", collection: "users", id: USER }]);
});

test("gate: a free account that is no admin is refused and nothing is written to smsSettings", async () => {
  db.reset();
  await assert.rejects(
    call(sms.saveSmsSettings, { recipients: ["+15551234567"], events: ["website_down"], enabled: true }),
    { code: "permission-denied", message: "SMS alerts require the Pro plan. Please upgrade to enable SMS notifications." },
  );
  assert.deepEqual(smsOps(), []);
  assert.equal(stored(), undefined);
  // The admin check wrote its answer first.
  const write = userOps().find((o) => o.op === "set")!;
  assert.equal(write.payload!.admin, false);
  assert.deepEqual(write.options, { merge: true });
});

test("gate: signed out is refused before any read", async () => {
  await assert.rejects(sms.saveSmsSettings.run({ data: {}, rawRequest: { headers: {} } } as never), { code: "unauthenticated" });
  assert.deepEqual(ops, []);
});

// ── saveSmsSettings ─────────────────────────────────────────────────────────

test("save: the first save is one read and one merge set, with createdAt", async () => {
  const before = Date.now();
  const result = await call(sms.saveSmsSettings, {
    recipients: ["+1 (555) 123-4567", "+15551234567", "+447700900123"],
    enabled: 1,
    events: ["website_down", "website_up"],
  });
  assert.deepEqual(result, { success: true });

  const [read, write, ...rest] = smsOps();
  assert.deepEqual(rest, []);
  assert.deepEqual(read, { op: "get", collection: "smsSettings", id: USER });
  assert.equal(write.op, "set");
  assert.equal(write.id, USER);
  assert.deepEqual(write.options, { merge: true });
  const now = stamp(write, "updatedAt");
  assert.ok(now >= before);
  assert.deepEqual(write.payload, {
    userId: USER,
    recipients: ["+15551234567", "+447700900123"],
    enabled: true,
    events: ["website_down", "website_up"],
    updatedAt: now,
    recipient: "<delete>",
    createdAt: now,
  });
  assert.deepEqual(notified(), [USER]);
});

test("save: a later save has no createdAt and keeps what it does not name", async () => {
  db.put("smsSettings", USER, {
    userId: USER, recipient: "+15550001111", recipients: ["+15550001111"], enabled: true,
    events: ["website_down"], createdAt: 111, updatedAt: 222, perCheck: { c1: { enabled: false } },
  });
  await call(sms.saveSmsSettings, { recipients: ["+15551234567"], enabled: false, events: ["website_down"] });

  const [read, write] = smsOps();
  assert.equal(read.op, "get");
  const now = stamp(write, "updatedAt");
  assert.deepEqual(write.payload, {
    userId: USER, recipients: ["+15551234567"], enabled: false, events: ["website_down"], updatedAt: now, recipient: "<delete>",
  });
  assert.deepEqual(write.options, { merge: true });
  assert.deepEqual(stored(), {
    userId: USER, recipients: ["+15551234567"], enabled: false, events: ["website_down"],
    createdAt: 111, updatedAt: now, perCheck: { c1: { enabled: false } },
  });
});

test("save: the old single recipient field is written as given and not deleted", async () => {
  await call(sms.saveSmsSettings, { recipient: "+15551234567", enabled: true, events: ["website_down"] });
  const write = smsOps()[1];
  const now = stamp(write, "updatedAt");
  assert.deepEqual(write.payload, {
    userId: USER, recipients: ["+15551234567"], enabled: true, events: ["website_down"], updatedAt: now, createdAt: now,
  });
});

test("save: the check filter is stored, and null deletes it", async () => {
  await call(sms.saveSmsSettings, {
    recipients: ["+15551234567"], enabled: true, events: ["website_down"], checkFilter: { mode: "include", checkIds: ["c1"] }, // unknown keys are dropped
  });
  assert.deepEqual(smsOps()[1].payload!.checkFilter, { mode: "include" });

  ops.length = 0;
  await call(sms.saveSmsSettings, { recipients: ["+15551234567"], enabled: true, events: ["website_down"], checkFilter: null });
  const write = smsOps()[1];
  assert.equal(write.payload!.checkFilter, "<delete>");
  assert.equal("createdAt" in write.payload!, false);
  assert.equal("checkFilter" in stored()!, false);
});

test("save: WhatsApp numbers keep the first consent time, and an empty list deletes it", async () => {
  process.env.WHATSAPP_ACCESS_TOKEN = "wa_token";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "wa_id";
  try {
    await call(sms.saveSmsSettings, {
      recipients: [], whatsappRecipients: ["+27821234567"], whatsappOptIn: true, enabled: true, events: ["website_down"],
    });
    const first = smsOps()[1];
    const now = stamp(first, "updatedAt");
    assert.deepEqual(first.payload, {
      userId: USER, recipients: [], enabled: true, events: ["website_down"], updatedAt: now, recipient: "<delete>",
      whatsappRecipients: ["+27821234567"], whatsappOptInAt: now, createdAt: now,
    });

    db.put("smsSettings", USER, { ...stored()!, whatsappOptInAt: 12345 });
    ops.length = 0;
    await call(sms.saveSmsSettings, {
      recipients: [], whatsappRecipients: ["+27821234567", "+27821234568"], whatsappOptIn: true, enabled: true, events: ["website_down"],
    });
    assert.equal(smsOps()[1].payload!.whatsappOptInAt, 12345);
    assert.deepEqual(smsOps()[1].payload!.whatsappRecipients, ["+27821234567", "+27821234568"]);

    ops.length = 0;
    await call(sms.saveSmsSettings, { recipients: [], whatsappRecipients: [], enabled: true, events: ["website_down"] });
    const cleared = smsOps()[1];
    assert.deepEqual(cleared.payload!.whatsappRecipients, []);
    assert.equal(cleared.payload!.whatsappOptInAt, "<delete>");
    assert.equal("whatsappOptInAt" in stored()!, false);
  } finally {
    process.env.WHATSAPP_ACCESS_TOKEN = "";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "";
  }
});

test("save: the number cap counts what is stored, and a refused save writes nothing", async () => {
  const six = ["+15551230001", "+15551230002", "+15551230003", "+15551230004", "+15551230005", "+15551230006"];
  await assert.rejects(
    call(sms.saveSmsSettings, { recipients: six, enabled: true, events: ["website_down"] }),
    { code: "invalid-argument" },
  );
  assert.deepEqual(smsOps().map((o) => o.op), ["get"]);

  // An account that already holds six keeps them.
  db.put("smsSettings", USER, { userId: USER, recipients: six, enabled: true, events: ["website_down"], createdAt: 1, updatedAt: 1 });
  ops.length = 0;
  await call(sms.saveSmsSettings, { recipients: six, enabled: true, events: ["website_down"] });
  assert.deepEqual(smsOps().map((o) => o.op), ["get", "set"]);
  assert.deepEqual(smsOps()[1].payload!.recipients, six);
});

test("save: bad input is refused before smsSettings is read", async () => {
  await assert.rejects(call(sms.saveSmsSettings, { enabled: true, events: ["website_down"] }),
    { code: "invalid-argument", message: "At least one recipient phone number is required" });
  await assert.rejects(call(sms.saveSmsSettings, { recipients: ["+15551234567"], enabled: true, events: [] }),
    { code: "invalid-argument", message: "At least one event is required" });
  await assert.rejects(call(sms.saveSmsSettings, { recipients: ["12345"], enabled: true, events: ["website_down"] }),
    { code: "invalid-argument" });
  assert.deepEqual(smsOps(), []);
});

// ── updateSmsPerCheck ───────────────────────────────────────────────────────

test("per check: with a document it is one update with dotted paths, and no read", async () => {
  db.put("smsSettings", USER, {
    userId: USER, recipients: ["+15551234567"], enabled: true, events: ["website_down"], createdAt: 1, updatedAt: 1,
    perCheck: { c1: { enabled: true, events: ["website_up"] }, c2: { enabled: false } },
  });
  const result = await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: false, events: ["website_down"] });
  assert.deepEqual(result, { success: true });

  const [update, ...rest] = smsOps();
  assert.deepEqual(rest, []);
  const now = stamp(update, "updatedAt");
  assert.deepEqual(update, {
    op: "update", collection: "smsSettings", id: USER,
    payload: { updatedAt: now, "perCheck.c1.enabled": false, "perCheck.c1.events": ["website_down"] },
  });
  assert.deepEqual(stored()!.perCheck, { c1: { enabled: false, events: ["website_down"] }, c2: { enabled: false } });
  assert.deepEqual(stored()!.recipients, ["+15551234567"]);
  assert.deepEqual(notified(), [USER]);
});

test("per check: null fields delete, and both null delete the whole override", async () => {
  db.put("smsSettings", USER, { userId: USER, perCheck: { c1: { enabled: true, events: ["website_up"] } } });
  await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: null });
  assert.deepEqual(smsOps()[0].payload, { updatedAt: stamp(smsOps()[0], "updatedAt"), "perCheck.c1.enabled": "<delete>" });

  ops.length = 0;
  await call(sms.updateSmsPerCheck, { checkId: "c1", events: null });
  assert.deepEqual(smsOps()[0].payload, { updatedAt: stamp(smsOps()[0], "updatedAt"), "perCheck.c1.events": "<delete>" });

  ops.length = 0;
  await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: null, events: null });
  assert.deepEqual(smsOps()[0].payload, { updatedAt: stamp(smsOps()[0], "updatedAt"), "perCheck.c1": "<delete>" });
  assert.deepEqual(stored()!.perCheck, {});
});

test("per check: without a document the update fails and the whole document is created without merge", async () => {
  const result = await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: true, events: ["website_down", "website_up"] });
  assert.deepEqual(result, { success: true });

  const [update, create, ...rest] = smsOps();
  assert.deepEqual(rest, []);
  assert.equal(update.op, "update");
  assert.deepEqual(update.payload, {
    updatedAt: stamp(update, "updatedAt"), "perCheck.c1.enabled": true, "perCheck.c1.events": ["website_down", "website_up"],
  });
  const now = stamp(create, "updatedAt");
  assert.equal(now, stamp(update, "updatedAt"));
  assert.deepEqual(create, {
    op: "set", collection: "smsSettings", id: USER, options: undefined,
    payload: {
      userId: USER, recipient: "", enabled: false, events: ["website_down", "website_error"],
      perCheck: { c1: { enabled: true, events: ["website_down", "website_up"] } },
      createdAt: now, updatedAt: now,
    },
  });
  assert.deepEqual(stored(), create.payload);
  assert.deepEqual(notified(), [USER]);
});

test("per check: without a document, only one field given creates only that field", async () => {
  await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: 0 });
  assert.deepEqual(smsOps()[1].payload!.perCheck, { c1: { enabled: false } });
});

test("per check: without a document a clear creates nothing and sends no notice", async () => {
  const result = await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: null, events: null });
  assert.deepEqual(result, { success: true });
  assert.deepEqual(smsOps().map((o) => o.op), ["update"]);
  assert.equal(stored(), undefined);
  assert.deepEqual(notified(), []);
});

test("per check: not found is also told by the message alone, any other failure is passed on", async () => {
  updateError = new Error("No document to update: smsSettings/user_sms");
  await call(sms.updateSmsPerCheck, { checkId: "c1", enabled: true });
  assert.deepEqual(smsOps().map((o) => o.op), ["update", "set"]);

  ops.length = 0;
  updateError = Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
  await assert.rejects(call(sms.updateSmsPerCheck, { checkId: "c1", enabled: true }), (e) => e === updateError);
  assert.deepEqual(smsOps().map((o) => o.op), ["update"]);
});

test("per check: bad input is refused before any smsSettings call", async () => {
  await assert.rejects(call(sms.updateSmsPerCheck, { enabled: true }), { code: "invalid-argument", message: "checkId is required" });
  await assert.rejects(call(sms.updateSmsPerCheck, { checkId: "c1", events: "x" }),
    { code: "invalid-argument", message: "events must be an array when provided" });
  assert.deepEqual(smsOps(), []);
});

// ── bulkUpdateSmsPerCheck ───────────────────────────────────────────────────

const BULK = [
  { checkId: "c1", enabled: true, events: ["website_down"] },
  { checkId: "c2", enabled: null, events: null },
  { checkId: "c3", enabled: false },
  { checkId: "c4", events: null },
  { enabled: true },
  null,
];

test("bulk: with a document it is one update for all checks", async () => {
  db.put("smsSettings", USER, { userId: USER, recipients: ["+15551234567"], perCheck: { c2: { enabled: true }, c4: { events: ["website_up"] } } });
  const result = await call(sms.bulkUpdateSmsPerCheck, { updates: BULK });
  assert.deepEqual(result, { success: true, updatedCount: 5 });

  const [update, ...rest] = smsOps();
  assert.deepEqual(rest, []);
  assert.deepEqual(update, {
    op: "update", collection: "smsSettings", id: USER,
    payload: {
      updatedAt: stamp(update, "updatedAt"),
      "perCheck.c1.enabled": true, "perCheck.c1.events": ["website_down"],
      "perCheck.c2": "<delete>",
      "perCheck.c3.enabled": false,
      "perCheck.c4.events": "<delete>",
    },
  });
  assert.deepEqual(stored()!.perCheck, { c1: { enabled: true, events: ["website_down"] }, c3: { enabled: false }, c4: {} });
  assert.deepEqual(notified(), [USER]);
});

test("bulk: without a document the update fails and the whole document is created without merge", async () => {
  const result = await call(sms.bulkUpdateSmsPerCheck, { updates: BULK });
  assert.deepEqual(result, { success: true, updatedCount: 5 });

  const [update, create, ...rest] = smsOps();
  assert.deepEqual(rest, []);
  assert.equal(update.op, "update");
  const now = stamp(create, "updatedAt");
  assert.equal(now, stamp(update, "updatedAt"));
  assert.deepEqual(create, {
    op: "set", collection: "smsSettings", id: USER, options: undefined,
    payload: {
      userId: USER, recipient: "", enabled: false, events: ["website_down", "website_error"],
      perCheck: { c1: { enabled: true, events: ["website_down"] }, c3: { enabled: false } },
      createdAt: now, updatedAt: now,
    },
  });
  assert.deepEqual(stored(), create.payload);
  assert.deepEqual(notified(), [USER]);
});

test("bulk: without a document, clears alone still create the document with an empty perCheck", async () => {
  await call(sms.bulkUpdateSmsPerCheck, { updates: [{ checkId: "c1", enabled: null, events: null }] });
  assert.deepEqual(smsOps().map((o) => o.op), ["update", "set"]);
  assert.deepEqual(smsOps()[1].payload!.perCheck, {});
});

test("bulk: another failure is passed on and nothing is created; an empty list is refused", async () => {
  updateError = Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
  await assert.rejects(call(sms.bulkUpdateSmsPerCheck, { updates: BULK }), (e) => e === updateError);
  assert.deepEqual(smsOps().map((o) => o.op), ["update"]);
  assert.deepEqual(notified(), []);

  ops.length = 0;
  updateError = null;
  await assert.rejects(call(sms.bulkUpdateSmsPerCheck, { updates: [] }), { code: "invalid-argument", message: "updates array is required" });
  assert.deepEqual(smsOps(), []);
});

test("bulk: at most 50 updates are taken", async () => {
  db.put("smsSettings", USER, { userId: USER });
  const updates = Array.from({ length: 60 }, (_, i) => ({ checkId: `c${i}`, enabled: true }));
  const result = await call(sms.bulkUpdateSmsPerCheck, { updates });
  assert.equal(result.updatedCount, 50);
  assert.equal(Object.keys(smsOps()[0].payload!).length, 51);
});

// ── getSmsSettings (the callable) ───────────────────────────────────────────

test("get: one read; a missing document is null, a stored one comes back as stored", async () => {
  assert.deepEqual(await call(sms.getSmsSettings), { success: true, data: null, whatsappAvailable: false });
  assert.deepEqual(smsOps(), [{ op: "get", collection: "smsSettings", id: USER }]);

  const doc = { userId: USER, recipients: ["+15551234567"], enabled: true, events: ["website_down"], createdAt: 1, updatedAt: 2 };
  db.put("smsSettings", USER, doc);
  ops.length = 0;
  assert.deepEqual(await call(sms.getSmsSettings), { success: true, data: doc, whatsappAvailable: false });
  assert.deepEqual(smsOps(), [{ op: "get", collection: "smsSettings", id: USER }]);
});

test("get: a document without fields is an empty object, not null", async () => {
  db.put("smsSettings", USER, {});
  assert.deepEqual(await call(sms.getSmsSettings), { success: true, data: {}, whatsappAvailable: false });
});

// ── sendTestSms ─────────────────────────────────────────────────────────────

test("test text: without settings it is refused after one read, with no rate limit spent and no text", async () => {
  await assert.rejects(call(sms.sendTestSms), { code: "failed-precondition", message: "SMS settings not found" });
  assert.deepEqual(smsOps(), [{ op: "get", collection: "smsSettings", id: USER }]);
  assert.deepEqual(db.ids("callable_rate_limits"), []);
  assert.deepEqual(twilio, []);
});

test("test text: goes to the stored numbers we can text, through the stubbed Twilio only", async () => {
  db.put("smsSettings", USER, { userId: USER, recipients: ["+15551234567", "+819012345678", "+447700900123"], enabled: true, events: ["website_down"] });
  assert.deepEqual(await call(sms.sendTestSms), { success: true });
  assert.deepEqual(smsOps(), [{ op: "get", collection: "smsSettings", id: USER }]);
  assert.deepEqual(twilio.map((t) => t.to), ["+15551234567", "+447700900123"]);
  assert.equal(twilio[0].body, "Exit1 SMS test: your alerts are ready.\nReply STOP to opt out.");
  assert.equal(twilio[0].from, "+15550000000");
  assert.deepEqual(db.ids("callable_rate_limits").sort(), [`sendTestSmsDaily__${USER}`, `sendTestSms__${USER}`]);
});

test("test text: the old single recipient field is the fallback, and no usable number is refused", async () => {
  db.put("smsSettings", USER, { userId: USER, recipient: "+15551234567", enabled: true, events: ["website_down"] });
  await call(sms.sendTestSms);
  assert.deepEqual(twilio.map((t) => t.to), ["+15551234567"]);

  twilio.length = 0;
  db.put("smsSettings", USER, { userId: USER, recipient: "", enabled: false, events: ["website_down"] });
  await assert.rejects(call(sms.sendTestSms), { code: "failed-precondition" });
  assert.deepEqual(twilio, []);
});
