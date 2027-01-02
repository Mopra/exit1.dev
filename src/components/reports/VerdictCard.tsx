import { Ban, BellOff, ChevronRight, ShieldAlert, ShieldCheck, TrendingUp, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ReportAction, ReportModel, VerdictPart } from '@/lib/reports/model-types';
import { cn } from '@/lib/utils';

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
  onAction: (action: ReportAction) => void;
}

/** The answer in words. It sits on the page itself, above the cards. */
export function VerdictCard({ model, onAction }: VerdictCardProps) {
  const { headline, sub, worthKnowing } = model;
  return (
    <section
      aria-label="Summary"
      className={cn('grid items-start gap-x-16 gap-y-7 py-3 sm:py-5', worthKnowing.length > 0 && 'lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]')}
    >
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
          <h3 className="pb-2 text-[13px] font-medium text-muted-foreground">Worth knowing</h3>
          <ul>
            {worthKnowing.map(({ icon, tone, text, action }) => {
              const Icon = ICONS[icon] ?? TriangleAlert;
              return (
                <li key={text} className="border-t">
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
    </section>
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
