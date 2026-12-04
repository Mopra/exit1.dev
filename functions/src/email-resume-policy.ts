// Pure decision for a user-initiated "resume this address" (no Firestore).
// The durable state lives in emailSuppressions; see email-suppression.ts.

import type { EmailSuppressionState } from "./email-suppression-policy";

/** How long after a user resume a permanent bounce cannot be resumed again. */
export const USER_RESUME_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;

export type UserResumeOutcome = 'cleared' | 'complaint' | 'cooldown';

export const decideUserResume = (
  state: (EmailSuppressionState & { userResumedAt?: number }) | null,
  now: number,
): UserResumeOutcome => {
  if (!state) return 'cleared';
  // A spam complaint is the recipient's own choice. Suppression is global per
  // address, so any account listing the address could otherwise undo it.
  if (state.lastBounceKind === 'complaint') return 'complaint';
  // A hard bounce may be resumed (the mailbox may have been fixed), but if it
  // hard bounces again soon after a resume it stays blocked for the cooldown.
  if (
    state.permanent &&
    typeof state.userResumedAt === 'number' &&
    now - state.userResumedAt < USER_RESUME_COOLDOWN_MS
  ) {
    return 'cooldown';
  }
  return 'cleared';
};
