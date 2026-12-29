/**
 * Command: remove a user's data after Clerk's `user.deleted` event, which is
 * the only sign we get when somebody is deleted in the Clerk dashboard.
 *
 * The signed event only says whose data to look at. Nothing is deleted before
 * Clerk itself answers that the user does not exist. Safe to repeat, and safe
 * when the in-app deletion is what triggered the event.
 */

export interface DeletedUserDeps<T> {
  /** True only when Clerk answered that it does not know the user. Throws when Clerk did not answer. */
  isGone: (uid: string) => Promise<boolean>;
  deleteData: (uid: string) => Promise<T>;
}

export type DeletedUserResult<T> =
  | { status: "done"; uid: string; deleted: T }
  | { status: "ignored"; reason: "no_user_id" }
  /** Nothing or not everything was deleted; the caller must have the event delivered again. */
  | { status: "retry"; uid: string; reason: string };

export async function cleanUpDeletedUser<T>(
  data: Record<string, unknown>,
  deps: DeletedUserDeps<T>,
): Promise<DeletedUserResult<T>> {
  const uid = data.id;
  if (typeof uid !== "string" || !/^user_[A-Za-z0-9]+$/.test(uid)) return { status: "ignored", reason: "no_user_id" };
  try {
    if (!(await deps.isGone(uid))) return { status: "retry", uid, reason: "Clerk still knows this user" };
    return { status: "done", uid, deleted: await deps.deleteData(uid) };
  } catch (e) {
    return { status: "retry", uid, reason: e instanceof Error ? e.message : String(e) };
  }
}
