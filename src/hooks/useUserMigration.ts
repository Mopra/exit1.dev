import { doc, getDoc } from 'firebase/firestore';
import { db } from '@/firebase';

const USER_MIGRATIONS = 'userMigrations';

/** One `userMigrations/{email}` doc: which Clerk instance the address belongs to. */
export interface UserMigration {
  instance?: string;
  migrated?: boolean;
  [field: string]: unknown;
}

/**
 * One read of the migration doc for an address. Pass the address lower-cased
 * and trimmed: that is the doc id. `null` when there is no doc. Reads only.
 *
 * A plain function, not a React hook: the sign-up and login forms call it
 * inside their submit handlers, before anyone is signed in. It throws when
 * Firestore fails, and each form decides what that means.
 */
export async function getUserMigration(normalizedEmail: string): Promise<UserMigration | null> {
  const snap = await getDoc(doc(db, USER_MIGRATIONS, normalizedEmail));
  return snap.exists() ? (snap.data() as UserMigration) : null;
}
