// Webhook alerts from the real triggerAlert to the receiver, through the real
// retry queue, with an in-memory Firestore, a fake receiver and a clock moved
// by hand. What is under test: no alert is lost while a receiver is away, each
// arrives once and in order, and its return does not start a storm.
import test, { beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { Timestamp } from "firebase-admin/firestore";
import type { Website } from "../types";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const guarded = require("../guarded-fetch") as { guardedFetch: unknown };
const helpers = require("../alert-helpers") as { sleep: unknown };
const email = require("../email-send") as { sendTransactionalEmail: unknown };
const alert = require("../alert") as typeof import("../alert");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
const MIN = 60_000;
const QUEUE = "webhookRetryQueue";

// ── Firestore ───────────────────────────────────────────────────────────────
const data = new Map<string, Map<string, { doc: Doc; version: number }>>();
let version = 0;
const ops = { reads: 0, writes: 0 };
const coll = (name: string) => data.get(name) ?? data.set(name, new Map()).get(name)!;
const put = (name: string, id: string, doc: Doc) => { coll(name).set(id, { doc: { ...doc }, version: ++version }); };
const fail = (code: number) => Object.assign(new Error(`code ${code}`), { code });
const compare = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : v) as number;

const write = {
  create: (name: string, id: string, doc: Doc) => { if (coll(name).has(id)) throw fail(6); put(name, id, doc); },
  set: (name: string, id: string, doc: Doc, options?: { merge?: boolean }) =>
    put(name, id, { ...(options?.merge ? coll(name).get(id)?.doc : {}), ...doc }),
  update: (name: string, id: string, doc: Doc, pre?: { lastUpdateTime?: number }) => {
    const stored = coll(name).get(id);
    if (!stored) throw fail(5);
    if (pre?.lastUpdateTime !== undefined && pre.lastUpdateTime !== stored.version) throw fail(9);
    const next = { ...stored.doc };
    for (const [key, value] of Object.entries(doc)) {
      const inc = (value as { operand?: number } | null)?.operand;
      next[key] = inc === undefined ? value : Number(next[key] ?? 0) + inc;
    }
    put(name, id, next);
  },
  delete: (name: string, id: string) => { coll(name).delete(id); },
};
const ref = (name: string, id: string) => ({
  name, id,
  get: async () => { ops.reads++; return snap(name, id); },
  create: async (doc: Doc) => { ops.writes++; write.create(name, id, doc); },
  set: async (doc: Doc, options?: { merge?: boolean }) => { ops.writes++; write.set(name, id, doc, options); },
  update: async (doc: Doc, pre?: { lastUpdateTime?: number }) => { ops.writes++; write.update(name, id, doc, pre); },
  delete: async () => { ops.writes++; write.delete(name, id); },
});
const snap = (name: string, id: string) => {
  const stored = coll(name).get(id);
  return { id, exists: !!stored, ref: ref(name, id), updateTime: stored?.version, data: () => (stored ? { ...stored.doc } : undefined) };
};
const query = (name: string, filters: [string, string, unknown][], order?: string, max = Infinity): Doc => ({
  where: (field: string, op: string, value: unknown) => query(name, [...filters, [field, op, value]], order, max),
  orderBy: (field: string) => query(name, filters, field, max),
  limit: (n: number) => query(name, filters, order, n),
  get: async () => {
    const docs = [...coll(name)]
      .filter(([, { doc }]) => filters.every(([field, op, value]) =>
        doc[field] !== undefined && (op === "==" ? doc[field] === value : compare(doc[field]) <= compare(value))))
      // Like Firestore: by the ordered field, then by id.
      .sort(([a, x], [b, y]) => (order ? compare(x.doc[order]) - compare(y.doc[order]) : 0) || (a < b ? -1 : 1))
      .slice(0, max).map(([id]) => snap(name, id));
    ops.reads += Math.max(1, docs.length);
    return { docs, size: docs.length, empty: docs.length === 0 };
  },
});
Object.assign(firestore, {
  collection: (name: string) => ({ doc: (id: string) => ref(name, id), ...query(name, []) }),
  batch: () => {
    const todo: (() => void)[] = [];
    const add = (fn: (name: string, id: string, ...rest: never[]) => void) =>
      (r: { name: string; id: string }, ...rest: unknown[]) => { todo.push(() => fn(r.name, r.id, ...(rest as never[]))); };
    return {
      create: add(write.create as never), set: add(write.set as never), update: add(write.update as never), delete: add(write.delete as never),
      commit: async () => {
        ops.writes += todo.length;
        const before = new Map([...data].map(([name, docs]) => [name, new Map(docs)]));
        try { todo.forEach((run) => run()); } catch (error) {
          data.clear();
          before.forEach((docs, name) => data.set(name, docs));
          throw error;
        }
      },
    };
  },
});

// ── Receiver, mail and clock ────────────────────────────────────────────────
interface Hit { url: string; status: number; body: Doc & { event?: string; website?: { id: string }; timestamp?: number } }
let hits: Hit[] = [];
let answer: (url: string) => number | Promise<number> = () => 200;
let answerBody = "";
let guardedStatus: ((body: Hit["body"]) => number) | null = null;
guarded.guardedFetch = async (url: string, init: { body: string }) => {
  const status = guardedStatus ? guardedStatus(JSON.parse(init.body)) : await answer(url);
  hits.push({ url, status, body: JSON.parse(init.body) });
  return { ok: status < 300, status, statusText: "x", text: async () => answerBody };
};
helpers.sleep = async () => undefined;
email.sendTransactionalEmail = async () => ({});

const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
after(() => { Date.now = realNow; });

const forward = (ms: number) => { offset += ms; };
/** Minutes on a runner: the queue is emptied once each. */
const run = async (minutes: number, drain = alert.drainQueuedWebhookRetries) => {
  for (let i = 0; i < minutes; i++) { forward(MIN); await drain(); }
};

// ── Checks and webhooks ─────────────────────────────────────────────────────
let round = 0;
const hook = (id: string, over: Doc = {}) => {
  const full = `${id}-${round}`;
  put("webhooks", full, {
    id: full, userId: "u", name: id, url: `https://${full}.example/hook`, enabled: true,
    events: ["website_down", "website_up", "ssl_error"], checkFilter: { mode: "all" }, webhookType: "generic", ...over,
  });
  return full;
};
const stored = (id: string) => coll("webhooks").get(id)!.doc;
const settings = () => ({ email: null, sms: null, webhooks: [...coll("webhooks").values()].map((w) => ({ ...w.doc })) as never });
const site = (id: string, over: Doc = {}) => {
  const full = `${id}-${round}`;
  put("checks", full, {});
  return { id: full, userId: "u", name: id, url: `https://${id}.example`, type: "website", status: "online", userTier: "pro", checkFrequency: 5, ...over } as unknown as Website;
};
const down = (id: string) => alert.triggerAlert(site(id), "online", "offline", {}, { settings: settings() });
const up = (id: string) => alert.triggerAlert(site(id), "offline", "online", {}, { settings: settings() });
const arrived = (from = 0) => hits.slice(from).filter((h) => h.status < 300)
  .map((h) => `${h.body.event === "website_up" ? "UP" : h.body.event === "website_down" ? "DOWN" : h.body.event} ${String(h.body.website?.id ?? h.body.checkId).split("-")[0]}`);
const waiting = () => coll(QUEUE).size;

beforeEach(() => {
  round++;
  data.clear();
  hits = [];
  answer = () => 200;
  answerBody = "";
  guardedStatus = null;
  ops.reads = ops.writes = 0;
  forward(60 * MIN);
});

test("an alert that comes while the receiver is in backoff arrives", async () => {
  hook("w");
  answer = () => 503;
  await down("a");
  const second = await down("b");
  assert.equal(second.webhooksQueued, true);
  assert.equal(hits.length, 1, "the receiver is left alone during its backoff");
  answer = () => 200;
  await run(3);
  assert.deepEqual(arrived(), ["DOWN a", "DOWN b"]);
  assert.equal(waiting(), 0);
});

test("after a retry delivered the DOWN, the UP goes straight out, however much later", async () => {
  const id = hook("w");
  for (const quiet of [0, 45, 9 * 24 * 60]) {
    hits = [];
    answer = () => 503;
    await down("a");
    answer = () => 200;
    await run(2);
    assert.equal(stored(id).lastDeliveryStatus, "success");
    forward((quiet + 6) * MIN);
    await up("a");
    assert.deepEqual(arrived(), ["DOWN a", "UP a"], `${quiet} quiet minutes`);
    forward(6 * MIN);
  }
});

test("an UP never overtakes the DOWN that still waits", async () => {
  hook("w");
  answer = () => 503;
  await down("a");
  answer = () => 200; // back, but no retry has run yet
  forward(20_000);
  await up("a");
  await run(3);
  assert.deepEqual(arrived(), ["DOWN a", "UP a"]);
});

test("a retried alert carries the time of the outage, not of the retry", async () => {
  hook("w");
  answer = () => 503;
  const at = Date.now();
  await down("a");
  await run(3);
  answer = () => 200;
  await run(6);
  const late = hits.find((h) => h.status === 200)!;
  assert.ok(Math.abs(late.body.timestamp! - at) < 5_000);
});

test("three alerts in one 15 minute outage of the receiver do not switch the webhook off", async () => {
  const id = hook("w");
  answer = () => 503;
  await Promise.all([down("a"), down("b"), down("c")]);
  await run(15);
  answer = () => 200;
  await run(20);
  assert.equal(stored(id).lastDeliveryStatus, "success");
  assert.ok(arrived().length >= 2, `arrived: ${arrived()}`);
  await up("a");
  assert.equal(arrived().at(-1), "UP a");
});

test("a receiver that is dead for days is switched off after two days, and not before", async () => {
  const id = hook("w");
  answer = () => 503;
  const start = Date.now();
  let hoursToStop = 0;
  for (let hour = 0; hour < 60 && !hoursToStop; hour++) {
    await down(`c${hour}`);
    await run(60);
    if (stored(id).lastDeliveryStatus === "permanent_failure") hoursToStop = (Date.now() - start) / (60 * MIN);
  }
  assert.ok(hoursToStop >= 48 && hoursToStop < 52, `stopped after ${hoursToStop} hours`);
  assert.equal(waiting(), 0);
});

test("404 stops the webhook at once, a 500 that quotes a 404 does not", async () => {
  const id = hook("w");
  answer = () => 500;
  answerBody = "upstream said HTTP 404";
  await down("a");
  assert.equal(stored(id).lastDeliveryStatus, "failed");
  answer = () => 404;
  await down("b");
  await run(3);
  assert.equal(stored(id).lastDeliveryStatus, "permanent_failure");
  assert.equal(waiting(), 0);
  answer = () => 200;
  await run(5);
  assert.deepEqual(arrived(), []);
});

test("a 400 is not retried and holds the next alert back in no way", async () => {
  hook("w");
  answer = () => 400;
  await down("a");
  assert.equal(waiting(), 0);
  answer = () => 200;
  await down("b");
  assert.deepEqual(arrived(), ["DOWN b"]);
});

test("a long outage of the receiver ends without a storm", async () => {
  hook("w");
  answer = () => 503;
  const CHECKS = 30;
  // Every check goes up and down all through three hours.
  for (let cycle = 0; cycle < 9; cycle++) {
    await Promise.all(Array.from({ length: CHECKS }, (_, i) => down(`c${i}`)));
    await run(10);
    await Promise.all(Array.from({ length: CHECKS }, (_, i) => up(`c${i}`)));
    await run(10);
  }
  const requests = hits.length;
  assert.ok(requests < 180, `${requests} requests in 180 minutes to a receiver that is down`);
  assert.ok(waiting() <= CHECKS * 2, `${waiting()} waiting`);

  answer = () => 200;
  const before = hits.length;
  await run(6);
  const first = hits.length;
  await run(1);
  assert.ok(hits.length - first <= 20, "at most 20 a minute");
  await run(20);
  const got = arrived(before);
  assert.equal(new Set(got).size, got.length, "nothing twice");
  for (let i = 0; i < CHECKS; i++) {
    const mine = got.filter((line) => line.endsWith(` c${i}`));
    assert.equal(mine.map((line) => line.split(" ")[0]).join(), "DOWN,UP", `c${i}`);
  }
  assert.equal(waiting(), 0);
});

/** Last thing each alert said, as the customer reads it in Slack. */
const slack = () => hook("w", { webhookType: "slack" });
const texts = () => hits.filter((h) => h.status < 300).map((h) => String(h.body.text));

test("a 2 hour outage of the receiver: nothing is lost, pairs stay together and say when it happened", async () => {
  slack();
  answer = () => 503;
  const at = new Date(Date.now()).toLocaleString("en-US", { timeZone: "UTC", hour: "2-digit", minute: "2-digit", hour12: false });
  await down("a");
  await run(10);
  await up("a"); // a 10 minute outage, over long before the receiver is back
  await down("b"); // still down
  await run(110);
  const tries = hits.length;
  assert.ok(tries <= 40, `${tries} requests in 2 hours`);
  answer = () => 200;
  await run(35);
  const got = texts();
  assert.deepEqual(got.map((t) => t.split("\n")[0].replace(/^\S+ /, "")), ["*a* is DOWN", "*a* is UP", "*b* is DOWN"]);
  for (const text of got) assert.match(text, /Sent late: this happened 2 hours ago, at /);
  assert.ok(got[0].includes(at), `${at} in ${got[0]}`);
  assert.equal(waiting(), 0);
});

test("after a 2 hour outage a new alert gets through and brings the waiting ones with it", async () => {
  hook("w");
  answer = () => 503;
  await down("a");
  await run(120);
  answer = () => 200;
  await down("b");
  await run(7);
  assert.deepEqual(arrived().sort(), ["DOWN a", "DOWN b"]);
});

test("the UP of a check whose DOWN still waits makes us try again within 5 minutes", async () => {
  hook("w");
  answer = () => 503;
  await down("a");
  await run(180);
  answer = () => 200;
  await up("a");
  await run(6);
  assert.deepEqual(arrived(), ["DOWN a", "UP a"]);
});

test("an alert is tried for a day, then given up", async () => {
  hook("w");
  answer = () => 503;
  await down("a");
  await run(23 * 60);
  assert.equal(waiting(), 1);
  const tries = hits.length;
  const { reads, writes } = ops;
  await run(70);
  assert.equal(waiting(), 0);
  assert.ok(hits.length > tries && hits.length < 55, `${hits.length} tries`);
  // The day costs about this much per webhook (most drains find nothing: one read each, as before).
  assert.ok(reads - 23 * 60 < 300 && writes < 120, `${reads - 23 * 60} reads, ${writes} writes`);
});

test("worst case: a receiver that is dead all day while alerts keep coming", async () => {
  hook("w");
  answer = () => 503;
  for (let i = 0; i < 24 * 6; i++) {
    await (i % 2 ? up : down)(`c${Math.floor(i / 2) % 5}`);
    await run(10);
  }
  assert.ok(waiting() <= 10, `${waiting()} waiting`);
  assert.ok(hits.length < 450, `${hits.length} requests`);
  assert.ok(ops.reads - 1440 < 5_000 && ops.writes < 2_000, `${ops.reads - 1440} reads, ${ops.writes} writes`);
});

test("one alert the receiver chokes on does not hold up the others", async () => {
  hook("w");
  let all = true;
  guardedStatus = (body) => (all || String(body.website?.id).startsWith("bad") ? 500 : 200);
  await down("bad");
  await down("a");
  await down("b");
  await run(30);
  all = false;
  await run(30);
  assert.deepEqual(arrived(), ["DOWN a", "DOWN b"]);
  assert.equal(waiting(), 1, "and it keeps its own tries");
});

test("one dead receiver does not hold up the alerts of another", async () => {
  const dead = hook("dead");
  const fine = hook("fine");
  answer = () => 503;
  await Promise.all(Array.from({ length: 60 }, (_, i) => down(`c${i}`)));
  answer = (url) => (url.includes("dead") ? 503 : 200);
  await run(6);
  assert.equal(hits.filter((h) => h.status === 200).length, 60);
  assert.equal([...coll(QUEUE).values()].filter((q) => (q.doc.webhook as Doc).id === fine).length, 0);
  assert.ok([...coll(QUEUE).values()].filter((q) => (q.doc.webhook as Doc).id === dead).length >= 59);
});

test("two runners on one queue send each alert once, in order", async () => {
  // A second copy of the module has its own memory, like the other region.
  const path = require.resolve("../alert-webhook");
  const first = require.cache[path];
  delete require.cache[path];
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const other = require("../alert-webhook") as typeof import("../alert-webhook");
  require.cache[path] = first;

  hook("w");
  answer = () => 503;
  await Promise.all(Array.from({ length: 8 }, (_, i) => down(`c${i}`)));
  forward(6 * MIN);
  await Promise.all(Array.from({ length: 8 }, (_, i) => up(`c${i}`)));
  answer = async () => { await new Promise((resolve) => setTimeout(resolve, 2)); return 200; };
  for (let i = 0; i < 6; i++) {
    forward(MIN);
    await Promise.all([alert.drainQueuedWebhookRetries(), other.drainQueuedWebhookRetries()]);
  }
  const got = arrived();
  assert.equal(got.length, 16);
  assert.equal(new Set(got).size, 16);
  for (let i = 0; i < 8; i++) assert.ok(got.indexOf(`DOWN c${i}`) < got.indexOf(`UP c${i}`));
});

test("an alert the other runner parked while the old head was on its way goes out right behind it", async () => {
  const path = require.resolve("../alert-webhook");
  const first = require.cache[path];
  delete require.cache[path];
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const other = require("../alert-webhook") as typeof import("../alert-webhook");
  require.cache[path] = first;

  hook("w");
  answer = () => 503;
  await down("a");
  await run(180);
  let asked = false;
  answer = async () => {
    if (!asked) {
      asked = true;
      await up("a");
      await other.drainQueuedWebhookRetries();
    }
    return 200;
  };
  await run(60);
  assert.deepEqual(arrived(), ["DOWN a", "UP a"]);
  assert.equal(waiting(), 0);
});

test("a webhook that is switched off while alerts wait gets none of them", async () => {
  const id = hook("w");
  answer = () => 503;
  await Promise.all([down("a"), down("b")]);
  put("webhooks", id, { ...stored(id), enabled: false });
  answer = () => 200;
  await run(3);
  assert.deepEqual(arrived(), []);
  assert.equal(waiting(), 0);
});

test("waiting alerts go to the address the owner saved in the meantime", async () => {
  const id = hook("w");
  answer = () => 503;
  await down("a");
  put("webhooks", id, { ...stored(id), url: "https://fixed.example/hook" });
  answer = () => 200;
  await run(2);
  assert.equal(hits.at(-1)!.url, "https://fixed.example/hook");
});

test("an SSL alert that waits in the queue is not raised a second time", async () => {
  hook("w");
  const ssl = () => alert.triggerSSLAlert(site("s"), { valid: false, error: "expired" }, { settings: settings() });
  answer = () => 503;
  const result = await ssl();
  assert.equal(result.nextAlertedState, "error");
  answer = () => 200;
  await run(3);
  assert.deepEqual(arrived(), ["ssl_error s"]);
});

test("an alert from the old queue format still goes out", async () => {
  const id = hook("w");
  const now = Date.now();
  put(QUEUE, "u:c:website_down:abc:x", {
    deliveryId: "u:c:website_down:abc:x", userId: "u", eventType: "website_down", channel: "status", attempt: 1,
    website: { id: "old", userId: "u", name: "old", url: "https://old.example", status: "offline" }, previousStatus: "online",
    webhook: { ...stored(id) }, createdAt: Timestamp.fromMillis(now), updatedAt: Timestamp.fromMillis(now),
    nextAttemptAt: Timestamp.fromMillis(now), expireAt: Timestamp.fromMillis(now + 48 * 60 * MIN),
  });
  await run(1);
  assert.deepEqual(arrived(), ["DOWN old"]);
  assert.equal(waiting(), 0);
});

test("cost: one extra read for an alert that is delivered at once", async () => {
  hook("w");
  await down("a");
  // The alertable check, the lookup for waiting alerts, and the health write.
  assert.deepEqual(ops, { reads: 2, writes: 1 });
});

// ── DNS ─────────────────────────────────────────────────────────────────────
const CHANGE = [{ recordType: "A", changeType: "changed", previousValues: ["192.0.2.1"], newValues: ["192.0.2.2"], detectedAt: 1 }] as never;
const DNS_EVENTS = ["website_down", "dns_record_changed", "dns_record_missing"];
const dnsCheck = (over: Doc = {}) => site("dns", { type: "dns", url: "example.com", ...over });

test("a DNS change reaches the webhooks that chose it, and no other", async () => {
  hook("chose", { events: DNS_EVENTS });
  hook("old");
  hook("folder", { events: DNS_EVENTS, checkFilter: { mode: "include", folderPaths: ["/clients"] } });
  await alert.triggerDnsRecordAlert(dnsCheck(), CHANGE);
  assert.deepEqual(hits.map((h) => new URL(h.url).host.split("-")[0]), ["chose"]);
  assert.equal(hits[0].body.event, "dns_record_changed");
  hits = [];
  await alert.triggerDnsRecordAlert(dnsCheck({ folder: "/clients/acme" }), CHANGE);
  assert.deepEqual(hits.map((h) => new URL(h.url).host.split("-")[0]).sort(), ["chose", "folder"]);
});

test("a DNS alert that fails once is retried", async () => {
  hook("w", { events: DNS_EVENTS });
  answer = () => 503;
  await alert.triggerDnsRecordAlert(dnsCheck(), CHANGE);
  assert.equal(waiting(), 1);
  answer = () => 200;
  await run(2);
  assert.deepEqual(arrived(), ["dns_record_changed dns"]);
  assert.equal(waiting(), 0);
});

// ── Domain alerts ───────────────────────────────────────────────────────────
const domainCheck = () => ({
  id: "dom", userId: "u", name: "dom", url: "https://dom.example",
  domainExpiry: { domain: "dom.example", expiryDate: Date.now() + 5 * 24 * 60 * MIN },
}) as unknown as Website;

test("a domain alert that fails is retried and says the same as the first try", async () => {
  const id = hook("w", { events: ["domain_expiring"] });
  answer = () => 503;
  await alert.triggerDomainAlert(domainCheck(), { kind: "expiring", threshold: 7, daysUntilExpiry: 5 });
  assert.equal(waiting(), 1);
  answer = () => 200;
  await run(3);
  assert.deepEqual(hits.map((h) => h.status), [503, 200]);
  assert.equal(hits[1].body.event, "domain_expiring");
  assert.deepEqual(hits[1].body, hits[0].body);
  assert.equal(waiting(), 0);
  assert.equal(stored(id).lastDeliveryStatus, "success");
});

test("a domain renewal during a receiver outage waits and arrives", async () => {
  hook("w", { events: ["domain_renewed", "website_down"] });
  answer = () => 503;
  await down("a");
  await alert.triggerDomainRenewalAlert(domainCheck(), { kind: "renewed", oldExpiryDate: 1, newExpiryDate: 2 });
  answer = () => 200;
  hits = [];
  await run(5);
  assert.deepEqual(hits.map((h) => h.body.event), ["website_down", "domain_renewed"]);
});

test("a domain alert to a Power Platform address is a Teams card", async () => {
  hook("w", { events: ["domain_expiring"], url: "https://x.environment.api.powerplatform.com/powerautomate/x" });
  await alert.triggerDomainAlert(domainCheck(), { kind: "expiring", threshold: 7, daysUntilExpiry: 5 });
  assert.equal((hits[0].body.attachments as Doc[])[0].contentType, "application/vnd.microsoft.card.adaptive");
});

test("a failed DNS lookup is one website_down and nothing else", async () => {
  hook("w", { events: DNS_EVENTS });
  await alert.triggerAlert(dnsCheck(), "online", "offline", {}, { settings: settings() });
  assert.deepEqual(arrived(), ["DOWN dns"]);
});

test("a Power Platform address gets a Teams card, for DNS and status", async () => {
  hook("w", { events: DNS_EVENTS, url: "https://default0.00.environment.api.powerplatform.com:443/powerautomate/x" });
  await alert.triggerDnsRecordAlert(dnsCheck(), CHANGE);
  await down("a");
  assert.equal(hits.length, 2);
  for (const hit of hits) {
    assert.equal((hit.body.attachments as Doc[])[0].contentType, "application/vnd.microsoft.card.adaptive");
  }
});
