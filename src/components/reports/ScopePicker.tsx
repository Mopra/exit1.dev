import { useState } from 'react';
import { ChevronDown, Folder, Layers, MousePointerClick } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { getTypeIcon } from '@/lib/check-utils';
import type { Scope } from '@/lib/reports/model-types';
import { nameOf } from '@/lib/reports/spans';
import { allOf } from '@/lib/reports/words';
import { nounOf } from '@/lib/scope-options';
import type { Website } from '@/types';
import { ScopeList } from './ScopeList';

interface ScopePickerProps {
  checks: Website[];
  /** Null: nothing chosen yet. */
  scope: Scope | null;
  onScope: (scope: Scope) => void;
}

export function ScopePicker({ checks, scope, onScope }: ScopePickerProps) {
  const [open, setOpen] = useState(false);
  const noun = nounOf(checks);
  const picked = scope?.kind === 'check' ? checks.find((c) => c.id === scope.id) : undefined;
  const label = !scope ? `Choose a ${noun}` : scope.kind === 'folder' ? scope.path : picked ? nameOf(picked) : allOf(checks.length, noun);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="w-full justify-start gap-2 sm:w-60">
          {!scope ? <MousePointerClick className="size-4 shrink-0" />
            : scope.kind === 'folder' ? <Folder className="size-4 shrink-0" />
              : picked ? getTypeIcon(picked.type, 'size-4 shrink-0') : <Layers className="size-4 shrink-0" />}
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Choose what to show" className="w-(--radix-popover-trigger-width) p-2 sm:w-80">
        <ScopeList
          checks={checks}
          scope={scope}
          onScope={(next) => {
            setOpen(false);
            onScope(next);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
