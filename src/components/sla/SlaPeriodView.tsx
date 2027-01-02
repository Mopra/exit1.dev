import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import * as Recharts from 'recharts';
import { AlertTriangle, ArrowDown, ArrowUp, ChevronRight, CircleCheck, CircleDashed, CircleX, Mail } from 'lucide-react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui';
import { ChartContainer, ChartTooltip, type ChartConfig } from '@/components/ui/chart';
import { InsufficientDataPill, SlaStatusPill } from '@/components/sla/SlaStatusPill';
import { ErrorBudgetBar } from '@/components/sla/ErrorBudgetBar';
import {
  SLA_EXCLUSION_LABEL,
  budgetExhaustedDay,
  countExpiringSoon,
  excludedMs,
  expiryMark,
  formatAvailability,
  formatAvgResponse,
  formatClientPercent,
  formatDateInZone,
  formatDateTimeInZone,
  formatDayInZone,
  formatDayKey,
  formatSlaDuration,
  formatTarget,
  formatUtc,
  periodLabel,
  reportKind,
  visibleExtraColumns,
} from '@/lib/sla';
import { cn } from '@/lib/utils';
import type { SlaCheckResult, SlaPeriod, SlaReport } from '@/types';

// The same card as on the Reports page: its radius, padding and type sizes.
const cardClass = 'rounded-xl bg-card shadow-lg';
const headPadClass = 'px-4 pt-5 pb-4 sm:px-8 sm:pt-7';
const titleClass = 'text-xl leading-tight font-semibold tracking-tight';
const subClass = 'mt-1 text-sm text-pretty text-muted-foreground';
// First and last cell of a table row line up with the card's padding.
// The head of a card that can be no more than its head: the folded exclusions, a month with no outages.
const logHeadClass = 'px-4 py-5 sm:px-8 sm:py-6';
// One outage: the check, its line from start to end, and how long. Narrow, the line goes under the name.
const incidentRowClass = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-2 @xl:grid-cols-[minmax(0,1fr)_minmax(0,24rem)_4.5rem]';
const firstCell = 'pl-4 sm:pl-8';
const lastCell = 'pr-4 sm:pr-8';

/** Every local day of a 'YYYY-MM' month, as 'YYYY-MM-DD'. */
function monthDays(period: string): string[] {
  const [year, month] = period.split('-').map(Number);
  const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return Array.from({ length: count }, (_, i) => `${period}-${String(i + 1).padStart(2, '0')}`);
}

// The same day colours as the ribbon in the panel on the Reports page.
const DAY_TONE = {
  up: 'color-mix(in oklab, var(--success) 72%, var(--screen))',
  down: 'var(--destructive)',
  none: 'var(--screen-dim)',
} as const;

// The plain depth of the page, without the coloured drop of the Checks board.
const panelShadow = 'inset 0 1px 0 oklch(1 0 0 / 0.07), 0 0 0 1px oklch(1 0 0 / 0.08), var(--shadow-lg)';

/**
 * The top of one month: one black panel, like the status board on Checks.
 * A mono line on top, the online percent as the statement with one fact to
 * its right, a ribbon with one segment per day, and the stats in one row
 * under a divider. The layout follows the width of the panel, not of the
 * window, so it also holds beside an open sidebar. A client report has no
 * target, so everything about meeting one is left out.
 */
export function SlaPeriodSummary({ report, period }: { report: SlaReport; period: SlaPeriod }) {
  const isClient = reportKind(report) === 'client';
  const percent = isClient ? formatClientPercent : formatAvailability;
  const tz = period.timezone;
  const o = period.overall;
  const target = period.targetPercent;
  const open = period.status === 'open';
  // A client report never shows zero downtime for a month nothing was measured in.
  const unmeasured = isClient && o.availability === null;
  const exhaustedDay = open && !isClient ? budgetExhaustedDay(period) : null;
  const delta = o.availability === null ? null : o.availability * 100 - target;
  const longest = period.checks.reduce((m, c) => Math.max(m, c.longestIncidentMs || 0), 0);
  const budgetLeft = Math.max(0, o.projectedBudgetMs - o.downMs);

  // One segment per day of the month, from the days the chart below already has.
  const days = React.useMemo(() => {
    const daily = period.daily ?? [];
    if (daily.length === 0) return [];
    const byDay = new Map(daily.map((d) => [d.day, d]));
    return monthDays(period.period).map((day) => {
      const d = byDay.get(day);
      const tone: keyof typeof DAY_TONE = !d ? 'none' : d.downMs > 0 ? 'down' : d.upMs > 0 ? 'up' : 'none';
      const title = d
        ? `${formatDayKey(day)}. Down: ${formatSlaDuration(d.downMs)}. Excluded: ${formatSlaDuration(d.excludedMs)}`
        : formatDayKey(day);
      return { day, tone, title };
    });
  }, [period.daily, period.period]);

  const downtime = <Stat label="Downtime" value={unmeasured ? '-' : formatSlaDuration(o.downMs)} hint="Confirmed outages only" />;

  return (
    <div className="space-y-6">
      <section
        className="screen @container relative overflow-hidden px-4 pt-5 pb-6 sm:px-8 sm:pt-7 sm:pb-8"
        style={{ boxShadow: panelShadow }}
        aria-label="Key numbers"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
          <div className="panel-label flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            {isClient ? (
              <i className="led led-on" aria-hidden="true" />
            ) : (
              <SlaStatusPill status={o.status} className="font-sans tracking-normal normal-case" />
            )}
            {o.insufficientData && <InsufficientDataPill className="font-sans tracking-normal normal-case" />}
            <span>
              {open
                ? `${periodLabel(period.period)} so far · data through ${formatDateTimeInZone(period.dataThrough, tz)}`
                : `${periodLabel(period.period)} · final`}
            </span>
          </div>
          <div className="panel-label opacity-60">All times in {tz}</div>
        </div>

        <dl>
          <div className="mt-8 flex flex-col gap-x-10 gap-y-6 @3xl:flex-row @3xl:items-end @3xl:justify-between">
            <dd
              className={cn(
                'lcd whitespace-normal! text-[40px] tracking-[0.02em] uppercase @2xl:text-[56px] @5xl:text-[72px]',
                o.availability === null && 'text-[32px] text-muted-foreground @2xl:text-[40px] @5xl:text-[48px]',
                !isClient && o.status === 'breached' && 'text-destructive',
              )}
            >
              {percent(o.availability)}
              {isClient && o.availability !== null && ' online'}
            </dd>
            {isClient ? (
              <div className="shrink-0 @3xl:text-right">{downtime}</div>
            ) : (
              <div className="w-full shrink-0 space-y-3 @3xl:max-w-sm">
                <dd className="lcd whitespace-normal! text-[20px] leading-tight! uppercase @2xl:text-[26px]">
                  target {formatTarget(target)}
                  {delta !== null && (
                    <span className={cn('ml-3', delta >= 0 ? 'text-success' : 'text-destructive')}>
                      {delta >= 0 ? '+' : ''}{delta.toFixed(3)} pts
                    </span>
                  )}
                </dd>
                <dd className="space-y-2">
                  <ErrorBudgetBar used={o.budgetUsed} />
                  <p className="text-xs text-muted-foreground">
                    {formatSlaDuration(o.downMs)} down of {formatSlaDuration(o.projectedBudgetMs)} allowed
                    {open ? ' this month (projected)' : ''}.
                    {open && o.downMs < o.projectedBudgetMs && ` ${formatSlaDuration(budgetLeft)} left.`}
                  </p>
                </dd>
              </div>
            )}
          </div>

          {days.length > 0 && (
            <div className="mt-8 flex h-2.5 gap-[3px]" role="img" aria-label="Each day of the month: up, down, or not measured">
              {days.map((d) => (
                <span key={d.day} className="flex-1 rounded-[1.5px]" title={d.title} style={{ background: DAY_TONE[d.tone] }} />
              ))}
            </div>
          )}

          <div
            className={cn(
              'mt-8 grid grid-cols-2 gap-x-8 gap-y-7 border-t border-white/[0.08] pt-7',
              isClient ? '@2xl:grid-cols-3' : '@2xl:grid-cols-4',
            )}
          >
            {!isClient && <div className="min-w-0">{downtime}</div>}
            <div className="min-w-0">
              <Stat
                label={isClient ? 'Outages' : 'Incidents'}
                value={unmeasured ? '-' : String(period.incidentsTotal)}
                hint={period.incidentsTotal > 0 ? `Longest ${formatSlaDuration(longest)}` : unmeasured ? 'No data this month' : 'None this month'}
              />
            </div>
            <div className="min-w-0">
              {isClient ? (
                <Stat
                  label="Average response"
                  value={formatAvgResponse(period.extras?.avgResponseMs)}
                  hint={typeof period.extras?.avgResponseMs === 'number' ? 'Across all checks' : 'No data this month'}
                />
              ) : (
                <Stat
                  label="Error budget"
                  value={formatSlaDuration(o.projectedBudgetMs)}
                  hint={o.downMs > o.projectedBudgetMs ? `Over by ${formatSlaDuration(o.downMs - o.projectedBudgetMs)}` : `${formatSlaDuration(budgetLeft)} left`}
                  tone={o.budgetUsed >= 1 ? 'destructive' : o.budgetUsed >= 0.75 ? 'warning' : undefined}
                />
              )}
            </div>
            <Tooltip>
              <TooltipTrigger asChild>
                <div className="min-w-0">
                  <Stat
                    label="Coverage"
                    value={`${Math.floor(o.coverage * 1000) / 10}%`}
                    hint={`${formatSlaDuration(excludedMs(o))} excluded`}
                    tone={o.insufficientData ? 'warning' : undefined}
                  />
                </div>
              </TooltipTrigger>
              <TooltipContent className="text-xs">
                <div className="space-y-0.5">
                  <div>Maintenance: {formatSlaDuration(o.maintenanceMs)}</div>
                  <div>Blocked probes: {formatSlaDuration(o.blockedMs)}{period.countBlockedAsDown ? ' (counted as down)' : ''}</div>
                  <div>No data: {formatSlaDuration(o.noDataMs)}</div>
                </div>
              </TooltipContent>
            </Tooltip>
          </div>
        </dl>

        {period.sentRecord && (
          <div className="mt-6 flex items-start gap-2 border-t border-white/[0.08] pt-4 text-xs text-muted-foreground">
            <Mail className="mt-0.5 size-3.5 shrink-0" />
            <span>
              Emailed {formatDayInZone(period.sentRecord.sentAt, period.sentRecord.timezone)}
              {period.sentRecord.recipients ? ` to ${period.sentRecord.recipients} ${period.sentRecord.recipients === 1 ? 'recipient' : 'recipients'}` : ''}:
              {' '}{percent(period.sentRecord.availability)}
              {period.sentRecord.timezone !== tz ? ` (counted in ${period.sentRecord.timezone})` : ''}
            </span>
          </div>
        )}
      </section>

      {exhaustedDay && (
        <div className="flex items-start gap-3 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm">
          <AlertTriangle className="size-4 mt-0.5 shrink-0 text-destructive" />
          <p>
            <span className="font-medium text-destructive">Budget used up on {formatDayKey(exhaustedDay)}.</span>{' '}
            <span className="text-muted-foreground">This month cannot meet {formatTarget(target)} any more.</span>
          </p>
        </div>
      )}
      {!isClient && !exhaustedDay && open && o.status === 'at_risk' && (
        <div className="flex items-start gap-3 rounded-xl border border-warning/30 bg-warning/10 p-4 text-sm">
          <AlertTriangle className="size-4 mt-0.5 shrink-0 text-warning" />
          <p className="text-muted-foreground">
            <span className="font-medium text-warning">At risk.</span> At this pace the month ends below {formatTarget(target)}.
          </p>
        </div>
      )}
    </div>
  );
}

/** The checks of one month. Beside it, the page puts the client note when there is one. */
export function SlaChecks({ report, period }: { report: SlaReport; period: SlaPeriod }) {
  return reportKind(report) === 'client' ? <ClientChecksTable period={period} /> : <ChecksTable period={period} />;
}

/** Under the checks: incidents and exclusions side by side, and how it is counted. */
export function SlaPeriodLogs({ report, period }: { report: SlaReport; period: SlaPeriod }) {
  const isClient = reportKind(report) === 'client';
  const names = React.useMemo(() => new Map(period.checks.map((c) => [c.checkId, c.name])), [period.checks]);
  const hasExclusions = (period.exclusionsTotal ?? period.exclusions.length) > 0;

  return (
    <div className="@container space-y-6">
      <div className={cn('grid grid-cols-[minmax(0,1fr)] items-start gap-6', hasExclusions && '@5xl:grid-cols-2')}>
        <IncidentLog period={period} names={names} title={isClient ? 'Outages' : 'Incidents'} />
        <Exclusions period={period} names={names} />
      </div>

      <p className="max-w-[70em] text-xs text-pretty text-muted-foreground">
        {isClient ? 'Online percent' : 'Availability'} = up time / (up + down time). Only confirmed outages count as down. Maintenance, blocked probes and
        unmonitored time are excluded{(isClient ? period.countBlockedAsDown : report.countBlockedAsDown) ? ', except blocked probes, which this report counts as down' : ''}.{' '}
        <a href="https://docs.exit1.dev/analytics/sla-reports" target="_blank" rel="noopener noreferrer" className="underline hover:text-foreground">
          How reports are counted
        </a>
      </p>
    </div>
  );
}

/** One stat on the panel: mono label, dot-matrix number, hint below. */
function Stat({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'warning' | 'destructive' }) {
  return (
    <>
      <dt className="panel-label opacity-60">{label}</dt>
      <dd
        className={cn(
          'lcd mt-2.5 text-[30px] @2xl:text-[36px]',
          tone === 'warning' && 'text-warning',
          tone === 'destructive' && 'text-destructive',
        )}
      >
        {value}
      </dd>
      {hint && <dd className="mt-2.5 text-sm text-pretty text-muted-foreground">{hint}</dd>}
    </>
  );
}

const chartConfig = {
  downMin: { label: 'Down', color: 'var(--destructive)' },
} satisfies ChartConfig;

/** Downtime per day, drawn on the page itself with a plain heading. A month with no downtime gets a low chart: the days are still there to hover. */
export function SlaDailyChart({ period, isCurrent }: { period: SlaPeriod; isCurrent: boolean }) {
  // The axis runs the whole month, like the ribbon above it. Days still to come are empty and say nothing on hover.
  const data = React.useMemo(() => {
    const daily = period.daily ?? [];
    if (daily.length === 0) return [];
    const byDay = new Map(daily.map((d) => [d.day, d]));
    return monthDays(period.period).map((day) => {
      const d = byDay.get(day);
      return {
        day,
        label: String(Number(day.slice(8, 10))),
        downMin: d ? Math.round((d.downMs / 60000) * 10) / 10 : 0,
        downMs: d?.downMs ?? 0,
        excludedMs: d?.excludedMs ?? 0,
        upMs: d?.upMs ?? 0,
        measured: !!d,
      };
    });
  }, [period.daily, period.period]);
  const anyDown = data.some((d) => d.downMs > 0);

  return (
    <section className="pt-2">
      <div className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <div>
          <h3 className={titleClass}>Downtime per day</h3>
          <p className={subClass}>Confirmed outages, in local days. Hover a day for excluded time.</p>
        </div>
        {data.length > 0 && !anyDown && (
          <span className="shrink-0 rounded-full bg-success/10 px-3 py-1 text-xs font-medium text-success">
            No downtime {isCurrent ? 'so far this month' : 'this month'}
          </span>
        )}
      </div>
      {data.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">No daily data yet.</p>
      ) : (
        <div className={cn('relative mt-5', anyDown ? 'h-56' : 'h-24')}>
          <ChartContainer config={chartConfig} className="absolute inset-0 aspect-auto h-full w-full">
            <Recharts.BarChart data={data} margin={{ left: 0, right: 0, top: 8, bottom: 0 }} barCategoryGap={2}>
              <Recharts.CartesianGrid vertical={false} strokeDasharray="3 3" strokeOpacity={0.2} />
              <Recharts.XAxis dataKey="label" tickLine={false} axisLine={false} tick={{ fontSize: 10 }} interval="preserveStartEnd" minTickGap={8} />
              <Recharts.YAxis
                tickLine={false}
                axisLine={false}
                tick={{ fontSize: 10 }}
                width={36}
                tickFormatter={(v: number) => `${v}m`}
                allowDecimals={false}
                tickCount={anyDown ? 5 : 3}
              />
              <ChartTooltip
                cursor={{ fillOpacity: 0.08 }}
                content={({ active, payload }) => {
                  const p = active && payload?.[0]?.payload as (typeof data)[number] | undefined;
                  if (!p || !p.measured) return null;
                  return (
                    <div className="rounded-lg border border-border bg-popover px-3 py-2 text-xs shadow-md space-y-0.5">
                      <div className="font-medium">{formatDayKey(p.day)}</div>
                      <div>Down: {formatSlaDuration(p.downMs)}</div>
                      <div className="text-muted-foreground">Excluded: {formatSlaDuration(p.excludedMs)}</div>
                    </div>
                  );
                }}
              />
              <Recharts.Bar dataKey="downMin" fill="var(--color-downMin)" radius={[2, 2, 0, 0]} maxBarSize={28} />
            </Recharts.BarChart>
          </ChartContainer>
        </div>
      )}
    </section>
  );
}

type SortKey = 'name' | 'availability' | 'downMs' | 'incidents' | 'longestIncidentMs' | 'excluded' | 'status';

const STATUS_RANK: Record<string, number> = { breached: 0, at_risk: 1, no_data: 2, on_track: 3, met: 4 };

function sortValue(c: SlaCheckResult, key: SortKey): number | string {
  switch (key) {
    case 'name': return c.name.toLowerCase();
    case 'availability': return c.availability ?? 0;
    case 'excluded': return excludedMs(c);
    case 'status': return STATUS_RANK[c.status] ?? 9;
    default: return c[key] ?? 0;
  }
}

function ChecksTable({ period }: { period: SlaPeriod }) {
  const navigate = useNavigate();
  const [sort, setSort] = React.useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'availability', dir: 1 });
  const rows = React.useMemo(() => {
    const out = [...period.checks];
    out.sort((a, b) => {
      // Checks with no measured time go last, whichever way the table is sorted.
      const na = a.availability === null ? 1 : 0;
      const nb = b.availability === null ? 1 : 0;
      if (na !== nb) return na - nb;
      const va = sortValue(a, sort.key);
      const vb = sortValue(b, sort.key);
      const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : (va as number) - (vb as number);
      return cmp * sort.dir || a.name.localeCompare(b.name);
    });
    return out;
  }, [period.checks, sort]);

  const head = (key: SortKey, label: string, className?: string) => (
    <TableHead className={className}>
      <button
        type="button"
        className={cn('inline-flex items-center gap-1 cursor-pointer hover:text-foreground', sort.key === key && 'text-foreground')}
        onClick={() => setSort((s) => (s.key === key ? { key, dir: s.dir === 1 ? -1 : 1 } : { key, dir: key === 'name' ? 1 : key === 'availability' || key === 'status' ? 1 : -1 }))}
      >
        {label}
        {sort.key === key && (sort.dir === 1 ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </TableHead>
  );

  return (
    <section className={cn(cardClass, 'h-full pb-2 sm:pb-3')}>
        <div className={headPadClass}>
          <h3 className={titleClass}>Checks</h3>
          <p className={subClass}>Click a check to open it in Reports.</p>
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {head('name', 'Check', firstCell)}
                {head('availability', 'Availability', 'text-right')}
                {head('downMs', 'Downtime', 'text-right')}
                {head('incidents', 'Incidents', 'text-right hidden md:table-cell')}
                {head('longestIncidentMs', 'Longest', 'text-right hidden md:table-cell')}
                {head('excluded', 'Excluded', 'text-right hidden lg:table-cell')}
                {head('status', 'Status', cn('pl-6', lastCell))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((c) => (
                <TableRow
                  key={c.checkId}
                  className={cn(!c.deleted && 'cursor-pointer')}
                  onClick={() => !c.deleted && navigate(`/reports?check=${encodeURIComponent(c.checkId)}`)}
                >
                  <TableCell className={cn(firstCell, 'max-w-[260px]')}>
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={cn('truncate font-medium', c.deleted && 'text-muted-foreground')}>{c.name}</span>
                      {!c.deleted && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" />}
                    </div>
                    {c.url && <div className="truncate text-xs text-muted-foreground">{c.url}</div>}
                  </TableCell>
                  <TableCell className={cn('text-right font-mono tabular-nums', c.status === 'breached' && 'text-destructive')}>
                    {formatAvailability(c.availability)}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums">{formatSlaDuration(c.downMs)}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums hidden md:table-cell">{c.incidents}</TableCell>
                  <TableCell className="text-right font-mono tabular-nums hidden md:table-cell">
                    {c.longestIncidentMs ? formatSlaDuration(c.longestIncidentMs) : '-'}
                  </TableCell>
                  <TableCell className="text-right font-mono tabular-nums hidden lg:table-cell text-muted-foreground">
                    {formatSlaDuration(excludedMs(c))}
                  </TableCell>
                  <TableCell className={cn('pl-6', lastCell)}>
                    <div className="flex items-center gap-1.5">
                      <SlaStatusPill status={c.status} size="sm" />
                      {c.insufficientData && c.status !== 'no_data' && <InsufficientDataPill />}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
    </section>
  );
}

type ClientSortKey = 'name' | 'availability' | 'downMs' | 'incidents' | 'response' | 'ssl' | 'domain';

/** Per website: online percent, downtime, outages, response time and expiry dates. Columns with no value at all are left out. */
function ClientChecksTable({ period }: { period: SlaPeriod }) {
  const navigate = useNavigate();
  const tz = period.timezone;
  // Counted from when the dates were read, like the email. Counted from now, a
  // certificate renewed since would read as expired.
  const refMs = period.computedAt;
  const cols = visibleExtraColumns(period);
  const expiring = countExpiringSoon(period, refMs);
  const [sort, setSort] = React.useState<{ key: ClientSortKey; dir: 1 | -1 }>({ key: 'availability', dir: 1 });

  const rows = React.useMemo(() => {
    const valueOf = (c: SlaCheckResult): number | string | null => {
      const e = period.extras?.checks?.[c.checkId];
      switch (sort.key) {
        case 'name': return c.name.toLowerCase();
        case 'response': return e?.avgResponseMs ?? null;
        case 'ssl': return e?.sslExpiresAt ?? null;
        case 'domain': return e?.domainExpiresAt ?? null;
        // Nothing measured: shown as a dash, so sorted as missing.
        default: return c.availability === null ? null : c[sort.key];
      }
    };
    return [...period.checks].sort((a, b) => {
      const va = valueOf(a);
      const vb = valueOf(b);
      // A missing value goes last, whichever way the table is sorted.
      if (va === null || vb === null) return Number(va === null) - Number(vb === null) || a.name.localeCompare(b.name);
      const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number);
      return cmp * sort.dir || a.name.localeCompare(b.name);
    });
  }, [period.checks, period.extras, sort]);

  const head = (key: ClientSortKey, label: string, className?: string) => (
    <TableHead
      className={className}
      aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined}
    >
      <button
        type="button"
        className={cn('inline-flex items-center gap-1 cursor-pointer hover:text-foreground', sort.key === key && 'text-foreground')}
        onClick={() =>
          setSort((s) =>
            s.key === key
              ? { key, dir: s.dir === 1 ? -1 : 1 }
              : { key, dir: key === 'downMs' || key === 'incidents' || key === 'response' ? -1 : 1 },
          )
        }
      >
        {label}
        {sort.key === key && (sort.dir === 1 ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
      </button>
    </TableHead>
  );

  return (
    <section className={cn(cardClass, 'h-full pb-2 sm:pb-3')}>
        <div className={headPadClass}>
          <h3 className={titleClass}>Checks</h3>
          <p className={subClass}>
            Click a check to open it in Reports.
            {expiring > 0 && (
              <span className="text-warning">
                {' '}{expiring} expired or expiring within 30 days.
              </span>
            )}
          </p>
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {head('name', 'Check', firstCell)}
                {head('availability', 'Online', 'text-right')}
                {head('downMs', 'Downtime', 'text-right')}
                {head('incidents', 'Outages', 'text-right')}
                {cols.response && head('response', 'Response', 'text-right')}
                {cols.ssl && head('ssl', 'Certificate expires', 'pl-6')}
                {cols.domain && head('domain', 'Domain expires', cn('pl-6', lastCell))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((c) => {
                const e = period.extras?.checks?.[c.checkId];
                return (
                  <TableRow
                    key={c.checkId}
                    className={cn(!c.deleted && 'cursor-pointer')}
                    onClick={() => !c.deleted && navigate(`/reports?check=${encodeURIComponent(c.checkId)}`)}
                  >
                    <TableCell className={cn(firstCell, 'max-w-[180px] sm:max-w-[260px]')}>
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className={cn('truncate font-medium', c.deleted && 'text-muted-foreground')}>{c.name}</span>
                        {!c.deleted && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/60" />}
                      </div>
                      {c.url && <div className="truncate text-xs text-muted-foreground">{c.url}</div>}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{formatClientPercent(c.availability)}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{c.availability === null ? '-' : formatSlaDuration(c.downMs)}</TableCell>
                    <TableCell className="text-right font-mono tabular-nums">{c.availability === null ? '-' : c.incidents}</TableCell>
                    {cols.response && (
                      <TableCell className="text-right font-mono tabular-nums">{formatAvgResponse(e?.avgResponseMs)}</TableCell>
                    )}
                    {cols.ssl && <ExpiryCell at={e?.sslExpiresAt} refMs={refMs} tz={tz} className="pl-6" />}
                    {cols.domain && <ExpiryCell at={e?.domainExpiresAt} refMs={refMs} tz={tz} className={cn('pl-6', lastCell)} />}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
    </section>
  );
}

/** An expiry date, with the days left under it when it is inside 30 days. Text as well as color. */
function ExpiryCell({ at, refMs, tz, className }: { at: number | null | undefined; refMs: number; tz: string; className?: string }) {
  if (typeof at !== 'number') return <TableCell className={cn('font-mono text-muted-foreground', className)}>-</TableCell>;
  const mark = expiryMark(at, refMs);
  const tone = at <= refMs ? 'text-destructive' : 'text-warning';
  return (
    <TableCell className={cn('whitespace-nowrap font-mono tabular-nums', className)} title={formatUtc(at)}>
      <div className={cn(mark && tone)}>{formatDateInZone(at, tz)}</div>
      {mark && <div className={cn('font-sans text-xs', tone)}>{mark}</div>}
    </TableCell>
  );
}

function IncidentLog({ period, names, title }: { period: SlaPeriod; names: Map<string, string>; title: string }) {
  const tz = period.timezone;
  const rows = React.useMemo(() => [...period.incidents].sort((a, b) => b.startMs - a.startMs), [period.incidents]);

  return (
    <section className={cn(cardClass, rows.length > 0 && 'pb-2 sm:pb-3')}>
        {/* With nothing to list, the card is one calm line, as low as the folded exclusions beside it. */}
        <div className={cn('flex flex-wrap items-center justify-between gap-x-8 gap-y-2', rows.length === 0 ? logHeadClass : headPadClass)}>
          <div>
            <h3 className={titleClass}>{title}</h3>
            <p className={subClass}>
              Confirmed outages, in {tz}. Hover a time for UTC.
              {period.incidentsTotal > period.incidents.length && ` Showing the ${period.incidents.length} longest of ${period.incidentsTotal}.`}
            </p>
          </div>
          {rows.length === 0 && <p className="shrink-0 text-sm text-muted-foreground">No confirmed outages.</p>}
        </div>
        {rows.length > 0 && (
          <div className="@container max-h-[480px] overflow-y-auto px-4 sm:px-8">
            <div className={cn(incidentRowClass, 'pb-2 text-sm font-medium')}>
              <span>Check</span>
              <span className="hidden @xl:grid @xl:grid-cols-2 @xl:gap-x-3">
                <span>Start</span>
                <span>End</span>
              </span>
              <span className="text-right">Duration</span>
            </div>
            <ul>
              {rows.map((i) => (
                <li key={`${i.checkId}-${i.startMs}`} className={cn(incidentRowClass, 'border-t border-border py-3 text-sm')}>
                  <span className="truncate">{names.get(i.checkId) ?? 'Deleted check'}</span>
                  {/* The outage as a line: from the moment it went down to the moment it was back. */}
                  <span className="order-last col-span-2 grid grid-cols-2 gap-x-3 @xl:order-none @xl:col-span-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <CircleX className="size-4 shrink-0 text-destructive" aria-hidden="true" />
                      <span className="min-w-0">
                        <span className="block text-xs text-muted-foreground @xl:hidden">Start</span>
                        <span className="block font-mono text-xs tabular-nums" title={formatUtc(i.startMs)}>
                          {formatDateTimeInZone(i.startMs, tz)}
                        </span>
                      </span>
                      <span className="h-px min-w-3 flex-1 border-t border-dashed border-destructive/60" aria-hidden="true" />
                    </span>
                    <span className="flex min-w-0 items-center gap-2">
                      {i.endMs ? (
                        <CircleCheck className="size-4 shrink-0 text-success" aria-hidden="true" />
                      ) : (
                        <CircleDashed className="size-4 shrink-0 text-destructive" aria-hidden="true" />
                      )}
                      <span className="min-w-0">
                        <span className="block text-xs text-muted-foreground @xl:hidden">End</span>
                        <span className="block font-mono text-xs tabular-nums" title={i.endMs ? formatUtc(i.endMs) : undefined}>
                          {i.endMs ? formatDateTimeInZone(i.endMs, tz) : <span className="font-sans font-medium text-destructive">Ongoing</span>}
                        </span>
                      </span>
                    </span>
                  </span>
                  <span className="text-right font-mono tabular-nums">{formatSlaDuration(i.durationMs)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
    </section>
  );
}

function Exclusions({ period, names }: { period: SlaPeriod; names: Map<string, string> }) {
  const tz = period.timezone;
  const total = period.exclusionsTotal ?? period.exclusions.length;
  if (total === 0) return null;
  const rows = [...period.exclusions].sort((a, b) => b.startMs - a.startMs);

  return (
    <Collapsible>
      <section className={cardClass}>
          <CollapsibleTrigger className={cn('group flex w-full items-center justify-between gap-3 text-left cursor-pointer', logHeadClass)}>
            <div>
              <h3 className={titleClass}>Exclusions</h3>
              <p className={subClass}>
                {total} {total === 1 ? 'period' : 'periods'} left out of the calculation: maintenance, blocked probes and time with no data.
              </p>
            </div>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="overflow-x-auto max-h-[420px] overflow-y-auto border-t border-border">
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className={firstCell}>Check</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead>Start</TableHead>
                    <TableHead>End</TableHead>
                    <TableHead className={cn('text-right', lastCell)}>Duration</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((e) => (
                    <TableRow key={`${e.checkId}-${e.state}-${e.startMs}`}>
                      <TableCell className={cn(firstCell, 'max-w-[220px] truncate')}>{names.get(e.checkId) ?? 'Deleted check'}</TableCell>
                      <TableCell className="whitespace-nowrap text-muted-foreground">{SLA_EXCLUSION_LABEL[e.state] ?? e.state}</TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums" title={formatUtc(e.startMs)}>
                        {formatDateTimeInZone(e.startMs, tz)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums" title={formatUtc(e.endMs)}>
                        {formatDateTimeInZone(e.endMs, tz)}
                      </TableCell>
                      <TableCell className={cn('text-right font-mono tabular-nums', lastCell)}>{formatSlaDuration(e.endMs - e.startMs)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {total > rows.length && (
                <p className="px-4 py-3 text-xs text-muted-foreground sm:px-8">Showing the {rows.length} longest of {total}.</p>
              )}
            </div>
          </CollapsibleContent>
      </section>
    </Collapsible>
  );
}
