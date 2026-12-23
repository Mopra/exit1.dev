import { BellOff } from 'lucide-react';
import { cn } from '../../lib/utils';

/** `warn`: no one is told. `quiet`: the same, but the user chose to leave it so. */
export type SilentState = 'warn' | 'quiet';

/** The line under a check's name when no one is told if it goes down. */
export function SilentCheckLabel({ state, onTurnOn, className }: {
  state: SilentState;
  onTurnOn?: () => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs',
        state === 'warn' ? 'text-destructive' : 'text-muted-foreground',
        className,
      )}
    >
      <span className="inline-flex items-center gap-1.5">
        <BellOff className="h-3 w-3 shrink-0" />
        {state === 'warn' ? 'No one is told if this goes down' : 'Down alerts are off'}
      </span>
      {onTurnOn && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onTurnOn(); }}
          className="cursor-pointer text-foreground underline underline-offset-2 hover:text-primary"
        >
          Turn on email
        </button>
      )}
    </div>
  );
}
