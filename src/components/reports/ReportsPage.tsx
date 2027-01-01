import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { BarChart3, CircleAlert, Clock, List, Plus, RotateCw } from 'lucide-react';
import { toast } from 'sonner';
import { useAccount } from '@/AccountProvider';
import { PageContainer, PageHeader } from '@/components/layout';
import { Button } from '@/components/ui/Button';
import { CopyGlyph, useCopiedKey } from '@/components/ui/CopyGlyph';
import EmptyState from '@/components/ui/EmptyState';
import { useAccountReport } from '@/hooks/useAccountReport';
import { useChecks } from '@/hooks/useChecks';
import { usePlan } from '@/hooks/usePlan';
import { folderHasPrefix } from '@/lib/folder-utils';
import { fitToPlan, historyFor, shouldUpdate, wantedHistory, type LoadedReport } from '@/lib/report-request';
import { countedUpTo, periodDates, reportSummary } from '@/lib/report-summary';
import { addDays, MAX_REPORT_DAYS, readReportChoice, writeReportChoice, type ReportChoice } from '@/lib/report-url';
import { dayKeyAt, formatDate, formatDateTime } from '@/lib/reports/format';
import { buildReportModel } from '@/lib/reports/model';
import type { ReportAction, ReportModel, Scope, SheetKey } from '@/lib/reports/model-types';
import { cn } from '@/lib/utils';
import type { Website } from '@/types';
import { ComingUpCard } from './ComingUpCard';
import { HistoryLimit } from './HistoryLimit';
import { OutagesCard } from './OutagesCard';
import { RecordCard } from './RecordCard';
import { ReportFilters } from './ReportFilters';
import { ReportSheet } from './ReportSheet';
import { ReportSkeleton } from './ReportSkeleton';
import { VerdictCard } from './VerdictCard';
import './reports.css';

const LATE_MS = 12 * 60 * 60 * 1000;
/** How often a visible tab looks at the clock. Only an answer over half an hour old makes a call. */
const CLOCK_MS = 60 * 1000;
const noLog = () => {};

/** Another account starts the page over, so it never shows the numbers of the one before. So does a retry after the monitors failed to load. */
export function ReportsPage() {
  const { accountId } = useAccount();
  const [attempt, setAttempt] = useState(0);
  return <Reports key={`${accountId}:${attempt}`} onReload={() => setAttempt((n) => n + 1)} />;
}

interface Shown {
  model: ReportModel;
  loaded: LoadedReport;
}

function Reports({ onReload }: { onReload: () => void }) {
  const { accountId, isMember, canWrite } = useAccount();
  const plan = usePlan();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const { checks: newestChecks, loading: checksLoading, error: checksFailure, refresh: reloadChecks } = useChecks(accountId, noLog, { realtime: false });
  const [checks, setChecks] = useState(newestChecks);
  // A failed reload keeps the monitors we have.
  const checksError = checksFailure !== null && newestChecks.length === 0;
  const timeZone = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', []);
  const [now, setNow] = useState(() => Date.now());
  const today = dayKeyAt(now, timeZone);

  const choice = useMemo(() => readReportChoice(params, today), [params, today]);
  const missing = choice.scope.kind === 'check' && checks.length > 0 && !checks.some((c) => c.id === (choice.scope as { id: string }).id);
  const scope = useMemo<Scope>(() => (missing ? { kind: 'all' } : choice.scope), [missing, choice]);
  const inScope = useMemo(() => checks.filter((c) => isInScope(c, scope)), [checks, scope]);

  // The tier says what the account keeps until the report does. A member works in an account on Pro.
  const tierDays = plan.isLoading && !isMember ? null : plan.retentionDays;
  const solo = choice.scope.kind === 'check' ? !missing : checksLoading ? null : inScope.length === 1;
  const { find, planDays, loading, waitSeconds, error, retry, reload } = useAccountReport(timeZone, (days) =>
    wantedHistory(fitToPlan(choice.period, days, today).period, today, solo, days ?? tierDays));
  const { period, limited } = useMemo(() => fitToPlan(choice.period, planDays, today), [choice, planDays, today]);

  const loaded = find(historyFor(period, today));
  const current = useMemo<Shown | null>(() => {
    if (!loaded || inScope.length === 0 || loaded.report.days.length === 0) return null;
    return { loaded, model: buildReportModel({ report: loaded.report, checks, period, scope, nowMs: Math.max(now, loaded.atMs) }) };
  }, [loaded, inScope, checks, period, scope, now]);

  // An update loads the monitors, then the report. Both are shown at once when both are there.
  const [checksUpdate, setChecksUpdate] = useState<'idle' | 'busy' | 'failed'>('idle');
  if (checks !== newestChecks && checksUpdate !== 'busy' && !loaded?.stale) setChecks(newestChecks);
  const updateFailed = checksUpdate === 'failed' || (!!loaded?.stale && error !== null);
  const updating = checksUpdate === 'busy' || (!!loaded?.stale && !updateFailed);
  const lastTry = useRef(0);
  const update = async () => {
    lastTry.current = Date.now(); // at once, so two events in a row start one update
    setChecksUpdate('busy');
    const ok = await reloadChecks();
    setNow(Date.now());
    setChecksUpdate(ok ? 'idle' : 'failed');
    if (ok) reload();
  };
  const updateIfOld = useRef(() => {});
  useEffect(() => {
    updateIfOld.current = () => {
      const visible = document.visibilityState === 'visible';
      if (shouldUpdate({ loaded, visible, updating, lastTryMs: lastTry.current, nowMs: Date.now() })) void update();
    };
  });
  // The timer is for a screen that nobody touches. It only runs while the tab is visible.
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const check = () => updateIfOld.current();
    const onVisibility = () => {
      clearInterval(timer);
      if (document.visibilityState !== 'visible') return;
      timer = setInterval(check, CLOCK_MS);
      setNow(Date.now());
      check();
    };
    if (document.visibilityState === 'visible') timer = setInterval(check, CLOCK_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', check);
    };
  }, []);

  // While another period is on its way, the last one stays, dimmed.
  const last = useRef<Shown | null>(null);
  useEffect(() => {
    if (current) last.current = current;
  }, [current]);
  const waiting = loading && !current;
  const shown = current ?? (waiting && inScope.length > 0 ? last.current : null);

  const top = useRef<HTMLDivElement>(null);
  // The side panel keeps the numbers it was opened with, so an update never moves what is being read.
  const [sheet, setSheet] = useState<(Shown & { key: SheetKey; open: boolean }) | null>(null);
  const closeSheet = () => setSheet((s) => s && { ...s, open: false });
  const [openEvent, setOpenEvent] = useState<{ id: string; nonce: number } | null>(null);
  const [lockedAsked, setLockedAsked] = useState(false);
  const [copied, markCopied] = useCopiedKey();

  const choose = (next: ReportChoice) => {
    closeSheet();
    setNow(Date.now());
    setOpenEvent(null);
    setLockedAsked(false);
    setParams((now) => writeReportChoice(now, next));
  };

  const openOutage = (id: string) => {
    if (!shown) return;
    const here = shown.model.events.some((e) => e.id === id || e.outages.some((o) => o.id === id));
    if (!here) {
      // An outage from before this period: show as far back as one report goes.
      const reach = Math.min(MAX_REPORT_DAYS, shown.loaded.report.planDays);
      choose({ scope, period: reach === 90 ? { days: 90 } : { from: addDays(today, 1 - reach), to: today } });
    }
    closeSheet();
    setOpenEvent((before) => ({ id, nonce: (before?.nonce ?? 0) + 1 }));
  };

  const act = (action: ReportAction) => {
    if (!shown) return;
    switch (action.type) {
      case 'goto':
        scrollToElement(document.getElementById(action.card));
        break;
      case 'event':
        openOutage(action.id);
        break;
      case 'scope':
        choose({ scope: action.scope, period });
        scrollToElement(top.current);
        break;
      case 'sheet':
        setSheet((s) => ({ ...(s?.open ? s : shown), key: action.sheet, open: true }));
        break;
      case 'speed':
        break; // No speed card in this release.
    }
  };

  const copy = async () => {
    if (!shown) return;
    try {
      await navigator.clipboard.writeText(reportSummary(shown.model, shown.loaded.report));
      markCopied('summary');
      toast.success('Summary copied');
    } catch {
      toast.error('Your browser did not allow copying');
    }
  };

  const header = (
    <PageHeader
      title="Reports"
      description="What happened, and what changed"
      icon={BarChart3}
      actions={(checksLoading || checks.length > 0) && (
        <Button variant="outline" size="sm" className="gap-2" disabled={!current} onClick={() => void copy()}>
          <CopyGlyph copied={copied === 'summary'} className="size-4" />
          Copy summary
        </Button>
      )}
    />
  );

  if (!checksLoading && !checksError && newestChecks.length === 0) {
    return (
      <PageContainer>
        {header}
        <EmptyState
          icon={List}
          title="No monitors yet"
          description="Add a website or an endpoint, and its report starts with the first check."
          action={canWrite ? { label: 'Create your first check', onClick: () => navigate('/checks'), icon: Plus } : undefined}
        />
      </PageContainer>
    );
  }

  const knownPlanDays = planDays ?? (isMember ? null : tierDays);
  const failed = checksError || (error !== null && !current);
  const late = shown !== null && endsNow(shown) && Math.max(now, shown.loaded.atMs) - shown.loaded.report.dataThroughMs > LATE_MS;

  return (
    <PageContainer>
      {header}
      <div ref={top} tabIndex={-1} className="mx-auto w-full max-w-7xl scroll-mt-4 space-y-6 px-4 pb-10 outline-none sm:px-6 lg:px-8">
        {!checksError && (
          <ReportFilters
            checks={checks}
            choice={{ scope, period }}
            onChoice={choose}
            planDays={knownPlanDays}
            onLocked={() => setLockedAsked(true)}
            today={today}
            dates={shown && periodDates(shown.model, shown.loaded.report)}
          />
        )}
        {(limited || lockedAsked) && knownPlanDays !== null && <HistoryLimit planDays={knownPlanDays} canUpgrade={!isMember} tier={plan.tier} />}
        {missing && <Notice>That monitor is no longer in this account.</Notice>}
        {waitSeconds !== null && <Notice icon={<Clock />}>Many reports at once. Trying again in {waitSeconds} seconds.</Notice>}
        {shown && late && !updating && !updateFailed && (
          <Notice icon={<Clock />}>
            Our numbers are delayed. Counted up to {formatDateTime(shown.loaded.report.dataThroughMs, shown.loaded.report.timeZone)}.
          </Notice>
        )}
        {updateFailed && current ? (
          <Notice action={!error?.reason && <RetryButton onClick={() => void update()} />}>
            We could not update this report. It shows how things were on {formatDateTime(current.loaded.atMs, timeZone)}. {error?.reason}
          </Notice>
        ) : error && current && (
          <Notice action={!error.reason && <RetryButton onClick={retry} />}>We could not load the older history, so this shows less of it. {error.reason}</Notice>
        )}

        {failed ? (
          <Panel action={!error?.reason && <RetryButton onClick={checksError ? onReload : retry} />}>{error?.reason ?? 'We could not load your report.'}</Panel>
        ) : !checksLoading && inScope.length === 0 ? (
          <Panel>No monitors in this folder.</Panel>
        ) : shown ? (
          <div
            aria-busy={waiting}
            className={cn('space-y-6 transition-opacity motion-reduce:transition-none', waiting && 'pointer-events-none opacity-50')}
          >
            <VerdictCard model={shown.model} onAction={act} />
            {/* Today alone has no days until something of it is counted. */}
            {shown.model.period.n > 0 && (
              <>
                <CardSlot id="record"><RecordCard model={shown.model} report={shown.loaded.report} onAction={act} /></CardSlot>
                <CardSlot id="outages">
                  <OutagesCard model={shown.model} report={shown.loaded.report} onAction={act} openEvent={current && openEvent} />
                </CardSlot>
              </>
            )}
            <CardSlot id="soon"><ComingUpCard model={shown.model} report={shown.loaded.report} onAction={act} /></CardSlot>
            <Footnote {...shown} nowMs={Math.max(now, shown.loaded.atMs)} />
          </div>
        ) : loaded && !checksLoading ? (
          <Panel>We have no history for these dates.</Panel>
        ) : (
          <ReportSkeleton solo={!checksLoading && inScope.length === 1} rows={checksLoading ? 6 : Math.min(inScope.length, 6)} />
        )}
        {sheet && (
          <ReportSheet model={sheet.model} report={sheet.loaded.report} onAction={act} sheet={sheet.open ? sheet.key : null} onClose={closeSheet} />
        )}
      </div>
    </PageContainer>
  );
}

function isInScope(check: Website, scope: Scope): boolean {
  if (scope.kind === 'check') return check.id === scope.id;
  return scope.kind === 'all' || folderHasPrefix(check.folder, scope.path);
}

function scrollToElement(element: HTMLElement | null) {
  if (!element) return;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  element.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
  element.focus({ preventScroll: true });
}

/** Where links on the page scroll to. Gone when its card shows nothing. */
function CardSlot({ id, children }: { id: string; children: ReactNode }) {
  return <div id={id} tabIndex={-1} className="scroll-mt-4 outline-none empty:hidden">{children}</div>;
}

/** False for a range that ended before the newest numbers. */
const endsNow = ({ model, loaded }: Shown): boolean => model.period.n === 0 || model.period.toMs >= loaded.report.dataThroughMs;

function Footnote({ nowMs, ...shown }: Shown & { nowMs: number }) {
  const { model, loaded: { report } } = shown;
  // The end of the last whole day is the start of the next: one ms earlier names the day it belongs to.
  const end = endsNow(shown) ? countedUpTo(report.dataThroughMs, nowMs, report.timeZone) : `the end of ${formatDate(model.period.toMs - 1, report.timeZone)}`;
  return (
    <p className="max-w-[70em] text-xs text-pretty text-muted-foreground">
      Counted from the checks we ran up to {end}. Maintenance, blocked time and time without data never count as up or down.
    </p>
  );
}

function RetryButton({ onClick }: { onClick: () => void }) {
  return (
    <Button variant="outline" size="sm" className="gap-2" onClick={onClick}>
      <RotateCw className="size-4" />
      Try again
    </Button>
  );
}

function Notice({ icon = <CircleAlert />, action, children }: { icon?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg bg-card px-4 py-3 text-sm [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">
      {icon}
      <p className="min-w-0 flex-1">{children}</p>
      {action}
    </div>
  );
}

function Panel({ action, children }: { action?: ReactNode; children: ReactNode }) {
  return (
    <div role="status" className="rp-card flex min-h-64 flex-col items-center justify-center gap-4 text-center">
      <p className="text-base font-medium">{children}</p>
      {action}
    </div>
  );
}
