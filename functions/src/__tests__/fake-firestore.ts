// A small in-memory stand-in for the Admin SDK's Firestore, enough to run the
// real callables without a network. Only what they use is here.

type Doc = Record<string, unknown>;
// A field that is not a string is FieldPath.documentId().
type Filter = [field: unknown, op: string, value: unknown];

export class FakeFirestore {
  readonly data = new Map<string, Map<string, Doc>>();
  /** Collections read since the last clear, in order. */
  readonly reads: string[] = [];
  /** select() field lists, by collection. */
  readonly selects: Array<{ collection: string; fields: string[] }> = [];
  private nextId = 1;

  put(collection: string, id: string, doc: Doc): void {
    if (!this.data.has(collection)) this.data.set(collection, new Map());
    this.data.get(collection)!.set(id, structuredClone(doc));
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
  }

  /** Replace the methods of the real client, which every module shares. */
  install(target: object): void {
    Object.assign(target, {
      collection: (name: string) => this.collection(name),
      getAll: (...refs: Array<{ get(): unknown }>) => Promise.all(refs.map((r) => r.get())),
      batch: () => this.batch(),
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        const writes = this.batch();
        const tx = {
          get: (source: { get(): unknown }) => source.get(),
          set: writes.set, update: writes.update, delete: writes.delete,
        };
        const result = await fn(tx);
        await writes.commit();
        return result;
      },
    });
  }

  private batch() {
    type Ref = { set(d: Doc, o?: unknown): unknown; update(d: Doc): unknown; delete(): unknown };
    const ops: Array<() => unknown> = [];
    return {
      set: (ref: Ref, doc: Doc, options?: unknown) => { ops.push(() => ref.set(doc, options)); },
      update: (ref: Ref, doc: Doc) => { ops.push(() => ref.update(doc)); },
      delete: (ref: Ref) => { ops.push(() => ref.delete()); },
      commit: async () => { for (const op of ops) await op(); },
    };
  }

  private snapshot(collection: string, id: string, fields?: string[]) {
    const doc = this.peek(collection, id);
    const shown = doc && fields ? Object.fromEntries(Object.entries(doc).filter(([k]) => fields.includes(k))) : doc;
    return { id, exists: !!doc, ref: this.doc(collection, id), data: () => (shown ? structuredClone(shown) : undefined) };
  }

  private doc(collection: string, id: string) {
    return {
      id,
      collection: (sub: string) => this.collection(`${collection}/${id}/${sub}`),
      get: async () => {
        this.reads.push(collection);
        return this.snapshot(collection, id);
      },
      set: async (doc: Doc, options?: { merge?: boolean }) =>
        this.put(collection, id, options?.merge ? { ...this.peek(collection, id), ...doc } : doc),
      update: async (doc: Doc) => this.put(collection, id, { ...this.peek(collection, id), ...doc }),
      delete: async () => { this.data.get(collection)?.delete(id); },
    };
  }

  private collection(name: string) {
    return {
      doc: (id?: string) => this.doc(name, id ?? `auto${this.nextId++}`),
      ...this.query(name, []),
    };
  }

  private query(name: string, filters: Filter[], fields?: string[]): Record<string, unknown> {
    const matches = (id: string, doc: Doc) => filters.every(([field, op, value]) => {
      const v = (typeof field === "string" ? doc[field] : id) as string;
      if (op === "==") return v === value;
      if (op === "in") return (value as unknown[]).includes(v);
      if (op === ">=") return v !== undefined && v >= (value as string);
      if (op === "<=") return v !== undefined && v <= (value as string);
      if (op === "<") return v !== undefined && v < (value as string);
      throw new Error(`fake firestore: operator ${op} is not supported`);
    });
    return {
      where: (field: unknown, op: string, value: unknown) => this.query(name, [...filters, [field, op, value]], fields),
      select: (...names: string[]) => {
        this.selects.push({ collection: name, fields: names });
        return this.query(name, filters, names);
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
