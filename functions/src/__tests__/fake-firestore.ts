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
      set: (ref: Ref, doc: Doc, options?: { merge?: boolean }) => add(ref, () => this.write(ref.collectionName, ref.id, doc, options?.merge)),
      update: (ref: Ref, doc: Doc) => add(ref, () => this.write(ref.collectionName, ref.id, doc, true)),
      delete: (ref: Ref) => add(ref, () => this.remove(ref.collectionName, ref.id)),
      interrupt,
      apply,
      commit: async () => { await interrupt(); apply(); },
    };
  }

  private write(collection: string, id: string, doc: Doc, merge?: boolean): void {
    this.put(collection, id, merge ? { ...this.peek(collection, id), ...doc } : doc);
  }

  private remove(collection: string, id: string): void {
    this.data.get(collection)?.delete(id);
    this.touch(collection);
  }

  private snapshot(collection: string, id: string, fields?: string[]) {
    const doc = this.peek(collection, id);
    const shown = doc && fields ? Object.fromEntries(Object.entries(doc).filter(([k]) => fields.includes(k))) : doc;
    return { id, exists: !!doc, ref: this.doc(collection, id), data: () => (shown ? structuredClone(shown) : undefined) };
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
      set: async (doc: Doc, options?: { merge?: boolean }) => this.write(collection, id, doc, options?.merge),
      update: async (doc: Doc) => this.write(collection, id, doc, true),
      delete: async () => this.remove(collection, id),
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
      collectionName: name,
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
