import { useEffect, useState } from 'react';
import { collection, onSnapshot, query, type FirestoreError } from 'firebase/firestore';
import { toast } from 'sonner';
import { db } from '@/firebase';
import type { SystemNotification } from '@/hooks/useNotifications';

/**
 * Live list of every system notification, active or not, newest first.
 * For the admin table. Reads only: toggling and deleting go through the
 * callables.
 */
export function useAdminNotifications() {
  const [notifications, setNotifications] = useState<SystemNotification[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    // Query all notifications and sort client-side to avoid an index requirement.
    // This works even when the collection is empty or the index isn't deployed yet.
    const q = query(collection(db, 'system_notifications'));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const notifs = snapshot.docs
          .map((doc) => {
            const data = doc.data();
            return {
              id: doc.id,
              ...data,
              createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
            } as SystemNotification;
          })
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)); // Sort client-side
        setNotifications(notifs);
        setLoading(false);
      },
      (error: FirestoreError) => {
        console.error('Error fetching notifications:', error);
        // Only show error if it's not a permission/index issue that might resolve
        if (error?.code !== 'permission-denied' && error?.code !== 'failed-precondition') {
          toast.error(`Failed to fetch notifications: ${error?.message || 'Unknown error'}`);
        } else if (error?.code === 'failed-precondition') {
          console.warn('Firestore index may be required. Deploy with: firebase deploy --only firestore:indexes');
        }
        setLoading(false);
      },
    );

    return () => unsubscribe();
  }, []);

  return { notifications, loading };
}
