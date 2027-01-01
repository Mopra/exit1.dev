// Stores the result of a domain lookup. Apart from checks-repo.ts because it is
// a transaction: the decision to tell the owner something is made on what is
// stored at that moment, so two lookups at once can never both tell it.
import { firestore } from "./init";
import { checkFromDoc } from "./check-doc";
import { checkRef, type CheckFields } from "./checks-repo";
import type { Website } from "./types";

/**
 * Read the check, let `decide` choose the fields to write, and write them, as
 * one step. Null from `decide` writes nothing. Answers what `decide` put in
 * `result`, or null. One read and at most one write; `decide` may run again
 * when somebody else changed the check meanwhile, so it must not send anything.
 */
export function storeDomainLookup<T>(
  checkId: string,
  decide: (stored: Website) => { fields: CheckFields; result: T } | null,
): Promise<T | null> {
  return firestore.runTransaction(async (tx) => {
    const ref = checkRef(checkId);
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const decision = decide(checkFromDoc(snap as FirebaseFirestore.QueryDocumentSnapshot));
    if (!decision) return null;
    tx.update(ref, decision.fields);
    return decision.result;
  });
}
