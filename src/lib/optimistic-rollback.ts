/**
 * Undo an optimistic change for the rows whose call failed. `change` is the
 * same function that made it. Only the fields it changed go back: whatever else
 * arrived for the row meanwhile, such as a new status, stays.
 */
export function undoChange<T extends { id: string }>(
  current: T[],
  original: T[],
  failedIds: ReadonlySet<string>,
  change: (row: T) => T,
): T[] {
  const originalById = new Map(original.map((row) => [row.id, row]))
  return current.map((row) => {
    const before = failedIds.has(row.id) ? originalById.get(row.id) : undefined
    if (!before) return row
    const after = change(before)
    const restored = { ...row }
    for (const key of Object.keys(after) as (keyof T)[]) {
      if (after[key] === before[key]) continue
      if (key in before) restored[key] = before[key]
      else delete restored[key]
    }
    return restored
  })
}

/**
 * Put back the rows whose delete failed, where they were in the list. The
 * others stay gone.
 */
export function putBackFailed<T extends { id: string }>(current: T[], original: T[], failedIds: ReadonlySet<string>): T[] {
  const currentById = new Map(current.map((row) => [row.id, row]))
  const originalIds = new Set(original.map((row) => row.id))
  return [
    ...original.flatMap((row) => {
      if (failedIds.has(row.id)) return [row]
      const now = currentById.get(row.id)
      return now ? [now] : []
    }),
    ...current.filter((row) => !originalIds.has(row.id)),
  ]
}
