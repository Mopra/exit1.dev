import { useEffect, useState } from 'react';
import { addDoc, collection, deleteDoc, doc, onSnapshot, orderBy, query, updateDoc, where } from 'firebase/firestore';
import { toast } from 'sonner';
import { db } from '@/firebase';
import type { CustomLayoutConfig, StatusPage, StatusPageDisplay, StatusPageLayout, StatusPageVisibility } from '@/types';

const STATUS_PAGES = 'status_pages';

/** The fields the status page form saves, on create and on update. */
export interface StatusPageInput {
  name: string;
  visibility: StatusPageVisibility;
  checkIds: string[];
  folderPaths: string[];
  layout: StatusPageLayout;
  groupByFolder: boolean;
  branding: StatusPage['branding'] | null;
  customLayout: CustomLayoutConfig | null;
  display: StatusPageDisplay;
  showPoweredBy: boolean;
  updatedAt: number;
}

/**
 * Query: live list of the account's status pages, newest first. Reads only.
 * Uses the (userId, createdAt desc) index.
 */
export function useStatusPages(accountId: string | null) {
  const [statusPages, setStatusPages] = useState<StatusPage[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!accountId) {
      setStatusPages([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    const q = query(
      collection(db, STATUS_PAGES),
      where('userId', '==', accountId),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const data = snapshot.docs.map((docSnap) => ({
          id: docSnap.id,
          ...(docSnap.data() as Omit<StatusPage, 'id'>),
        }));
        setStatusPages(data);
        setLoading(false);
      },
      (error) => {
        console.error('[Status] Failed to load status pages:', error);
        toast.error('Failed to load status pages');
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, [accountId]);

  return { statusPages, loading };
}

/** Command: create a status page for the account. Returns the new page id. */
export async function createStatusPage(accountId: string | null, input: StatusPageInput): Promise<string> {
  const created = await addDoc(collection(db, STATUS_PAGES), {
    ...input,
    userId: accountId,
    createdAt: input.updatedAt,
  });
  return created.id;
}

/** Command: update the saved fields of a status page. */
export async function updateStatusPage(pageId: string, input: StatusPageInput): Promise<void> {
  await updateDoc(doc(db, STATUS_PAGES, pageId), { ...input });
}

/** Command: delete a status page. A custom domain must be released first. */
export async function deleteStatusPage(pageId: string): Promise<void> {
  await deleteDoc(doc(db, STATUS_PAGES, pageId));
}
