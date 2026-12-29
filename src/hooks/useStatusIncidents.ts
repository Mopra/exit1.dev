import { useEffect, useState } from 'react';
import { collection, limit, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { toast } from 'sonner';
import { db } from '@/firebase';
import type { StatusPageIncidentDoc } from '@/types';

export type StatusIncidentRow = StatusPageIncidentDoc & { id: string };

const INCIDENTS = 'status_page_incidents';

/**
 * Live list of one status page's incidents, newest first, at most 100.
 * Listens only while `enabled` (the sheet is open) and both ids are known.
 * Reads only: every write goes through manageStatusPageIncident.
 */
export function useStatusIncidents(enabled: boolean, statusPageId: string | null, ownerId: string | null) {
  const [incidents, setIncidents] = useState<StatusIncidentRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!enabled || !statusPageId || !ownerId) return;
    setLoading(true);
    const q = query(
      collection(db, INCIDENTS),
      where('userId', '==', ownerId),
      where('statusPageId', '==', statusPageId),
      orderBy('startedAt', 'desc'),
      limit(100),
    );
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        setIncidents(snapshot.docs.map((d) => ({ id: d.id, ...(d.data() as StatusPageIncidentDoc) })));
        setLoading(false);
      },
      (error) => {
        console.error('[IncidentManager] Failed to load incidents:', error);
        toast.error('Failed to load incidents');
        setLoading(false);
      },
    );
    return () => unsubscribe();
  }, [enabled, statusPageId, ownerId]);

  return { incidents, loading };
}
