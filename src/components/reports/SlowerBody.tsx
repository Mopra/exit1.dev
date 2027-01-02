import type { AccountReport } from "@/api/account-report";
import type { ReportModel } from "@/lib/reports/model-types";
import { formatResponseTime } from "@/lib/reports/format";
import { MOVE_NOTE, speedOf } from "@/lib/reports/speed";
import { changeRows, factsNote } from "@/lib/report-facts";

/** How much slower or faster, and the rule for saying so. For the side panel. */
export function SlowerBody({ checkId, model, report }: { checkId: string; model: ReportModel; report: AccountReport }) {
  const change = speedOf(report, checkId, model.period)?.change;
  if (change?.kind !== "slower" && change?.kind !== "faster") return null;
  const behind = factsNote(model, report);
  return (
    <>
      <table className="rp-table">
        <thead><tr><th scope="col">Period</th><th scope="col">Typical answer</th></tr></thead>
        <tbody>
          {changeRows(change, model, report).map(([when, ms]) => <tr key={when}><th scope="row">{when}</th><td>{formatResponseTime(ms)}</td></tr>)}
        </tbody>
      </table>
      {behind && <p className="rp-rest">{behind}</p>}
      <div className="rp-rule">
        <b>The rule behind this</b>
        {change.kind === "slower"
          ? "We only say slower when a typical answer took at least 30% and at least 100 ms longer than in the days before."
          : "We only say faster when a typical answer took at least 30% and at least 100 ms longer in the days before."}
        {" "}The date is the day that best splits the fast days from the slow ones. Failed checks are left out. {MOVE_NOTE}
      </div>
    </>
  );
}
