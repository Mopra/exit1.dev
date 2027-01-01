/**
 * Domain expiry rules: what one registry lookup means for the owner.
 *
 * Pure. The stored state, the lookup and the clock go in. One notice at most
 * and the new list of used marks come out. Tested in
 * __tests__/domain-expiry-policy.test.ts.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** A date that moved forward by more than this is a new period. */
const RENEWAL_JUMP_MS = 30 * DAY_MS;
/** A used threshold this many days below the days left belongs to an earlier period. */
const STALE_MARK_DAYS = 30;
/** The old code never told an owner that the domain had expired. After this long, we do not bring it up again. */
const OLD_EXPIRY_MS = 7 * DAY_MS;
/** While the registry has a domain in one of its end stages, look at it at least this often. */
const CLOSE_WATCH_MS = DAY_MS;

/**
 * Marks that share `alertsSent` with the day thresholds, which are 1 or higher.
 * REGISTRY_EXTENDED also means that the renewal message is being held back.
 */
export const MARK = { EXPIRED: 0, REGISTRY_EXTENDED: -1, REDEMPTION: -2, PENDING_DELETE: -3 } as const;

/**
 * Where the registry has the domain:
 * - `auto_renew`: past its date, and extended by the registry itself. This does
 *   not say whether anybody paid. The registrar can still delete it.
 * - `redemption`: deleted by the registrar, can be bought back for a fee.
 * - `restoring`: on its way back out of redemption.
 * - `pending_delete`: about to be released.
 * - `good`: none of these. `unknown`: the answer held no status at all.
 */
export type RegistryStage = "good" | "auto_renew" | "redemption" | "restoring" | "pending_delete" | "unknown";

/** Reads both spellings: "auto renew period" (RDAP) and "autoRenewPeriod https://icann.org/..." (WHOIS), also several in one line ("ok / autoRenewPeriod", .it). */
export function registryStage(statuses: readonly string[] | undefined): RegistryStage {
  if (!statuses || statuses.length === 0) return "unknown";
  const names = statuses.map((s) => s.toLowerCase().replace(/https?:.*$/, "").replace(/[^a-z]/g, ""));
  const has = (name: string) => names.some((n) => n.includes(name));
  // A domain in redemption carries "pending delete" too, so the order matters.
  if (has("pendingrestore")) return "restoring";
  if (has("redemptionperiod")) return "redemption";
  if (has("pendingdelete")) return "pending_delete";
  if (has("autorenewperiod")) return "auto_renew";
  return "good";
}

/**
 * Some registries give a date without a time, which reads as midnight at the
 * start of that day. The domain runs through that day.
 */
const endOfPeriod = (expiryDate: number): number => (expiryDate % DAY_MS === 0 ? expiryDate + DAY_MS : expiryDate);

export const isExpired = (expiryDate: number, now: number): boolean => now >= endOfPeriod(expiryDate);

/** Whole days left. 0 is the last day, when the domain still runs. Below 0 it has expired. */
export function daysUntil(expiryDate: number | undefined, now: number): number | undefined {
  if (!expiryDate) return undefined;
  const days = Math.floor((expiryDate - now) / DAY_MS);
  return isExpired(expiryDate, now) ? Math.min(-1, days) : Math.max(0, days);
}

/** A domain in redemption or about to be deleted counts as expired, whatever its date says. */
export function domainStatus(
  daysLeft: number | undefined,
  stage: RegistryStage,
): "active" | "expiring_soon" | "expired" | "unknown" {
  if (stage === "redemption" || stage === "pending_delete") return "expired";
  if (daysLeft === undefined) return "unknown";
  if (daysLeft < 0) return "expired";
  return daysLeft <= 30 ? "expiring_soon" : "active";
}

/** The next look at a domain, moved forward when the registry has it in an end stage. */
export function nextLookAt(planned: number, stage: RegistryStage, now: number): number {
  return stage === "good" || stage === "unknown" ? planned : Math.min(planned, now + CLOSE_WATCH_MS);
}

/**
 * The same date with day and month the other way round: a date we once read
 * wrong, now read right. A renewal moves the year. The wrong one was read in
 * the zone of the machine, so it can be an hour or two before the day it means.
 */
export function isDayMonthSwap(before: number, after: number): boolean {
  const b = new Date(after);
  return [0, 1, 2].some((hours) => {
    const a = new Date(before + hours * 60 * 60 * 1000);
    return a.getUTCFullYear() === b.getUTCFullYear()
      && a.getUTCMonth() !== b.getUTCMonth()
      && a.getUTCMonth() + 1 === b.getUTCDate()
      && a.getUTCDate() === b.getUTCMonth() + 1;
  });
}

export type DomainNotice =
  | { kind: "expiring"; threshold: number; daysUntilExpiry: number }
  | { kind: "expired" | "registry_extended" | "redemption" | "pending_delete"; daysUntilExpiry?: number }
  | { kind: "renewed"; newExpiryDate: number; oldExpiryDate?: number };

export interface DomainExpiryFacts {
  /** What is stored from the lookup before this one. */
  previous: {
    expiryDate?: number;
    createdDate?: number;
    daysUntilExpiry?: number;
    lastCheckedAt?: number;
    alertsSent?: readonly number[];
  };
  lookup: { expiryDate?: number; createdDate?: number; registryStatus?: readonly string[] };
  thresholds: readonly number[];
  now: number;
  /** Nobody is to be told now (paused check, unclaimed account). What is due stays unmarked and goes out later. */
  muted: boolean;
}

/** What to tell the owner after this lookup, if anything, and the marks to store. */
export function planDomainNotice(facts: DomainExpiryFacts): { notice: DomainNotice | null; alertsSent: number[] } {
  const { previous, lookup, thresholds, now } = facts;
  const { expiryDate } = lookup;
  const stage = registryStage(lookup.registryStatus);
  const days = daysUntil(expiryDate, now);
  const expired = expiryDate !== undefined && days !== undefined && days < 0;
  // What was said about a misread date does not count for the right one.
  const corrected = !!previous.expiryDate && !!expiryDate && isDayMonthSwap(previous.expiryDate, expiryDate);
  const before = corrected ? [] : [...(previous.alertsSent ?? [])];
  const held = before.some((m) => m < 0);

  const extended = !!previous.expiryDate && !!expiryDate && !corrected && !expired && expiryDate > previous.expiryDate + RENEWAL_JUMP_MS;
  const crossed = days === undefined ? [] : thresholds.filter((t) => days <= t);

  // A new period starts with clean marks. A threshold the new date is already
  // inside (365 days, say) is not worth a warning right after the renewal.
  // Without a seen jump, marks that cannot be from this period go as well: that
  // repairs checks whose renewal was once stored without clearing them.
  const marks = extended
    ? [...crossed]
    : before.filter((m) => m < 0 || days === undefined || days <= m + STALE_MARK_DAYS);
  const only = (alertsSent: number[]) => ({ notice: null, alertsSent });

  if (facts.muted) return only(marks);

  if (stage === "redemption" || stage === "pending_delete") {
    const mark = stage === "redemption" ? MARK.REDEMPTION : MARK.PENDING_DELETE;
    if (before.includes(mark)) return only([...marks.filter((m) => m !== mark), mark]);
    return { notice: { kind: stage, daysUntilExpiry: days }, alertsSent: [...marks, mark] };
  }
  if (stage === "restoring") return only(extended ? [...marks, MARK.REDEMPTION] : marks);

  if (extended && stage === "auto_renew") {
    const alertsSent = [...marks, MARK.REGISTRY_EXTENDED];
    if (before.includes(MARK.REGISTRY_EXTENDED)) return only(alertsSent);
    return { notice: { kind: "registry_extended", daysUntilExpiry: days }, alertsSent };
  }

  // Held back until the registry says plainly that the domain is in good
  // standing. An answer without any status does not say that.
  const released = held && stage === "good" && !expired && days !== undefined;
  if (extended || released) {
    const alertsSent = marks.filter((m) => m >= 0);
    // A later creation date: the name was released and somebody registered it again.
    const registeredAgain = !!previous.createdDate && !!lookup.createdDate && lookup.createdDate > previous.createdDate + DAY_MS;
    if (!registeredAgain && (extended || days! > STALE_MARK_DAYS)) {
      return {
        notice: { kind: "renewed", newExpiryDate: expiryDate!, ...(extended ? { oldExpiryDate: previous.expiryDate } : {}) },
        alertsSent,
      };
    }
    if (extended) return only(alertsSent);
    marks.splice(0, marks.length, ...alertsSent);
  }

  if (expired) {
    if (marks.includes(MARK.EXPIRED)) return only(marks);
    const alertsSent = [...new Set([...marks, ...crossed, MARK.EXPIRED])];
    // Long ago, and only new to us: seen as expired when this message was never
    // sent, or a date we could not read (right) until now.
    const unreadBefore = !previous.expiryDate && !!previous.lastCheckedAt;
    const seenBefore = marks.length > 0 && (previous.daysUntilExpiry ?? 0) < 0;
    const oldNews = now - expiryDate > OLD_EXPIRY_MS && (seenBefore || unreadBefore || corrected);
    return { notice: oldNews ? null : { kind: "expired", daysUntilExpiry: days }, alertsSent };
  }

  // One lookup can cross several thresholds at once. Send one warning, for the
  // tightest, and mark them all.
  const due = crossed.filter((t) => !marks.includes(t));
  if (due.length === 0 || days === undefined) return only(marks);
  return {
    notice: { kind: "expiring", threshold: Math.min(...due), daysUntilExpiry: days },
    alertsSent: [...marks, ...due],
  };
}
