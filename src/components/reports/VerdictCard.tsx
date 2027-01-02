import { Ban, BellOff, ChevronRight, ShieldAlert, ShieldCheck, TrendingUp, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { AccountReport } from '@/api/account-report';
import { formatCount } from '@/lib/reports/format';
import type { ReportAction, ReportModel, VerdictPart } from '@/lib/reports/model-types';
import { nameOf } from '@/lib/reports/spans';
import { cn } from '@/lib/utils';
import { DayRibbon, ReportHero } from './ReportHero';

const ICONS: Record<string, LucideIcon> = {
  'shield-alert': ShieldAlert,
  'shield-check': ShieldCheck,
  'trending-up': TrendingUp,
  ban: Ban,
  'bell-off': BellOff,
};

const TONES: Record<string, string> = {
  amber: 'text-warning',
  red: 'text-destructive',
  green: 'text-success',
};

interface VerdictCardProps {
  model: ReportModel;
  report: AccountReport;
  /** "2 Dec to 31 Dec 2026", of the numbers on screen. */
  dates: string;
  /** The five numbers. Not there when nothing of the period is counted yet. */
  stats?: ReactNode;
  onAction: (action: ReportAction) => void;
}

/** The answer in words, the days as a ribbon and the five numbers, in one panel at the top. */
export function VerdictCard({ model, report, dates, stats, onAction }: VerdictCardProps) {
  const { headline, sub, worthKnowing, rows, solo, noun } = model;
  const who = solo && rows[0] ? nameOf(rows[0].check) : formatCount(rows.length, noun);
  const down = rows.some((r) => r.uncounted === 'down' || r.outages.some((o) => o.ongoing));
  return (
    <ReportHero
      left={dates || who}
      right={dates ? who : undefined}
      down={down}
      ribbon={<DayRibbon model={model} report={report} onOpenDay={(checkId, index) => onAction({ type: 'sheet', sheet: { kind: 'day', checkId, index } })} />}
      stats={stats}
    >
     <div className={cn('rh-words', worthKnowing.length > 0 && 'has-side')}>
      <div className="min-w-0">
        <h2 className="max-w-[25em] text-2xl leading-tight font-semibold tracking-tight text-pretty break-words sm:text-[2rem]">
          <Parts parts={headline} onAction={onAction} className="decoration-2" />
        </h2>
        {sub.length > 0 && (
          <p className="mt-3.5 max-w-[38em] text-[15px] text-pretty text-muted-foreground sm:text-base">
            <Parts parts={sub} onAction={onAction} className="text-foreground decoration-1" />
          </p>
        )}
      </div>
      {worthKnowing.length > 0 && (
        <div className="min-w-0">
          <h3 className="panel-label pb-2.5 opacity-60">Worth knowing</h3>
          <ul>
            {worthKnowing.map(({ icon, tone, text, action }) => {
              const Icon = ICONS[icon] ?? TriangleAlert;
              return (
                <li key={text} className="border-t border-white/[0.08]">
                  <button
                    type="button"
                    onClick={() => onAction(action)}
                    className="group grid w-full cursor-pointer grid-cols-[1rem_minmax(0,1fr)_1rem] items-start gap-3 rounded-sm py-3 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Icon className={cn('mt-0.5 size-4', TONES[tone] ?? 'text-muted-foreground')} />
                    <span className="underline-offset-4 group-hover:underline">{text}</span>
                    <ChevronRight className="mt-0.5 size-4 text-muted-foreground" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
     </div>
    </ReportHero>
  );
}

interface PartsProps {
  parts: VerdictPart[];
  onAction: (action: ReportAction) => void;
  className: string;
}

/**
 * A browser never breaks a button over two lines the way it breaks text, so it
 * could put a comma or a full stop alone on the next line. Punctuation right
 * after a button therefore stays with it.
 */
function Parts({ parts, onAction, className }: PartsProps) {
  const marks = parts.map((part, i) => (parts[i - 1]?.action ? /^[,.]*/.exec(part.text)![0] : ''));
  return parts.map(({ text, action }, i) =>
    action ? (
      <span key={i} className="whitespace-nowrap">
        <button
          type="button"
          onClick={() => onAction(action)}
          className={cn(
            'inline cursor-pointer rounded-sm text-left whitespace-normal underline decoration-foreground/30 underline-offset-[0.22em] outline-none hover:decoration-foreground focus-visible:ring-2 focus-visible:ring-ring',
            className,
          )}
        >
          {text}
        </button>
        {marks[i + 1]}
      </span>
    ) : (
      <span key={i}>{text.slice(marks[i].length)}</span>
    ),
  );
}
