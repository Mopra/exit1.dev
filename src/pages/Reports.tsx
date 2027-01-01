import React from 'react';
import { useAccountId } from '@/AccountProvider';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { type DateRange } from 'react-day-picker';
// removed metric icons

import {
  GlowCard,
  CardHeader,
  CardTitle,
  CardContent,
  FilterBar,
  Skeleton,
  Spinner,
  UpgradeBanner,
} from '../components/ui';
import { PageHeader, PageContainer } from '../components/layout';
import { glass } from '../components/ui/glass';
import { BarChart3, List, MousePointerClick, Plus } from 'lucide-react';
import EmptyState from '../components/ui/EmptyState';
import { useChecks } from '../hooks/useChecks';
import { useLocalStorage } from '../hooks/useLocalStorage';
import type { TimeRange } from '../components/ui/TimeRangeSelector';
import { useMobile } from '../hooks/useMobile';
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
} from '../components/ui';
import * as Recharts from 'recharts';
import { apiClient } from '../api/client';
import type { ReportMetrics } from '../api/types';
import { usePlan } from '../hooks/usePlan';
import { cheapestTierForRetentionDays, formatRetentionForTier, nextTierWithMore } from '../lib/subscription';
import {
  isLonePoint,
  NO_DATA,
  REPORT_RANGE_DAYS,
  reportBars,
  reportFigures,
  reportNotes,
  reportRange,
  retryDelayMs,
  type ReportBar,
} from '../lib/report-view';

type Metric = {
  key: string;
  label: string;
  value: string;
  helpText?: string;
};

const Reports: React.FC = () => {
  const accountId = useAccountId();
  const navigate = useNavigate();
  const log = React.useCallback(() => {}, []);
  // Use non-realtime mode to reduce Firestore reads - Reports page only needs the check list for the dropdown
  const { checks, loading: checksLoading } = useChecks(accountId, log, { realtime: false });
  const hasNoChecks = !checksLoading && (!checks || checks.length === 0);
  const { tier, retentionDays } = usePlan();
  // The longest range the page offers. The backend itself reads as far back as
  // the plan keeps history.
  const reportWindowDays = Math.min(retentionDays, 90);
  const nextRetentionTier = React.useMemo(() => nextTierWithMore(tier, 'retentionDays'), [tier]);
  const isMobile = useMobile();

  // v2: default to no selection so we don't accidentally load "All Websites" on first visit
  const [websiteFilter, setWebsiteFilter] = useLocalStorage<string>('reports-website-filter-v2', '');
  // Presets past the window stay visible as locked options naming the tier that
  // unlocks them; picking one shows the upgrade banner instead of applying.
  const { allowedTimeRanges, lockedTimeRanges } = React.useMemo(() => {
    const all = ['1h', '24h', '7d', '30d', '60d', '90d'] as ('1h' | '24h' | '7d' | '30d' | '60d' | '90d')[];
    const locked: Record<string, string> = {};
    for (const r of all) {
      if (REPORT_RANGE_DAYS[r] <= reportWindowDays) continue;
      const unlock = cheapestTierForRetentionDays(REPORT_RANGE_DAYS[r]);
      if (unlock) locked[r] = unlock.name;
    }
    return {
      allowedTimeRanges: all.filter((r) => REPORT_RANGE_DAYS[r] <= reportWindowDays || locked[r]),
      lockedTimeRanges: locked,
    };
  }, [reportWindowDays]);
  const [timeRange, setTimeRange] = useLocalStorage<TimeRange>('reports-date-range-v2', '24h');
  const [calendarDateRange, setCalendarDateRange] = React.useState<DateRange | undefined>(undefined);
  const [showUpgradeBanner, setShowUpgradeBanner] = React.useState(false);

  React.useEffect(() => {
    if (timeRange !== '1h' && timeRange !== '24h' && timeRange !== '7d' && timeRange !== '30d' && timeRange !== '60d' && timeRange !== '90d') {
      setTimeRange('24h');
    }
  }, [setTimeRange, timeRange]);

  // 'all' was an option once and may still be stored.
  React.useEffect(() => {
    if (websiteFilter === 'all') {
      setWebsiteFilter('');
    }
  }, [websiteFilter, setWebsiteFilter]);

  // Deep link from an SLA report: /reports?check=<id> selects that check once.
  const [searchParams, setSearchParams] = useSearchParams();
  const checkParam = searchParams.get('check');
  React.useEffect(() => {
    if (!checkParam) return;
    setWebsiteFilter(checkParam);
    const next = new URLSearchParams(searchParams);
    next.delete('check');
    setSearchParams(next, { replace: true });
  }, [checkParam, searchParams, setSearchParams, setWebsiteFilter]);

  const [metricsLoading, setMetricsLoading] = React.useState<boolean>(false);
  // Seconds until the page asks again by itself, after the server said to wait.
  const [retryWait, setRetryWait] = React.useState<number | null>(null);
  const [metricsError, setMetricsError] = React.useState<string | null>(null);
  // The answer and the start it was asked for, kept together so they never mix.
  const [loaded, setLoaded] = React.useState<{ data: ReportMetrics; askedStart: number } | null>(null);

  const websiteOptions = React.useMemo(
    () => checks?.map((w) => ({ value: w.id, label: w.name, folder: w.folder, type: w.type, url: w.url })) ?? [],
    [checks]
  );

  React.useEffect(() => {
    if (!accountId) return;
    setMetricsError(null);
    setRetryWait(null);
    // Nothing is fetched until the user selects a check.
    if (!websiteFilter || websiteFilter === 'all') {
      setMetricsLoading(false);
      setLoaded(null);
      return;
    }

    let stale = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const load = async (retried: boolean) => {
      setRetryWait(null);
      const { start, end } = reportRange(timeRange, calendarDateRange, Date.now());
      const result = await apiClient.getReportMetrics(websiteFilter, start, end);
      if (stale) return;
      const waitMs = retryDelayMs(result.retryAfterSeconds, retried);
      if (waitMs !== null) {
        setRetryWait(waitMs / 1000);
        retryTimer = setTimeout(() => void load(true), waitMs);
        return;
      }
      setLoaded(result.success && result.data ? { data: result.data, askedStart: start } : null);
      if (!result.success || !result.data) setMetricsError(result.error || 'Failed to load the report');
      setMetricsLoading(false);
    };

    // The filters live in localStorage, so every open tab follows a choice made
    // in one of them. A hidden tab waits with its own request until it is shown.
    const loadWhenVisible = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', loadWhenVisible);
      void load(false);
    };
    setMetricsLoading(true);
    document.addEventListener('visibilitychange', loadWhenVisible);
    loadWhenVisible();
    return () => {
      stale = true;
      clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', loadWhenVisible);
    };
  }, [accountId, websiteFilter, timeRange, calendarDateRange]);

  const metrics: Metric[] = React.useMemo(() => {
    const figures = loaded && !metricsError ? reportFigures(loaded.data.report) : null;
    const skippedDays = loaded?.data.report.response.skippedDays ?? 0;
    const help = (text: string) => metricsError ?? text;
    return [
      { key: 'uptime', label: 'Uptime', value: figures?.uptime ?? '-', helpText: help('Time up, out of the time measured') },
      { key: 'incidents', label: 'Incidents', value: figures?.incidents ?? '-', helpText: help('Times the site was offline') },
      { key: 'downtime', label: 'Total Downtime', value: figures?.downtime ?? '-', helpText: help('Sum of offline durations') },
      { key: 'mtbi', label: 'MTBI', value: figures?.mtbi ?? '-', helpText: help('Mean Time Between Incidents') },
      {
        key: 'responseTime',
        label: 'Avg Response',
        value: figures?.response ?? '-',
        helpText: help(skippedDays > 0
          ? `Average of the successful checks, without ${skippedDays} ${skippedDays === 1 ? 'day' : 'days'} that had failures`
          : 'Average of the successful checks'),
      },
    ];
  }, [loaded, metricsError]);

  const notes = React.useMemo(
    () => (loaded && !metricsError ? reportNotes(loaded.data.report, loaded.askedStart) : []),
    [loaded, metricsError],
  );

  const chartData = React.useMemo(
    () => (loaded && !metricsError ? reportBars(loaded.data, { shortHours: isMobile }) : []),
    [loaded, metricsError, isMobile],
  );
  const hasResponseTimes = chartData.some((bar) => bar.avgResponseTime !== null);

  // Lines have no dots, so a value between two gaps would not show at all.
  const loneDot = (key: keyof Omit<ReportBar, 'label'>) =>
    function LoneDot({ cx, cy, index }: { cx?: number; cy?: number; index?: number }) {
      const shown = index !== undefined && cx !== undefined && cy !== undefined && isLonePoint(chartData, index, key);
      return shown
        ? <circle key={index} cx={cx} cy={cy} r={3} fill={`var(--color-${key})`} />
        : <g key={index} />;
    };

  const xAxisTickInterval = React.useMemo(() => {
    if (chartData.length <= 1) return 0;
    const maxTicks = isMobile ? 4 : 8;
    return Math.max(0, Math.ceil(chartData.length / maxTicks) - 1);
  }, [chartData.length, isMobile]);

  return (
    <PageContainer>
      <PageHeader
        title="Reports"
        description="Aggregated uptime and performance metrics"
        icon={BarChart3}
      />

      {/* Filters - hidden when user has no checks */}
      {!hasNoChecks && (
      <div className="z-10 bg-background/80 backdrop-blur-sm border-b border-border py-3 sm:py-6 px-2 sm:px-4 md:px-6">
        <FilterBar
          timeRange={calendarDateRange ? '' : (timeRange as TimeRange)}
          onTimeRangeChange={(range) => {
            const days = REPORT_RANGE_DAYS[range];
            if (days !== undefined && days > reportWindowDays) {
              setShowUpgradeBanner(true);
              return;
            }
            setShowUpgradeBanner(false);
            setCalendarDateRange(undefined);
            setTimeRange(range as TimeRange);
          }}
          timeRangeOptions={allowedTimeRanges}
          lockedTimeRanges={lockedTimeRanges}
          dateRange={calendarDateRange}
          onDateRangeChange={setCalendarDateRange}
          maxDateRangeDays={reportWindowDays}
          searchTerm={''}
          onSearchChange={() => {}}
          hideSearch
          statusFilter={'all'}
          onStatusChange={() => {}}
          hideStatus
          websiteFilter={websiteFilter}
          onWebsiteChange={setWebsiteFilter}
          websiteOptions={websiteOptions}
          includeAllWebsitesOption={false}
          websitePlaceholder="Select website"
          loading={false}
          canExport={false}
          variant="full"
          layout={isMobile ? 'stacked' : 'inline'}
          stackedOrder={['website', 'timeRange', 'dateRange']}
        />
      </div>
      )}

      {/* Empty state: user has not created any checks yet */}
      {hasNoChecks && (
        <div className="mt-4 sm:mt-6 p-2 sm:p-4 md:p-6 flex items-center justify-center min-h-[320px]">
          <EmptyState
            variant="empty"
            icon={List}
            title="No Checks Found"
            description="You need to create at least one check to view reports. Get started by adding your first website or endpoint to monitor."
            action={{
              label: 'Create Your First Check',
              onClick: () => navigate('/checks'),
              icon: Plus,
            }}
          />
        </div>
      )}

      {/* Upgrade Banner for free users trying 60d */}
      {!hasNoChecks && showUpgradeBanner && (
        <div className="px-4 sm:px-6 pt-4">
          <UpgradeBanner
            variant="teaser"
            targetTier={nextRetentionTier?.tier}
            message={
              nextRetentionTier && reportWindowDays < 90
                ? `Your plan keeps ${formatRetentionForTier(tier)} of history. Upgrade to ${nextRetentionTier.name} for ${formatRetentionForTier(nextRetentionTier.tier)}.`
                : 'One report covers at most 90 days. For older dates, use the calendar.'
            }
          />
        </div>
      )}

      {/* Empty state: no check selected */}
      {!hasNoChecks && !websiteFilter && (
        <div className="mt-4 sm:mt-6 p-2 sm:p-4 md:p-6 flex items-center justify-center min-h-[320px]">
          <div className="text-center max-w-sm">
            <div className="flex items-center justify-center mb-4">
              <div className={`${glass('primary')} border border-border/50 rounded-full p-4`}>
                <MousePointerClick className="h-8 w-8 text-muted-foreground" />
              </div>
            </div>
            <p className="text-base sm:text-lg font-semibold tracking-tight">Select a check to view data</p>
            <p className="mt-2 text-sm text-muted-foreground">
              Choose a website from the filter above to load uptime metrics, incident history, and response time charts.
            </p>
          </div>
        </div>
      )}

      {/* Metrics */}
      {websiteFilter && (
      <div className="mt-4 sm:mt-6 p-2 sm:p-4 md:p-6 relative">

        {/* Loading Banner - always rendered, positioned absolutely to not affect layout */}
        <div 
          className={`absolute top-0 left-1/2 -translate-x-1/2 z-50 transition-all duration-300 ${
            metricsLoading 
              ? 'opacity-100 translate-y-0 pointer-events-auto' 
              : 'opacity-0 -translate-y-2 pointer-events-none'
          }`}
        >
          <div className={`${glass('primary')} border border-border/50 rounded-lg p-4 flex items-center gap-3 shadow-lg max-w-md`}>
            <Spinner size="sm" />
            <div className="flex-1">
              <p className="text-sm font-medium">Crunching data...</p>
              <p className="text-xs text-muted-foreground">
                {retryWait === null
                  ? 'This usually takes a few seconds.'
                  : `Many reports at once. Trying again in ${retryWait} seconds.`}
              </p>
            </div>
          </div>
        </div>
        
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          {metricsLoading ? (
            // Show skeleton loaders while loading
            Array.from({ length: 5 }).map((_, index) => (
              <GlowCard key={`skeleton-${index}`} className="p-0">
                <div className="m-1">
                  <CardHeader className="space-y-0 pb-2">
                    <Skeleton className="h-4 w-20" />
                  </CardHeader>
                  <CardContent>
                    <Skeleton className="h-8 w-16 mb-2" />
                    <Skeleton className="h-3 w-full" />
                  </CardContent>
                </div>
              </GlowCard>
            ))
          ) : (
            metrics.map((m, i) => (
              <GlowCard
                key={m.key}
                className="relative overflow-hidden p-0 animate-in fade-in-0 slide-in-from-bottom-2 [animation-duration:300ms] [animation-fill-mode:backwards]"
                style={{ animationDelay: `${i * 50}ms` }}
              >
                <div className="m-1">
                  <CardHeader className="space-y-0 pb-2">
                    <CardTitle className="text-sm font-medium">{m.label}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="text-2xl font-bold">{m.value}</div>
                    {m.helpText && (
                      <p className="text-xs text-muted-foreground mt-1">{m.helpText}</p>
                    )}
                  </CardContent>
                </div>
              </GlowCard>
            ))
          )}
        </div>
        {!metricsLoading && notes.length > 0 && (
          <p className="mt-4 text-sm text-muted-foreground">{notes.join(' ')}</p>
        )}
        {/* Incidents Over Time Chart */}
        <div className="mt-12">
          <GlowCard className="pt-4 pb-4">
            <CardContent className={`${isMobile ? 'p-1' : 'p-2'}`}>
              {/* Fixed height container to prevent layout shift */}
              <div className={`${isMobile ? 'aspect-[4/3]' : 'aspect-[16/5]'} relative`}>
                {/* Skeleton loader - always rendered but faded out when loaded */}
                <div 
                  className={`absolute inset-0 transition-opacity duration-300 ${
                    metricsLoading ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
                  }`}
                >
                  {/* Chart structure skeleton */}
                  <div className="absolute inset-0 flex flex-col">
                    {/* Legend skeleton */}
                    <div className={`flex items-center justify-center ${isMobile ? 'flex-wrap gap-2 mb-2' : 'gap-4 mb-4'} px-2`}>
                      {['Incidents', 'Downtime', 'Uptime', 'Response Time'].map((_, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <Skeleton className="h-2.5 w-2.5 rounded-full" />
                          <Skeleton className={`h-3 ${isMobile ? 'w-12' : 'w-16'}`} />
                        </div>
                      ))}
                    </div>
                    
                    {/* Chart area with grid skeleton */}
                    <div className="flex-1 relative">
                      {/* Y-axis labels skeleton */}
                      <div className={`absolute left-0 top-0 bottom-0 ${isMobile ? 'w-8' : 'w-12'} flex flex-col justify-between py-2`}>
                        {Array.from({ length: 5 }).map((_, idx) => (
                          <Skeleton key={idx} className={`h-3 ${isMobile ? 'w-6' : 'w-8'}`} />
                        ))}
                      </div>
                      
                      {/* Grid lines and data area skeleton */}
                      <div className={`${isMobile ? 'ml-8' : 'ml-12'} h-full relative`}>
                        {/* Grid lines */}
                        <div className="h-full flex flex-col justify-between">
                          {Array.from({ length: 5 }).map((_, idx) => (
                            <div key={idx} className="w-full border-t border-dashed border-border/20" />
                          ))}
                        </div>
                        
                        {/* Animated data lines skeleton */}
                        <div className="absolute inset-0 opacity-30">
                          {Array.from({ length: 4 }).map((_, lineIdx) => (
                            <svg
                              key={lineIdx}
                              className="w-full h-full"
                              viewBox="0 0 100 100"
                              preserveAspectRatio="none"
                              style={{
                                animation: `pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite`,
                                animationDelay: `${lineIdx * 0.15}s`,
                              }}
                            >
                              <path
                                d="M 0,85 Q 20,65 40,45 T 80,25 Q 90,20 100,15"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeDasharray="3 3"
                                className="text-muted-foreground"
                              />
                            </svg>
                          ))}
                        </div>
                      </div>
                      
                      {/* X-axis labels skeleton */}
                      <div className={`absolute bottom-0 ${isMobile ? 'left-8' : 'left-12'} right-0 flex justify-between px-1`}>
                        {Array.from({ length: 5 }).map((_, idx) => (
                          <Skeleton key={idx} className={`h-3 ${isMobile ? 'w-8' : 'w-12'}`} />
                        ))}
                      </div>
                    </div>
                    
                    {/* Subtle loading indicator */}
                    <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
                      <div className={`${glass('primary')} border border-border/50 rounded-lg px-3 py-1.5 flex items-center gap-2 backdrop-blur-sm transition-opacity duration-300 ${
                        metricsLoading ? 'opacity-100' : 'opacity-0'
                      }`}>
                        <Spinner size="sm" />
                        <span className="text-xs text-muted-foreground">Loading data...</span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Actual chart - always rendered but faded in when loaded */}
                <div 
                  className={`absolute inset-0 transition-opacity duration-300 ${
                    metricsLoading ? 'opacity-0 pointer-events-none' : 'opacity-100 pointer-events-auto'
                  }`}
                >
                  {chartData.length === 0 ? (
                    <div className="h-full flex items-center justify-center">
                      <p className="text-sm text-muted-foreground">{metricsError ?? `${NO_DATA} for the selected time range`}</p>
                    </div>
                  ) : (
                    <ChartContainer
                      config={{
                        incidents: { label: 'Incidents', color: 'var(--destructive)' },
                        downtimeMin: { label: 'Downtime (min)', color: 'var(--chart-4)' },
                        uptimePct: { label: 'Uptime %', color: 'var(--primary)' },
                        avgResponseTime: { label: 'Response Time (ms)', color: 'var(--chart-5)' },
                      }}
                      className="h-full w-full bg-transparent"
                    >
                      <Recharts.LineChart 
                        data={chartData} 
                        margin={{ 
                          left: isMobile ? 10 : 5, 
                          right: isMobile ? 10 : 5, 
                          bottom: isMobile ? 20 : 10, 
                          top: isMobile ? 20 : 10 
                        }}
                      >
                        <Recharts.CartesianGrid strokeDasharray="3 3" strokeOpacity={0.3} />
                        <Recharts.XAxis 
                          dataKey="label" 
                          tick={{ fontSize: isMobile ? 10 : 12 }}
                          interval={xAxisTickInterval}
                          minTickGap={isMobile ? 12 : 8}
                          angle={isMobile ? -35 : 0}
                          textAnchor={isMobile ? 'end' : 'middle'}
                          height={isMobile ? 48 : 28}
                          tickMargin={isMobile ? 8 : 4}
                        />
                        <Recharts.YAxis 
                          yAxisId="left" 
                          orientation="left" 
                          tick={{ fontSize: isMobile ? 10 : 12 }}
                          width={isMobile ? 40 : 60}
                        />
                        <Recharts.YAxis 
                          yAxisId="right" 
                          orientation="right" 
                          domain={[0, 100]} 
                          tickFormatter={(v: number) => `${v}%`} 
                          tick={{ fontSize: isMobile ? 10 : 12 }}
                          width={isMobile ? 40 : 60}
                        />
                        {hasResponseTimes && (
                          <Recharts.YAxis 
                            yAxisId="responseTime" 
                            orientation="right" 
                            domain={[0, 'dataMax']} 
                            tickFormatter={(v: number) => `${v}ms`} 
                            tick={{ fontSize: isMobile ? 10 : 12 }}
                            width={isMobile ? 40 : 60}
                            offset={isMobile ? 80 : 120}
                          />
                        )}
                        <ChartTooltip content={<ChartTooltipContent />} />
                        <ChartLegend content={<ChartLegendContent className="flex-wrap gap-y-1 whitespace-nowrap" />} />
                        <Recharts.Line 
                          dataKey="incidents" 
                          name="Incidents" 
                          yAxisId="left" 
                          type="monotone" 
                          stroke="var(--color-incidents)" 
                          dot={loneDot('incidents')} 
                          strokeWidth={isMobile ? 3 : 2} 
                        />
                        <Recharts.Line 
                          dataKey="downtimeMin" 
                          name="Downtime (min)" 
                          yAxisId="left" 
                          type="monotone" 
                          stroke="var(--color-downtimeMin)" 
                          dot={loneDot('downtimeMin')} 
                          strokeWidth={isMobile ? 3 : 2} 
                        />
                        <Recharts.Line 
                          dataKey="uptimePct" 
                          name="Uptime %" 
                          yAxisId="right" 
                          type="monotone" 
                          stroke="var(--color-uptimePct)" 
                          dot={loneDot('uptimePct')} 
                          strokeWidth={isMobile ? 3 : 2} 
                        />
                        {hasResponseTimes && (
                          <Recharts.Line 
                            dataKey="avgResponseTime" 
                            name="Response Time (ms)" 
                            yAxisId="responseTime" 
                            type="monotone" 
                            stroke="var(--color-avgResponseTime)" 
                            dot={loneDot('avgResponseTime')} 
                            strokeWidth={isMobile ? 3 : 2} 
                          />
                        )}
                      </Recharts.LineChart>
                    </ChartContainer>
                  )}
                </div>
              </div>
            </CardContent>
          </GlowCard>
        </div>
      </div>
      )}
    </PageContainer>
  );
};

export default Reports;
