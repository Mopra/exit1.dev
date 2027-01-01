const AT_ONCE = 5;
/** Right after checkout the server can still see the old plan for a moment. */
const SECOND_TRY_MS = 2500;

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
