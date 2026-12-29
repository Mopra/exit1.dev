/**
 * Keeps a Clerk outage cheap: after a failed lookup we answer from the last
 * known tier for a while instead of waiting for Clerk again on every call.
 * Lives in memory, per process. Pure apart from its own state.
 */
export const LOOKUP_COOLDOWN_MS = 15_000;

/** This many outage failures in a row, and nobody is looked up until the cool-down ends. One odd account must not do that. */
export const OUTAGE_STREAK = 3;

const MAX_USERS = 5000;

export class LookupCooldown {
  private readonly users = new Map<string, number>();
  private streak = 0;
  private everyoneUntil = 0;

  /** Clerk is down for everybody. */
  outage(now: number): boolean {
    return now < this.everyoneUntil;
  }

  blocked(uid: string, now: number): boolean {
    return this.outage(now) || now < (this.users.get(uid) ?? 0);
  }

  /** `outage`: Clerk itself failed, as opposed to an answer about this user that we cannot use. */
  failed(uid: string, outage: boolean, now: number): void {
    if (this.users.size >= MAX_USERS) this.users.clear();
    this.users.set(uid, now + LOOKUP_COOLDOWN_MS);
    if (outage && ++this.streak >= OUTAGE_STREAK) this.everyoneUntil = now + LOOKUP_COOLDOWN_MS;
  }

  succeeded(uid: string): void {
    this.users.delete(uid);
    this.streak = 0;
  }
}
