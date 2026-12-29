import { useEffect } from 'react';
import { doc, onSnapshot, updateDoc } from 'firebase/firestore';
import { db } from '@/firebase';
import type { CustomLayoutConfig, StatusPage } from '@/types';
import { useStableCallback } from './useStableCallback';

const STATUS_PAGES = 'status_pages';

/**
 * What the `status_pages/{id}` listener reports, in the order it happens:
 * `no-id` or `subscribing` when the effect starts, then one of the others
 * on every snapshot or listener error.
 */
export type StatusPageDocEvent =
  | { type: 'no-id' }
  | { type: 'subscribing' }
  | { type: 'found'; statusPage: StatusPage }
  | { type: 'missing' }
  | { type: 'error'; permissionDenied: boolean };

/**
 * Query: live listener on one status page document. Reads only.
 *
 * One `onSnapshot` per `statusPageId`, unsubscribed on unmount and when the
 * id changes. `onEvent` may be a new function on every render: only the
 * latest one is called and it never causes a new subscription. Events are
 * delivered synchronously, so the caller's state updates batch as one render.
 */
export function useStatusPageDocListener(
  statusPageId: string | null,
  onEvent: (event: StatusPageDocEvent) => void,
): void {
  const emit = useStableCallback(onEvent);

  useEffect(() => {
    if (!statusPageId) {
      emit({ type: 'no-id' });
      return;
    }

    emit({ type: 'subscribing' });

    const docRef = doc(db, STATUS_PAGES, statusPageId);
    const unsubscribe = onSnapshot(
      docRef,
      (snapshot) => {
        if (snapshot.exists()) {
          emit({
            type: 'found',
            statusPage: { id: snapshot.id, ...(snapshot.data() as Omit<StatusPage, 'id'>) },
          });
        } else {
          emit({ type: 'missing' });
        }
      },
      (error) => {
        emit({
          type: 'error',
          permissionDenied: (error as { code?: string })?.code === 'permission-denied',
        });
      },
    );

    return () => unsubscribe();
  }, [statusPageId, emit]);
}

/**
 * Command: save the custom widget layout of a status page. One `updateDoc`
 * on `status_pages/{id}`. Returns nothing; the listener above delivers the
 * new document.
 */
export async function saveStatusPageCustomLayout(
  statusPageId: string,
  customLayout: CustomLayoutConfig,
): Promise<void> {
  await updateDoc(doc(db, STATUS_PAGES, statusPageId), {
    customLayout,
    updatedAt: Date.now(),
  });
}
