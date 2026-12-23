import { Bell, BellOff } from 'lucide-react';
import { tellsSomeone, type CheckChannels } from '../../../functions/src/check-coverage';
import { Checkbox } from '../ui/checkbox';
import { Label } from '../ui/Label';

/** In the New Check form: says whether anyone is told, before the check exists. */
export function NewCheckAlerts({ channels, emailTo, bouncedTo, canTurnOn, emailMe, onEmailMeChange }: {
  channels: CheckChannels;
  emailTo: string;
  bouncedTo: string;
  canTurnOn: boolean;
  emailMe: boolean;
  onEmailMeChange: (on: boolean) => void;
}) {
  if (tellsSomeone(channels)) {
    const by = [channels.email && 'email', channels.text && 'text message', channels.webhook && 'webhook']
      .filter(Boolean)
      .join(' and ');
    return (
      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <Bell className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0">
          If it goes down, an alert is sent by {by}.
          {channels.email && emailTo && <span className="break-all"> Email goes to {emailTo}.</span>}
        </span>
      </p>
    );
  }

  return (
    <div className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm">
      <p className="flex items-start gap-2">
        <BellOff className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <span className="min-w-0">
          No one is told if this check goes down.{' '}
          {bouncedTo
            ? <>Mail to <span className="break-all">{bouncedTo}</span> came back, so it is paused. Fix it on the Emails page.</>
            : 'Down alerts are off for new checks.'}
        </span>
      </p>
      {canTurnOn && emailTo && (
        <div className="flex items-start gap-2 pl-6">
          <Checkbox
            id="new-check-email"
            checked={emailMe}
            onCheckedChange={(v) => onEmailMeChange(v === true)}
            className="mt-0.5"
          />
          <Label htmlFor="new-check-email" className="block cursor-pointer leading-snug">
            Turn on email alerts for this check
            <span className="block text-xs font-normal text-muted-foreground break-all">To {emailTo}</span>
          </Label>
        </div>
      )}
    </div>
  );
}
