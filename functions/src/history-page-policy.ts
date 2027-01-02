// How a page of the Logs table is read from check_history_new.
// Pure: no BigQuery, no Firestore, no clock.

const DAY_MS = 24 * 60 * 60 * 1000;

/** A day partition is read whole, so below this many days a second query saves nothing. */
const ONE_QUERY_MAX_DAYS = 2;
/** The second query names every timestamp of the page. Larger pages use one query. */
const TWO_QUERY_MAX_ROWS = 101;

/** Number of UTC days, and so of day partitions, that a period touches. */
export function utcDaysTouched(startMs: number, endMs: number): number {
  return Math.max(1, Math.floor(endMs / DAY_MS) - Math.floor(startMs / DAY_MS) + 1);
}

/**
 * True when a page is cheaper in two queries: first only the timestamps over the
 * whole period, then the table's columns for the days those rows are in.
 * BigQuery bills columns times days, and a page of 25 rows is mostly one or two
 * days out of 30. Measured 2027-01-02 for 30 days: 1,026 MB with all columns in
 * one query, 149 + 39 MB in two.
 */
export function readsPageInTwoQueries(startMs: number, endMs: number, rows: number): boolean {
  return rows <= TWO_QUERY_MAX_ROWS && utcDaysTouched(startMs, endMs) > ONE_QUERY_MAX_DAYS;
}
