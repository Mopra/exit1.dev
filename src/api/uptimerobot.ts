/**
 * Reads the monitors of an UptimeRobot account, straight from the browser.
 *
 * Their API answers any origin (CORS `*`, Authorization allowed), so the key
 * goes from the customer's browser to UptimeRobot and never reaches our
 * servers. It is not stored or logged, and no error below contains it or
 * anything UptimeRobot answered.
 *
 * Docs: https://uptimerobot.com/api/v3/ (GET /monitors, cursor paging, at most
 * 200 a page; 10 requests a minute on their free plan, more on paid ones).
 */

const MONITORS_URL = 'https://api.uptimerobot.com/v3/monitors';
const PAGE_SIZE = 200;
/** 10,000 monitors. Only there so a paging fault can't loop forever. */
const MAX_PAGES = 50;
const TIMEOUT_MS = 20_000;

/** The message is written for the customer and safe to show. */
export class UptimeRobotError extends Error {}

/** What a pasted key looks like it is wrong about, or null. Nothing is sent when this answers. */
export function keyProblem(key: string): string | null {
  if (!key) return 'Paste your read-only API key first.';
  // Header values must be plain ASCII, and fetch would quote a bad one in its error.
  if (!/^[\x21-\x7e]+$/.test(key)) return 'That does not look like an API key. Copy it again from UptimeRobot.';
  if (/^u\d+-/i.test(key)) {
    return 'That is your main API key, which can change your monitors. Use the read-only key instead.';
  }
  return null;
}

/** The cursor in their `nextLink`. We take only this and never call the link itself. */
export function nextCursor(nextLink: unknown): string | null {
  if (nextLink === null || nextLink === undefined || nextLink === '') return null;
  try {
    const cursor = new URL(String(nextLink), MONITORS_URL).searchParams.get('cursor');
    if (cursor) return cursor;
  } catch {
    // Falls through: a next page we can't find is an error, not the end.
  }
  throw new UptimeRobotError('UptimeRobot sent a list we could not read to the end. Nothing was imported.');
}

function messageForStatus(status: number, retryAfter: string | null): string {
  if (status === 401) return 'UptimeRobot did not accept that key. Check that you copied all of it.';
  if (status === 403) return 'That key is not allowed to list your monitors. Use the read-only key for the account.';
  if (status === 429) {
    const seconds = Number(retryAfter);
    return `UptimeRobot asks us to wait. Try again in ${seconds > 0 ? `${Math.ceil(seconds)} seconds` : 'a minute'}.`;
  }
  return 'UptimeRobot could not answer right now. Try again in a minute.';
}

export async function fetchUptimeRobotMonitors(rawKey: string, signal?: AbortSignal): Promise<unknown[]> {
  const key = rawKey.trim();
  const problem = keyProblem(key);
  if (problem) throw new UptimeRobotError(problem);

  const monitors: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL(MONITORS_URL);
    url.searchParams.set('limit', String(PAGE_SIZE));
    if (cursor) url.searchParams.set('cursor', cursor);

    const body = await fetchPage(url, key, signal);
    if (!Array.isArray(body?.data)) {
      throw new UptimeRobotError('UptimeRobot sent an answer we could not read. Nothing was imported.');
    }
    monitors.push(...body.data);

    cursor = nextCursor(body.nextLink);
    if (!cursor) return monitors;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  // Never a part of the list passed off as all of it.
  throw new UptimeRobotError('UptimeRobot sent a list we could not read to the end. Nothing was imported.');
}

async function fetchPage(
  url: URL,
  key: string,
  signal?: AbortSignal,
): Promise<{ data?: unknown; nextLink?: unknown } | null> {
  const timeout = new AbortController();
  const stop = () => timeout.abort();
  const timer = setTimeout(stop, TIMEOUT_MS);
  signal?.addEventListener('abort', stop);
  if (signal?.aborted) stop();
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      signal: timeout.signal,
    });
    if (!response.ok) {
      throw new UptimeRobotError(messageForStatus(response.status, response.headers.get('Retry-After')));
    }
    return await response.json();
  } catch (error) {
    if (error instanceof UptimeRobotError) throw error;
    // The cause is dropped on purpose, so nothing from the request can leak.
    throw new UptimeRobotError(
      timeout.signal.aborted
        ? 'UptimeRobot took too long to answer. Try again.'
        : 'We could not reach UptimeRobot. Check your connection, or an ad blocker that stops it.',
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}
