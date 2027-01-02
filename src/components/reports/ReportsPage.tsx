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
import { useCheckMetrics } from '@/hooks/useCheckMetrics';
import { useChecks } from '@/hooks/useChecks';
import { usePlan } from '@/hooks/usePlan';
import { folderHasPrefix } from '@/lib/folder-utils';
import { lastPreset, periodFor, RANGE_KEY, readMemory, SCOPE_KEY, storedRange, storedScope } from '@/lib/report-memory';
import { dataStartsText } from '@/lib/report-notes';
import { fitToPlan, historyFor, shouldUpdate, wantedHistory, type LoadedReport } from '@/lib/report-request';
import { rollingDates, rollingSummary, rollingWords } from '@/lib/report-rolling';
import { countedUpTo, periodDates, reportSummary } from '@/lib/report-summary';
import { addDays, hasPeriod, hasScope, MAX_REPORT_DAYS, readReportChoice, writeReportChoice, type ReportChoice, type ReportPeriod } from '@/lib/report-url';
import { dayKeyAt, formatDate, formatDateTime } from '@/lib/reports/format';
import { buildReportModel } from '@/lib/reports/model';
import type { PeriodChoice, ReportAction, ReportModel, Scope, SheetKey } from '@/lib/reports/model-types';
import { troubledIn } from '@/lib/reports/setup';
import { nameOf } from '@/lib/reports/spans';
import { cn } from '@/lib/utils';
import type { Website } from '@/types';
import { ComingUpCard } from './ComingUpCard';
import { HistoryLimit } from './HistoryLimit';
import { KpiRow } from './KpiRow';
import { OutagesCard } from './OutagesCard';
import { RecordCard } from './RecordCard';
import { ReportFilters } from './ReportFilters';
import { ReportSheet } from './ReportSheet';
import { ReportSkeleton } from './ReportSkeleton';
import { RollingReport } from './RollingReport';
import { SetupCard, SetupSkeleton } from './SetupCard';
import { SpeedCard } from './SpeedCard';
import { TrendChart } from './TrendChart';
import { VerdictCard } from './VerdictCard';
import './reports.css';

const LATE_MS = 3 * 60 * 60 * 1000;
/** How often a visible tab looks at the clock. Only an answer over half an hour old makes a call. */
const CLOCK_MS = 60 * 1000;
const noLog = () => {};
const ALL: Scope = { kind: 'all' };

/** A range is always saved with it, so the page opens next time as it looks now. */
function rememberScope(scope: Scope, shown: ReportPeriod) {
  if (!localStorage.getItem(RANGE_KEY)) localStorage.setItem(RANGE_KEY, storedRange(shown) ?? storedRange({ days: 30 })!);
  localStorage.setItem(SCOPE_KEY, storedScope(scope));
}

const rememberedChoice = () => readMemory(localStorage.getItem(SCOPE_KEY), localStorage.getItem(RANGE_KEY));

/** The one monitor these choices come down to, if its hours can be shown. A domain is not checked by the hour. */
function hourlyCheck(checks: Website[], scope: Scope): Website | null {
  const some = checks.filter((c) => isInScope(c, scope));
  return some.length === 1 && some[0].type !== 'domain' ? some[0] : null;
}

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

  const [memory, setMemory] = useState(rememberedChoice);
  const choice = useMemo(() => readReportChoice(params, today, memory), [params, today, memory]);
  const wanted = choice.scope;
  const gone = wanted !== null && checks.length > 0 && !checks.some((c) => isInScope(c, wanted));
  const missing = gone && wanted.kind === 'check' && hasScope(params);
  // A remembered monitor or folder that no longer exists is no choice.
  const picked = gone && (missing || !hasScope(params)) ? null : wanted;
  // Without a choice the page asks for one. A single monitor needs no question.
  const asking = picked === null && checks.length !== 1;
  const scope = picked ?? ALL;
  const inScope = useMemo(() => checks.filter((c) => isInScope(c, scope)), [checks, scope]);

  // The tier says what the account keeps until the report does. A member works in an account on Pro.
  const tierDays = plan.isLoading && !isMember ? null : plan.retentionDays;
  // While the page asks it loads what one monitor needs, which answers for every choice. The same after
  // the answer, so a choice made before the numbers are there does not start a second call.
  const [asked, setAsked] = useState(false);
  const solo = asking || asked || scope.kind === 'check' ? true : checksLoading ? null : inScope.length === 1;
  // The last hour and 24 hours come from one monitor's own history, without the account's report.
  const hourly = useMemo(() => hourlyCheck(checks, scope), [checks, scope]);
  const hours = 'hours' in choice.period && !asking && (checksLoading || hourly) ? choice.period.hours : null;
  // It can still turn out to be the only monitor, and then its hours need no account report.
  const mayBeHours = asking && checksLoading && 'hours' in choice.period;
  const dayChoice = useMemo<PeriodChoice>(() => ('hours' in choice.period ? { days: 30 } : choice.period), [choice]);
  const { find, planDays, loading, waitSeconds, error, retry, reload } = useAccountReport(timeZone, (days) =>
    (hours || mayBeHours ? null : wantedHistory(fitToPlan(dayChoice, days, today).period, today, solo, days ?? tierDays)));
  const { period, limited } = useMemo(() => fitToPlan(dayChoice, planDays, today), [dayChoice, planDays, today]);

  const loaded = find(historyFor(period, today));
  const current = useMemo<Shown | null>(() => {
    if (asking || !loaded || inScope.length === 0 || loaded.report.days.length === 0) return null;
    return { loaded, model: buildReportModel({ report: loaded.report, checks, period, scope, nowMs: Math.max(now, loaded.atMs) }) };
  }, [asking, loaded, inScope, checks, period, scope, now]);
  const troubled = useMemo(() => (asking && loaded ? troubledIn(loaded.report, checks, period) : null), [asking, loaded, checks, period]);

  // Once per choice. On days only the response time comes from it, so a heartbeat does not need it.
  // They are the days on the page: just after midnight those end yesterday.
  const counted = current?.model.period;
  const exact = useCheckMetrics(
    hours ? hourly && { checkId: hourly.id, period: { hours } }
      : counted?.n && hourly && hourly.type !== 'heartbeat'
        ? { checkId: hourly.id, period: { from: current!.loaded.report.days[counted.from], to: current!.loaded.report.days[counted.to - 1] }, throughMs: counted.toMs }
        : null,
  );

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
      const nowMs = Date.now();
      if (hours) {
        const rolling = exact.answer && { need: { history: 'short' as const }, atMs: exact.answer.atMs };
        if (!shouldUpdate({ loaded: rolling, visible, updating: false, lastTryMs: lastTry.current, nowMs })) return;
        lastTry.current = nowMs;
        exact.reload();
      } else if (shouldUpdate({ loaded, visible, updating, lastTryMs: lastTry.current, nowMs })) void update();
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

  // The address says all that is chosen, so Back and a shared link show exactly this.
  useEffect(() => {
    if (checksLoading || checks.length === 0) return;
    if (!hasPeriod(params, today) || (picked && !hasScope(params))) {
      setParams((p) => writeReportChoice(p, { scope: missing ? wanted : picked, period: hours ? { hours } : asking ? choice.period : dayChoice }), { replace: true });
    }
  }, [checksLoading, checks, params, today, missing, wanted, picked, asking, choice, hours, dayChoice, setParams]);

  // A link to one monitor, as from a client report, is a choice of that monitor.
  const opened = checks.length > 0 && !gone && hasScope(params) && wanted?.kind === 'check' ? wanted.id : null;
  useEffect(() => {
    if (opened) rememberScope({ kind: 'check', id: opened }, choice.period);
    // Only on arrival: a later choice saves itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  // A choice made in another tab is followed here, as far as this tab does not show own dates.
  useEffect(() => {
    const follow = (event: StorageEvent) => {
      if (event.key !== SCOPE_KEY && event.key !== RANGE_KEY) return;
      const next = rememberedChoice();
      setMemory(next);
      setParams((p) => {
        const here = readReportChoice(p, dayKeyAt(Date.now(), timeZone), next);
        return writeReportChoice(p, {
          scope: event.key === SCOPE_KEY && next.scope ? next.scope : here.scope,
          period: event.key === RANGE_KEY && next.period && !('from' in here.period) ? next.period : here.period,
        });
      }, { replace: true });
    };
    window.addEventListener('storage', follow);
    return () => window.removeEventListener('storage', follow);
  }, [setParams, timeZone]);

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
  const [speedPick, setSpeedPick] = useState<{ checkId: string; nonce: number } | null>(null);
  const [lockedAsked, setLockedAsked] = useState(false);
  const [copied, markCopied] = useCopiedKey();

  /** `remember`: what the reader picked in the filters is where the page opens next time. */
  const choose = (next: ReportChoice, remember?: 'scope' | 'period') => {
    const range = remember === 'period' ? storedRange(next.period) : null;
    if (remember === 'scope' && next.scope) rememberScope(next.scope, next.period);
    if (range) localStorage.setItem(RANGE_KEY, range);
    if (remember) setMemory(rememberedChoice());
    closeSheet();
    setNow(Date.now());
    setOpenEvent(null);
    setSpeedPick(null);
    setLockedAsked(false);
    if (asking) setAsked(true);
    // An answer to the question takes its place, so Back leaves the page.
    setParams((now) => writeReportChoice(now, next), { replace: asking });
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
        choose({ scope: action.scope, period }, 'scope');
        scrollToElement(top.current);
        break;
      case 'sheet':
        setSheet((s) => ({ ...(s?.open ? s : shown), key: action.sheet, open: true }));
        break;
      case 'speed':
        setSpeedPick((before) => ({ checkId: action.checkId, nonce: (before?.nonce ?? 0) + 1 }));
        scrollToElement(document.getElementById('speed'));
        break;
    }
  };

  const rolling = hours && hourly && exact.answer ? exact.answer.metrics.report : null;
  const copy = async () => {
    const text = rolling ? rollingSummary(rollingWords(nameOf(hourly!), hours!, rolling, Date.now()), rolling)
      : shown && !hours ? reportSummary(shown.model, shown.loaded.report, period) : null;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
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
        <Button variant="outline" size="sm" className="gap-2" disabled={hours ? !rolling : !current} onClick={() => void copy()}>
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
  const failure = hours ? exact.error : error;
  const failed = checksError || (failure !== null && (hours ? !exact.answer : !current));
  const wait = hours ? exact.waitSeconds : waitSeconds ?? exact.waitSeconds;
  const failureText = failure?.reason ?? (hours ? exact.error?.message : null) ?? 'We could not load your report.';
  const late = !hours && shown !== null && endsNow(shown) && Math.max(now, shown.loaded.atMs) - shown.loaded.report.dataThroughMs > LATE_MS;

  // Only ever with the days they belong to.
  const figures = { metrics: current && exact.answer ? exact.answer.metrics : null, metricsState: current ? exact.state : 'off', live: false } as const;

  const shownPeriod = hours ? { hours } : asking ? choice.period : period;
  const chooseScope = (next: Scope) => {
    choose({ scope: next, period: periodFor(shownPeriod, memory, asking || hourly !== null, hourlyCheck(checks, next) !== null) }, 'scope');
  };

  return (
    <PageContainer>
      {header}
      <div ref={top} tabIndex={-1} className="w-full scroll-mt-4 space-y-6 px-4 pb-10 outline-none sm:px-6 lg:px-8">
        {!checksError && (
          <ReportFilters
            checks={checks}
            choice={{ scope: asking ? null : scope, period: shownPeriod }}
            onPeriod={(next) => choose({ scope: picked, period: next }, 'period')}
            onScope={chooseScope}
            onClearDates={() => choose({ scope: picked, period: lastPreset(memory, asking || hourly !== null) })}
            oneMonitor={asking || hourly !== null}
            planDays={knownPlanDays}
            onLocked={() => setLockedAsked(true)}
            today={today}
            newestDay={loaded ? dayKeyAt(loaded.report.dataThroughMs - 1, timeZone) : today}
            dates={hours ? rolling && rollingDates(rolling) : current && periodDates(current.model, current.loaded.report, period)}
            note={!hours && current ? dataStartsText(current.model, current.loaded.report, period) : null}
          />
        )}
        {((limited && !hours) || lockedAsked) && knownPlanDays !== null && <HistoryLimit planDays={knownPlanDays} canUpgrade={!isMember} tier={plan.tier} />}
        {missing && <Notice>That monitor is not in this account.</Notice>}
        {wait !== null && !asking && <Notice icon={<Clock />}>Many reports at once. Trying again in {wait} seconds.</Notice>}
        {shown && late && !updating && !updateFailed && (
          <Notice icon={<Clock />}>
            Our numbers are delayed. Counted up to {formatDateTime(shown.loaded.report.dataThroughMs, shown.loaded.report.timeZone)}.
          </Notice>
        )}
        {hours ? exact.error && exact.answer && (
          <Notice action={!exact.error.reason && <RetryButton onClick={exact.reload} />}>
            We could not update this report. It shows how things were on {formatDateTime(exact.answer.atMs, timeZone)}. {exact.error.reason}
          </Notice>
        ) : updateFailed && current ? (
          <Notice action={!error?.reason && <RetryButton onClick={() => void update()} />}>
            We could not update this report. It shows how things were on {formatDateTime(current.loaded.atMs, timeZone)}. {error?.reason}
          </Notice>
        ) : error && current && (
          <Notice action={!error.reason && <RetryButton onClick={retry} />}>We could not load the older history, so this shows less of it. {error.reason}</Notice>
        )}

        {!hours && current && exact.error && (
          <Notice action={!exact.error.reason && <RetryButton onClick={exact.reload} />}>We could not load the average response. {exact.error.message}</Notice>
        )}

        {asking && !checksError ? (
          checks.length === 0 ? <SetupSkeleton /> : (
            <SetupCard
              checks={checks}
              troubled={troubled}
              onScope={(next) => {
                chooseScope(next);
                scrollToElement(top.current);
              }}
            />
          )
        ) : failed ? (
          <Panel action={!failure?.reason && <RetryButton onClick={checksError ? onReload : hours ? exact.reload : retry} />}>{failureText}</Panel>
        ) : !checksLoading && inScope.length === 0 ? (
          <Panel>No monitors in this folder.</Panel>
        ) : hours ? (
          exact.answer && hourly
            ? <RollingReport name={nameOf(hourly)} hours={hours} metrics={exact.answer.metrics} switchedOff={!!hourly.disabled} />
            : <ReportSkeleton solo rows={1} />
        ) : shown ? (
          <div
            aria-busy={waiting}
            className={cn('space-y-6 transition-opacity motion-reduce:transition-none', waiting && 'pointer-events-none opacity-50')}
          >
            {/* Today alone has no days until something of it is counted. Then the panel has no numbers. */}
            <VerdictCard
              model={shown.model}
              report={shown.loaded.report}
              dates={periodDates(shown.model, shown.loaded.report, period)}
              stats={shown.model.period.n > 0 && <KpiRow {...figures} model={shown.model} report={shown.loaded.report} />}
              onAction={act}
            />
            {shown.model.period.n > 0 && (
              <>
                <CardSlot id="trend"><TrendChart {...figures} model={shown.model} report={shown.loaded.report} /></CardSlot>
                <CardSlot id="record"><RecordCard model={shown.model} report={shown.loaded.report} onAction={act} canUpgrade={!isMember} /></CardSlot>
                <CardSlot id="outages">
                  <OutagesCard model={shown.model} report={shown.loaded.report} onAction={act} openEvent={current && openEvent} />
                </CardSlot>
              </>
            )}
            <div className="sp-two">
              {shown.model.period.n > 0 && (
                <CardSlot id="speed"><SpeedCard model={shown.model} report={shown.loaded.report} onAction={act} pick={speedPick} /></CardSlot>
              )}
              <CardSlot id="soon"><ComingUpCard model={shown.model} report={shown.loaded.report} onAction={act} /></CardSlot>
            </div>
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
