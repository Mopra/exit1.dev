import type { Query, QueryDocumentSnapshot, QuerySnapshot } from "firebase-admin/firestore";

/**
 * Walk a whole Firestore query in pages of a fixed size.
 *
 * For sweeps that must reach every document: a single query with a limit
 * silently leaves out whatever lies past it. Each document is read once, and
 * only one page is held in memory at a time. The cursor is the last document,
 * so it carries the query's own order (filter field, then id) and never skips
 * or repeats. A failed page throws, so a cut-short sweep is never mistaken for
 * a complete one.
 */
export async function* pagedDocs(
  query: Pick<Query, "limit">,
  pageSize: number,
): AsyncGenerator<QueryDocumentSnapshot[], void, void> {
  let after: QueryDocumentSnapshot | null = null;
  for (;;) {
    const page: Query = query.limit(pageSize);
    const snapshot: QuerySnapshot = await (after ? page.startAfter(after) : page).get();
    const docs = snapshot.docs;
    if (docs.length > 0) yield docs;
    if (docs.length < pageSize) return;
    after = docs[docs.length - 1];
  }
}

/**
 * Run `task` over every item, at most `limit` at a time. A slow item holds up
 * one slot, not the whole group it started with: a certificate probe that times
 * out takes 10 seconds, and in fixed groups of 20 those waits add up.
 */
export async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const slot = async (): Promise<void> => {
    while (next < items.length) await task(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, slot));
}
