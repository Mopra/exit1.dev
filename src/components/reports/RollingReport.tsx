import { useEffect, useState } from 'react';
import type { ReportMetrics } from '@/api/types';
import { rollingDates, rollingWords } from '@/lib/report-rolling';
import { formatTime } from '@/lib/reports/format';
import { KpiRow } from './KpiRow';
import { ReportHero, SliceRibbon } from './ReportHero';
import { TrendChart } from './TrendChart';

interface RollingReportProps {
  name: string;
  hours: 1 | 24;
  metrics: ReportMetrics;
  /** The monitor is switched off now. */
  switchedOff?: boolean;
}

/** The last hour or 24 hours of one monitor, up to this moment. Days and comparisons do not fit in it. */
export function RollingReport({ name, hours, metrics, switchedOff = false }: RollingReportProps) {
  const { report } = metrics;
  // "Down right now" is only said of a fresh answer.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const { headline, sub } = rollingWords(name, hours, report, nowMs, switchedOff);
  const figures = { model: null, report: null, metrics, metricsState: 'ready', live: true } as const;
  return (
    <div className="space-y-6">
      <ReportHero
        left={rollingDates(report)}
        right={name}
        down={report.outages.some((o) => o.ongoing)}
        ribbon={<SliceRibbon report={report} />}
        stats={<KpiRow {...figures} />}
      >
        <h2 className="max-w-[25em] text-2xl leading-tight font-semibold tracking-tight text-pretty break-words sm:text-[2rem]">{headline}</h2>
        {sub && <p className="mt-3.5 max-w-[38em] text-[15px] text-pretty text-muted-foreground sm:text-base">{sub}</p>}
      </ReportHero>
      <TrendChart {...figures} />
      <p className="max-w-[70em] text-xs text-pretty text-muted-foreground">
        Counted from the checks we ran up to {formatTime(report.endMs, report.timeZone)}. Maintenance, blocked time and time without data never count as up or down.
      </p>
    </div>
  );
}
