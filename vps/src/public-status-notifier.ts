/**
 * Tells exit1.dev which public status pages to render again.
 *
 * Every few seconds the sweep brings the tracker up to date and compares each
 * page's label with the last one the site confirmed. No difference means no
 * network. A difference is sent, and sent again with a growing wait until the
 * site answers {"ok": true}. Because it compares states and does not listen
 * for events, it also catches what the alert path never sees: maintenance, a
 * baseline after a deploy, a change that fell in a restart.
 *
 * What is owed is written to the state file before a request leaves, so a
 * restart at any point neither loses a change nor announces every page.
 */
import {
  markAcked,
  markSent,
  planChanges,
  retryDelayMs,
  toBatches,
  type Change,
  type PlannedChange,
  type SlugStates,
} from './public-status.js';
import type { StateFile } from './public-status-store.js';
import type { PublicStatusTracker } from './public-status-tracker.js';

export const REFRESH_URL = 'https://exit1.dev/api/status-refresh';
export const SWEEP_INTERVAL_MS = 5_000;
export const POST_TIMEOUT_MS = 10_000;

/** Resolves when the site confirmed the batch, throws otherwise. `signal` ends the request early. */
export type SendChanges = (changes: Change[], signal: AbortSignal) => Promise<void>;

/**
 * The bearer secret from the environment, or null with the reason the notifier
 * is off. The reason never holds the value: it goes to the log.
 */
export function readSecret(raw: string | undefined): { secret: string } | { secret: null; reason: string } {
  const secret = raw?.trim();
  if (!secret) return { secret: null, reason: 'STATUS_REFRESH_SECRET is not set' };
  if (!/^[\x21-\x7e]+$/.test(secret)) {
    return { secret: null, reason: 'STATUS_REFRESH_SECRET holds a space, a line break or a non-ASCII character' };
  }
  return { secret };
}

/**
 * What may be logged of a failed request: the error's name and code. Its
 * message can quote the request headers, and so the secret.
 */
function describeFailure(err: unknown): string {
  const { name, code, cause } = (err ?? {}) as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  const parts = [name, cause?.code ?? code].filter((v) => typeof v === 'string' && /^\w{1,40}$/.test(v));
  return `request failed (${parts.join(' ') || 'unknown error'})`;
}

export function createSender(secret: string, fetchImpl: typeof fetch = fetch): SendChanges {
  return async (changes, signal) => {
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(REFRESH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ changes }),
        // A redirect would drop the secret or the body; treat it as a failure.
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(POST_TIMEOUT_MS)]),
      });
      text = await res.text();
    } catch (err) {
      throw new Error(describeFailure(err));
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let ok = false;
    try {
      ok = (JSON.parse(text) as { ok?: unknown } | null)?.ok === true;
    } catch {
      // Not JSON: not a confirmation.
    }
    if (!ok) throw new Error(`HTTP ${res.status} without ok: true`);
  };
}

export interface NotifierOptions {
  tracker: PublicStatusTracker;
  /** Null turns the notifier off; the tracker is still kept up to date. */
  delivery: { file: StateFile; send: SendChanges } | null;
  now?: () => number;
}

export function createPublicStatusNotifier(opts: NotifierOptions) {
  const { tracker, delivery } = opts;
  const now = opts.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  const stopping = new AbortController();
  let saved: SlugStates | null = null;
  let saveFailing = false;
  let failures = 0;
  let retryAt = 0;
  const stats = { sent: 0, acked: 0, lastAckAt: null as number | null, lastError: null as string | null };

  async function save(file: StateFile): Promise<void> {
    const states = tracker.getStates();
    if (states === saved) return;
    try {
      await file.save(states);
      saved = states;
      saveFailing = false;
    } catch (err) {
      // Keep notifying: a full disk must not freeze the public pages.
      if (!saveFailing) console.error('[public-status] can not write the state file:', err);
      saveFailing = true;
    }
  }

  async function sendBatch(file: StateFile, send: SendChanges, batch: PlannedChange[]): Promise<boolean> {
    tracker.setStates(markSent(tracker.getStates(), batch));
    await save(file);
    stats.sent += batch.length;
    try {
      await send(batch.map(({ slug, hub }) => ({ slug, hub })), stopping.signal);
    } catch (err) {
      // Cut off by our own shutdown: owed in the file, sent after the boot.
      if (stopping.signal.aborted) return false;
      failures++;
      const wait = retryDelayMs(failures);
      retryAt = now() + wait;
      stats.lastError = (err as Error)?.message ?? String(err);
      if (failures === 1 || failures % 30 === 0) {
        console.warn(
          `[public-status] ${batch.length} change(s) not confirmed (${stats.lastError}), failure ${failures}, next try in ${wait / 1000}s`,
        );
      }
      return false;
    }
    if (failures > 0) console.info(`[public-status] website confirms again after ${failures} failure(s)`);
    failures = 0;
    retryAt = 0;
    stats.acked += batch.length;
    stats.lastAckAt = now();
    stats.lastError = null;
    tracker.setStates(markAcked(tracker.getStates(), batch, now()));
    await save(file);
    console.info(`[public-status] told the website: ${batch.map((c) => `${c.slug}=${c.label}${c.hub ? '+hub' : ''}`).join(' ')}`);
    return true;
  }

  async function deliver(): Promise<void> {
    if (!delivery || !tracker.getSnapshot()) return;
    await save(delivery.file);
    if (now() < retryAt) return;
    for (const batch of toBatches(planChanges(tracker.getStates(), now()))) {
      if (stopping.signal.aborted || !(await sendBatch(delivery.file, delivery.send, batch))) return;
    }
  }

  /** One pass. The tracker moves on even while a request is still out. */
  function sweep(): Promise<void> {
    try {
      tracker.refresh();
    } catch (err) {
      console.error('[public-status] refresh failed:', err);
    }
    running ??= deliver()
      .catch((err: unknown) => console.error('[public-status] sweep failed:', err))
      .finally(() => {
        running = null;
      });
    return running;
  }

  return {
    sweep,
    start(): void {
      if (stopping.signal.aborted) return;
      timer ??= setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
    },
    /** Cuts off a request that is out. Its changes stay owed in the file. */
    async stop(): Promise<void> {
      stopping.abort();
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
    stats: () => ({
      enabled: delivery !== null,
      monitors: tracker.getSnapshot()?.monitors.size ?? null,
      due: delivery ? planChanges(tracker.getStates(), now()).length : 0,
      failuresInARow: failures,
      ...stats,
    }),
  };
}
