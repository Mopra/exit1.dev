const AT_ONCE = 5;
/** Right after checkout the server can still see the old plan for a moment. */
const SECOND_TRY_MS = 2500;
/** How long the way out may wait for the checks to be read. */
const READ_TIMEOUT_MS = 5000;

export interface SpeedUpSite {
  id: string;
  url: string;
  name: string;
}

/** What a check document says about its speed. */
export interface CheckSpeed extends SpeedUpSite {
  /** Minutes between checks. */
  checkFrequency?: number;
  /** Set when the end of the free week slowed it down (functions/src/plan-cut-policy.ts). */
  planCut?: { speed?: unknown };
}

/**
 * The checks a new plan may speed up: the ones onboarding added that still have
 * the interval it gave them. Any other interval was set by the person. So was the
 * one before a plan cut, also when the cut landed on our default, and the server
 * puts that one back itself.
 */
export function sitesToSpeedUp(
  addedIds: string[],
  checks: CheckSpeed[],
  defaultMinutes: number,
): SpeedUpSite[] {
  const ours = new Set(addedIds);
  return checks
    .filter((check) => ours.has(check.id) && check.checkFrequency === defaultMinutes && !check.planCut?.speed)
    .map(({ id, url, name }) => ({ id, url, name }));
}

/**
 * What `read` finds, or `fallback` when it fails or takes too long. Firestore keeps
 * trying on a blocked network, and nobody who just paid should wait for that.
 */
export async function readInTime<T>(read: () => Promise<T>, fallback: T, timeoutMs = READ_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), timeoutMs);
  });
  try {
    return await Promise.race([read(), tooLate]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Give every site its new interval, each with one second try. Never throws.
 * Resolves when the first site is done; `rest` is the others, a few at a time,
 * so a long list does not hold up the way out.
 */
export async function speedUpSites<T>(
  sites: T[],
  update: (site: T) => Promise<boolean>,
  wait: (ms: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ rest: Promise<void> }> {
  const once = async (site: T) => {
    try {
      return await update(site);
    } catch {
      return false;
    }
  };
  const speedUp = async (site: T) => {
    if (await once(site)) return;
    await wait(SECOND_TRY_MS);
    await once(site);
  };
  const [first, ...others] = sites;
  if (first !== undefined) await speedUp(first);
  const rest = (async () => {
    for (let i = 0; i < others.length; i += AT_ONCE) await Promise.all(others.slice(i, i + AT_ONCE).map(speedUp));
  })();
  return { rest };
}
