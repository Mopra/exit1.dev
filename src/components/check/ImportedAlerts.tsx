import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, BellOff } from 'lucide-react';
import { tellsSomeone, type CheckChannels } from '../../../functions/src/check-coverage';
import { Button } from '../ui';

export interface ImportAlerts {
  /** What a new check gets before anyone changes anything. */
  channels: CheckChannels;
  emailTo: string;
  bouncedTo: string;
  canTurnOn: boolean;
  turningOn: boolean;
  turnOnEmail: (targets: Array<{ id: string; folder: null }>) => Promise<boolean>;
}

/** After an import: is anyone told when these go down? With one click to fix it. */
export function ImportedAlerts({ checkIds, alerts }: { checkIds: string[]; alerts: ImportAlerts }) {
  const [turnedOn, setTurnedOn] = useState(false);
  const { channels, emailTo, bouncedTo, canTurnOn, turningOn, turnOnEmail } = alerts;
  const one = checkIds.length === 1;

  if (turnedOn || tellsSomeone(channels)) {
    const email = turnedOn || channels.email;
    const by = [email && 'email', channels.text && 'text message', channels.webhook && 'webhook'].filter(Boolean).join(' and ');
    return (
      <p role="status" className="flex items-start gap-2 text-sm text-muted-foreground">
        <Bell className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">
          Alerts are on. If {one ? 'it goes' : 'one goes'} down, an alert is sent by {by}.
          {email && emailTo && <span className="break-all"> Email goes to {emailTo}.</span>}
        </span>
      </p>
    );
  }

  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
      <BellOff className="mt-0.5 size-4 shrink-0 text-destructive" />
      <div className="min-w-0 space-y-2">
        <p>
          <span className="font-medium">No one is told if {one ? 'this check goes' : `these ${checkIds.length} checks go`} down.</span>{' '}
          {bouncedTo
            ? <>Mail to <span className="break-all">{bouncedTo}</span> came back, so it is paused.</>
            : emailTo && <>Email would go to <span className="break-all">{emailTo}</span>.</>}
        </p>
        {canTurnOn && (bouncedTo || !emailTo ? (
          <Button asChild size="sm">
            <Link to="/emails">{bouncedTo ? 'Fix the address' : 'Add an address'}</Link>
          </Button>
        ) : (
          <Button
            size="sm"
            disabled={turningOn}
            onClick={async () => {
              if (await turnOnEmail(checkIds.map((id) => ({ id, folder: null })))) setTurnedOn(true);
            }}
          >
            {turningOn ? 'Turning on...' : 'Turn on email alerts'}
          </Button>
        ))}
      </div>
    </div>
  );
}
