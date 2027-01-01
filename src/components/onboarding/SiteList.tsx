import { useEffect, useRef, type ReactNode } from 'react';
import { AlertCircle, ArrowRight, CheckCircle2 } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { nameFromUrl, type LeftOutRow, type ParsedCheck } from '@/lib/bulk-import';
import { cn } from '@/lib/utils';
import { countSites, listSummary, type SiteList } from '@/lib/site-list';

// The two views of a pasted list in onboarding: what was understood before it is
// added, and what happened after. Both only show what they are given.

function Rows<T>({ items, children }: { items: T[]; children: (item: T) => ReactNode }) {
  return (
    <ul className="max-h-28 space-y-1 overflow-y-auto text-xs">
      {items.map((item, i) => (
        <li key={i} className="break-words">{children(item)}</li>
      ))}
    </ul>
  );
}

function ProblemBox({ title, rows, className }: { title: string; rows: LeftOutRow[]; className?: string }) {
  // One reason for all of them is said once, not on every row.
  const sharedReason = rows.length > 1 && rows.every((row) => row.reason === rows[0].reason) ? rows[0].reason : null;
  return (
    <div className={cn('space-y-2 rounded-lg border border-border/50 bg-card/40 px-3 py-2.5', className)}>
      <p className="flex items-center gap-2 text-sm font-medium">
        <AlertCircle className="h-4 w-4 shrink-0 text-warning" />
        {title}
      </p>
      {sharedReason && <p className="text-xs text-muted-foreground">{sharedReason}</p>}
      <Rows items={rows}>
        {(row) => (
          <>
            <span className="font-mono text-foreground/80">{row.address}</span>{' '}
            {!sharedReason && <span className="ml-1 text-muted-foreground">{row.reason}</span>}
          </>
        )}
      </Rows>
    </div>
  );
}

export function SiteListPreview({ list, notes }: { list: SiteList; notes: string[] }) {
  const unread = list.wrong.filter((row) => !row.understood);
  const stays = list.wrong.filter((row) => row.understood);
  return (
    <div className="space-y-3">
      <p className="text-sm font-medium">{listSummary(list)}</p>
      {unread.length > 0 && <ProblemBox title={unread.length === 1 ? 'We could not read this one' : 'We could not read these'} rows={unread} />}
      {stays.length > 0 && <ProblemBox title={stays.length === 1 ? 'This one does not come along' : 'These do not come along'} rows={stays} />}
      {notes.length > 0 && (
        <div className="space-y-1 text-sm text-muted-foreground">
          {notes.map((note) => <p key={note}>{note}</p>)}
        </div>
      )}
      {list.sites.length > 0 && (
        <div className="rounded-lg border border-border/50 bg-card/40 px-3 py-2.5 text-muted-foreground">
          <Rows<ParsedCheck> items={list.sites}>
            {(site) => (
              <>
                <span className="font-mono text-foreground/80">{site.url}</span>
                {site.name !== nameFromUrl(site.url) && ` (${site.name})`}
              </>
            )}
          </Rows>
        </div>
      )}
    </div>
  );
}

interface SiteListAddedProps {
  added: number;
  problems: LeftOutRow[];
  /** What happens next, in one sentence. */
  nextLine: string;
  /** Left out when nothing on the list can be fixed by editing it. */
  onFix?: () => void;
  onContinue: () => void;
}

export function SiteListAdded({ added, problems, nextLine, onFix, onContinue }: SiteListAddedProps) {
  // The button that was pressed is gone, so focus goes to what came of it.
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => headingRef.current?.focus(), []);

  return (
    <div className="space-y-4">
      <div className="rounded-2xl border border-border/50 bg-card p-6 sm:p-7 animate-in fade-in duration-500">
        <h1 ref={headingRef} tabIndex={-1} className="flex items-center gap-2.5 text-2xl sm:text-3xl font-bold tracking-tight outline-none">
          {added > 0 && <CheckCircle2 className="h-6 w-6 shrink-0 text-success" />}
          {added > 0 ? `${countSites(added)} added` : 'No sites were added'}
        </h1>
        {added > 0 && <p className="mt-2 text-sm text-muted-foreground">{nextLine}</p>}
      </div>

      {problems.length > 0 && (
        <ProblemBox
          title={added > 0 ? `${countSites(problems.length)} not added` : `${countSites(problems.length)} to try again`}
          rows={problems}
          className="rounded-2xl px-6 py-4 sm:px-7"
        />
      )}

      <div className="flex flex-col gap-2.5 sm:flex-row-reverse">
        {added > 0 && (
          <Button type="button" size="lg" onClick={onContinue} className="w-full cursor-pointer gap-2 font-semibold sm:flex-1">
            Continue
            <ArrowRight className="h-4 w-4" />
          </Button>
        )}
        {onFix && (
          <Button
            type="button"
            size="lg"
            variant={added > 0 ? 'outline' : 'default'}
            onClick={onFix}
            className="w-full cursor-pointer font-semibold sm:flex-1"
          >
            {added > 0 ? 'Fix and try again' : 'Try again'}
          </Button>
        )}
      </div>
    </div>
  );
}
