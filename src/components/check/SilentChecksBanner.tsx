import { memo } from 'react';
import { Link } from 'react-router-dom';
import { BellOff } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '../ui/alert';
import { Button } from '../ui/Button';

interface SilentChecksBannerProps {
  /** Running checks that can go down with no one told. */
  silentCount: number;
  /** All running checks, to say "3 of your 12". */
  watchedCount: number;
  /** How many of the silent ones are down right now. */
  downCount: number;
  /** On a check's own page: talk about "this check". */
  single?: boolean;
  /** Address the mail would go to. */
  emailTo: string;
  /** Mail to this address came back, so it is paused. Replaces "turn on" with a way to fix it. */
  bouncedTo?: string;
  /** Left out for people who may not change settings. */
  onTurnOn?: () => void;
  turningOn?: boolean;
  onLeaveOff: () => void;
  /** Filter toggle, on the list only. */
  filtered?: boolean;
  onToggleFilter?: () => void;
}

/**
 * "No one is told if these go down." Shown while any running check has no channel
 * for Down, not only when the whole account has none. Goes away when alerts are on,
 * or when the user says to leave them off, which is a fair choice for a test site.
 */
export const SilentChecksBanner = memo(function SilentChecksBanner({
  silentCount,
  watchedCount,
  downCount,
  single = false,
  emailTo,
  bouncedTo,
  onTurnOn,
  turningOn = false,
  onLeaveOff,
  filtered = false,
  onToggleFilter,
}: SilentChecksBannerProps) {
  const one = silentCount === 1;
  const subject = single
    ? 'this check goes down'
    : silentCount === watchedCount
      ? (one ? 'your check goes down' : `your ${silentCount} checks go down`)
      : `${silentCount} of your ${watchedCount} checks ${one ? 'goes' : 'go'} down`;
  const downNow = downCount === 0
    ? null
    : one ? 'It is down now.' : `${downCount} of them ${downCount === 1 ? 'is' : 'are'} down now.`;

  return (
    <Alert className="border-destructive/40 bg-destructive/10 backdrop-blur-sm">
      <BellOff className="h-4 w-4 !text-destructive" />
      <AlertTitle className="line-clamp-none text-foreground">No one is told if {subject}</AlertTitle>
      <AlertDescription>
        <p>
          {downNow && <span className="font-medium text-destructive">{downNow} </span>}
          {bouncedTo
            ? <>Mail to <span className="break-all">{bouncedTo}</span> came back, so it is paused.</>
            : <>No email, text or webhook is set to go out when {one ? 'it goes' : 'they go'} down.</>}
          {!bouncedTo && onTurnOn && emailTo && <> Email would go to <span className="break-all">{emailTo}</span>.</>}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {onTurnOn && bouncedTo && (
            <Button asChild size="sm" className="cursor-pointer">
              <Link to="/emails">Fix the address</Link>
            </Button>
          )}
          {onTurnOn && !bouncedTo && (
            <Button size="sm" className="cursor-pointer" onClick={onTurnOn} disabled={turningOn}>
              {turningOn ? 'Turning on...' : single || one ? 'Turn on email alerts' : `Turn on email for these ${silentCount}`}
            </Button>
          )}
          {onToggleFilter && (
            <Button size="sm" variant="outline" className="cursor-pointer" onClick={onToggleFilter} aria-pressed={filtered}>
              {filtered ? 'Show all checks' : one ? 'Show it' : 'Show them'}
            </Button>
          )}
          <Button size="sm" variant="ghost" className="cursor-pointer text-muted-foreground" onClick={onLeaveOff}>
            Leave off
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
});
