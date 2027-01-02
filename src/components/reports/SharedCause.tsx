import type { OutageEvent } from "@/lib/reports/model-types";
import { sameSightSentence, sharedSentence, togetherSentence } from "@/lib/reports/shared-cause";
import type { Website } from "@/types";

/** What monitors that went down together have in common. It never says that this is why. */
export function SharedCause({ event, checks }: { event: OutageEvent; checks: ReadonlyMap<string, Website> }) {
  const shared = sharedSentence(event, checks);
  const sight = sameSightSentence(event);
  return <p className="ot-share">{[togetherSentence(event), sight, shared].filter(Boolean).join(" ")}</p>;
}
