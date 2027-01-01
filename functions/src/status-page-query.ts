// One status page for its owner, for the public API. Read only.
//
// The snapshot itself comes from getStatusPageSnapshot, run as the owner, so
// its caches, the heartbeat token mask and the maintenance rules are the same
// ones the page uses. Pages of other accounts answer null, public or not.
import { firestore } from "./init";
import { getStatusPageSnapshot, type SnapshotEntry } from "./status-pages";

export interface OwnStatusPage {
  id: string;
  name: string | null;
  visibility: string;
  checks: SnapshotEntry[];
}

/**
 * Reads: 1 when the page is not the caller's. Otherwise 1 plus the snapshot:
 * 1 on a memo hit, 2 on a shared hit, 2 + N check docs (50 at most) on a miss,
 * and at most once an hour per page the uptime query behind getCachedUptimeMap.
 */
export async function getOwnStatusPage(statusPageId: string, userId: string): Promise<OwnStatusPage | null> {
  const doc = await firestore.collection('status_pages').doc(statusPageId).get();
  const page = doc.data() as { userId?: string; name?: unknown; visibility?: unknown } | undefined;
  if (!doc.exists || !page || page.userId !== userId) return null;

  const request = { data: { statusPageId }, auth: { uid: userId } } as unknown as Parameters<typeof getStatusPageSnapshot.run>[0];
  const snapshot = await getStatusPageSnapshot.run(request);
  return {
    id: statusPageId,
    name: typeof page.name === 'string' ? page.name : null,
    visibility: page.visibility === 'public' ? 'public' : 'private',
    checks: snapshot.data.checks,
  };
}
