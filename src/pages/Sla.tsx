import * as React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { billingPlansHref } from '@/lib/billing-links';
import { toast } from 'sonner';
import { Eye, Gauge, Loader2, Lock, Mail, Plus } from 'lucide-react';
import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui';
import EmptyState from '@/components/ui/EmptyState';
import { PageContainer, PageHeader } from '@/components/layout';
import { apiClient } from '@/api/client';
import { useAccount } from '@/AccountProvider';
import { usePlan } from '@/hooks/usePlan';
import { useSlaPeriod, useSlaReports } from '@/hooks/useSlaReports';
import { EmailPreviewDialog, type EmailPreview } from '@/components/sla/EmailPreviewDialog';
import { SlaReportSheet } from '@/components/sla/SlaReportSheet';
import { InsufficientDataPill, SlaStatusPill } from '@/components/sla/SlaStatusPill';
import { ErrorBudgetBar } from '@/components/sla/ErrorBudgetBar';
import {
  currentPeriod,
  formatAvailability,
  formatClientPercent,
  formatAvgResponse,
  formatDayInZone,
  formatSlaDuration,
  formatTarget,
  formatTimeInZone,
  periodLabel,
  reportKind,
} from '@/lib/sla';
import { cn } from '@/lib/utils';
import type { SlaPeriod, SlaReport } from '@/types';

const cardClass = 'bg-card border-0 shadow-lg';
// As many columns as fit: one on a phone, three or four on a wide screen. Cards never stretch to fill a row.
const gridClass = 'grid gap-4 grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))]';

export default function Sla() {
  const account = useAccount();
  const navigate = useNavigate();
  const { slaReporting, maxSlaReports } = usePlan();
  const { reports, loading, error } = useSlaReports(account.accountId);
  const [sheetOpen, setSheetOpen] = React.useState(false);

  const canCreate = slaReporting && account.canWrite;
  const atCap = reports.length >= maxSlaReports;

  const newButton = canCreate ? (
    atCap ? (
      <Tooltip>
        <TooltipTrigger asChild>
          <span tabIndex={0}>
            <Button size="sm" className="gap-2" disabled>
              <Plus className="size-4" />
              New report
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent>You have {maxSlaReports} reports, the most an account can keep. Delete one to add another.</TooltipContent>
      </Tooltip>
    ) : (
      <Button size="sm" className="gap-2 cursor-pointer" onClick={() => setSheetOpen(true)}>
        <Plus className="size-4" />
        New report
      </Button>
    )
  ) : null;

  return (
    <PageContainer>
      <PageHeader
        title="Client reports"
        description="Monthly reports your clients get by email"
        icon={Gauge}
        actions={newButton}
      />

      <div className="w-full space-y-6 px-4 pb-10 sm:px-6 lg:px-8">
        {!slaReporting && !account.isMember && <UpgradeCard hasReports={reports.length > 0} />}

        {error && (
          <Card className={cardClass}>
            <CardContent className="p-4 sm:p-6 text-sm text-destructive">{error}</CardContent>
          </Card>
        )}

        {loading ? (
          <div className={gridClass}>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-56 rounded-xl" />
            ))}
          </div>
        ) : reports.length === 0 ? (
          slaReporting && !error ? (
            <EmptyState
              icon={Gauge}
              title="No client reports yet"
              description="Pick a client's checks and add your logo. Switch on the monthly email to send the report on the 1st of every month."
              action={canCreate ? { label: 'New report', onClick: () => setSheetOpen(true), icon: Plus } : undefined}
            />
          ) : null
        ) : (
          <div className={gridClass}>
            {reports.map((r) => (
              <ReportCard key={r.id} report={r} readOnly={!slaReporting} />
            ))}
          </div>
        )}
      </div>

      {canCreate && (
        <SlaReportSheet
          open={sheetOpen}
          onOpenChange={setSheetOpen}
          report={null}
          onSaved={(id) => id && navigate(`/sla/${id}`)}
        />
      )}
    </PageContainer>
  );
}

function UpgradeCard({ hasReports }: { hasReports: boolean }) {
  const [loading, setLoading] = React.useState(false);
  const [example, setExample] = React.useState<EmailPreview | null>(null);

  const openExample = async () => {
    setLoading(true);
    const res = await apiClient.previewSampleClientReport();
    setLoading(false);
    if (!res.success || !res.data?.html) {
      toast.error(res.error ?? 'Could not load the example');
      return;
    }
    setExample(res.data);
  };

  return (
    <Card className={cn(cardClass, 'lg:flex lg:items-center lg:justify-between lg:gap-8')}>
      <CardHeader className="p-4 sm:p-6 lg:flex-1 lg:p-8">
        <CardTitle className="text-xl">
          {hasReports ? 'Your reports are read-only' : 'Show clients what they pay you for'}
        </CardTitle>
        <CardDescription className="max-w-3xl">
          {hasReports
            ? 'Client and SLA reports are part of Pro. Your past reports stay here to read, but they no longer update and no monthly emails go out. Upgrade to switch them back on.'
            : 'On Pro, each client gets a monthly email with your logo and your note, sent on the 1st. It shows how much of the month their website was online, the outages, the response time, and when the certificate and domain expire. Did you promise a target, like 99.9%? Make it an SLA report instead.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap items-center gap-2 px-4 pt-0 pb-4 sm:px-6 sm:pb-6 lg:shrink-0 lg:p-8">
        <Button asChild size="sm" className="cursor-pointer">
          <Link to={billingPlansHref('pro')}>Upgrade to Pro</Link>
        </Button>
        {!hasReports && (
          <Button size="sm" variant="outline" className="gap-2 cursor-pointer" onClick={openExample} disabled={loading}>
            {loading ? <Loader2 className="size-4 animate-spin" /> : <Eye className="size-4" />}
            See an example
          </Button>
        )}
      </CardContent>

      <EmailPreviewDialog preview={example} onClose={() => setExample(null)} title="Example client report" />
    </Card>
  );
}

function ReportCard({ report, readOnly }: { report: SlaReport; readOnly: boolean }) {
  const tz = report.timezone;
  const isClient = reportKind(report) === 'client';
  const period = React.useMemo(() => currentPeriod(Date.now(), tz), [tz]);
  const doc = useSlaPeriod(report.id, period);
  const stale = !!doc && doc.timezone !== tz;
  const o = doc && !stale ? doc.overall : null;

  const recipients = report.schedule?.recipients?.length ?? 0;
  const emailLine = report.schedule?.enabled && recipients > 0
    ? `Monthly email to ${recipients} ${recipients === 1 ? 'recipient' : 'recipients'}${report.nextSendAfter && !readOnly ? `, next on ${formatDayInZone(report.nextSendAfter, tz)}` : ''}`
    : 'No email';
  const checkCount = doc?.checks?.length;

  return (
    <Link
      to={`/sla/${report.id}`}
      className="group block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Card className={cn(cardClass, 'h-full transition-colors group-hover:bg-accent/30')}>
        <CardContent className="p-5 sm:p-6 space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="font-semibold truncate">{report.name}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {!isClient && report.targetPercent ? `Target ${formatTarget(report.targetPercent)}` : 'Client report'} · {periodLabel(period)} so far
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {readOnly && <Lock className="size-3.5 text-muted-foreground" aria-label="Read-only" />}
              {o && !isClient && <SlaStatusPill status={o.status} size="sm" />}
            </div>
          </div>

          <div className="flex items-end justify-between gap-4">
            {doc === undefined ? (
              <Skeleton className="h-10 w-40" />
            ) : o ? (
              <div className="min-w-0">
                <div
                  className={cn(
                    'font-mono text-3xl sm:text-4xl font-semibold tracking-tight tabular-nums',
                    o.availability === null && 'text-muted-foreground text-2xl sm:text-2xl',
                    !isClient && o.status === 'breached' && 'text-destructive',
                  )}
                >
                  {isClient ? formatClientPercent(o.availability) : formatAvailability(o.availability)}
                  {isClient && o.availability !== null && (
                    <span className="ml-2 font-sans text-sm font-normal tracking-normal text-muted-foreground">online</span>
                  )}
                </div>
                {o.insufficientData && <InsufficientDataPill className="mt-2" />}
              </div>
            ) : (
              <div className="text-sm text-muted-foreground">
                {stale ? 'Recalculating in the new time zone. Open the report.' : 'Numbers appear after the next data run, within a few hours.'}
              </div>
            )}
          </div>

          {o && !isClient && o.availability !== null && <ErrorBudgetBar used={o.budgetUsed} />}
          {doc && o && isClient && <ClientFigures period={doc} />}

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>
              {checkCount !== undefined
                ? `${checkCount} ${checkCount === 1 ? 'check' : 'checks'}`
                : scopeLabel(report)}
            </span>
            <span className="font-mono">{tz}</span>
            <span className="inline-flex items-center gap-1">
              <Mail className="size-3 shrink-0" />
              {emailLine}
            </span>
            {doc && !stale && <span>Data through {formatTimeInZone(doc.dataThrough, tz)}</span>}
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}

function ClientFigures({ period }: { period: SlaPeriod }) {
  const measured = period.overall.availability !== null;
  const figures = [
    { label: 'Downtime', value: measured ? formatSlaDuration(period.overall.downMs) : '-' },
    { label: 'Outages', value: measured ? String(period.incidentsTotal) : '-' },
    { label: 'Avg response', value: formatAvgResponse(period.extras?.avgResponseMs) },
  ];
  return (
    <dl className="grid grid-cols-3 gap-4">
      {figures.map((f) => (
        <div key={f.label} className="min-w-0">
          <dt className="text-xs text-muted-foreground">{f.label}</dt>
          <dd className="mt-0.5 font-mono text-sm tabular-nums">{f.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function scopeLabel(r: SlaReport): string {
  const parts: string[] = [];
  if (r.checkIds?.length) parts.push(`${r.checkIds.length} ${r.checkIds.length === 1 ? 'check' : 'checks'}`);
  if (r.folderPaths?.length) parts.push(`${r.folderPaths.length} ${r.folderPaths.length === 1 ? 'folder' : 'folders'}`);
  return parts.join(', ') || 'No checks';
}
