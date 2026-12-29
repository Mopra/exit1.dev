// A small in-memory stand-in for the Admin SDK's Firestore, enough to run the
// real callables without a network. Only what they use is here.

type Doc = Record<string, unknown>;
// A field that is not a string is FieldPath.documentId().
type Filter = [field: unknown, op: string, value: unknown];

const isMap = (v: unknown): v is Doc =>
  !!v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;

/**
 * What a write leaves behind. FieldValue sentinels are told apart by class
 * name. With `deep`, maps are merged key by key, as set() with merge does.
 */
const applyWrite = (target: Doc, patch: Doc, deep: boolean): Doc => {
  const out = { ...target };
  for (const [key, value] of Object.entries(patch)) {
    const sentinel = value && typeof value === "object" ? value.constructor.name : "";
    if (sentinel === "DeleteTransform") delete out[key];
    else if (sentinel === "NumericIncrementTransform") {
      out[key] = Number(out[key] ?? 0) + Number((value as { operand: number }).operand);
    } else if (sentinel === "ArrayRemoveTransform") {
      const gone = (value as { elements: unknown[] }).elements;
      out[key] = (Array.isArray(out[key]) ? (out[key] as unknown[]) : []).filter((v) => !gone.includes(v));
    } else if (isMap(value)) out[key] = applyWrite(deep && isMap(out[key]) ? (out[key] as Doc) : {}, value, deep);
    else out[key] = value;
  }
  return out;
};

export class FakeFirestore {
  readonly data = new Map<string, Map<string, Doc>>();
  /** Collections read since the last clear, in order. */
  readonly reads: string[] = [];
  /** select() field lists, by collection. */
  readonly selects: Array<{ collection: string; fields: string[] }> = [];
  private nextId = 1;
  /** Bumped on every write, so a transaction can see that what it read has changed. */
  private readonly versions = new Map<string, number>();
  private interruption: { collection: string; run: () => Promise<unknown> } | null = null;

  /** Run something once, right before the next commit that touches this collection: someone else gets there first. */
  beforeNextCommitTo(collection: string, run: () => Promise<unknown>): void {
    this.interruption = { collection, run };
  }

  private touch(collection: string): void {
    this.versions.set(collection, (this.versions.get(collection) ?? 0) + 1);
  }

  put(collection: string, id: string, doc: Doc): void {
    if (!this.data.has(collection)) this.data.set(collection, new Map());
    this.data.get(collection)!.set(id, structuredClone(doc));
    this.touch(collection);
  }

  peek(collection: string, id: string): Doc | undefined {
    return this.data.get(collection)?.get(id);
  }

  ids(collection: string): string[] {
    return [...(this.data.get(collection)?.keys() ?? [])];
  }

  reset(): void {
    this.data.clear();
    this.reads.length = 0;
    this.selects.length = 0;
    this.interruption = null;
  }

  /** Replace the methods of the real client, which every module shares. */
  install(target: object): void {
    Object.assign(target, {
      collection: (name: string) => this.collection(name),
      doc: (path: string) => this.doc(path.slice(0, path.lastIndexOf("/")), path.slice(path.lastIndexOf("/") + 1)),
      getAll: (...args: Array<{ get(fields?: string[]): unknown } | { fieldMask: string[] }>) => {
        const options = args.find((a): a is { fieldMask: string[] } => "fieldMask" in a);
        return Promise.all(args.flatMap((a) => ("get" in a ? [a.get(options?.fieldMask)] : [])));
      },
      batch: () => this.batch(),
      // Like the real one: when something the transaction read was changed before it commits, it runs again.
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        for (let attempt = 0; attempt < 5; attempt++) {
          const writes = this.batch();
          const seen = new Map<string, number>();
          const result = await fn({
            get: (source: { collectionName: string; get(): unknown }) => {
              seen.set(source.collectionName, this.versions.get(source.collectionName) ?? 0);
              return source.get();
            },
            getAll: (...refs: Array<{ collectionName: string; get(): unknown }>) => {
              for (const ref of refs) seen.set(ref.collectionName, this.versions.get(ref.collectionName) ?? 0);
              return Promise.all(refs.map((ref) => ref.get()));
            },
            set: writes.set, update: writes.update, delete: writes.delete,
          });
          await writes.interrupt();
          if ([...seen].some(([name, version]) => (this.versions.get(name) ?? 0) !== version)) continue;
          writes.apply();
          return result;
        }
        throw new Error("fake firestore: transaction kept conflicting");
      },
    });
  }

  private batch() {
    interface Ref { collectionName: string; id: string }
    const ops: Array<{ collection: string; run: () => void }> = [];
    const add = (ref: Ref, run: () => void) => { ops.push({ collection: ref.collectionName, run }); };
    const interrupt = async () => {
      const hook = this.interruption;
      if (!hook || !ops.some((op) => op.collection === hook.collection)) return;
      this.interruption = null;
      await hook.run();
    };
    const apply = () => ops.forEach((op) => op.run());
    return {
      set: (ref: Ref, doc: Doc, options?: { merge?: boolean }) => add(ref, () => this.write(ref.collectionName, ref.id, doc, options?.merge, true)),
      update: (ref: Ref, doc: Doc) => add(ref, () => this.write(ref.collectionName, ref.id, doc, true)),
      delete: (ref: Ref) => add(ref, () => this.remove(ref.collectionName, ref.id)),
      interrupt,
      apply,
      commit: async () => { await interrupt(); apply(); },
    };
  }

  /** `deep` is set() with merge: maps are merged. update() replaces them. */
  private write(collection: string, id: string, doc: Doc, merge?: boolean, deep = false): void {
    this.put(collection, id, applyWrite(merge ? this.peek(collection, id) ?? {} : {}, doc, deep && !!merge));
  }

  private remove(collection: string, id: string): void {
    this.data.get(collection)?.delete(id);
    this.touch(collection);
  }

  private snapshot(collection: string, id: string, fields?: string[]) {
    const doc = this.peek(collection, id);
    const shown = doc && fields ? Object.fromEntries(Object.entries(doc).filter(([k]) => fields.includes(k))) : doc;
    return { id, exists: !!doc, ref: this.doc(collection, id), data: () => (shown ? structuredClone(shown) : undefined), get: (field: string) => shown?.[field] };
  }

  private doc(collection: string, id: string) {
    return {
      id,
      collectionName: collection,
      collection: (sub: string) => this.collection(`${collection}/${id}/${sub}`),
      get: async (fields?: string[]) => {
        this.reads.push(collection);
        return this.snapshot(collection, id, fields);
      },
      set: async (doc: Doc, options?: { merge?: boolean }) => this.write(collection, id, doc, options?.merge, true),
      update: async (doc: Doc) => this.write(collection, id, doc, true),
      delete: async () => this.remove(collection, id),
    };
  }

  private collection(name: string) {
    return {
      doc: (id?: string) => this.doc(name, id ?? `auto${this.nextId++}`),
      add: async (doc: Doc) => {
        const ref = this.doc(name, `auto${this.nextId++}`);
        this.write(name, ref.id, doc);
        return ref;
      },
      ...this.query(name, []),
    };
  }

  private query(name: string, filters: Filter[], fields?: string[]): Record<string, unknown> {
    const matches = (id: string, doc: Doc) => filters.every(([field, op, value]) => {
      const v = (typeof field === "string" ? doc[field] : id) as string;
      if (op === "==") return v === value;
      if (op === "in") return (value as unknown[]).includes(v);
      if (op === "array-contains") return Array.isArray(v) && (v as unknown[]).includes(value);
      if (op === ">=") return v !== undefined && v >= (value as string);
      if (op === "<=") return v !== undefined && v <= (value as string);
      if (op === "<") return v !== undefined && v < (value as string);
      throw new Error(`fake firestore: operator ${op} is not supported`);
    });
    return {
      collectionName: name,
      where: (field: unknown, op: string, value: unknown) => this.query(name, [...filters, [field, op, value]], fields),
      select: (...names: string[]) => {
        this.selects.push({ collection: name, fields: names });
        return this.query(name, filters, names);
      },
      orderBy: () => this.query(name, filters, fields), // documents come in the order they were put
      limit: (max: number) => {
        const inner = this.query(name, filters, fields) as { get: () => Promise<{ docs: unknown[] }> };
        return { ...inner, get: async () => {
          const docs = (await inner.get()).docs.slice(0, max);
          return { docs, size: docs.length, empty: docs.length === 0 };
        } };
      },
      get: async () => {
        this.reads.push(name);
        const docs = [...(this.data.get(name) ?? new Map<string, Doc>())]
          .filter(([id, doc]) => matches(id, doc))
          .map(([id]) => this.snapshot(name, id, fields));
        return { docs, size: docs.length, empty: docs.length === 0 };
      },
    };
  }
}
