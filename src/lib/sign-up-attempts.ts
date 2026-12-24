// One email sign-up at a time, with a limit on how long the form waits for it.
// The limit only ends the waiting. The request itself cannot be called back, and
// a captcha may still be open in it, so it goes on and may succeed late.

/** How long the form waits before it says so and gives the button back. */
export const SIGN_UP_LIMIT_MS = 20_000

/** The address lookup is only a courtesy, so sign-up goes on without it after this. */
export const LOOKUP_LIMIT_MS = 10_000

/** Rejects when `work` takes too long. A late answer is ignored. */
export function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Took too long")), ms)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

/** Does the sign-up. Resolves true once an account exists, so that no other attempt follows. */
type Run = (isDropped: () => boolean) => Promise<boolean>

export function createSignUpAttempts(limitMs = SIGN_UP_LIMIT_MS) {
  let open: { dropped: boolean; work: Promise<boolean> } | null = null

  const start = (run: Run) => {
    // A dropped attempt that is still out has to land first. Two at once could
    // answer in the wrong order.
    const before = open?.work
    const mine = { dropped: false, work: Promise.resolve(false) }
    mine.work = (async () => {
      try {
        if (before && (await before)) return true
        return mine.dropped ? false : await run(() => mine.dropped)
      } finally {
        if (open === mine) open = null
      }
    })()
    open = mine
    return mine
  }

  return {
    /** Starts a sign-up, or waits on for the one that is still out. 'late' when the limit came first. */
    async press(run: Run): Promise<"done" | "late"> {
      const { work } = open && !open.dropped ? open : start(run)
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<"late">((resolve) => {
        timer = setTimeout(() => resolve("late"), limitMs)
      })
      try {
        return await Promise.race([work.then(() => "done" as const), limit])
      } finally {
        clearTimeout(timer)
      }
    },

    /** The person went another way: a late answer no longer moves the form. True when one was out. */
    drop(): boolean {
      if (!open || open.dropped) return false
      open.dropped = true
      return true
    },
  }
}
