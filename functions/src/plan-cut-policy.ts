/**
 * What a cut-back changed on a monitor, and what may be put back when the plan
 * returns. Pure and firestore-free (__tests__/plan-restore.test.ts).
 *
 * The record sits on the item itself as `planCut`. Something is only put back
 * while it still has the exact value the cut-back gave it. A value that differs
 * was changed by the user since, and stays theirs.
 */

/**
 * On the user doc: the tier the account's resources were last cut to. Absent
 * when there is nothing left to put back.
 */
export const PLAN_CUT_TIER_FIELD = "planCutTier";

export interface PlanCut {
  /** Minutes between checks. */
  speed?: { from: number; to: number };
  region?: { from: string; to: string };
  /** `disabledAt` as the cut-back wrote it. */
  pausedAt?: number;
  /** The recurring maintenance schedule (`maintenanceRecurring`) the cut-back removed. */
  recurring?: Doc;
  /** The cut-back switched domain monitoring (`domainExpiry.enabled`) off. */
  domainIntel?: true;
}

type Doc = Record<string, unknown>;

const isObject = (v: unknown): v is Doc => typeof v === "object" && v !== null;

const hasAny = (cut: PlanCut): boolean =>
  !!cut.speed || !!cut.region || !!cut.pausedAt || !!cut.recurring || !!cut.domainIntel;

/** The record on a check doc. Anything unreadable counts as not recorded, so it is not put back. */
export function readPlanCut(check: Doc): PlanCut {
  const raw = isObject(check.planCut) ? check.planCut : {};
  const { speed, region, pausedAt, recurring, domainIntel } = raw;
  return {
    ...(isObject(recurring) && !Array.isArray(recurring) ? { recurring } : {}),
    ...(domainIntel === true ? { domainIntel } : {}),
    ...(isObject(speed) && typeof speed.from === "number" && typeof speed.to === "number"
      ? { speed: { from: speed.from, to: speed.to } } : {}),
    ...(isObject(region) && typeof region.from === "string" && typeof region.to === "string"
      ? { region: { from: region.from, to: region.to } } : {}),
    ...(typeof pausedAt === "number" && pausedAt > 0 ? { pausedAt } : {}),
  };
}

/** What the cut-back is about to change on one check. */
export interface CutChange {
  speed?: { from: number; to: number };
  region?: { from: string; to: string };
  pausedAt?: number;
  recurring?: Doc;
  domainIntel?: true;
}

/**
 * Add a cut to what earlier cuts recorded. A second cut (Pro to Nano, then Nano
 * to Free) keeps the value the user had before the first.
 */
export function recordCut(check: Doc, change: CutChange): PlanCut {
  const before = readPlanCut(check);
  const speed = change.speed && before.speed?.to === change.speed.from
    ? { from: before.speed.from, to: change.speed.to } : change.speed;
  const region = change.region && before.region?.to === change.region.from
    ? { from: before.region.from, to: change.region.to } : change.region;
  return {
    ...before,
    ...(speed ? { speed } : {}),
    ...(region ? { region } : {}),
    ...(change.pausedAt ? { pausedAt: change.pausedAt } : {}),
    ...(change.recurring ? { recurring: change.recurring } : {}),
    ...(change.domainIntel ? { domainIntel: true } : {}),
  };
}

/** Paused by a cut-back, and not touched since: resuming or pausing by hand changes `disabledAt`. */
export function isPausedByCut(check: Doc): boolean {
  const { pausedAt } = readPlanCut(check);
  return pausedAt !== undefined && check.disabled === true
    && check.disabledReason === "plan_downgrade" && check.disabledAt === pausedAt;
}

export interface RestoreLimits {
  minCheckIntervalMinutes: number;
  regionChoice: boolean;
  /** Left out means the plan does not have it. */
  maintenanceMode?: boolean;
  domainIntel?: boolean;
}

/**
 * The fields to write on one check now that a better plan is back, or null when
 * it has no record. `mayResume` says whether the plan has room for one more
 * running monitor. What the plan still does not allow stays recorded.
 */
export function restoreCheck(
  check: Doc,
  limits: RestoreLimits,
  mayResume: boolean,
  now: number,
): { updates: Doc; left: boolean } | null {
  if (!isObject(check.planCut)) return null;
  const cut = readPlanCut(check);
  const updates: Doc = {};
  const left: PlanCut = {};

  // Not for a heartbeat: the user may have slowed the job itself down to match,
  // and a shorter interval would then call every run late.
  if (cut.speed && check.type !== "heartbeat" && check.checkFrequency === cut.speed.to) {
    const { from, to } = cut.speed;
    const target = Math.min(to, Math.max(from, limits.minCheckIntervalMinutes));
    if (target !== to) updates.checkFrequency = target;
    if (target > from) left.speed = { from, to: target };
  }

  // A pinned region the user has changed since wins over the recorded one.
  const pinned = check.checkRegionOverride;
  if (cut.region && check.checkRegion === cut.region.to && (!pinned || pinned === cut.region.from)) {
    if (limits.regionChoice) updates.checkRegion = cut.region.from;
    else left.region = cut.region;
  }

  if (isPausedByCut(check)) {
    if (mayResume) Object.assign(updates, resumeFields(check, cut.pausedAt!, now));
    else left.pausedAt = cut.pausedAt;
  }

  // A schedule the user has made since is theirs, and the recorded one is dropped.
  if (cut.recurring && !check.maintenanceRecurring) {
    if (limits.maintenanceMode) {
      updates.maintenanceRecurring = cut.recurring;
      updates.maintenanceRecurringActiveUntil = null;
    } else {
      left.recurring = cut.recurring;
    }
  }

  // Still there and still off. On again, or removed, means the user saw to it.
  if (cut.domainIntel && isObject(check.domainExpiry) && check.domainExpiry.enabled === false) {
    if (limits.domainIntel) updates["domainExpiry.enabled"] = true;
    else left.domainIntel = true;
  }

  updates.planCut = hasAny(left) ? left : null;
  return { updates, left: hasAny(left) };
}

/**
 * Start clean, as when a user switches a monitor on: status "unknown" never
 * alerts on its first result. Alerts still owed from before the pause are
 * dropped, or the first probe would send news that is weeks old.
 */
function resumeFields(check: Doc, pausedAt: number, now: number): Doc {
  const pingIsOld = check.type === "heartbeat" && Number(check.lastPingAt ?? 0) < pausedAt;
  return {
    disabled: false,
    disabledAt: null,
    disabledReason: null,
    updatedAt: now,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastFailureTime: null,
    lastChecked: 0,
    nextCheckAt: now,
    status: "unknown",
    pendingDownEmail: false,
    pendingDownSince: null,
    pendingUpEmail: false,
    pendingUpSince: null,
    pendingDownSms: false,
    pendingUpSms: false,
    pendingDownWebhooks: false,
    pendingUpWebhooks: false,
    // Wait for the next ping instead of calling the pause a missed one.
    ...(pingIsOld ? { lastPingAt: null } : {}),
  };
}

/** The layout a page falls back to without the status page builder. */
const PLAIN_LAYOUT = "grid-2";

/**
 * Take the builder's work off a status page: branding and the custom layout.
 * The page keeps both in `planCut`. Null when there is nothing to take.
 */
export function stripPage(page: Doc): Doc | null {
  const saved: Doc = {
    ...(page.branding ? { branding: page.branding } : {}),
    ...(page.customLayout ? { customLayout: page.customLayout } : {}),
    ...(page.layout === "custom" ? { layout: "custom" } : {}),
  };
  if (Object.keys(saved).length === 0) return null;
  return {
    ...(saved.branding ? { branding: null } : {}),
    ...(saved.customLayout ? { customLayout: null } : {}),
    ...(saved.layout ? { layout: PLAIN_LAYOUT } : {}),
    planCut: { ...(isObject(page.planCut) ? page.planCut : {}), ...saved },
  };
}

/** Put the builder's work back on a page, except where the user chose something else since. */
export function restorePage(page: Doc): Doc | null {
  if (!isObject(page.planCut)) return null;
  const { branding, customLayout, layout } = page.planCut;
  const layoutUntouched = !page.customLayout && (layout !== "custom" || page.layout === PLAIN_LAYOUT);
  return {
    ...(branding && !page.branding ? { branding } : {}),
    ...(customLayout && layoutUntouched ? { customLayout } : {}),
    ...(layout === "custom" && layoutUntouched ? { layout } : {}),
    planCut: null,
  };
}

/** What a cut-back writes on a webhook, status page, API key or SMS setting it switches off. */
export const switchedOffByCut = (now: number): Doc =>
  ({ enabled: false, disabledReason: "plan_downgrade", planPausedAt: now });

/**
 * What the user's own revoke writes on an API key. Its own reason, and no
 * record of a cut-back: a key somebody revoked never comes back with a plan.
 */
export const REVOKED_BY_USER: Doc = { enabled: false, disabledReason: "revoked", planPausedAt: null };

export const SWITCH_BACK_ON: Doc = { enabled: true, disabledReason: null, planPausedAt: null };

const millis = (v: unknown): number => {
  if (typeof v === "number") return v;
  const toMillis = (v as { toMillis?: () => number } | null | undefined)?.toMillis;
  return typeof toMillis === "function" ? toMillis.call(v) : 0;
};

/**
 * Switched off by a cut-back, and still as the cut-back left it. For things the
 * app has no switch for (status pages, API keys): the user cannot turn them
 * back on, so an edit of something else must not keep them off for good.
 */
export function wasSwitchedOffByCut(item: Doc): boolean {
  return millis(item.planPausedAt) > 0 && item.enabled === false && item.disabledReason === "plan_downgrade";
}

/**
 * Switched off by a cut-back and not edited since. For things the user can
 * switch on again themselves (webhooks, SMS): an edit since may have been a
 * choice to leave it off.
 */
export function isSwitchedOffByCut(item: Doc): boolean {
  return wasSwitchedOffByCut(item) && millis(item.updatedAt) <= millis(item.planPausedAt);
}
