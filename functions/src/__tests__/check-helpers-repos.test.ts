// check-helpers.ts reads and writes `checks` and `user_check_stats` through
// checks-repo.ts and check-stats-repo.ts. These tests drive every exported
// function that touches Firestore against a recording stand-in and assert the
// ordered reads and writes: which client, through the transaction or not,
// which method, which key form and which payload.
//
// `runAllScenarios` is exported so the same scenarios can be run against
// another build of check-helpers and the logs compared line by line.
import test from "node:test";
import assert from "node:assert/strict";
import type { Firestore } from "firebase-admin/firestore";

/* eslint-disable @typescript-eslint/no-require-imports */
const { firestore } = require("../init") as typeof import("../init");
const helpers = require("../check-helpers") as typeof import("../check-helpers");
/* eslint-enable @typescript-eslint/no-require-imports */

type Doc = Record<string, unknown>;
type Helpers = typeof import("../check-helpers");

const NOW = Date.UTC(2026, 11, 22, 12, 30, 30);
const MINUTE = Math.floor(NOW / 60_000) * 60_000;
const HOUR = Math.floor(NOW / 3_600_000) * 3_600_000;
const DAY = Math.floor(NOW / 86_400_000) * 86_400_000;
const UID = "u1";
const OTHER = "u2";

// ── Rendering: every value that reaches Firestore, as a string ──────────────

const isMap = (v: unknown): v is Doc =>
  !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

const sentinelOf = (v: unknown): string => (v && typeof v === "object" ? v.constructor.name : "");

const segmentsOf = (v: unknown): string[] => (v as { segments: string[] }).segments;

const render = (v: unknown): string => {
  if (v === undefined) return "<undefined>";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  const kind = sentinelOf(v);
  if (kind === "FieldPath") return `FieldPath(${JSON.stringify(segmentsOf(v))})`;
  if (kind === "DeleteTransform") return "<delete>";
  if (kind === "NumericIncrementTransform") return `<increment ${(v as { operand: number }).operand}>`;
  if (v instanceof Set) return `Set(${[...v].map(render).join(", ")})`;
  if (v instanceof Map) return `Map(${[...v].map(([k, x]) => `${render(k)} => ${render(x)}`).join(", ")})`;
  if (Array.isArray(v)) return `[${v.map(render).join(", ")}]`;
  if (isMap(v)) return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${render(x)}`).join(", ")}}`;
  return `<${kind}>`;
};

// ── A recording Firestore: one log shared by every client of a scenario ─────

interface Ref {
  id: string;
  path: string;
  get(): Promise<unknown>;
  set(data: Doc, options?: { merge?: boolean }): Promise<unknown>;
  update(...args: unknown[]): Promise<unknown>;
  delete(): Promise<unknown>;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** set(): a key is a field name, dots included. With merge, maps merge key by key. */
const applySet = (target: Doc, patch: Doc, merge: boolean): Doc => {
  const out = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    const kind = sentinelOf(value);
    if (kind === "DeleteTransform") delete out[key];
    else if (kind === "NumericIncrementTransform") {
      out[key] = Number(out[key] ?? 0) + Number((value as { operand: number }).operand);
    } else if (isMap(value)) out[key] = applySet(merge && isMap(out[key]) ? (out[key] as Doc) : {}, value, merge);
    else out[key] = value;
  }
  return out;
};

/** update(): the field at this path is replaced whole, or deleted. */
const applyAtPath = (target: Doc, segments: string[], value: unknown): Doc => {
  const out = { ...target };
  const [head, ...rest] = segments;
  if (rest.length > 0) out[head] = applyAtPath(isMap(out[head]) ? (out[head] as Doc) : {}, rest, value);
  else if (sentinelOf(value) === "DeleteTransform") delete out[head];
  else out[head] = isMap(value) ? applySet({}, value, false) : value;
  return out;
};

/** update() takes an object whose string keys are dotted paths, or FieldPath and value in turn. */
const applyUpdate = (target: Doc, args: unknown[]): Doc => {
  let out = target;
  if (args.length === 1 && isMap(args[0])) {
    for (const [key, value] of Object.entries(args[0])) out = applyAtPath(out, key.split("."), value);
    return out;
  }
  for (let i = 0; i < args.length; i += 2) {
    const field = args[i];
    out = applyAtPath(out, typeof field === "string" ? field.split(".") : segmentsOf(field), args[i + 1]);
  }
  return out;
};

const notFound = (path: string) => Object.assign(new Error(`5 NOT_FOUND: no document to update: ${path}`), { code: 5 });

class RecordingFirestore {
  readonly docs = new Map<string, Doc>();
  private nextId = 0;
  /** Commits that go through but whose reply is lost. */
  lostReplies = 0;

  constructor(readonly tag: string, readonly log: string[]) {}

  private say(line: string): void {
    this.log.push(`${this.tag} ${line}`);
  }

  private snap(ref: Ref) {
    const data = this.docs.get(ref.path);
    return { exists: !!data, id: ref.id, ref, data: () => (data ? structuredClone(data) : undefined) };
  }

  private ref(collection: string, id: string): Ref {
    const path = `${collection}/${id}`;
    const ref: Ref = {
      id,
      path,
      get: async () => {
        this.say(`db get ${path}`);
        await tick();
        return this.snap(ref);
      },
      set: async (data, options) => {
        this.say(`db set ${path} ${render(data)} ${render(options)}`);
        await tick();
        this.docs.set(path, applySet(options?.merge ? this.docs.get(path) ?? {} : {}, data, !!options?.merge));
      },
      update: async (...args) => {
        this.say(`db update ${path} ${args.map(render).join(", ")}`);
        await tick();
        const old = this.docs.get(path);
        if (!old) throw notFound(path);
        this.docs.set(path, applyUpdate(old, args));
      },
      delete: async () => {
        this.say(`db delete ${path}`);
        await tick();
        this.docs.delete(path);
      },
    };
    return ref;
  }

  collection(name: string) {
    return this.query(name, [], null, null);
  }

  private query(name: string, filters: Array<[string, string, unknown]>, fields: string[] | null, cap: number | null) {
    const describe = () =>
      `${name}${filters.map(([f, op, v]) => ` where ${f} ${op} ${render(v)}`).join("")}` +
      `${fields ? ` select ${render(fields)}` : ""}${cap !== null ? ` limit ${cap}` : ""}`;
    const matches = () => {
      const found = [...this.docs]
        .filter(([path, data]) => path.startsWith(`${name}/`) && filters.every(([f, op, v]) => {
          if (op !== "==") throw new Error(`recording firestore: no operator ${op}`);
          return data[f] === v;
        }))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return cap !== null ? found.slice(0, cap) : found;
    };
    return {
      where: (field: string, op: string, value: unknown) => this.query(name, [...filters, [field, op, value]], fields, cap),
      select: (...chosen: string[]) => this.query(name, filters, chosen, cap),
      limit: (n: number) => this.query(name, filters, fields, n),
      get: async () => {
        this.say(`db query ${describe()}`);
        await tick();
        const docs = matches().map(([path, data]) => {
          const picked = fields ? Object.fromEntries(fields.filter((f) => f in data).map((f) => [f, data[f]])) : data;
          return { id: path.slice(name.length + 1), data: () => structuredClone(picked) };
        });
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
      count: () => ({
        get: async () => {
          this.say(`db count ${describe()}`);
          await tick();
          const count = matches().length;
          return { data: () => ({ count }) };
        },
      }),
      doc: (id: string = `auto${++this.nextId}`) => this.ref(name, id),
      add: async (data: Doc) => {
        const ref = this.ref(name, `auto${++this.nextId}`);
        this.say(`db add ${name} ${render(data)}`);
        await tick();
        this.docs.set(ref.path, applySet({}, data, false));
        return ref;
      },
    };
  }

  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    this.say("tx begin");
    const writes: Array<[string, (old: Doc | undefined) => Doc | null]> = [];
    const tx = {
      get: async (ref: Ref) => {
        this.say(`tx get ${ref.path}`);
        await tick();
        return this.snap(ref);
      },
      getAll: async (...refs: Ref[]) => {
        this.say(`tx getAll ${refs.map((ref) => ref.path).join(", ")}`);
        await tick();
        return refs.map((ref) => this.snap(ref));
      },
      set: (ref: Ref, data: Doc, options?: { merge?: boolean }) => {
        this.say(`tx set ${ref.path} ${render(data)} ${render(options)}`);
        writes.push([ref.path, (old) => applySet(options?.merge ? old ?? {} : {}, data, !!options?.merge)]);
      },
      update: (ref: Ref, ...args: unknown[]) => {
        this.say(`tx update ${ref.path} ${args.map(render).join(", ")}`);
        writes.push([ref.path, (old) => {
          if (!old) throw notFound(ref.path);
          return applyUpdate(old, args);
        }]);
      },
      delete: (ref: Ref) => {
        this.say(`tx delete ${ref.path}`);
        writes.push([ref.path, () => null]);
      },
    };
    let result: T;
    try {
      result = await fn(tx);
    } catch (error) {
      this.say("tx rollback");
      throw error;
    }
    await tick();
    const next = writes.map(([path, write]) => [path, write(this.docs.get(path))] as const);
    // The way Firestore refuses a document it can't store.
    if (next.some(([, data]) => data && data.unstorable === true)) {
      this.say("tx refused INVALID_ARGUMENT");
      throw Object.assign(new Error("3 INVALID_ARGUMENT: bad document"), { code: 3 });
    }
    for (const [path, data] of next) {
      if (data) this.docs.set(path, data);
      else this.docs.delete(path);
    }
    this.say(`tx commit ${writes.length}`);
    if (this.lostReplies > 0) {
      this.lostReplies--;
      this.say("tx reply lost");
      throw Object.assign(new Error("14 UNAVAILABLE"), { code: 14 });
    }
    return result;
  }

  /** Replace the methods of the real client, which every module shares. */
  install(target: object): void {
    Object.assign(target, {
      collection: (name: string) => this.collection(name),
      runTransaction: <T>(fn: (tx: unknown) => Promise<T>) => this.runTransaction(fn),
      getAll: () => { throw new Error("recording firestore: getAll outside a transaction"); },
    });
  }

  put(path: string, data: Doc): void {
    this.docs.set(path, structuredClone(data));
  }

  state(): string[] {
    return [...this.docs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, data]) => `${this.tag} ${path} = ${render(data)}`);
  }
}

// ── Scenarios ───────────────────────────────────────────────────────────────

export interface ScenarioResult {
  name: string;
  /** Reads and writes in order, then the outcome. */
  log: string[];
  /** Every document left behind, by client. */
  state: string[];
}

interface World {
  h: Helpers;
  /** The client the helpers get, or reach by default. */
  fake: RecordingFirestore;
  /** The shared client of init.ts. The same as `fake` unless the scenario hands over its own. */
  shared: RecordingFirestore;
  /** What to pass as `db`: undefined leaves the default. */
  db: Firestore | undefined;
  log: string[];
}

type Scenario = { name: string; ownClient?: boolean; run: (w: World) => Promise<unknown> };

const stats = (overrides: Doc = {}): Doc => ({
  checkCount: 0,
  maxOrderIndex: 0,
  lastCheckAddedAt: 0,
  checksAddedLastMinute: 0,
  checksAddedLastHour: 0,
  checksAddedLastDay: 0,
  lastMinuteWindowStart: MINUTE,
  lastHourWindowStart: HOUR,
  lastDayWindowStart: DAY,
  urlHashes: {},
  ...overrides,
});

const urlOf = (name: string) => `https://${name}.example.com`;
const hashOf = (h: Helpers, url: string) => h.hashCanonicalUrl(h.getCanonicalUrlKey(url));

/** An account with `enabled` then `disabled` checks c0, c1 and so on, and a stats doc that matches. */
const seedAccount = (w: World, enabled: number, disabled: number, extra: Doc = {}, withStats = true): void => {
  const urlHashes: Doc = {};
  for (let i = 0; i < enabled + disabled; i++) {
    w.fake.put(`checks/c${i}`, {
      userId: UID,
      url: urlOf(`c${i}`),
      disabled: i >= enabled,
      checkFrequency: 5,
      status: "online",
      orderIndex: (i + 1) * 1000,
      createdAt: NOW - 3 * 86_400_000,
      lastChecked: NOW - 60_000,
      ...extra,
    });
    urlHashes[hashOf(w.h, urlOf(`c${i}`))] = `c${i}`;
  }
  if (withStats) {
    w.fake.put(`user_check_stats/${UID}`, stats({
      checkCount: enabled + disabled,
      maxOrderIndex: (enabled + disabled) * 1000,
      urlHashes,
    }));
  }
};

/** Checks of another account: o0 and o1, with their own stats doc. */
const seedOther = (w: World): void => {
  for (let i = 0; i < 2; i++) {
    w.fake.put(`checks/o${i}`, {
      userId: OTHER, url: urlOf(`o${i}`), disabled: i === 1, checkFrequency: 1, status: "online", orderIndex: (i + 1) * 1000,
      createdAt: NOW - 86_400_000,
    });
  }
  w.fake.put(`user_check_stats/${OTHER}`, stats({
    checkCount: 2,
    maxOrderIndex: 2000,
    urlHashes: { [hashOf(w.h, urlOf("o0"))]: "o0", [hashOf(w.h, urlOf("o1"))]: "o1" },
  }));
};

const newCheck = (w: World, id: string, url: string, extra: Doc = {}) => ({
  ref: (w.fake.collection("checks").doc(id) as unknown) as FirebaseFirestore.DocumentReference,
  urlHash: hashOf(w.h, url),
  data: { url, userId: UID, disabled: false, createdAt: NOW, ...extra } as Doc,
});

const single = (maxChecks: number) => ({ maxChecks, perMinute: 10, perHour: 100, perDay: 500 });
const bulk = (maxChecks: number) => ({ maxChecks, perDay: 500 });
const enableLimits = (maxChecks: number, minIntervalMinutes = 5) => ({ maxChecks, minIntervalMinutes });

/** A stats doc as the old dotted-key writes left it: literal `urlHashes.<hash>` fields next to the map. */
const legacyStats = (w: World, overrides: Doc = {}): Doc => stats({
  checkCount: 3,
  maxOrderIndex: 3000,
  urlHashes: { [hashOf(w.h, urlOf("gone"))]: "gone-check", [hashOf(w.h, urlOf("c0"))]: "c0" },
  [`urlHashes.${hashOf(w.h, urlOf("c1"))}`]: "c1",
  [`urlHashes.${hashOf(w.h, urlOf("deleted"))}`]: "deleted-check",
  ...overrides,
});

const typedStats = (data: Doc) => data as unknown as import("../check-helpers").UserCheckStats;

const transactional: Scenario[] = [
  // Rebuild
  { name: "initialize: no stats doc, no checks", run: (w) => w.h.initializeUserCheckStats(UID, w.db) },
  {
    name: "initialize: no stats doc, checks with duplicate and unreadable urls",
    run: (w) => {
      seedAccount(w, 2, 1, {}, false);
      seedOther(w);
      w.fake.put("checks/dup", { userId: UID, url: urlOf("c0"), disabled: false, orderIndex: 9000, createdAt: NOW - 30_000 });
      w.fake.put("checks/odd", { userId: UID, url: "http://[bad", disabled: false, createdAt: NOW - 30 * 60_000 });
      w.fake.put("checks/bare", { userId: UID, url: "Example.ORG.", disabled: true, createdAt: NOW - 5 * 3_600_000 });
      w.fake.put("checks/nourl", { userId: UID, disabled: true });
      return w.h.initializeUserCheckStats(UID, w.db);
    },
  },
  {
    name: "initialize: complete stats doc keeps its windows",
    run: (w) => {
      seedAccount(w, 2, 0);
      w.fake.put(`user_check_stats/${UID}`, stats({
        checkCount: 99, checksAddedLastMinute: 4, checksAddedLastHour: 7, checksAddedLastDay: 9,
        lastHourWindowStart: HOUR - 3_600_000, urlHashes: { stale: "gone" }, lastCheckEnabledAt: 5,
      }));
      return w.h.initializeUserCheckStats(UID, w.db);
    },
  },
  {
    name: "initialize: partial stats doc is recounted",
    run: (w) => {
      seedAccount(w, 1, 1, {}, false);
      w.fake.put(`user_check_stats/${UID}`, { checkCount: 7, urlHashes: { a: "b" } });
      return w.h.initializeUserCheckStats(UID, w.db);
    },
  },
  {
    name: "initialize: legacy dotted keys of a complete doc ride along in the whole-doc set",
    run: (w) => {
      seedAccount(w, 2, 1, {}, false);
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      return w.h.initializeUserCheckStats(UID, w.db);
    },
  },

  // Create
  {
    name: "create: one check, under the cap",
    run: (w) => {
      seedAccount(w, 2, 0);
      seedOther(w);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: one check takes the last slot",
    run: (w) => {
      seedAccount(w, 4, 0);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: one check at the cap is refused",
    run: (w) => {
      seedAccount(w, 3, 2);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: one check over the cap is refused",
    run: (w) => {
      seedAccount(w, 7, 0);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: several checks, one more than fits, all refused",
    run: (w) => {
      seedAccount(w, 3, 0);
      const checks = ["n1", "n2", "n3"].map((id) => newCheck(w, id, urlOf(id)));
      return w.h.createChecksWithinLimits(UID, checks, bulk(5), NOW, w.db);
    },
  },
  {
    name: "create: several checks fit",
    run: (w) => {
      seedAccount(w, 2, 0);
      const checks = ["n1", "n2", "n3"].map((id) => newCheck(w, id, urlOf(id)));
      return w.h.createChecksWithinLimits(UID, checks, bulk(5), NOW, w.db);
    },
  },
  {
    name: "create: no stats doc, the recount index is written whole",
    run: (w) => {
      seedAccount(w, 2, 1, {}, false);
      seedOther(w);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: no stats doc and at the cap is refused after the recount",
    run: (w) => {
      seedAccount(w, 5, 0, {}, false);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: partial stats doc is recounted",
    run: (w) => {
      seedAccount(w, 1, 0, {}, false);
      w.fake.put(`user_check_stats/${UID}`, { checkCount: 1, urlHashes: { old: "x" } });
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: legacy dotted keys stay beside the merged map",
    run: (w) => {
      seedAccount(w, 2, 1, {}, false);
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: url already in the index is a duplicate, nothing written",
    run: (w) => {
      seedAccount(w, 2, 0);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("c1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: the same url twice in one group, the second is a duplicate",
    run: (w) => {
      seedAccount(w, 1, 0);
      const checks = [newCheck(w, "n1", urlOf("n1")), newCheck(w, "n2", `${urlOf("n1")}/`), newCheck(w, "n3", urlOf("c0")), newCheck(w, "n4", urlOf("n4"))];
      return w.h.createChecksWithinLimits(UID, checks, bulk(5), NOW, w.db);
    },
  },
  {
    name: "create: our own id holds the hash, counted once",
    run: (w) => {
      seedAccount(w, 1, 0);
      const mine = newCheck(w, "c0", urlOf("c0"));
      return w.h.createChecksWithinLimits(UID, [mine, newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: a lost reply is retried and the check is counted once",
    run: (w) => {
      seedAccount(w, 1, 0);
      w.fake.lostReplies = 1;
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(5), NOW, w.db);
    },
  },
  {
    name: "create: the minute window is full",
    run: (w) => {
      seedAccount(w, 1, 0);
      w.fake.put(`user_check_stats/${UID}`, stats({ checkCount: 1, maxOrderIndex: 1000, checksAddedLastMinute: 10 }));
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(50), NOW, w.db);
    },
  },
  {
    name: "create: stale windows are refreshed before the limit is checked",
    run: (w) => {
      seedAccount(w, 1, 0);
      w.fake.put(`user_check_stats/${UID}`, stats({
        checkCount: 1, maxOrderIndex: 1000, checksAddedLastMinute: 10, checksAddedLastHour: 100, checksAddedLastDay: 500,
        lastMinuteWindowStart: MINUTE - 60_000, lastHourWindowStart: HOUR - 3_600_000, lastDayWindowStart: DAY - 86_400_000,
      }));
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"))], single(50), NOW, w.db);
    },
  },
  {
    name: "create: a document Firestore refuses comes back invalid",
    run: (w) => {
      seedAccount(w, 1, 0);
      return w.h.createChecksWithinLimits(UID, [newCheck(w, "n1", urlOf("n1"), { unstorable: true })], single(5), NOW, w.db);
    },
  },
  { name: "bulk create: nothing to create", run: (w) => w.h.createChecksBulk(UID, [], bulk(5), NOW, w.db) },
  {
    name: "bulk create: the group fits, with a duplicate",
    run: (w) => {
      seedAccount(w, 1, 0);
      const checks = [newCheck(w, "n1", urlOf("n1")), newCheck(w, "n2", urlOf("c0")), newCheck(w, "n3", urlOf("n3"))];
      return w.h.createChecksBulk(UID, checks, bulk(5), NOW, w.db);
    },
  },
  {
    name: "bulk create: the group is refused at the cap",
    run: (w) => {
      seedAccount(w, 4, 0);
      const checks = ["n1", "n2"].map((id) => newCheck(w, id, urlOf(id)));
      return w.h.createChecksBulk(UID, checks, bulk(5), NOW, w.db);
    },
  },
  {
    name: "bulk create: one bad document, the rest go in one by one until the cap",
    run: (w) => {
      seedAccount(w, 2, 0);
      const checks = [
        newCheck(w, "n1", urlOf("n1")),
        newCheck(w, "n2", urlOf("n2"), { unstorable: true }),
        newCheck(w, "n3", urlOf("c1")),
        newCheck(w, "n4", urlOf("n4")),
        newCheck(w, "n5", urlOf("n5")),
        newCheck(w, "n6", urlOf("n6")),
      ];
      return w.h.createChecksBulk(UID, checks, bulk(5), NOW, w.db);
    },
  },
  {
    name: "bulk create: no stats doc and one bad document",
    run: (w) => {
      seedAccount(w, 1, 0, {}, false);
      const checks = [newCheck(w, "n1", urlOf("n1"), { unstorable: true }), newCheck(w, "n2", urlOf("n2"))];
      return w.h.createChecksBulk(UID, checks, bulk(5), NOW, w.db);
    },
  },

  // Delete
  {
    name: "delete: own check",
    run: (w) => {
      seedAccount(w, 2, 1);
      seedOther(w);
      return w.h.deleteCheckAndCount(UID, "c1", w.db);
    },
  },
  {
    name: "delete: a check that is gone",
    run: (w) => {
      seedAccount(w, 1, 0);
      return w.h.deleteCheckAndCount(UID, "nope", w.db);
    },
  },
  {
    name: "delete: a check of another account is left alone",
    run: (w) => {
      seedAccount(w, 1, 0);
      seedOther(w);
      return w.h.deleteCheckAndCount(UID, "o0", w.db);
    },
  },
  {
    name: "delete: a check with an unreadable url frees no hash",
    run: (w) => {
      seedAccount(w, 1, 0);
      w.fake.put("checks/odd", { userId: UID, url: "http://[bad", disabled: false });
      return w.h.deleteCheckAndCount(UID, "odd", w.db);
    },
  },
  {
    name: "delete: no stats doc, the merge creates one",
    run: (w) => {
      seedAccount(w, 1, 0, {}, false);
      return w.h.deleteCheckAndCount(UID, "c0", w.db);
    },
  },
  {
    name: "delete: legacy dotted keys stay, the map entry goes",
    run: (w) => {
      seedAccount(w, 2, 1, {}, false);
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      return w.h.deleteCheckAndCount(UID, "c0", w.db);
    },
  },
  { name: "bulk delete: nothing to delete", run: (w) => w.h.deleteChecksAndCount(UID, [], w.db) },
  {
    name: "bulk delete: own, repeated, gone, another account's and duplicate urls",
    run: (w) => {
      seedAccount(w, 3, 1);
      seedOther(w);
      w.fake.put("checks/dup", { userId: UID, url: urlOf("c0"), disabled: false });
      return w.h.deleteChecksAndCount(UID, ["c2", "o0", "c0", "nope", "c2", "dup", "o1"], w.db, async (ids) => {
        w.log.push(`afterPart ${render(ids)}`);
      });
    },
  },
  {
    name: "bulk delete: only ids that are not ours, no write",
    run: (w) => {
      seedAccount(w, 1, 0);
      seedOther(w);
      return w.h.deleteChecksAndCount(UID, ["o0", "o1", "nope"], w.db);
    },
  },
  {
    name: "bulk delete: 230 ids take three transactions",
    run: (w) => {
      seedAccount(w, 120, 60);
      seedOther(w);
      const ids = Array.from({ length: 230 }, (_, i) => (i === 150 ? "o0" : `c${i}`));
      return w.h.deleteChecksAndCount(UID, ids, w.db, async (part) => {
        w.log.push(`afterPart ${part.length} from ${part[0]}`);
      });
    },
  },

  // Enable
  { name: "bulk enable: nothing to enable", run: (w) => w.h.enableChecksWithinLimits(UID, [], enableLimits(5), NOW, w.db) },
  {
    name: "bulk enable: under the cap",
    run: (w) => {
      seedAccount(w, 2, 2);
      seedOther(w);
      return w.h.enableChecksWithinLimits(UID, ["c2", "c3"], enableLimits(5), NOW, w.db, async (part) => {
        w.log.push(`afterPart ${render(part)}`);
      });
    },
  },
  {
    name: "bulk enable: at the cap, refused, nothing written",
    run: (w) => {
      seedAccount(w, 5, 2);
      return w.h.enableChecksWithinLimits(UID, ["c5", "c6"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: over the cap, refused",
    run: (w) => {
      seedAccount(w, 8, 1);
      return w.h.enableChecksWithinLimits(UID, ["c8"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: as many as fit, in the order given",
    run: (w) => {
      seedAccount(w, 3, 4);
      return w.h.enableChecksWithinLimits(UID, ["c6", "c3", "c5", "c4"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: enabled already (probed and not), gone, another account's, repeated",
    run: (w) => {
      seedAccount(w, 2, 2);
      seedOther(w);
      w.fake.put("checks/fresh", { userId: UID, url: urlOf("fresh"), disabled: false, lastChecked: 0, checkFrequency: 5 });
      return w.h.enableChecksWithinLimits(UID, ["c0", "fresh", "nope", "o1", "c2", "c2", "o0"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: none of them disabled, no count and no write",
    run: (w) => {
      seedAccount(w, 2, 0);
      seedOther(w);
      return w.h.enableChecksWithinLimits(UID, ["c0", "c1", "o1", "nope"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: a faster interval is raised to the floor",
    run: (w) => {
      seedAccount(w, 1, 2, { checkFrequency: 1 });
      w.fake.put("checks/nofreq", { userId: UID, url: urlOf("nofreq"), disabled: true });
      return w.h.enableChecksWithinLimits(UID, ["c1", "nofreq", "c2"], enableLimits(10, 15), NOW, w.db);
    },
  },
  {
    name: "bulk enable: a heartbeat check keeps its other fields",
    run: (w) => {
      seedAccount(w, 1, 0);
      w.fake.put("checks/hb", {
        userId: UID, type: "heartbeat", url: "heartbeat://tok", heartbeatToken: "tok", disabled: true, disabledAt: NOW - 86_400_000,
        disabledReason: "manual", lastPingAt: NOW - 7 * 86_400_000, checkFrequency: 60, consecutiveFailures: 4,
        lastFailureTime: NOW - 86_400_000, lastChecked: NOW - 86_400_000, nextCheckAt: NOW + 3_600_000, status: "offline",
      });
      return w.h.enableChecksWithinLimits(UID, ["hb"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: a heartbeat check that reported while paused",
    run: (w) => {
      seedAccount(w, 1, 0);
      w.fake.put("checks/hb", {
        userId: UID, type: "heartbeat", url: "heartbeat://tok", heartbeatToken: "tok", disabled: true, disabledAt: NOW - 86_400_000,
        lastPingAt: NOW - 2_000, checkFrequency: 60, status: "offline",
      });
      return w.h.enableChecksWithinLimits(UID, ["hb"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: no stats doc, the merge creates one",
    run: (w) => {
      seedAccount(w, 1, 1, {}, false);
      return w.h.enableChecksWithinLimits(UID, ["c1"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: legacy dotted keys in the stats doc stay",
    run: (w) => {
      seedAccount(w, 1, 2, {}, false);
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      return w.h.enableChecksWithinLimits(UID, ["c1", "c2"], enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "bulk enable: 230 ids take three transactions, the cap holds across them",
    run: (w) => {
      seedAccount(w, 10, 240);
      seedOther(w);
      const ids = Array.from({ length: 230 }, (_, i) => (i === 120 ? "o1" : `c${i + 5}`));
      return w.h.enableChecksWithinLimits(UID, ids, enableLimits(150), NOW, w.db, async (part) => {
        w.log.push(`afterPart ${part.size}`);
      });
    },
  },
  {
    name: "enable one: under the cap",
    run: (w) => {
      seedAccount(w, 1, 1);
      return w.h.enableCheckWithinLimits(UID, "c1", enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "enable one: at the cap",
    run: (w) => {
      seedAccount(w, 5, 1);
      return w.h.enableCheckWithinLimits(UID, "c5", enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "enable one: another account's check is not found",
    run: (w) => {
      seedAccount(w, 1, 1);
      seedOther(w);
      return w.h.enableCheckWithinLimits(UID, "o1", enableLimits(5), NOW, w.db);
    },
  },
  {
    name: "enable one: parallel calls share the next transaction and fill the last slots in order",
    run: (w) => {
      seedAccount(w, 3, 4);
      return Promise.all(["c3", "c4", "c5", "c6", "c4"].map((id) => w.h.enableCheckWithinLimits(UID, id, enableLimits(5), NOW, w.db)));
    },
  },
];

// These reach the shared client only: they take no `db`.
const sharedOnly: Scenario[] = [
  { name: "get stats: no stats doc", run: (w) => w.h.getUserCheckStats(UID) },
  {
    name: "get stats: complete doc, one read",
    run: (w) => {
      seedAccount(w, 2, 1);
      seedOther(w);
      return w.h.getUserCheckStats(UID);
    },
  },
  {
    name: "get stats: partial doc counts as missing",
    run: (w) => {
      seedAccount(w, 1, 0, {}, false);
      w.fake.put(`user_check_stats/${UID}`, { checkCount: 1, urlHashes: {} });
      return w.h.getUserCheckStats(UID);
    },
  },
  {
    name: "get stats: legacy dotted keys are repaired with update and FieldPath",
    run: (w) => {
      seedAccount(w, 2, 1, {}, false);
      seedOther(w);
      w.fake.put("checks/dup", { userId: UID, url: `${urlOf("c0")}/`, disabled: false });
      w.fake.put("checks/odd", { userId: UID, url: "http://[bad", disabled: false });
      w.fake.put("checks/num", { userId: UID, url: 42, disabled: false });
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      return w.h.getUserCheckStats(UID);
    },
  },
  {
    name: "get stats: legacy dotted keys, no checks left",
    run: (w) => {
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      return w.h.getUserCheckStats(UID);
    },
  },
  {
    name: "get stats: legacy dotted keys on a partial doc are repaired, then it counts as missing",
    run: (w) => {
      seedAccount(w, 1, 0, {}, false);
      w.fake.put(`user_check_stats/${UID}`, { checkCount: 1, [`urlHashes.${hashOf(w.h, urlOf("c0"))}`]: "c0" });
      return w.h.getUserCheckStats(UID);
    },
  },
  {
    name: "get stats: a legacy key with a dot in its hash part",
    run: (w) => {
      seedAccount(w, 1, 0, {}, false);
      w.fake.put(`user_check_stats/${UID}`, stats({ checkCount: 1, "urlHashes.a.b": "x", "urlHashes.": "y" }));
      return w.h.getUserCheckStats(UID);
    },
  },
  {
    name: "find duplicate: hash not in the index, no read",
    run: (w) => {
      seedAccount(w, 1, 0);
      const s = typedStats(w.fake.docs.get(`user_check_stats/${UID}`)!);
      return w.h.findDuplicateCheckId(UID, s, hashOf(w.h, urlOf("n1")));
    },
  },
  {
    name: "find duplicate: no index at all",
    run: (w) => w.h.findDuplicateCheckId(UID, typedStats(stats({ urlHashes: undefined })), "abc"),
  },
  {
    name: "find duplicate: our own check holds the hash",
    run: (w) => {
      seedAccount(w, 2, 0);
      const s = typedStats(structuredClone(w.fake.docs.get(`user_check_stats/${UID}`)!));
      return w.h.findDuplicateCheckId(UID, s, hashOf(w.h, urlOf("c1")));
    },
  },
  {
    name: "find duplicate: the holder is gone, the hash is removed with a merge set",
    run: async (w) => {
      seedAccount(w, 2, 0);
      const hash = hashOf(w.h, urlOf("gone"));
      const doc = w.fake.docs.get(`user_check_stats/${UID}`)!;
      (doc.urlHashes as Doc)[hash] = "gone-check";
      const s = typedStats(structuredClone(doc));
      const found = await w.h.findDuplicateCheckId(UID, s, hash);
      return { found, statsArgument: s };
    },
  },
  {
    name: "find duplicate: the holder belongs to another account",
    run: async (w) => {
      seedAccount(w, 1, 0);
      seedOther(w);
      const hash = hashOf(w.h, urlOf("o0"));
      const doc = w.fake.docs.get(`user_check_stats/${UID}`)!;
      (doc.urlHashes as Doc)[hash] = "o0";
      const s = typedStats(structuredClone(doc));
      const found = await w.h.findDuplicateCheckId(UID, s, hash);
      return { found, statsArgument: s };
    },
  },
  {
    name: "find duplicate: stale hash and no stats doc, the merge creates one",
    run: (w) => w.h.findDuplicateCheckId(UID, typedStats(stats({ urlHashes: { abc: "gone-check" } })), "abc"),
  },
  {
    name: "find duplicate: stale hash beside legacy dotted keys",
    run: (w) => {
      seedAccount(w, 2, 0, {}, false);
      w.fake.put(`user_check_stats/${UID}`, legacyStats(w));
      const s = typedStats(structuredClone(w.fake.docs.get(`user_check_stats/${UID}`)!));
      return w.h.findDuplicateCheckId(UID, s, hashOf(w.h, urlOf("gone")));
    },
  },
  {
    name: "settings edit notice goes to check_edits",
    run: (w) => w.h.notifySettingsEdit(UID),
  },
  {
    name: "hash helpers: nested maps, never dotted keys",
    run: async (w) => ({ set: w.h.urlHashSet("abc", "c1"), remove: w.h.urlHashDelete("abc") }),
  },
];

const scenarios: Scenario[] = [
  ...sharedOnly,
  ...transactional,
  // The same again with a client of their own: nothing may reach the shared one.
  ...transactional.map((s): Scenario => ({ ...s, name: `${s.name} (own client)`, ownClient: true })),
];

const runScenario = async (h: Helpers, shared: object, scenario: Scenario): Promise<ScenarioResult> => {
  const log: string[] = [];
  const sharedFake = new RecordingFirestore("shared", log);
  sharedFake.install(shared);
  const fake = scenario.ownClient ? new RecordingFirestore("own", log) : sharedFake;
  const db = scenario.ownClient ? (fake as unknown as Firestore) : undefined;
  const realNow = Date.now;
  Date.now = () => NOW;
  try {
    const result = await scenario.run({ h, fake, shared: sharedFake, db, log });
    log.push(`result ${render(result)}`);
  } catch (error) {
    log.push(`threw ${(error as { code?: unknown }).code ?? ""} ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    Date.now = realNow;
  }
  return { name: scenario.name, log, state: [...sharedFake.state(), ...(fake === sharedFake ? [] : fake.state())] };
};

/** Run every scenario against this build of check-helpers and its shared client. */
export const runAllScenarios = async (h: Helpers, shared: object): Promise<ScenarioResult[]> => {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) results.push(await runScenario(h, shared, scenario));
  return results;
};

// ── Tests ───────────────────────────────────────────────────────────────────

let cached: Promise<Map<string, ScenarioResult>> | null = null;
const all = (): Promise<Map<string, ScenarioResult>> => {
  cached ??= runAllScenarios(helpers, firestore).then((results) => new Map(results.map((r) => [r.name, r])));
  return cached;
};
const one = async (name: string): Promise<ScenarioResult> => {
  const result = (await all()).get(name);
  assert.ok(result, `no scenario "${name}"`);
  return result;
};
const io = (r: ScenarioResult) => r.log.filter((line) => !line.startsWith("result ") && !line.startsWith("afterPart "));
const h16 = (url: string) => helpers.hashCanonicalUrl(helpers.getCanonicalUrlKey(url));

test("scenario names are unique and none of them throws", async () => {
  const results = await all();
  assert.equal(results.size, scenarios.length);
  for (const r of results.values()) {
    assert.ok(!r.log.some((line) => line.startsWith("threw ")), `${r.name}: ${r.log.at(-1)}`);
  }
});

test("get stats: a complete doc costs one read and no write", async () => {
  const r = await one("get stats: complete doc, one read");
  assert.deepEqual(io(r), ["shared db get user_check_stats/u1"]);
  assert.match(r.log.at(-1)!, /^result \{"checkCount": 3, /);
  assert.deepEqual(io(await one("get stats: no stats doc")), ["shared db get user_check_stats/u1"]);
  assert.equal((await one("get stats: no stats doc")).log.at(-1), "result null");
});

test("get stats: the legacy repair is update() with FieldPath arguments, the map first", async () => {
  const r = await one("get stats: legacy dotted keys are repaired with update and FieldPath");
  const c0 = h16(urlOf("c0"));
  const c1 = h16(urlOf("c1"));
  const c2 = h16(urlOf("c2"));
  const deleted = h16(urlOf("deleted"));
  assert.deepEqual(io(r), [
    "shared db get user_check_stats/u1",
    'shared db query checks where userId == "u1" select ["url"]',
    "shared db update user_check_stats/u1 " +
      `FieldPath(["urlHashes"]), {"${c0}": "dup", "${c1}": "c1", "${c2}": "c2"}, ` +
      `FieldPath(["urlHashes.${c1}"]), <delete>, FieldPath(["urlHashes.${deleted}"]), <delete>`,
  ]);
  // The map is replaced whole and the literal fields are gone.
  const stored = r.state.find((line) => line.startsWith("shared user_check_stats/u1 ="))!;
  assert.ok(!stored.includes('"urlHashes.'), stored);
  assert.ok(stored.includes(`"urlHashes": {"${c0}": "dup", "${c1}": "c1", "${c2}": "c2"}`), stored);
  assert.match(r.log.at(-1)!, /^result \{"checkCount": 3, /);
});

test("get stats: a partial legacy doc is still repaired, and then counts as missing", async () => {
  const r = await one("get stats: legacy dotted keys on a partial doc are repaired, then it counts as missing");
  assert.equal(io(r).length, 3);
  assert.match(io(r)[2], /^shared db update user_check_stats\/u1 FieldPath\(\["urlHashes"\]\), /);
  assert.equal(r.log.at(-1), "result null");
});

test("find duplicate: a stale hash is removed with set merge and a nested map", async () => {
  const hash = h16(urlOf("gone"));
  const r = await one("find duplicate: the holder is gone, the hash is removed with a merge set");
  assert.deepEqual(io(r), [
    "shared db get checks/gone-check",
    `shared db set user_check_stats/u1 {"urlHashes": {"${hash}": <delete>}} {"merge": true}`,
  ]);
  assert.match(r.log.at(-1)!, /^result \{"found": null, /);
  assert.ok(!r.log.at(-1)!.includes(hash), "the hash is dropped from the caller's stats too");
  assert.ok(!r.state.join("\n").includes(hash));

  const other = await one("find duplicate: the holder belongs to another account");
  assert.equal(io(other).length, 2);
  assert.match(io(other)[1], /^shared db set user_check_stats\/u1 \{"urlHashes": \{"[0-9a-f]{16}": <delete>\}\} \{"merge": true\}$/);

  const own = await one("find duplicate: our own check holds the hash");
  assert.deepEqual(io(own), ["shared db get checks/c1"]);
  assert.equal(own.log.at(-1), 'result "c1"');
  assert.deepEqual(io(await one("find duplicate: hash not in the index, no read")), []);
});

test("create: the stats doc is read through the transaction and merged with a nested map", async () => {
  const r = await one("create: one check, under the cap");
  const lines = io(r);
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.slice(0, 2), ["shared tx begin", "shared tx get user_check_stats/u1"]);
  assert.equal(
    lines[2],
    `shared tx set checks/n1 {"url": "${urlOf("n1")}", "userId": "u1", "disabled": false, "createdAt": ${NOW}, "orderIndex": 3000} <undefined>`,
  );
  assert.equal(
    lines[3],
    `shared tx set user_check_stats/u1 {"checkCount": 3, "maxOrderIndex": 3000, "lastCheckAddedAt": ${NOW}, ` +
      '"checksAddedLastMinute": 1, "checksAddedLastHour": 1, "checksAddedLastDay": 1, ' +
      `"lastMinuteWindowStart": ${MINUTE}, "lastHourWindowStart": ${HOUR}, "lastDayWindowStart": ${DAY}, ` +
      `"urlHashes": {"${h16(urlOf("n1"))}": "n1"}} {"merge": true}`,
  );
  assert.equal(lines[4], "shared tx commit 2");
});

test("create: without a stats doc the recount query runs outside the transaction, on the same client", async () => {
  const r = await one("create: no stats doc, the recount index is written whole (own client)");
  const lines = io(r);
  assert.deepEqual(lines.slice(0, 3), [
    "own tx begin",
    "own tx get user_check_stats/u1",
    'own db query checks where userId == "u1" select ["orderIndex", "createdAt", "url"]',
  ]);
  assert.match(lines[4], /^own tx set user_check_stats\/u1 \{"checkCount": 4, .*\} \{"merge": true\}$/);
  for (const id of ["c0", "c1", "c2", "n1"]) assert.ok(lines[4].includes(`"${h16(urlOf(id))}": "${id}"`));
});

test("create: refused at and over the cap, and a duplicate, write nothing", async () => {
  for (const name of [
    "create: one check at the cap is refused",
    "create: one check over the cap is refused",
    "create: several checks, one more than fits, all refused",
    "create: url already in the index is a duplicate, nothing written",
  ]) {
    assert.deepEqual(io(await one(name)), ["shared tx begin", "shared tx get user_check_stats/u1", "shared tx commit 0"], name);
  }
  assert.match((await one("create: one check at the cap is refused")).log.at(-1)!, /^result \{"status": "refused", "reason": "cap", /);
  assert.match(
    (await one("create: url already in the index is a duplicate, nothing written")).log.at(-1)!,
    /"duplicateIds": Set\("n1"\)\}$/,
  );
});

test("delete: checks are read with tx.getAll in the order given, then one merge on the stats doc", async () => {
  const r = await one("bulk delete: own, repeated, gone, another account's and duplicate urls");
  assert.deepEqual(io(r), [
    "shared tx begin",
    "shared tx getAll checks/c2, checks/o0, checks/c0, checks/nope, checks/dup, checks/o1",
    "shared tx delete checks/c2",
    "shared tx delete checks/c0",
    "shared tx delete checks/dup",
    `shared tx set user_check_stats/u1 {"checkCount": <increment -3>, "urlHashes": {"${h16(urlOf("c2"))}": <delete>, "${h16(urlOf("c0"))}": <delete>}} {"merge": true}`,
    "shared tx commit 4",
  ]);
  assert.equal(
    r.log.at(-1),
    'result Map("c2" => "deleted", "o0" => "not_found", "c0" => "deleted", "nope" => "not_found", "dup" => "deleted", "o1" => "not_found")',
  );
  // The other account is untouched.
  assert.ok(r.state.some((line) => line.startsWith("shared checks/o0 =")));

  const none = await one("bulk delete: only ids that are not ours, no write");
  assert.deepEqual(io(none), ["shared tx begin", "shared tx getAll checks/o0, checks/o1, checks/nope", "shared tx commit 0"]);

  const noHash = await one("delete: a check with an unreadable url frees no hash");
  assert.equal(io(noHash)[3], 'shared tx set user_check_stats/u1 {"checkCount": <increment -1>} {"merge": true}');
});

test("enable: stats doc first in tx.getAll, the count outside the transaction, update per check", async () => {
  const r = await one("bulk enable: as many as fit, in the order given (own client)");
  const update = (id: string) =>
    `own tx update checks/${id} {"disabled": false, "updatedAt": ${NOW}, "disabledAt": null, "disabledReason": null, ` +
    `"consecutiveFailures": 0, "lastFailureTime": null, "lastChecked": 0, "nextCheckAt": ${NOW}, "status": "unknown"}`;
  assert.deepEqual(io(r), [
    "own tx begin",
    "own tx getAll user_check_stats/u1, checks/c6, checks/c3, checks/c5, checks/c4",
    'own db count checks where userId == "u1" where disabled == false',
    update("c6"),
    update("c3"),
    `own tx set user_check_stats/u1 {"lastCheckEnabledAt": ${NOW}} {"merge": true}`,
    "own tx commit 3",
  ]);
  assert.equal(
    r.log.at(-1),
    'result Map("c6" => {"status": "enabled", "raisedInterval": null}, "c3" => {"status": "enabled", "raisedInterval": null}, ' +
      '"c5" => {"status": "refused", "enabledCount": 5}, "c4" => {"status": "refused", "enabledCount": 5})',
  );
});

test("enable: at the cap nothing is written, and with nothing disabled nothing is counted", async () => {
  assert.deepEqual(io(await one("bulk enable: at the cap, refused, nothing written")), [
    "shared tx begin",
    "shared tx getAll user_check_stats/u1, checks/c5, checks/c6",
    'shared db count checks where userId == "u1" where disabled == false',
    "shared tx commit 0",
  ]);
  const none = await one("bulk enable: none of them disabled, no count and no write");
  assert.deepEqual(io(none), [
    "shared tx begin",
    "shared tx getAll user_check_stats/u1, checks/c0, checks/c1, checks/o1, checks/nope",
    "shared tx commit 0",
  ]);
  assert.ok(none.log.at(-1)!.includes('"o1" => {"status": "not_found"}'));
});

test("enable: a heartbeat forgets an overdue ping and keeps one that came in while paused", async () => {
  const update = async (name: string) => io(await one(name)).find((line) => line.startsWith("shared tx update checks/hb "))!;
  const old = await update("bulk enable: a heartbeat check keeps its other fields");
  assert.ok(old.endsWith('"status": "unknown", "lastPingAt": null}'), old);
  const fresh = await update("bulk enable: a heartbeat check that reported while paused");
  assert.ok(fresh.endsWith('"status": "unknown"}'), fresh);
});

test("enable: a raised interval rides the same update", async () => {
  const r = await one("bulk enable: a faster interval is raised to the floor");
  const updates = io(r).filter((line) => line.startsWith("shared tx update "));
  assert.equal(updates.length, 3);
  for (const line of updates) assert.ok(line.endsWith('"status": "unknown", "checkFrequency": 15}'), line);
  const kept = io(await one("bulk enable: under the cap")).filter((line) => line.startsWith("shared tx update "));
  assert.equal(kept.length, 2);
  for (const line of kept) assert.ok(line.endsWith('"status": "unknown"}'), line);
});

test("a client handed in is the only one used", async () => {
  const results = await all();
  let own = 0;
  for (const r of results.values()) {
    if (!r.name.endsWith("(own client)")) continue;
    own++;
    assert.ok(r.log.every((line) => !line.startsWith("shared ")), r.name);
    assert.ok(r.state.every((line) => !line.startsWith("shared ")), r.name);
  }
  assert.equal(own, transactional.length);
});

test("no merge set on the stats doc ever names a dotted urlHashes key", async () => {
  for (const r of (await all()).values()) {
    for (const line of r.log) {
      // The whole-doc set of initialize is left out: it copies a stored doc, legacy fields included.
      if (!/ (db|tx) set user_check_stats\//.test(line) || !line.endsWith(' {"merge": true}')) continue;
      const payload = line.slice(line.indexOf("{"));
      assert.ok(!payload.includes('"urlHashes.'), `${r.name}: ${line}`);
    }
  }
});

test("the hash helpers build nested maps", () => {
  assert.equal(render(helpers.urlHashSet("abc", "c1")), '{"urlHashes": {"abc": "c1"}}');
  assert.equal(render(helpers.urlHashDelete("abc")), '{"urlHashes": {"abc": <delete>}}');
});
