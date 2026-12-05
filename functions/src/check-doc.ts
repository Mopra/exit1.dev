import type { Website } from "./types";

/**
 * Build a check from its Firestore document.
 *
 * The document id is not part of `doc.data()`, so a bare
 * `doc.data() as Website` has `id === undefined` while the type says string.
 * The alert path keys on the id: the fresh "is it still enabled" read, the
 * per-check webhook and email filters and the throttle keys. A check without
 * its id fails that read open, misses every per-check filter and shares one
 * throttle slot with every other check of the same user.
 *
 * Kept free of Firebase imports so it can be unit tested.
 */
export function checkFromDoc(doc: { id: string; data(): unknown }): Website {
  return { ...(doc.data() as Website), id: doc.id };
}
