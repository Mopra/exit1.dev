import { useEffect, useRef, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { normalizeFolder } from '@/lib/folder-utils';
import type { Scope } from '@/lib/reports/model-types';
import { nounOf } from '@/lib/scope-options';
import type { Website } from '@/types';
import { ScopeList } from './ScopeList';

interface SetupCardProps {
  checks: Website[];
  /** Monitors that were down in the range. Null until the report is there. */
  troubled: Website[] | null;
  onScope: (scope: Scope) => void;
}

/** A keyboard that pops up would cover the list. */
const hasMouse = () => window.matchMedia('(hover: hover) and (pointer: fine)').matches;

/** What a first visit opens with. The report loads behind it, so the choice shows at once. */
export function SetupCard({ checks, troubled, onScope }: SetupCardProps) {
  const list = useRef<HTMLDivElement>(null);
  const used = useRef(false);
  const [first, setFirst] = useState(troubled);
  // The list never moves under a pointer or for somebody who is already choosing.
  useEffect(() => {
    if (!used.current && !list.current?.matches(':hover')) setFirst(troubled);
  }, [troubled]);
  const use = () => {
    used.current = true;
  };

  return (
    <section aria-labelledby="setup-title" className="rp-card">
      <h2 id="setup-title" className="text-xl font-semibold tracking-tight text-pretty sm:text-2xl">Which {nounOf(checks)} do you want to see?</h2>
      <p className="mt-1.5 mb-6 text-pretty text-muted-foreground">{checks.some((c) => normalizeFolder(c.folder)) ? 'Pick one, a folder, or all of them.' : 'Pick one, or all of them.'} Next time the report opens on your choice.</p>
      <div ref={list} onPointerMove={use} onPointerDown={use} onKeyDown={use} onInput={use} onFocus={(e) => e.target.tagName !== 'INPUT' && use()} onScrollCapture={use}>
        <ScopeList onPage checks={checks} scope={null} onScope={onScope} troubled={first ?? undefined} autoFocus={hasMouse()} />
      </div>
    </section>
  );
}

/** Before we know which monitors there are. */
export function SetupSkeleton() {
  return (
    <div role="status" aria-label="Loading your monitors" className="rp-card space-y-3">
      <Skeleton className="h-8 w-full max-w-sm" />
      <Skeleton className="h-5 w-full max-w-md" />
      <Skeleton className="h-80 w-full" />
    </div>
  );
}
