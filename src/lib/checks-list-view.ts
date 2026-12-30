/**
 * What the checks page shows in place of the list.
 *
 * The checks start as an empty array until the first snapshot arrives, which
 * can take many seconds on a slow connection. An empty array while loading
 * means "not known yet", not "no checks".
 */
export type ChecksListView = "loading" | "empty" | "list"

export function checksListView({ loading, count }: { loading: boolean; count: number }): ChecksListView {
  if (count > 0) return "list"
  return loading ? "loading" : "empty"
}
