import { NO_SITES, type SiteCount } from './plan-for-sites.ts';

// Onboarding progress (src/pages/Onboarding.tsx): the step ids and the answers
// and current step kept in localStorage per user. No React in here.

export type Answers = {
  sources: string[];
  useCases: string[];
  teamSize: string | null;
};

// Steps 1-3 are the survey, 4 adds the first check, 5 turns on alerts, 6 picks a
// plan.
//
// Step 5 is the important one and it did not used to exist. The flow got a monitor
// running, printed "we'll alert you the moment anything changes" on step 4, and
// then never wired up a channel. An audit of production found 380 of 588 users
// holding a live check with no reachable channel at all: no email settings, no
// webhook, no SMS. Free users who went through this flow were covered 19.6% of the
// time against 38.6% for users who predate it, because the one-click first check
// removed the fumbling that used to make people find the Emails page.
export const STEP_SOURCES = 1;
export const STEP_USE_CASES = 2;
export const STEP_TEAM_SIZE = 3;
export const STEP_FIRST_CHECK = 4;
export const STEP_ALERTS = 5;
export const STEP_PLAN = 6;

export const ALL_STEPS = [
  STEP_SOURCES, STEP_USE_CASES, STEP_TEAM_SIZE, STEP_FIRST_CHECK, STEP_ALERTS, STEP_PLAN,
] as const;

// Answers and current step survive a reload and a re-login, per user. Before this,
// state lived in component `useState` alone, so anyone who dropped at step 3 and
// came back landed on step 1 with everything gone, facing the same three screens
// again with no way past them.
export const PROGRESS_KEY_PREFIX = 'exit1_onboarding_progress:';

export type StoredProgress = {
  step: number;
  answers: Answers;
  /** The sites added so far, for the plan step. Left out while there are none. */
  sites?: SiteCount;
  /** The ids of the checks onboarding added, so a new plan can speed them up. Left out while there are none. */
  addedIds?: string[];
};

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

function readSites(raw: unknown): SiteCount {
  const { added, leftOut, failed } = (raw ?? {}) as Partial<SiteCount>;
  if (!isCount(added) || !isCount(leftOut)) return NO_SITES;
  return { added, leftOut, ...(isCount(failed) && failed > 0 ? { failed } : {}) };
}

export function readProgress(userId: string | null | undefined): StoredProgress | null {
  if (!userId) return null;
  try {
    const raw = localStorage.getItem(`${PROGRESS_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredProgress>;
    const a = parsed.answers;
    if (!a || !Array.isArray(a.sources) || !Array.isArray(a.useCases)) return null;
    const sites = readSites(parsed.sites);
    const addedIds = Array.isArray(parsed.addedIds)
      ? parsed.addedIds.filter((id): id is string => typeof id === 'string' && id !== '')
      : [];
    return {
      step: typeof parsed.step === 'number' && ALL_STEPS.includes(parsed.step as 1) ? parsed.step : 1,
      answers: {
        sources: a.sources.filter((s): s is string => typeof s === 'string'),
        useCases: a.useCases.filter((s): s is string => typeof s === 'string'),
        teamSize: typeof a.teamSize === 'string' ? a.teamSize : null,
      },
      ...(sites.added + sites.leftOut > 0 ? { sites } : {}),
      ...(addedIds.length > 0 ? { addedIds } : {}),
    };
  } catch {
    return null;
  }
}

export function writeProgress(userId: string | null | undefined, value: StoredProgress): void {
  if (!userId) return;
  try {
    localStorage.setItem(`${PROGRESS_KEY_PREFIX}${userId}`, JSON.stringify(value));
  } catch {
    // Private mode or quota. Losing resume is survivable; failing the flow is not.
  }
}

export function clearProgress(userId: string | null | undefined): void {
  if (!userId) return;
  try {
    localStorage.removeItem(`${PROGRESS_KEY_PREFIX}${userId}`);
  } catch {
    /* ignore */
  }
}
