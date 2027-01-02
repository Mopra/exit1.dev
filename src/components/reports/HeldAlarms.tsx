import { useMemo } from "react";
import { BellOff } from "lucide-react";
import type { AccountReport } from "@/api/account-report";
import type { ReportAction, ReportModel } from "@/lib/reports/model-types";
import { formatDateTime, formatNumber, formatTime } from "@/lib/reports/format";
import { hardToReach, heldLine, heldOf, heldTitle, type HeldAlarm } from "@/lib/reports/held";
import { useSteps } from "./useSteps";
import "./speed.css";

// Alarms we held back. Every part here is gone when there are none, or when we do not know.

interface HeldProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
}

const OPEN: ReportAction = { type: "sheet", sheet: { kind: "held" } };

/** Under the list of outages. A single monitor says it beside its calendar instead. */
export function HeldLine({ held, days, onAction }: { held: readonly HeldAlarm[]; days: number; onAction: HeldProps["onAction"] }) {
  const line = heldLine(held, days);
  if (!line) return null;
  return (
    <div className="sp-held">
      <BellOff aria-hidden="true" />
      <p><button type="button" onClick={() => onAction(OPEN)}>{line.link}</button>{line.rest}</p>
    </div>
  );
}

/** One of the facts beside the calendar. */
export function HeldFact({ model, report, onAction }: HeldProps) {
  const { length } = useMemo(() => heldOf(model, report), [model, report]);
  if (!length) return null;
  return <button type="button" onClick={() => onAction(OPEN)}><span>Alarms held back</span><span>{formatNumber(length)}</span></button>;
}

/** More than this on one day become one row with all their times. */
const ROWS = 3;
/** The count says the rest. */
const TIMES = 40;

/** In the panel of one day, among what happened. */
export function HeldOnDay({ held, timeZone }: { held: readonly HeldAlarm[]; timeZone: string }) {
  if (held.length <= ROWS) {
    return held.map((h) => (
      <div key={h.atMs} className="rp-item">
        <div>Alarm held back<p>The second region got a good answer, so no alert was sent.</p></div>
        <span className="rp-muted">{formatTime(h.atMs, timeZone)}</span>
      </div>
    ));
  }
  const times = held.slice(0, TIMES).map((h) => formatTime(h.atMs, timeZone)).join(", ");
  return (
    <div className="rp-item">
      <div>
        {heldTitle(held.length)}
        <p>Each time the second region got a good answer, so no alert was sent.</p>
        <p>{times}{held.length > TIMES && `, and ${formatNumber(held.length - TIMES)} earlier`}</p>
      </div>
    </div>
  );
}

/** The whole list, for the side panel. */
export function HeldBody({ model, report }: Omit<HeldProps, "onAction">) {
  const held = useMemo(() => heldOf(model, report), [model, report]);
  const { shown, more } = useSteps(held);
  const hard = hardToReach(held, model.period.n, model.solo);
  return (
    <>
      {hard && <p className="rp-rest">{hard}</p>}
      {shown.map((h) => {
        const when = formatDateTime(h.atMs, report.timeZone);
        return (
          <div key={`${h.checkId}:${h.atMs}`} className="rp-item">
            <span>{model.solo ? when : h.name}</span>
            {!model.solo && <span className="rp-muted">{when}</span>}
          </div>
        );
      })}
      {more}
      <div className="rp-rule">
        <b>The rule behind this</b>
        When a check fails, our second region tries too. If it gets a good answer, no alert is sent and nothing counts as down time. Visitors near the first region can still have had trouble.
      </div>
    </>
  );
}
