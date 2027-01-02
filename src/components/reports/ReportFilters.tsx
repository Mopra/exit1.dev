import type { ComponentProps } from 'react';
import { CalendarIcon, Lock, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { DateRangeCalendar } from '@/components/ui/DateRangeCalendar';
import { calendarDayKey } from '@/lib/date-range-pick';
import { formatDayRange } from '@/lib/report-summary';
import { MAX_REPORT_DAYS, type ReportChoice, type ReportPeriod } from '@/lib/report-url';
import type { Scope } from '@/lib/reports/model-types';
import { cheapestTierForRetentionDays } from '@/lib/subscription';
import { cn } from '@/lib/utils';
import type { Website } from '@/types';
import { ScopePicker } from './ScopePicker';

interface ReportFiltersProps {
  checks: Website[];
  choice: ReportChoice;
  onPeriod: (period: ReportPeriod) => void;
  onScope: (scope: Scope) => void;
  /** Back from own dates to the last preset. */
  onClearDates: () => void;
  /** The last hour and 24 hours are only there for one monitor, or while none is chosen. */
  oneMonitor: boolean;
  /** Days of history the account keeps, or null while unknown. */
  planDays: number | null;
  onLocked: () => void;
  /** The reader's date, YYYY-MM-DD. */
  today: string;
  /** The newest day with numbers: yesterday, just after midnight. */
  newestDay: string;
  /** "2 Dec to 31 Dec 2026", of the numbers on screen. */
  dates: string | null;
  /** "Data starts 12 Dec." */
  note: string | null;
}

const PRESETS: { period: Exclude<ReportPeriod, { from: string }>; short: string; long: string }[] = [
  { period: { hours: 1 }, short: '1h', long: '1 hour' },
  { period: { hours: 24 }, short: '24h', long: '24 hours' },
  { period: { days: 7 }, short: '7d', long: '7 days' },
  { period: { days: 30 }, short: '30d', long: '30 days' },
  { period: { days: 60 }, short: '60d', long: '60 days' },
  { period: { days: 90 }, short: '90d', long: '90 days' },
];

/** A day key as the calendar writes a day: a local midnight. */
const toCalendarDay = (day: string): Date => new Date(`${day}T00:00:00`);

export function ReportFilters({ checks, choice, onPeriod, onScope, onClearDates, oneMonitor, planDays, onLocked, today, newestDay, dates, note }: ReportFiltersProps) {
  const { scope, period } = choice;
  const own = 'from' in period ? period : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {checks.length > 1 && <ScopePicker checks={checks} scope={scope} onScope={onScope} />}
        {checks.length > 1 && scope && scope.kind !== 'all' && (
          <Button variant="outline" size="sm" className="gap-2" onClick={() => onScope({ kind: 'all' })}>
            <X className="size-4" />
            Show all
          </Button>
        )}
        <div role="group" aria-label="Period" className="flex w-full rounded-md border border-input p-0.5 sm:w-auto">
          {PRESETS.filter((p) => oneMonitor || !('hours' in p.period)).map(({ period: preset, short, long }) => {
            const days = 'days' in preset ? preset.days : 1;
            const unlock = planDays !== null && days > planDays ? cheapestTierForRetentionDays(days) : null;
            const locked = planDays !== null && days > planDays;
            return (
              <Segment
                key={long}
                aria-pressed={JSON.stringify(period) === JSON.stringify(preset)}
                aria-label={unlock ? `${long}, requires ${unlock.name}` : long}
                title={unlock ? `${long} of history is on ${unlock.name} and up` : undefined}
                onClick={() => (locked ? onLocked() : onPeriod(preset))}
              >
                {locked && <Lock className="size-3 shrink-0" />}
                <span className="lg:hidden">{short}</span>
                <span className="hidden lg:inline">{long}</span>
              </Segment>
            );
          })}
        </div>
        <DateRangeCalendar
          className="w-full sm:w-auto"
          dateRange={own ? { from: toCalendarDay(own.from), to: toCalendarDay(own.to) } : undefined}
          maxRangeDays={MAX_REPORT_DAYS}
          lastDay={toCalendarDay(today)}
          newestDay={toCalendarDay(newestDay)}
          onDateRangeChange={(range) => (range?.from
            ? onPeriod({ from: calendarDayKey(range.from), to: calendarDayKey(range.to ?? range.from) })
            : onClearDates())}
          trigger={(
            <Button variant="outline" size="sm" className={cn('w-full justify-start gap-2 sm:w-auto', !own && 'text-muted-foreground')}>
              <CalendarIcon className="size-4" />
              {own ? formatDayRange(own.from, own.to) : 'Select date range'}
            </Button>
          )}
        />
      </div>
      <p className="text-sm text-muted-foreground tabular-nums empty:hidden">
        {[own ? null : dates && `${dates}.`, note, oneMonitor || scope?.kind === 'check' || checks.length < 2 ? null : 'Pick one monitor to also see its last hour or 24 hours.'].filter(Boolean).join(' ')}
      </p>
    </div>
  );
}

function Segment({ className, ...props }: ComponentProps<'button'>) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1 rounded-sm px-1 text-[13px] font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:text-foreground sm:flex-none sm:px-3 sm:text-sm',
        className,
      )}
      {...props}
    />
  );
}
