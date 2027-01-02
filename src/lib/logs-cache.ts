// What the Logs page keeps in memory, so the same BigQuery read is not paid for
// twice. Opening Logs always reads page 1 again, so a new outage is never missing.
import type { CheckHistory } from '../api/types';
import { RANGE_DAYS, getCacheDuration, type TimeRange } from './logs-view.ts';

export interface LogPage {
  rows: CheckHistory[];
  /** When the rows were read. */
  timestamp: number;
  page: number;
  totalPages: number;
  totalLogs: number;
}

/** A map that drops its oldest entry when it is full. */
const createStore = <T>(maxEntries: number) => {
  const entries = new Map<string, T>();
  return {
    get: (key: string) => entries.get(key),
    delete: (key: string) => { entries.delete(key); },
    keys: () => [...entries.keys()],
    set: (key: string, value: T) => {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
    },
  };
};

const pages = createStore<LogPage>(100);
const viewPrefix = (view: string) => `${view}|page `;
const pageKey = (view: string, page: number) => `${viewPrefix(view)}${page}`;

/**
 * A page that is still fresh, or undefined. `view` is the check and its filters.
 * Older pages stay fresh longer. A page 1 read before `openedAt`, the moment
 * this visit to Logs began, does not count.
 */
export const getCachedLogPage = (view: string, page: number, now: number, openedAt: number): LogPage | undefined => {
  const key = pageKey(view, page);
  const cached = pages.get(key);
  if (!cached) return undefined;
  if (now - cached.timestamp >= getCacheDuration(page) || (page === 1 && cached.timestamp < openedAt)) {
    pages.delete(key);
    return undefined;
  }
  return cached;
};

/**
 * Keeps a page that was just read. New results push rows on to later pages, so a
 * new page 1 drops the other pages of its view: rows would be missing between them.
 */
export const cacheLogPage = (view: string, page: LogPage) => {
  if (page.page === 1) {
    for (const key of pages.keys()) if (key.startsWith(viewPrefix(view))) pages.delete(key);
  }
  pages.set(pageKey(view, page.page), page);
};

// A recorded check result never changes, so its details have no expiry.
const details = createStore<CheckHistory>(200);
const detailsKey = (websiteId: string, id: string) => `${websiteId}|${id}`;
export const getCachedLogDetails = (websiteId: string, id: string) => details.get(detailsKey(websiteId, id));
export const cacheLogDetails = (websiteId: string, entry: CheckHistory) => details.set(detailsKey(websiteId, entry.id), entry);

const running = new Map<string, Promise<unknown>>();

/** Two callers that ask for the same key at the same time share one request. */
export const shareRequest = <T>(key: string, request: () => Promise<T>): Promise<T> => {
  const current = running.get(key) as Promise<T> | undefined;
  if (current) return current;
  const started = request().finally(() => running.delete(key));
  running.set(key, started);
  return started;
};

/**
 * True when an empty list already proves that the last 24 hours hold no result,
 * so the page need not ask for the newest one.
 */
export const emptyListCoversLastDay = (view: {
  dateRange: TimeRange;
  customRange: boolean;
  statusFilter: string;
  searchTerm: string;
  page: number;
}): boolean =>
  !view.customRange && view.page === 1 && view.statusFilter === 'all' && !view.searchTerm.trim() && RANGE_DAYS[view.dateRange] >= 1;

/** The VPS writes results in batches, so an hour gets its last rows a little after it ends. */
const HOUR_SETTLE_MS = 10 * 60 * 1000;

/** True when a read at `readAt` already saw every result of an hour that ended at `hourEnd`. */
export const hourIsSettled = (hourEnd: number, readAt: number): boolean => readAt >= hourEnd + HOUR_SETTLE_MS;
