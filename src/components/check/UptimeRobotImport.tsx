import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertCircle, ShieldCheck, Upload } from 'lucide-react';
import { Button, DialogFooter, Input, Label } from '../ui';
import { Checkbox } from '../ui/checkbox';
import { formatIntervalLabel } from '../ui/CheckIntervalSelector';
import { fetchUptimeRobotMonitors, UptimeRobotError } from '../../api/uptimerobot';
import type { AddWebsiteRequest } from '../../api/types';
import { billingPlansHref } from '../../lib/billing-links';
import {
  defaultSelection,
  importRoom,
  MAX_IMPORT_PER_DAY,
  planUptimeRobotImport,
  selectedRequests,
  type ImportRow,
} from '../../lib/uptimerobot-import';
import { importSpeedLine } from '../../lib/default-interval';
import { importLimitNotes } from '../../lib/site-list';
import { nextTierWithMore, TIER_DISPLAY_NAME, type TierKey } from '../../lib/subscription';

export interface ImportPlan {
  tier: TierKey;
  maxChecks: number;
  minIntervalSeconds: number;
  /** On Nano through the free week with no card. */
  inFreeWeek: boolean;
  /** Addresses of the checks the account has now. */
  existingUrls: string[];
}

interface UptimeRobotImportProps {
  plan: ImportPlan;
  onImport: (checks: AddWebsiteRequest[]) => void;
  onCancel: () => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function UptimeRobotImport({ plan, onImport, onCancel }: UptimeRobotImportProps) {
  // The key lives only in this field, and is cleared once the list is here.
  const [apiKey, setApiKey] = useState('');
  const [monitors, setMonitors] = useState<unknown[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const load = async (event: React.FormEvent) => {
    event.preventDefault();
    // React bubbles submit through portals; keep it inside this dialog.
    event.stopPropagation();
    if (loading) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const list = await fetchUptimeRobotMonitors(apiKey, controller.signal);
      if (controller.signal.aborted) return;
      setApiKey('');
      setMonitors(list);
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof UptimeRobotError ? e.message : 'Something went wrong. Try again.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  if (monitors && monitors.length > 0) {
    return <Preview monitors={monitors} plan={plan} onImport={onImport} onCancel={onCancel} />;
  }

  return (
    <form onSubmit={load} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="uptimerobot-key">Read-only API key</Label>
        <Input
          id="uptimerobot-key"
          type="password"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          placeholder="Paste the key here"
          autoComplete="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-clarity-mask="true"
          aria-invalid={error ? true : undefined}
          aria-describedby="uptimerobot-key-help"
          className="font-mono"
        />
        <p id="uptimerobot-key-help" className="text-xs text-muted-foreground">
          In UptimeRobot, open{' '}
          <a
            href="https://dashboard.uptimerobot.com/integrations"
            target="_blank"
            rel="noreferrer"
            className="text-foreground underline underline-offset-2"
          >
            Integrations
          </a>
          , find the API section and create the read-only key.
        </p>
      </div>

      <p className="flex items-start gap-2 text-xs text-muted-foreground">
        <ShieldCheck className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">
          Your browser uses the key once to read your list. It goes only to UptimeRobot, and we never store it.
          Nothing changes in your UptimeRobot account.
        </span>
      </p>

      {error && <Notice role="alert">{error}</Notice>}
      {monitors?.length === 0 && <Notice role="status">That UptimeRobot account has no monitors.</Notice>}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={loading || !apiKey.trim()}>
          {loading ? 'Getting your monitors...' : 'Show my monitors'}
        </Button>
      </DialogFooter>
    </form>
  );
}

function Notice({ role, children }: { role?: string; children: React.ReactNode }) {
  return (
    <div role={role} className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="min-w-0 space-y-1">{children}</div>
    </div>
  );
}

function Preview({ monitors, plan, onImport, onCancel }: UptimeRobotImportProps & { monitors: unknown[] }) {
  const { tier, maxChecks, minIntervalSeconds, inFreeWeek, existingUrls } = plan;
  const rows = useMemo(
    () => planUptimeRobotImport(monitors, { minIntervalSeconds, existingUrls }),
    [monitors, minIntervalSeconds, existingUrls],
  );
  const room = importRoom(maxChecks, existingUrls.length);
  // The key form just went away, and focus with it.
  const countRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { countRef.current?.focus({ preventScroll: true }); }, []);
  // Null until the person ticks something, so the start choice follows the plan.
  const [picked, setPicked] = useState<Set<string> | null>(null);
  const selected = useMemo(() => picked ?? defaultSelection(rows, room), [picked, rows, room]);

  const possible = rows.filter((r) => r.request);
  const blocked = rows.filter((r) => !r.request);
  const chosen = selectedRequests(rows, selected);
  const speed = importSpeedLine(chosen, tier, inFreeWeek);
  const limits = importLimitNotes(chosen.length, { maxChecks, existing: existingUrls.length, inFreeWeek });
  const full = chosen.length >= room;
  const next = nextTierWithMore(tier, 'maxChecks', maxChecks);
  const planIsTheLimit = maxChecks - existingUrls.length <= MAX_IMPORT_PER_DAY;

  const toggle = (row: ImportRow, on: boolean) => {
    const copy = new Set(selected);
    if (on) copy.add(row.key);
    else copy.delete(row.key);
    setPicked(copy);
  };

  return (
    <div className="space-y-4">
      {possible.length > room && (
        <Notice role="status">
          <p className="font-medium text-foreground">
            {room} of these {possible.length} monitors fit. Choose which.
          </p>
          <p className="text-muted-foreground">
            {planIsTheLimit
              ? <>{TIER_DISPLAY_NAME[tier]} includes {plural(maxChecks, 'check')} and you have {existingUrls.length}.</>
              : <>You can add {MAX_IMPORT_PER_DAY} checks a day. Bring the rest tomorrow.</>}
            {planIsTheLimit && next && (
              <>
                {' '}
                <Link to={billingPlansHref(next.tier)} className="text-foreground underline underline-offset-2">
                  {next.name} includes {next.max}
                </Link>
                .
              </>
            )}
          </p>
        </Notice>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <p ref={countRef} tabIndex={-1} className="text-sm font-medium outline-none" aria-live="polite">
          {chosen.length} of {plural(rows.length, 'monitor')} chosen
          {blocked.length > 0 && (
            <span className="block text-xs font-normal text-muted-foreground">
              {blocked.length} can't come over, listed last with the reason.
            </span>
          )}
        </p>
        {possible.length > 0 && (
          <div className="flex gap-3">
            <Button
              variant="link"
              size="sm"
              className="h-auto p-0 text-xs"
              onClick={() => setPicked(new Set(possible.slice(0, room).map((r) => r.key)))}
            >
              {possible.length > room ? `Choose the first ${room}` : 'Choose all'}
            </Button>
            <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => setPicked(new Set())}>
              Choose none
            </Button>
          </div>
        )}
      </div>

      <ul className="max-h-[40vh] divide-y divide-border overflow-y-auto rounded-md border" aria-label="Your UptimeRobot monitors">
        {[...possible, ...blocked].map((row) => (
          <PreviewRow
            key={row.key}
            row={row}
            checked={selected.has(row.key) && Boolean(row.request)}
            locked={full && !selected.has(row.key)}
            onToggle={(on) => toggle(row, on)}
          />
        ))}
      </ul>

      {[...(speed ? [speed] : []), ...limits].map((line) => (
        <p key={line} className="text-xs text-muted-foreground">{line}</p>
      ))}
      <p className="text-xs text-muted-foreground">
        Not brought over: history, alert contacts, tags, groups, status pages and maintenance windows.
        We judge the first answer from an address and do not follow redirects. A certificate that is not valid
        counts as down.
      </p>

      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>Cancel</Button>
        <Button onClick={() => onImport(chosen)} disabled={chosen.length === 0 || chosen.length > room} className="gap-2">
          <Upload className="w-4 h-4" />
          Import {plural(chosen.length, 'Check')}
        </Button>
      </DialogFooter>
    </div>
  );
}

function PreviewRow({ row, checked, locked, onToggle }: {
  row: ImportRow;
  checked: boolean;
  locked: boolean;
  onToggle: (on: boolean) => void;
}) {
  const id = `import-${row.key}`;
  const possible = Boolean(row.request);
  const interval = formatIntervalLabel(row.seconds);
  const sameInterval = row.theirSeconds === null || row.theirSeconds === row.seconds;
  return (
    <li className="flex items-start gap-3 p-3">
      <Checkbox
        id={id}
        checked={checked}
        disabled={!possible || locked}
        onCheckedChange={(v) => onToggle(v === true)}
        className="mt-0.5"
      />
      <label htmlFor={id} className={`min-w-0 flex-1 space-y-0.5 text-xs ${possible ? 'cursor-pointer' : ''}`}>
        <span className={`block truncate text-sm font-medium ${possible ? '' : 'text-muted-foreground'}`}>{row.name}</span>
        {row.address && <span className="block break-all text-muted-foreground">{row.address}</span>}
        <span className="block text-muted-foreground">
          {row.typeLabel}
          {possible && <>, every {interval}</>}
          {possible && !sameInterval && <> (was {formatIntervalLabel(row.theirSeconds!)})</>}
        </span>
        {row.blocked && <span className="block text-warning">Can't come over. {row.blocked}</span>}
        {possible && row.paused && (
          <span className="block text-warning">Paused at UptimeRobot. It starts running here if you choose it.</span>
        )}
        {row.notes.map((note) => <span key={note} className="block text-warning">{note}</span>)}
      </label>
    </li>
  );
}
