import * as React from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { billingPlansHref } from '@/lib/billing-links';
import { toast } from 'sonner';
import { ArrowLeft, Gauge, Loader2, Lock, Pencil, RefreshCw, Send, Trash2 } from 'lucide-react';
import {
  Button,
  Card,
  CardContent,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
} from '@/components/ui';
import ConfirmationModal from '@/components/ui/ConfirmationModal';
import { PageContainer, PageHeader } from '@/components/layout';
import { apiClient } from '@/api/client';
import { warnBeforeLeaving } from '@/lib/leave-warning';
import { useAccount } from '@/AccountProvider';
import { useMobile } from '@/hooks/useMobile';
import { usePlan } from '@/hooks/usePlan';
import { useSlaPeriod, useSlaReport } from '@/hooks/useSlaReports';
import { SlaReportSheet } from '@/components/sla/SlaReportSheet';
import { useNoteDrafts } from '@/components/sla/useNoteDrafts';
import { ClientNoteCard } from '@/components/sla/ClientNoteCard';
import { SlaChecks, SlaDailyChart, SlaPeriodLogs, SlaPeriodSummary } from '@/components/sla/SlaPeriodView';
import { cn } from '@/lib/utils';
import { currentPeriod, formatTarget, isValidPeriod, periodLabel, recentPeriods, reportKind, warnsAboutNotes } from '@/lib/sla';
import type { SlaReport as SlaReportDoc } from '@/types';

const cardClass = 'rounded-xl bg-card border-0 shadow-lg';
// The same body as Reports, Checks and Live: the full width, with the page's own padding.
const bodyClass = '@container w-full space-y-6 px-4 pb-10 sm:px-6 lg:px-8';
const CURRENT_WAIT_MS = 90_000;

const extrasKey = (reportId: string, period: string) => `${reportId}/${period}/extras`;

export default function SlaReport() {
  const { reportId } = useParams<{ reportId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const account = useAccount();
  const { slaReporting } = usePlan();
  const isNarrow = useMobile();
  // True from the delete call until the page is left (or the delete fails), so
  // no listener is open on a report that is going away.
  const [deleting, setDeleting] = React.useState(false);
  const report = useSlaReport(reportId, deleting);

  const tz = report?.timezone ?? 'UTC';
  const current = React.useMemo(() => currentPeriod(Date.now(), tz), [tz]);
  const periods = React.useMemo(() => recentPeriods(Date.now(), tz), [tz]);
  const requested = searchParams.get('period');
  const period = isValidPeriod(requested) && requested <= current ? requested : current;
  const options = periods.includes(period) ? periods : [period, ...periods];

  const [nonce, setNonce] = React.useState(0);
  const doc = useSlaPeriod(report ? report.id : undefined, report ? period : null, nonce, deleting);
  const stale = !!doc && !!report && doc.timezone !== report.timezone;
  const [computing, setComputing] = React.useState(false);
  const [computeError, setComputeError] = React.useState<string | null>(null);
  const attempted = React.useRef(new Set<string>());
  // Key of the last month this view asked the server to compute.
  const [triedKey, setTriedKey] = React.useState<string | null>(null);

  // Preview and test mail wait for the month on screen: the server previews the
  // running month when the asked one has no numbers yet. A month seen once stays
  // ready while it is read again after a refresh.
  const computeKey = report ? `${report.id}/${period}/${report.timezone}` : '';
  const view = doc && !stale ? doc : null;
  const [seenKey, setSeenKey] = React.useState('');
  if (view && seenKey !== computeKey) setSeenKey(computeKey);
  const monthReady = !!view || (doc === undefined && !!computeKey && seenKey === computeKey);

  const [editOpen, setEditOpen] = React.useState(false);
  const [confirmDelete, setConfirmDelete] = React.useState(false);
  const [sending, setSending] = React.useState(false);

  const noteDrafts = useNoteDrafts(reportId, report?.notes);
  const warn = warnsAboutNotes(report, noteDrafts.unsaved, account.canWrite && slaReporting && !deleting);
  React.useEffect(() => (warn ? warnBeforeLeaving(window) : undefined), [warn]);

  const compute = React.useCallback(async (r: SlaReportDoc, p: string) => {
    setComputing(true);
    setComputeError(null);
    const res = await apiClient.refreshSlaReport(r.id, p);
    setComputing(false);
    if (!res.success) setComputeError(res.error ?? 'Could not compute this month.');
    else setNonce((n) => n + 1);
  }, []);

  // A month with no doc, or one computed in an old time zone, is computed on
  // demand (rate-limited server side). Right after a save the server is
  // already computing the current month, so wait for it a little first.
  const needsCompute = !!report && (doc === null || stale);
  React.useEffect(() => {
    if (!needsCompute || !report || !slaReporting || deleting) return;
    const key = `${report.id}/${period}/${report.timezone}`;
    if (attempted.current.has(key)) return;
    if (period === current && Date.now() - (report.updatedAt ?? 0) < CURRENT_WAIT_MS) {
      const t = setTimeout(() => setNonce((n) => n + 1), 5000);
      return () => clearTimeout(t);
    }
    attempted.current.add(key);
    // The same run fills in the client figures, so the effect below stays out of it.
    if (reportKind(report) === 'client') attempted.current.add(extrasKey(report.id, period));
    setTriedKey(key);
    void compute(report, period);
  }, [needsCompute, report, period, current, slaReporting, compute, nonce, deleting]);

  // A client month from before response times and expiry dates were kept: ask for
  // them once. Quiet, since the month on screen is right without them, and the
  // live listener shows them when they arrive.
  const needsExtras = !!report && reportKind(report) === 'client' && !!doc && !stale && !doc.extras;
  const savedAt = report?.updatedAt ?? 0;
  const id = report?.id;
  React.useEffect(() => {
    if (!needsExtras || !id || !slaReporting || deleting) return;
    const key = extrasKey(id, period);
    if (attempted.current.has(key)) return;
    const ask = () => {
      if (attempted.current.has(key)) return;
      attempted.current.add(key);
      void apiClient.refreshSlaReport(id, period);
    };
    // Right after a save the server is already computing the current month.
    const wait = period === current ? savedAt + CURRENT_WAIT_MS - Date.now() : 0;
    if (wait <= 0) return ask();
    const t = setTimeout(ask, wait);
    return () => clearTimeout(t);
  }, [needsExtras, id, period, current, savedAt, slaReporting, deleting]);

  const setPeriod = (p: string) => {
    setComputeError(null);
    const next = new URLSearchParams(searchParams);
    if (p === current) next.delete('period');
    else next.set('period', p);
    setSearchParams(next, { replace: true });
  };

  const sendTest = async () => {
    if (!report) return;
    setSending(true);
    const res = await apiClient.sendSlaReportTest(report.id, period);
    setSending(false);
    if (res.success) toast.success(res.data?.sentTo ? `Test email sent to ${res.data.sentTo}` : 'Test email sent to your address');
    else toast.error(res.error ?? 'Could not send the test email');
  };

  const remove = async () => {
    if (!report || deleting) return;
    setConfirmDelete(false);
    setDeleting(true);
    const res = await apiClient.deleteSlaReport(report.id);
    if (res.success) {
      toast.success('Report deleted');
      navigate('/sla');
    } else {
      setDeleting(false);
      toast.error(res.error ?? 'Could not delete the report');
    }
  };

  if (report === null) {
    return (
      <PageContainer>
        <PageHeader title="Client report" icon={Gauge} />
        <div className={bodyClass}>
          <Card className={cardClass}>
            <CardContent className="p-6 sm:p-8 space-y-4">
              <p className="text-sm text-muted-foreground">This report does not exist, or you don't have access to it.</p>
              <Button asChild size="sm" variant="outline">
                <Link to="/sla">All client reports</Link>
              </Button>
            </CardContent>
          </Card>
        </div>
      </PageContainer>
    );
  }

  const canWrite = account.canWrite;
  const loading = report === undefined || doc === undefined;
  const isClient = !!report && reportKind(report) === 'client';

  const note = report && isClient ? (
    <ClientNoteCard
      key={`${report.id}/${period}`}
      report={report}
      period={period}
      sentAt={doc === undefined ? undefined : doc?.sentRecord?.sentAt ?? null}
      canEdit={canWrite && slaReporting}
      sends={slaReporting}
      ready={monthReady}
      drafts={noteDrafts}
    />
  ) : null;

  // Below lg this is a row of its own in the page: the header's action slot is
  // as wide as its content, which pushed the last button off a phone. The
  // month gets its own line when the buttons leave it too little room.
  const actions = report ? (
    <div className="flex flex-wrap items-center gap-2">
      <Select value={period} onValueChange={setPeriod}>
        <SelectTrigger size="sm" className="h-8 w-auto flex-1 basis-36 cursor-pointer sm:w-[190px] sm:flex-none" aria-label="Month">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {options.map((p) => (
            <SelectItem key={p} value={p} className="cursor-pointer">
              {periodLabel(p)}{p === current ? ' (so far)' : ''}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {canWrite && (
        <div className="flex items-center gap-2">
          {slaReporting && (
            <Button size="sm" variant="outline" className="h-8 gap-2 cursor-pointer" onClick={sendTest} disabled={sending || !monthReady} aria-label="Send test email">
              {sending ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
              <span className="hidden sm:inline">Send test email</span>
            </Button>
          )}
          {slaReporting && (
            <Button size="sm" variant="outline" className="h-8 gap-2 cursor-pointer" onClick={() => setEditOpen(true)} aria-label="Edit report">
              <Pencil className="size-4" />
              <span className="hidden sm:inline">Edit</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="h-8 px-2 cursor-pointer text-muted-foreground hover:text-destructive"
            onClick={() => setConfirmDelete(true)}
            disabled={deleting}
            aria-label="Delete report"
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      )}
    </div>
  ) : null;

  return (
    <PageContainer>
      <PageHeader
        title={report?.name ?? 'Client report'}
        description={
          report
            ? `${!isClient && report.targetPercent ? `Target ${formatTarget(report.targetPercent)}` : 'Client report'} · All times in ${report.timezone}`
            : undefined
        }
        icon={Gauge}
        actions={isNarrow ? undefined : actions}
      />

      <div className="flex-1 w-full">
        <div className={bodyClass}>
          <Link to="/sla" className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
            <ArrowLeft className="size-3.5" />
            All client reports
          </Link>

          {isNarrow && actions}

          {!slaReporting && !account.isMember && (
            <Card className={cardClass}>
              <CardContent className="p-4 sm:p-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex items-start gap-3 min-w-0">
                  <Lock className="size-4 mt-0.5 shrink-0 text-muted-foreground" />
                  <p className="text-sm text-muted-foreground">
                    Read-only. Client and SLA reports are part of Pro, so this report no longer updates and no emails go out.
                  </p>
                </div>
                <Button asChild size="sm" className="shrink-0 cursor-pointer">
                  <Link to={billingPlansHref('pro')}>Upgrade to Pro</Link>
                </Button>
              </CardContent>
            </Card>
          )}

          {loading ? (
            <Skeleton className="h-36 rounded-xl" />
          ) : view ? (
            <SlaPeriodSummary report={report} period={view} />
          ) : null}
          {loading ? (
            <Skeleton className="h-44 rounded-xl" />
          ) : view ? (
            <SlaDailyChart period={view} isCurrent={period === current} />
          ) : null}
          {/* The note keeps its own place in the page, beside the checks. Inside
              a part that comes and goes with the numbers it would be remounted
              when they arrive, and lose an open preview and the cursor. A month
              with no numbers says so where the checks would be. */}
          <div className={cn('grid grid-cols-[minmax(0,1fr)] gap-6', note && '@5xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]')}>
            {loading ? (
              <Skeleton className="h-64 rounded-xl" />
            ) : view ? (
              <SlaChecks report={report} period={view} />
            ) : (
              <Card className={cardClass}>
                <CardContent className="px-4 py-5 sm:px-8 sm:py-7">
                  {computing || (needsCompute && slaReporting && !computeError && triedKey !== computeKey) ? (
                    <div className="flex items-center gap-3 text-sm text-muted-foreground">
                      <Loader2 className="size-4 animate-spin shrink-0" />
                      Computing {periodLabel(period)}{stale ? ` in ${report.timezone}` : ''}. This takes a few seconds.
                    </div>
                  ) : computeError ? (
                    <div className="space-y-3">
                      <p className="text-sm text-destructive">{computeError}</p>
                      <Button
                        size="sm"
                        variant="outline"
                        className="gap-2 cursor-pointer"
                        onClick={() => void compute(report, period)}
                      >
                        <RefreshCw className="size-4" />
                        Try again
                      </Button>
                    </div>
                  ) : (
                    <p className="text-sm text-muted-foreground">No numbers for {periodLabel(period)}.</p>
                  )}
                </CardContent>
              </Card>
            )}
            {note}
          </div>
          {!loading && view ? <SlaPeriodLogs report={report} period={view} /> : null}
        </div>
      </div>

      {report && canWrite && slaReporting && (
        <SlaReportSheet
          open={editOpen}
          onOpenChange={setEditOpen}
          report={report}
          previewPeriod={period}
          previewReady={monthReady || period === current}
        />
      )}
      <ConfirmationModal
        isOpen={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={remove}
        title="Delete this report?"
        message="Its monthly numbers, notes and email schedule are removed. Your checks and their history are not touched."
        confirmText="Delete report"
        variant="destructive"
      />
    </PageContainer>
  );
}
