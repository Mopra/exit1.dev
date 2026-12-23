import { AlertTriangle } from 'lucide-react';
import type { MethodNotAccepted } from '../../lib/method-not-accepted';
import { cn } from '../../lib/utils';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/Button';

interface MethodNotAcceptedProps {
  problem: MethodNotAccepted;
  /** Left out for people who may not change settings. */
  onUseGet?: () => void;
}

/** The line under a check's name in the list. */
export function MethodNotAcceptedLabel({ problem, onUseGet, className }: MethodNotAcceptedProps & { className?: string }) {
  return (
    <div className={cn('flex items-start gap-1.5 whitespace-normal text-xs text-warning', className)}>
      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
      <span>
        {problem.title} {problem.advice}
        {problem.offerGet && onUseGet && (
          <>
            {' '}
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); onUseGet(); }}
              className="cursor-pointer whitespace-nowrap text-foreground underline underline-offset-2 hover:text-primary"
            >
              Change to GET
            </button>
          </>
        )}
      </span>
    </div>
  );
}

/** The same on the check's own page, with room to say why it counts as down. */
export function MethodNotAcceptedBanner({ problem, onUseGet }: MethodNotAcceptedProps) {
  return (
    <Alert className="border-warning/40 bg-warning/10 backdrop-blur-sm">
      <AlertTriangle className="h-4 w-4 !text-warning" />
      <AlertTitle className="line-clamp-none text-foreground">{problem.title}</AlertTitle>
      <AlertDescription>
        <p>
          The site answered, but refused the request with code {problem.statusCode}. That is why this check says down. {problem.advice}
        </p>
        {problem.offerGet && onUseGet && (
          <Button size="sm" className="mt-2 cursor-pointer" onClick={onUseGet}>
            Change to GET
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
