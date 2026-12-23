import * as React from 'react';
import { Skeleton } from '@/components/ui';
import { cn } from '@/lib/utils';
import { fetchSharedHistory, type SharedHistoryHour } from '@/hooks/useSharedChecks';

const HOUR_MS = 60 * 60 * 1000;
const DAYS = 7;
const MAX_PROBLEMS = 5;

interface DayRow {
  key: string;
  label: string;
  cells: Array<{ hour: number; entry: SharedHistoryHour | undefined }>;
}

const timeLabel = (ms: number) => new Date(ms).toLocaleString(undefined, {
  weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});

/** Seven rows of 24 hours, the newest hour last. */
function toDays(hours: SharedHistoryHour[], now: number): DayRow[] {
  const byHour = new Map(hours.map((h) => [h.hour, h]));
  const last = Math.floor(now / HOUR_MS) * HOUR_MS;
  const first = last - (DAYS * 24 - 1) * HOUR_MS;
  return Array.from({ length: DAYS }, (_, d) => {
    const start = first + d * 24 * HOUR_MS;
    return {
      key: String(start),
      label: d === DAYS - 1 ? 'Last 24 h' : `${DAYS - 1 - d} ${d === DAYS - 2 ? 'day' : 'days'} ago`,
      cells: Array.from({ length: 24 }, (_, h) => {
        const hour = start + h * HOUR_MS;
        return { hour, entry: byHour.get(hour) };
      }),
    };
  });
}

function describe(hour: number, entry: SharedHistoryHour | undefined): string {
  const when = timeLabel(hour);
  if (!entry) return `${when}: no data`;
  if (entry.down) return `${when}: down${entry.lastError ? `, ${entry.lastError}` : ''}`;
  return `${when}: up${entry.avgResponseTime !== null ? `, ${entry.avgResponseTime} ms` : ''}`;
}

/** Loaded once when a check is opened. */
export default function SharedCheckHistory({ checkId }: { checkId: string }) {
  const [hours, setHours] = React.useState<SharedHistoryHour[] | null>(null);
  const [failed, setFailed] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    fetchSharedHistory(checkId)
      .then((h) => { if (active) setHours(h); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [checkId]);

  const days = React.useMemo(() => (hours ? toDays(hours, Date.now()) : []), [hours]);

  if (failed) return <p className="text-sm text-muted-foreground">Could not load the history. Close and open the check to try again.</p>;
  if (!hours) return <Skeleton className="h-40 w-full" />;
  if (hours.length === 0) return <p className="text-sm text-muted-foreground">Nothing was recorded in the last 7 days.</p>;

  const problems = hours.filter((h) => h.down).reverse();

  return (
    <div className="space-y-4">
      <div className="space-y-1" role="img" aria-label={`Last 7 days: ${problems.length} of ${hours.length} recorded hours had downtime`}>
        {days.map((day) => (
          <div key={day.key} className="flex items-center gap-2">
            <span className="w-16 shrink-0 text-xs text-muted-foreground">{day.label}</span>
            <div className="grid flex-1 grid-cols-[repeat(24,minmax(0,1fr))] gap-0.5">
              {day.cells.map(({ hour, entry }) => (
                <span
                  key={hour}
                  title={describe(hour, entry)}
                  className={cn('h-4 rounded-[2px]', !entry ? 'bg-muted/40' : entry.down ? 'bg-destructive' : 'bg-primary/50')}
                />
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[2px] bg-primary/50" />Up</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[2px] bg-destructive" />Down at some point</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-[2px] bg-muted/40" />No data</span>
        <span>One box is one hour</span>
      </div>
      {problems.length > 0 && (
        <ul className="space-y-1 text-sm">
          {problems.slice(0, MAX_PROBLEMS).map((p) => (
            <li key={p.hour} className="flex flex-wrap gap-x-3">
              <span className="text-muted-foreground">{timeLabel(p.hour)}</span>
              <span>{p.lastError ?? 'Down'}</span>
            </li>
          ))}
          {problems.length > MAX_PROBLEMS && (
            <li className="text-muted-foreground">and {problems.length - MAX_PROBLEMS} more hours with downtime</li>
          )}
        </ul>
      )}
    </div>
  );
}
