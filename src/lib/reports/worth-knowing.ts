// The short list beside the verdict.

import { expiryText } from "./coming-up.ts";
import { formatResponseTime } from "./format.ts";
import type { ComingUpItem, MonitorRow, ReportModel } from "./model-types";
import type { RowExtras } from "./attention.ts";
import { nameOf } from "./spans.ts";

export const MAX_WORTH_KNOWING = 4;
type Item = ReportModel["worthKnowing"][number];

export interface WorthKnowingInput {
  solo: boolean;
  nowMs: number;
  timeZone: string;
  comingUp: readonly ComingUpItem[];
  rows: readonly { row: MonitorRow; blocksNow: boolean; extras: RowExtras }[];
  /** R2: the line about alarms held back. */
  held?: Item;
}

/** A single monitor has all of this in its own cards already, except that it got slower. */
export function worthKnowing(i: WorthKnowingInput): Item[] {
  const out: Item[] = [];
  if (!i.solo) {
    for (const item of i.comingUp) {
      if (item.urgent) out.push({ icon: "shield-alert", tone: "amber", text: `${item.name}: ${item.kind} ${expiryText(item, i.nowMs, i.timeZone, false)}`, action: { type: "goto", card: "soon" } });
    }
    for (const { row, blocksNow } of i.rows) {
      if (blocksNow) out.push({ icon: "ban", tone: "muted", text: `${nameOf(row.check)} blocks our checks`, action: { type: "scope", scope: { kind: "check", id: row.check.id } } });
    }
  }
  for (const { row, extras: { slower } } of i.rows) {
    if (slower) out.push({ icon: "trending-up", tone: "muted", text: `${nameOf(row.check)} got slower: ${formatResponseTime(slower.nowMs)}, was ${formatResponseTime(slower.wasMs)}`, action: { type: "speed", checkId: row.check.id } });
  }
  if (!i.solo && i.held) out.push(i.held);
  return out.slice(0, MAX_WORTH_KNOWING);
}
