import { useMemo, useState } from "react";
import { TrendingUp } from "lucide-react";
import type { AccountReport } from "@/api/account-report";
import type { ReportAction, ReportModel } from "@/lib/reports/model-types";
import { factsNote } from "@/lib/report-facts";
import { formatNumber, formatResponseTime } from "@/lib/reports/format";
import { nameOf } from "@/lib/reports/spans";
import { firstByteSentence, SPEED_NOTE, speedList, speedSentences, speedSubtitle } from "@/lib/reports/speed";
import { SpeedChart } from "./SpeedChart";
import "./reports.css";
import "./speed.css";

const FIRST = 6;
const MORE = 20;

interface SpeedCardProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
  /** A monitor asked for elsewhere on the page. Every new object is a new request. */
  pick?: { checkId: string; nonce: number } | null;
}

/** How fast each monitor answered, one at a time. Gone when nothing is known about any of them. */
export function SpeedCard({ model, report, onAction, pick = null }: SpeedCardProps) {
  const list = useMemo(() => speedList(model, report), [model, report]);
  const [chosen, setChosen] = useState<string | null>(pick?.checkId ?? null);
  const [handled, setHandled] = useState(pick);
  const [limit, setLimit] = useState(FIRST);
  if (pick !== handled) {
    setHandled(pick);
    if (pick) setChosen(pick.checkId);
  }
  if (!list.length) return null;

  const entry = list.find((e) => e.row.check.id === chosen) ?? list[0];
  const first = list.slice(0, limit);
  const shown = first.includes(entry) ? first : [...first, entry];
  const left = list.length - shown.length;
  const { view, row } = entry;
  const changed = view.change.kind === "slower" || view.change.kind === "faster";
  const [lead, ...rest] = speedSentences(entry, model, report);
  const subtitle = speedSubtitle(model, list);
  const firstByte = firstByteSentence(view);
  const late = factsNote(model, report);
  return (
    <section className="rp-card" aria-labelledby="speed-title">
      <div className="rp-card-head"><div><h3 id="speed-title">Speed</h3>{subtitle && <p>{subtitle}</p>}</div></div>
      <div className="sp">
        {!model.solo && (
          <div className="sp-list" role="group" aria-label={`Choose a ${model.noun}`}>
            {shown.map((e) => (
              <button key={e.row.check.id} type="button" aria-pressed={e === entry} title={nameOf(e.row.check)} onClick={() => setChosen(e.row.check.id)}>
                {e.view.change.kind === "slower" && <TrendingUp role="img" aria-label="Got slower:" />}
                <span className="sp-name">{nameOf(e.row.check)}</span>
                <span className="sp-ms">{formatResponseTime(e.view.change.kind === "slower" ? e.view.change.nowMs : e.view.typicalMs)}</span>
              </button>
            ))}
            {left > 0 && <button type="button" className="sp-more" onClick={() => setLimit(limit + MORE)}>{left > MORE ? `Show ${MORE} of ${formatNumber(left)} more` : `Show ${left} more`}</button>}
          </div>
        )}
        <p className="sp-say">
          {!model.solo && !changed && `${nameOf(row.check)}: `}{model.solo || changed ? lead : lead[0].toLowerCase() + lead.slice(1)}{" "}{rest.join(" ")}
          {changed && <>{" "}<button type="button" onClick={() => onAction({ type: "sheet", sheet: { kind: "slower", checkId: row.check.id } })}>How we compare</button></>}
        </p>
        {/* One monitor has its line in the chart over time already. */}
        {!model.solo && view.days.length > 1 && (
          <div>
            <SpeedChart key={`${row.check.id}:${view.days[0].day}:${view.days.length}`} view={view} report={report} name={nameOf(row.check)} />
            <p className="sp-note">Typical: half of the answers were faster. Slow: about 1 in 10 took longer than this. {SPEED_NOTE}</p>
          </div>
        )}
        {model.solo && <p className="sp-note">A typical answer is the middle one: half were faster. An average also counts the few slow answers, so it is often higher.</p>}
        {late && <p className="sp-note">{late}</p>}
        {firstByte && (
          <div className="sp-first">
            <h4>{firstByte}</h4>
            <div className="sp-share" aria-hidden="true"><i style={{ width: `${view.firstByte!.share * 100}%` }} /><i /></div>
            <p>The first byte is the server starting to answer. The rest is connecting and downloading.</p>
          </div>
        )}
      </div>
    </section>
  );
}

/** One monitor's speed on one day, for the panel of a day. Gone when that day has too few answers. */
export function DaySpeed({ model, report, checkId, index }: { model: ReportModel; report: AccountReport; checkId: string; index: number }) {
  const day = useMemo(() => speedList({ ...model, rows: model.rows.filter((r) => r.check.id === checkId) }, report)[0]?.view.days.find((d) => d.index === index), [model, report, checkId, index]);
  if (!day || day.typicalMs === null) return null;
  return (
    <>
      <h4>Speed</h4>
      <div className="rp-item"><span>Typical answer</span><span>{formatResponseTime(day.typicalMs)}</span></div>
      {day.slowMs !== null && <div className="rp-item"><span>Slow answer, about 1 in 10 took longer</span><span>{formatResponseTime(day.slowMs)}</span></div>}
    </>
  );
}
