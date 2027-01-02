import { useCallback, useEffect, useRef, useState } from "react";

/**
 * "still": nothing moves, the piece stands as it ends.
 * "wait":  not seen yet, the piece holds its first frame.
 * "go":    it plays now. After `ms` it is "still" again, so a later change of the piece does not play a second time.
 */
export type PlayState = "still" | "wait" | "go";

const canPlay = (): boolean =>
  typeof IntersectionObserver !== "undefined" && typeof window !== "undefined" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Plays a piece of history once, when about half of it has scrolled into view.
 * Put the ref on the piece and `data-play={state}` on what the CSS animates.
 * Never plays with reduced motion: then it is "still" from the start.
 * A piece taller than the window counts as seen when it fills half of the window.
 */
export function usePlayOnce<T extends Element>(ms = 1500): [(node: T | null) => void, PlayState] {
  const [state, setState] = useState<PlayState>(() => (canPlay() ? "wait" : "still"));
  const watch = useRef<IntersectionObserver | null>(null);
  const ref = useCallback((node: T | null) => {
    watch.current?.disconnect();
    watch.current = null;
    if (!node || !canPlay()) return;
    const seen = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return;
      const fills = entry.rootBounds ? entry.intersectionRect.height >= entry.rootBounds.height / 2 : false;
      if (entry.intersectionRatio < 0.5 && !fills) return;
      seen.disconnect();
      setState((before) => (before === "wait" ? "go" : before));
    }, { threshold: [0, 0.25, 0.5, 0.75, 1] });
    seen.observe(node);
    watch.current = seen;
  }, []);
  useEffect(() => {
    if (state !== "go") return;
    const timer = setTimeout(() => setState("still"), ms);
    return () => clearTimeout(timer);
  }, [state, ms]);
  return [ref, state];
}
