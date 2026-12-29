import { useEffect, useRef, useState } from 'react';
import { collection, onSnapshot, orderBy, query, where } from 'firebase/firestore';
import { db } from '@/firebase';
import type { WebhookSettings } from '@/api/types';
import { useStableCallback } from './useStableCallback';

const WEBHOOKS = 'webhooks';

/**
 * Live list of the account's webhooks and integrations, newest first.
 * Reads only: every write goes through the callables.
 *
 * The listener is dropped while the tab is hidden and opened again when it
 * is shown, to save Firestore reads. `onSnapshotData` runs in the same
 * snapshot callback as the state update, so the caller's own state changes
 * land in the same render. It may change identity freely: the listener only
 * follows `accountId`.
 */
export function useWebhooksData(
  accountId: string | null | undefined,
  onSnapshotData?: (webhooks: WebhookSettings[]) => void,
) {
  const [webhooks, setWebhooks] = useState<WebhookSettings[]>([]);
  const unsubscribeRef = useRef<(() => void) | null>(null);
  const notify = useStableCallback(onSnapshotData);

  useEffect(() => {
    if (!accountId) return;

    const subscribe = () => {
      const q = query(
        collection(db, WEBHOOKS),
        where('userId', '==', accountId),
        orderBy('createdAt', 'desc')
      );
      return onSnapshot(q, (snapshot) => {
        const webhookData = snapshot.docs.map(doc => ({
          id: doc.id,
          ...doc.data()
        })) as WebhookSettings[];
        setWebhooks(webhookData);
        notify(webhookData);
      });
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (unsubscribeRef.current) {
          unsubscribeRef.current();
          unsubscribeRef.current = null;
        }
      } else if (!unsubscribeRef.current) {
        unsubscribeRef.current = subscribe();
      }
    };

    unsubscribeRef.current = subscribe();
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (unsubscribeRef.current) {
        unsubscribeRef.current();
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [accountId, notify]);

  return { webhooks };
}
