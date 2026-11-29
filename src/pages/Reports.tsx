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
import { formatDuration } from '../utils/formatters.tsx';
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
} from '../components/ui';
import * as Recharts from 'recharts';
import { apiClient } from '../api/client';
import { usePlan } from '../hooks/usePlan';
import { cheapestTierForRetentionDays, formatRetentionForTier, nextTierWithMore } from '../lib/subscription';

/** Days each report preset spans; presets past the tier's window are hidden. */
const REPORT_RANGE_DAYS: Record<string, number> = {
  '1h': 1 / 24,
  '24h': 1,
  '7d': 7,
  '30d': 30,
  '60d': 60,
  '90d': 90,
};

type Metric = {
  key: string;
  label: string;
  value: string;
  helpText?: string;
};

type ChartDataPoint = {
  label: string;
  incidents: number;
  downtimeMin: number;
  uptimePct: number;
  avgResponseTime: number | null;
};

const Reports: React.FC = () => {
  const accountId = useAccountId();
  const navigate = useNavigate();
  const log = React.useCallback((_msg: string) => {}, []);
  // Use non-realtime mode to reduce Firestore reads - Reports page only needs the check list for the dropdown
  const { checks, loading: checksLoading } = useChecks(accountId, log, { realtime: false });
  const hasNoChecks = !checksLoading && (!checks || checks.length === 0);
  // The 60-day window is a paid-tier feature, not a Nano-or-better one — every
  // paid tier (Indie included) retains 60 days of history.
  const { tier, retentionDays } = usePlan();
  // Reports run on the stats path, which the backend caps at a 90-day lookback
  // (MAX_STATS_LOOKBACK_MS in bigquery.ts), so the window is the smaller of the
  // tier's retention and 90 days. Until 2026-09-07 it was hardcoded to 30 days
  // (Free) or 60 (paid), short of what every tier is sold.
  const reportWindowDays = Math.min(retentionDays, 90);
  const nextRetentionTier = React.useMemo(() => nextTierWithMore(tier, 'retentionDays'), [tier]);
  const isMobile = useMobile();
  const requestIdRef = React.useRef(0);

  // v2: default to no selection so we don't accidentally load "All Websites" on first visit
  const [websiteFilter, setWebsiteFilter] = useLocalStorage<string>('reports-website-filter-v2', '');
  const isAllWebsites = websiteFilter === 'all';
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

  const [uptimeDisplay, setUptimeDisplay] = React.useState<string>('-');
  const [metricsLoading, setMetricsLoading] = React.useState<boolean>(false);
  const [metricsError, setMetricsError] = React.useState<string | null>(null);
  const [incidentsDisplay, setIncidentsDisplay] = React.useState<string>('-');
  const [incidentsError, setIncidentsError] = React.useState<string | null>(null);
  const [downtimeDisplay, setDowntimeDisplay] = React.useState<string>('-');
  const [downtimeError, setDowntimeError] = React.useState<string | null>(null);
  const [mtbiDisplay, setMtbiDisplay] = React.useState<string>('-');
  const [mtbiError, setMtbiError] = React.useState<string | null>(null);
  const [incidentIntervals, setIncidentIntervals] = React.useState<Array<{ startedAt: number; endedAt: number }>>([]);
  const [selectedSiteCount, setSelectedSiteCount] = React.useState<number>(0);
  const [responseTimeBuckets, setResponseTimeBuckets] = React.useState<Array<{ bucketStart: number; avgResponseTime: number; sampleCount: number }>>([]);
  const [reportBucketSizeMs, setReportBucketSizeMs] = React.useState<number | null>(null);
  const [avgResponseTimeDisplay, setAvgResponseTimeDisplay] = React.useState<string>('-');
  const [avgResponseTimeError, setAvgResponseTimeError] = React.useState<string | null>(null);
  const [reportCoverageStartMs, setReportCoverageStartMs] = React.useState<number | null>(null);

  const formatAvgResponseTime = (avgResponseTime: number) =>
    avgResponseTime < 1000
      ? `${Math.round(avgResponseTime)}ms`
      : `${Math.round(avgResponseTime / 1000)}s`;

  const websiteOptions = React.useMemo(
    () => checks?.map((w) => ({ value: w.id, label: w.name, folder: w.folder, type: w.type, url: w.url })) ?? [],
    [checks]
  );

  // Create stable string representation of all check IDs for comparison
  // This only changes when the actual IDs change, not when the array reference changes
  const allCheckIdsKey = React.useMemo(() => {
    if (!checks || checks.length === 0) return '';
    return checks.map((w) => w.id).sort().join(',');
  }, [checks]);

  // Memoize selected check IDs to prevent unnecessary reloads when checks array reference changes
  // but the actual selected IDs haven't changed. Use a stable string key for comparison.
  const selectedCheckIdsKey = React.useMemo(() => {
    if (!websiteFilter) return '';
    if (websiteFilter === 'all') {
      return `all:${allCheckIdsKey}`;
    }
    return `single:${websiteFilter}`;
  }, [websiteFilter, allCheckIdsKey]);

  // Get selected IDs from the key - this will only change when selectedCheckIdsKey changes
  const selectedCheckIds = React.useMemo(() => {
    if (!websiteFilter) return [];
    if (websiteFilter === 'all') {
      return checks?.map((w) => w.id) ?? [];
    }
    return [websiteFilter];
  }, [websiteFilter, selectedCheckIdsKey, checks]);

  // Compute start/end timestamps from selected time range or calendar range
  const getStartEnd = React.useCallback((): { start: number; end: number } => {
    const now = Date.now();
    const oneDay = 24 * 60 * 60 * 1000;

    if (calendarDateRange?.from || calendarDateRange?.to) {
      const fromDate = calendarDateRange?.from ? new Date(calendarDateRange.from) : new Date(now - oneDay);
      const toDate = calendarDateRange?.to ? new Date(calendarDateRange.to) : new Date();
      fromDate.setHours(0, 0, 0, 0);
      toDate.setHours(23, 59, 59, 999);
      return { start: fromDate.getTime(), end: toDate.getTime() };
    }

    if (timeRange !== '1h' && timeRange !== '24h' && timeRange !== '7d' && timeRange !== '30d' && timeRange !== '60d' && timeRange !== '90d') {
      return { start: now - 60 * 60 * 1000, end: now };
    }

    switch (timeRange) {
      case '1h':
        return { start: now - 60 * 60 * 1000, end: now };
      case '24h':
        return { start: now - oneDay, end: now };
      case '7d':
        return { start: now - 7 * oneDay, end: now };
      case '30d':
        return { start: now - 30 * oneDay, end: now };
      case '60d':
        return { start: now - 60 * oneDay, end: now };
      case '90d':
        return { start: now - 90 * oneDay, end: now };
      default:
        return { start: now - 60 * 60 * 1000, end: now };
    }
  }, [calendarDateRange, timeRange]);

  const isLongRange = React.useMemo(() => {
    const { start, end } = getStartEnd();
    const spanMs = Math.max(0, end - start);
    return spanMs > 30 * 24 * 60 * 60 * 1000;
  }, [getStartEnd]);

  // Fetch uptime stats (single site or aggregated across all)
  React.useEffect(() => {
    const requestId = ++requestIdRef.current;
    const isStale = () => requestId !== requestIdRef.current;

    const run = async () => {
      if (!accountId) return;
      
      // Don't fetch anything until the user selects a website (or All Websites).
      if (!websiteFilter || selectedCheckIds.length === 0) {
        if (!checks || checks.length === 0) {
          setUptimeDisplay('-');
          setIncidentsDisplay('-');
        }
        setMetricsLoading(false);
        setMetricsError(null);
        setIncidentsError(null);
        setDowntimeError(null);
        setMtbiError(null);
        setAvgResponseTimeError(null);
        setUptimeDisplay('-');
        setIncidentsDisplay('-');
        setDowntimeDisplay('-');
        setMtbiDisplay('-');
        setAvgResponseTimeDisplay('-');
        setIncidentIntervals([]);
        setResponseTimeBuckets([]);
        setReportBucketSizeMs(null);
        setReportCoverageStartMs(null);
        setSelectedSiteCount(0);
        return;
      }

      const selectedIds = selectedCheckIds;

      setMetricsLoading(true);
      setMetricsError(null);
      setIncidentsError(null);
      setDowntimeError(null);
      setMtbiError(null);
      setReportCoverageStartMs(null);
      const { start, end } = getStartEnd();

      try {
        // Fast path: in "All Websites" mode we intentionally skip pulling full history
        // (it's the biggest perf hit). Metrics that require incident windows stay unavailable.
        // COST OPTIMIZATION: Use batch stats query instead of N individual queries
        if (websiteFilter === 'all') {
          // Use batch query to get stats for all websites in a single BigQuery request
          // This reduces N queries to 1 query, significantly cutting BigQuery costs
          const batchResult = await apiClient.getCheckStatsBatchBigQuery(selectedIds, start, end);
          if (isStale()) return;

          if (!batchResult.success || !batchResult.data || batchResult.data.length === 0) {
            const errorMessage = batchResult.error || 'Failed to load uptime';
            setMetricsError(errorMessage);
            setUptimeDisplay('-');
            setAvgResponseTimeDisplay('-');
            setAvgResponseTimeError(errorMessage);
          } else {
            let totalDurationMs = 0;
            let onlineDurationMs = 0;
            // Weighted average response time across sites (by sample count)
            let responseTimeWeightedSum = 0;
            let responseTimeWeightTotal = 0;
            let responseTimeFallbackSum = 0;
            let responseTimeFallbackCount = 0;

            batchResult.data.forEach((stats) => {
              const siteTotalDuration = Number(stats.totalDurationMs ?? stats.totalChecks ?? 0);
              const siteOnlineDuration = Number(stats.onlineDurationMs ?? stats.onlineChecks ?? 0);
              totalDurationMs += siteTotalDuration;
              onlineDurationMs += siteOnlineDuration;

              const avg = stats.avgResponseTime;
              const sampleCount = Number(stats.responseSampleCount ?? stats.totalChecks ?? 0);
              if (typeof avg === 'number' && Number.isFinite(avg)) {
                if (sampleCount > 0) {
                  responseTimeWeightedSum += avg * sampleCount;
                  responseTimeWeightTotal += sampleCount;
                } else if (avg > 0) {
                  responseTimeFallbackSum += avg;
                  responseTimeFallbackCount += 1;
                }
              }
            });

            const uptimePct = totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0;
            const formatted = `${uptimePct.toFixed(2)}%`;
            setUptimeDisplay(formatted);
            setMetricsError(null);

            const avgResponseTime =
              responseTimeWeightTotal > 0
                ? responseTimeWeightedSum / responseTimeWeightTotal
                : responseTimeFallbackCount > 0
                  ? responseTimeFallbackSum / responseTimeFallbackCount
                  : null;
            if (avgResponseTime && avgResponseTime > 0) {
              setAvgResponseTimeDisplay(formatAvgResponseTime(avgResponseTime));
              setAvgResponseTimeError(null);
            } else {
              setAvgResponseTimeDisplay('-');
              setAvgResponseTimeError(null);
            }
          }

          setIncidentsDisplay('N/A');
          setDowntimeDisplay('N/A');
          setMtbiDisplay('N/A');
          setIncidentIntervals([]);
          setResponseTimeBuckets([]);
          setReportBucketSizeMs(null);
          setReportCoverageStartMs(null);
          setSelectedSiteCount(selectedIds.length);
          return;
        }

        const reportResults = await Promise.all(
          selectedIds.map((id) => apiClient.getReportMetrics(id, start, end))
        );
        if (isStale()) return;

        const reportSuccess = reportResults.some((res) => res.success && res.data);
        if (!reportSuccess) {
          const reportError = reportResults.find((res) => !res.success)?.error || 'Failed to load report metrics';
          setMetricsError(reportError);
          setUptimeDisplay('-');
          setAvgResponseTimeDisplay('-');
          setAvgResponseTimeError(reportError);
          setIncidentsError(reportError);
          setIncidentsDisplay('-');
          setDowntimeError(reportError);
          setDowntimeDisplay('-');
          setMtbiError(reportError);
          setMtbiDisplay('-');
          setIncidentIntervals([]);
          setResponseTimeBuckets([]);
          setReportBucketSizeMs(null);
          setReportCoverageStartMs(null);
          setSelectedSiteCount(selectedIds.length);
          return;
        }

        let totalDurationMs = 0;
        let onlineDurationMs = 0;
        let responseTimeWeightedSum = 0;
        let responseTimeWeightTotal = 0;
        let responseTimeFallbackSum = 0;
        let responseTimeFallbackCount = 0;
        let incidentsTotal = 0;
        let totalDowntimeMs = 0;
        const incidents: Array<{ startedAt: number; endedAt: number }> = [];
        const responseTimeAggregate = new Map<number, { sum: number; count: number }>();
        let bucketSizeMs: number | null = null;

        reportResults.forEach((res) => {
          if (res.success && res.data) {
            const { stats, incidents: intervals, responseTimeBuckets: buckets, bucketSizeMs: serverBucketSize } = res.data;
            const siteTotalDuration = Number(stats.totalDurationMs ?? stats.totalChecks ?? 0);
            const siteOnlineDuration = Number(stats.onlineDurationMs ?? stats.onlineChecks ?? 0);
            totalDurationMs += siteTotalDuration;
            onlineDurationMs += siteOnlineDuration;

            const avg = stats.avgResponseTime;
            const sampleCount = Number(stats.responseSampleCount ?? stats.totalChecks ?? 0);
            if (typeof avg === 'number' && Number.isFinite(avg)) {
              if (sampleCount > 0) {
                responseTimeWeightedSum += avg * sampleCount;
                responseTimeWeightTotal += sampleCount;
              } else if (avg > 0) {
                responseTimeFallbackSum += avg;
                responseTimeFallbackCount += 1;
              }
            }

            if (!bucketSizeMs && typeof serverBucketSize === 'number' && serverBucketSize > 0) {
              bucketSizeMs = serverBucketSize;
            }

            if (Array.isArray(intervals)) {
              intervals.forEach((interval) => {
                const startedAt = interval.startedAt;
                const endedAt = typeof interval.endedAt === 'number' ? interval.endedAt : end;
                incidentsTotal += 1;
                totalDowntimeMs += Math.max(0, endedAt - startedAt);
                incidents.push({ startedAt, endedAt });
              });
            }

            if (Array.isArray(buckets)) {
              buckets.forEach((bucket) => {
                const bucketStart = bucket.bucketStart;
                const count = Number(bucket.sampleCount || 0);
                const avgResponseTime = Number(bucket.avgResponseTime || 0);
                const current = responseTimeAggregate.get(bucketStart) ?? { sum: 0, count: 0 };
                responseTimeAggregate.set(bucketStart, {
                  sum: current.sum + avgResponseTime * count,
                  count: current.count + count,
                });
              });
            }
          }
        });

        const mergedResponseTimeBuckets = Array.from(responseTimeAggregate.entries())
          .map(([bucketStart, agg]) => ({
            bucketStart,
            avgResponseTime: agg.count > 0 ? agg.sum / agg.count : 0,
            sampleCount: agg.count,
          }))
          .sort((a, b) => a.bucketStart - b.bucketStart);

        const uptimePct = totalDurationMs > 0 ? (onlineDurationMs / totalDurationMs) * 100 : 0;
        setUptimeDisplay(`${uptimePct.toFixed(2)}%`);
        setMetricsError(null);

        const avgResponseTime =
          responseTimeWeightTotal > 0
            ? responseTimeWeightedSum / responseTimeWeightTotal
            : responseTimeFallbackCount > 0
              ? responseTimeFallbackSum / responseTimeFallbackCount
              : null;
        if (avgResponseTime && avgResponseTime > 0) {
          setAvgResponseTimeDisplay(formatAvgResponseTime(avgResponseTime));
          setAvgResponseTimeError(null);
        } else {
          setAvgResponseTimeDisplay('-');
          setAvgResponseTimeError(null);
        }

        setIncidentsDisplay(String(incidentsTotal));
        setDowntimeDisplay(formatDuration(totalDowntimeMs));
        // Keep intervals for charting
        const finalized = incidents
          .filter((i) => typeof i.startedAt === 'number' && typeof i.endedAt === 'number')
          .map((i) => ({ startedAt: i.startedAt, endedAt: i.endedAt as number }));
        setIncidentIntervals(finalized);
        setSelectedSiteCount(selectedIds.length);
        setResponseTimeBuckets(mergedResponseTimeBuckets);
        setReportBucketSizeMs(bucketSizeMs);
        const coverageStartMs =
          selectedIds.length === 1 && totalDurationMs > 0
            ? Math.max(start, end - totalDurationMs)
            : null;
        setReportCoverageStartMs(coverageStartMs);

        // Compute MTBI (Mean Time Between Incidents)
        // For multiple selected sites, use aggregate window across all: (windowMs * numSites) / totalIncidents
        const windowMs = Math.max(0, end - start);
        const siteCount = Math.max(1, selectedIds.length);
        if (incidentsTotal > 0 && windowMs > 0) {
          const mtbiMs = Math.floor((windowMs * siteCount) / incidentsTotal);
          setMtbiDisplay(formatDuration(mtbiMs));
        } else {
          setMtbiDisplay('-');
        }

      } catch {
        if (isStale()) return;
        setMetricsError('Failed to load uptime');
        setUptimeDisplay('-');
        setIncidentsError('Failed to load incidents');
        setIncidentsDisplay('-');
        setDowntimeError('Failed to load downtime');
        setDowntimeDisplay('-');
        setMtbiError('Failed to load MTBI');
        setMtbiDisplay('-');
        setAvgResponseTimeError('Failed to load response time');
        setAvgResponseTimeDisplay('-');
        setReportCoverageStartMs(null);
      } finally {
        if (!isStale()) {
          setMetricsLoading(false);
        }
      }
    };

    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, selectedCheckIdsKey, timeRange, calendarDateRange, getStartEnd]);

  // Metrics: uptime wired to real data; others stay placeholders for now
  const metrics: Metric[] = React.useMemo(
    () => [
      {
        key: 'uptime',
        label: 'Uptime',
        value: metricsError ? '-' : uptimeDisplay,
        helpText: metricsError ? metricsError : (metricsLoading ? 'Loading...' : 'Percentage of successful checks'),
      },
      {
        key: 'incidents',
        label: 'Incidents',
        value: incidentsError ? '-' : incidentsDisplay,
        helpText: incidentsError
          ? incidentsError
          : (isAllWebsites ? 'Select a single website to compute incidents' : 'Times the site was offline'),
      },
      {
        key: 'downtime',
        label: 'Total Downtime',
        value: downtimeError ? '-' : downtimeDisplay,
        helpText: downtimeError
          ? downtimeError
          : (isAllWebsites ? 'Select a single website to compute downtime' : 'Sum of offline durations'),
      },
      {
        key: 'mtbi',
        label: 'MTBI',
        value: mtbiError ? '-' : mtbiDisplay,
        helpText: mtbiError
          ? mtbiError
          : (isAllWebsites ? 'Select a single website to compute MTBI' : 'Mean Time Between Incidents'),
      },
      {
        key: 'responseTime',
        label: 'Avg Response',
        value: avgResponseTimeError ? '-' : avgResponseTimeDisplay,
        helpText: avgResponseTimeError ? avgResponseTimeError : 'Average response time across all checks',
      },
    ], [
      uptimeDisplay,
      incidentsDisplay,
      downtimeDisplay,
      mtbiDisplay,
      metricsLoading,
      metricsError,
      incidentsError,
      downtimeError,
      mtbiError,
      avgResponseTimeDisplay,
      avgResponseTimeError,
      isAllWebsites,
    ]
  );

  const hasResponseTimeBuckets = React.useMemo(
    () => responseTimeBuckets.some((bucket) => bucket.sampleCount > 0 || bucket.avgResponseTime > 0),
    [responseTimeBuckets]
  );

  // Build incidents/uptime chart data
  const chartData = React.useMemo(() => {
    if (isAllWebsites) return [] as ChartDataPoint[];
    const { start, end } = getStartEnd();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
      return [] as ChartDataPoint[];
    }

    if (
      reportCoverageStartMs === null &&
      incidentIntervals.length === 0 &&
      responseTimeBuckets.length === 0
    ) {
      return [] as ChartDataPoint[];
    }

    let effectiveStart = start;
    if (reportCoverageStartMs && reportCoverageStartMs > effectiveStart && reportCoverageStartMs < end) {
      effectiveStart = reportCoverageStartMs;
    }

    let earliest = Infinity;
    for (const interval of incidentIntervals) {
      if (Number.isFinite(interval.startedAt) && interval.startedAt > 0) {
        earliest = Math.min(earliest, interval.startedAt);
      }
    }
    for (const bucket of responseTimeBuckets) {
      if (Number.isFinite(bucket.bucketStart) && bucket.bucketStart > 0) {
        earliest = Math.min(earliest, bucket.bucketStart);
      }
    }

    if (Number.isFinite(earliest) && earliest > effectiveStart) {
      effectiveStart = earliest;
    }

    if (effectiveStart >= end) {
      return [] as ChartDataPoint[];
    }

    const spanMs = end - effectiveStart;
    const hour = 60 * 60 * 1000;
    const day = 24 * hour;
    const week = 7 * day;

    const bucketSize = reportBucketSizeMs ?? (spanMs <= 36 * hour ? hour : spanMs <= 14 * day ? day : spanMs <= 180 * day ? week : 30 * day);

    const buckets: Array<{ t: number; label: string; incidents: number; downtimeMs: number }> = [];
    const labelFor = (t: number) => {
      const d = new Date(t);
      if (bucketSize === hour) return d.toLocaleTimeString([], { hour: isMobile ? 'numeric' : '2-digit' });
      if (bucketSize === day) return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
      return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    };

    const alignedStart = Math.floor(effectiveStart / bucketSize) * bucketSize;
    for (let t = alignedStart; t < end; t += bucketSize) {
      buckets.push({ t, label: labelFor(t), incidents: 0, downtimeMs: 0 });
    }

    // Count incidents and downtime overlap per bucket
    for (const interval of incidentIntervals) {
      const s = Math.max(interval.startedAt, effectiveStart);
      const e = Math.min(interval.endedAt, end);
      if (e <= s) continue;
      // incident count at start bucket
      const startBucketIndex = Math.floor((s - alignedStart) / bucketSize);
      if (startBucketIndex >= 0 && startBucketIndex < buckets.length) {
        buckets[startBucketIndex].incidents += 1;
      }
      // downtime spread across buckets
      let bt = Math.floor(s / bucketSize) * bucketSize;
      while (bt < e) {
        const bucketEnd = bt + bucketSize;
        const overlap = Math.max(0, Math.min(e, bucketEnd) - Math.max(s, bt));
        const idx = Math.floor((bt - alignedStart) / bucketSize);
        if (idx >= 0 && idx < buckets.length && overlap > 0) {
          buckets[idx].downtimeMs += overlap;
        }
        bt = bucketEnd;
      }
    }

    const responseTimeByBucket = new Map(
      responseTimeBuckets.map((bucket) => [bucket.bucketStart, bucket.avgResponseTime])
    );

    return buckets.map((b) => {
      const bucketStart = b.t;
      const bucketEnd = Math.min(bucketStart + bucketSize, end);
      const bucketWindowStart = Math.max(bucketStart, effectiveStart);
      const bucketDuration = Math.max(0, bucketEnd - bucketWindowStart);
      const denom = bucketDuration * Math.max(1, selectedSiteCount);
      const boundedDowntimeMs = denom > 0 ? Math.min(b.downtimeMs, denom) : 0;
      const downtimeMin = Math.round(boundedDowntimeMs / 60000);
      const uptimePct = denom > 0 ? Math.min(100, Math.max(0, 100 - (boundedDowntimeMs / denom) * 100)) : 100;
      const avgResponseTime = responseTimeByBucket.get(b.t);
      return { 
        label: b.label, 
        incidents: b.incidents, 
        downtimeMin, 
        uptimePct: Number(uptimePct.toFixed(2)),
        avgResponseTime: typeof avgResponseTime === 'number' ? Number(avgResponseTime.toFixed(0)) : null
      };
    });
  }, [
    incidentIntervals,
    selectedSiteCount,
    responseTimeBuckets,
    reportBucketSizeMs,
    reportCoverageStartMs,
    getStartEnd,
    isAllWebsites,
    isMobile,
  ]);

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
            setTimeRange(range as TimeRange);
          }}
          timeRangeOptions={allowedTimeRanges}
          lockedTimeRanges={lockedTimeRanges}
          disableTimeRangeToggle={Boolean(calendarDateRange)}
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
                : 'Reports cover the most recent 90 days. Older history is available on the Logs page.'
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
                {isLongRange ? 'Large date ranges can take a minute or two.' : 'Analyzing check history and computing metrics'}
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
                  {isAllWebsites ? (
                    <div className="h-full flex items-center justify-center">
                      <p className="text-sm text-muted-foreground">Select a single website to see charts</p>
                    </div>
                  ) : chartData.length === 0 ? (
                    <div className="h-full flex items-center justify-center">
                      <p className="text-sm text-muted-foreground">No data available for the selected time range</p>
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
                          bottom: isMobile ? 40 : 10, 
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
                        {hasResponseTimeBuckets && (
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
                        <ChartLegend content={<ChartLegendContent /> as any} />
                        <Recharts.Line 
                          dataKey="incidents" 
                          name="Incidents" 
                          yAxisId="left" 
                          type="monotone" 
                          stroke="var(--color-incidents)" 
                          dot={false} 
                          strokeWidth={isMobile ? 3 : 2} 
                        />
                        <Recharts.Line 
                          dataKey="downtimeMin" 
                          name="Downtime (min)" 
                          yAxisId="left" 
                          type="monotone" 
                          stroke="var(--color-downtimeMin)" 
                          dot={false} 
                          strokeWidth={isMobile ? 3 : 2} 
                        />
                        <Recharts.Line 
                          dataKey="uptimePct" 
                          name="Uptime %" 
                          yAxisId="right" 
                          type="monotone" 
                          stroke="var(--color-uptimePct)" 
                          dot={false} 
                          strokeWidth={isMobile ? 3 : 2} 
                        />
                        {hasResponseTimeBuckets && (
                          <Recharts.Line 
                            dataKey="avgResponseTime" 
                            name="Response Time (ms)" 
                            yAxisId="responseTime" 
                            type="monotone" 
                            stroke="var(--color-avgResponseTime)" 
                            dot={false} 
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
