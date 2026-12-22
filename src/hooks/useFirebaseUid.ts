import { useEffect, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { auth } from '@/firebase';

/**
 * Uid of the signed-in Firebase user, or null while auth loads and when signed
 * out. This is the `request.auth.uid` the Firestore rules see. Clerk's user id
 * arrives earlier, so a listener gated on Clerk alone can still be denied.
 */
export function useFirebaseUid(): string | null {
  const [uid, setUid] = useState<string | null>(null);

  useEffect(() => onAuthStateChanged(auth, (user) => setUid(user?.uid ?? null)), []);

  return uid;
}
