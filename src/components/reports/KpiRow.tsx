import { useMemo } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { AccountReport } from "@/api/account-report";
import type { ReportMetrics } from "@/api/types";
import { Skeleton } from "@/components/ui/skeleton";
import { buildKpis, kpiNote, liveKpis, liveNote, type MetricsState } from "@/lib/reports/kpis";
import type { ReportModel } from "@/lib/reports/model-types";
import { speedList } from "@/lib/reports/speed";
import "./reports.css";
import "./trend.css";

export interface NumbersProps {
  model: ReportModel | null;
  report: AccountReport | null;
  /** The older answer, for exactly this monitor and this time. */
  metrics: Pick<ReportMetrics, "report"> | null;
  metricsState: MetricsState;
  /** The last hour or 24 hours: everything comes from `metrics`. */
  live: boolean;
}

const LABELS = ["Uptime", "Incidents", "Total downtime", "MTBI", "Avg response"];

/** The five numbers, each with what it means and how it was before. They stand in the panel at the top (ReportHero). */
export function KpiRow({ model, report, metrics, metricsState, live }: NumbersProps) {
  const measured = metricsState === "ready" ? metrics?.report ?? null : null;
  const heartbeat = model?.solo === true && model.rows[0]?.check.type === "heartbeat";
  const made = useMemo(() => {
    if (live) return measured && { kpis: liveKpis(measured, heartbeat), note: liveNote(measured) };
    return model && report && model.period.n && model.rows.length
      ? { kpis: buildKpis(model, report, speedList(model, report), measured), note: kpiNote(model, report) } : null;
  }, [live, measured, model, report, heartbeat]);
  if (!made && !live) return null;
  const waiting = metricsState === "loading";
  // The same shape before the numbers are there, and without them.
  const kpis = made?.kpis ?? LABELS.map((label) => ({ key: label, label, prefix: "", value: "-", help: waiting ? "" : "We could not load this.", change: null }));
  return (
    <div role="group" aria-label="Key numbers" aria-busy={waiting}>
      <dl className="kp">
        {kpis.map(({ key, label, prefix, value, help, change }) => {
          const loads = waiting && (!made || (key === "response" && !heartbeat));
          return (
            <div key={key} className="kp-one">
              <dt>{loads && key === "response" ? "Avg response" : label}</dt>
              {loads ? <dd className="kp-value"><Skeleton className="h-7 w-20" /><span className="sr-only">Loading</span></dd> : (
                <>
                  <dd className="kp-value">
                    {prefix && <small>{prefix} </small>}
                    {value === "-" ? <><span aria-hidden="true">-</span><span className="sr-only">No number</span></> : <span>{value}</span>}
                  </dd>
                  {change && (
                    <dd className={`kp-change is-${change.tone}`}>
                      {change.way !== "same" && (change.way === "up" ? <ArrowUp aria-hidden="true" /> : <ArrowDown aria-hidden="true" />)}
                      <span aria-hidden="true">{change.text}</span><span className="sr-only">{change.spoken}</span>
                    </dd>
                  )}
                  <dd className="kp-help">{help}</dd>
                </>
              )}
            </div>
          );
        })}
      </dl>
      {made?.note && <p className="tr-note kp-note">{made.note}</p>}
    </div>
  );
}
