import type { ComponentProps } from 'react';
import { CalendarIcon, Lock, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { DateRangeCalendar } from '@/components/ui/DateRangeCalendar';
import { calendarDayKey } from '@/lib/date-range-pick';
import { MAX_REPORT_DAYS, type ReportChoice } from '@/lib/report-url';
import { formatNumber } from '@/lib/reports/format';
import { cn } from '@/lib/utils';
import type { Website } from '@/types';
import { ScopePicker } from './ScopePicker';

interface ReportFiltersProps {
  checks: Website[];
  choice: ReportChoice;
  onChoice: (choice: ReportChoice) => void;
  /** Days of history the account keeps, or null while unknown. */
  planDays: number | null;
  onLocked: () => void;
  /** The reader's date, YYYY-MM-DD. */
  today: string;
  /** "2 Dec to 31 Dec 2026", of the numbers on screen. */
  dates: string | null;
}

/** A day key as the calendar writes a day: a local midnight. */
const toCalendarDay = (day: string): Date => new Date(`${day}T00:00:00`);

export function ReportFilters({ checks, choice, onChoice, planDays, onLocked, today, dates }: ReportFiltersProps) {
  const { scope, period } = choice;
  const own = 'from' in period ? { from: toCalendarDay(period.from), to: toCalendarDay(period.to) } : undefined;

  return (
    <div className="flex flex-wrap items-center gap-3">
      <div role="group" aria-label="Period" className="flex w-full rounded-md border border-input p-0.5 sm:w-auto">
        {([7, 30, 90] as const).map((days) => {
          const locked = planDays !== null && days > planDays;
          return (
            <Segment
              key={days}
              aria-pressed={'days' in period && period.days === days}
              onClick={() => (locked ? onLocked() : onChoice({ scope, period: { days } }))}
            >
              {days} days
              {locked && <Lock className="size-3 shrink-0" />}
              {locked && <span className="sr-only">, your plan keeps {formatNumber(planDays)}</span>}
            </Segment>
          );
        })}
        <DateRangeCalendar
          className="flex min-w-0 flex-1 sm:flex-none"
          dateRange={own}
          maxRangeDays={MAX_REPORT_DAYS}
          lastDay={toCalendarDay(today)}
          onDateRangeChange={(range) => onChoice({
            scope,
            period: range?.from
              ? { from: calendarDayKey(range.from), to: calendarDayKey(range.to ?? range.from) }
              : { days: 30 },
          })}
          trigger={(
            <Segment aria-pressed={own !== undefined}>
              <CalendarIcon className="hidden size-3.5 shrink-0 sm:block" />
              Dates
            </Segment>
          )}
        />
      </div>
      {checks.length > 1 && <ScopePicker checks={checks} scope={scope} onScope={(next) => onChoice({ scope: next, period })} />}
      {checks.length > 1 && scope.kind !== 'all' && (
        <Button variant="outline" size="sm" className="gap-2" onClick={() => onChoice({ scope: { kind: 'all' }, period })}>
          <X className="size-4" />
          Show all
        </Button>
      )}
      {dates && <p className="text-sm text-muted-foreground tabular-nums">{dates}</p>}
    </div>
  );
}

function Segment({ className, ...props }: ComponentProps<'button'>) {
  return (
    <button
      type="button"
      className={cn(
        'inline-flex h-8 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-sm px-1 text-[13px] font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring aria-pressed:bg-accent aria-pressed:text-foreground sm:flex-none sm:px-3 sm:text-sm',
        className,
      )}
      {...props}
    />
  );
}
