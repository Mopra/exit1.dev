import { useState, type ReactNode } from "react";

const STEP = 50;

/** A long list in steps, so 1,000 rows do not land in the page at once. */
export function useSteps<T>(all: readonly T[]): { shown: readonly T[]; more: ReactNode } {
  const [n, setN] = useState(STEP);
  const left = all.length - n;
  return {
    shown: all.slice(0, n),
    more: left > 0 && <p className="rp-sheet-more"><button type="button" className="rp-button" onClick={() => setN(n + STEP)}>Show {Math.min(STEP, left)} more</button></p>,
  };
}
