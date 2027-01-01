import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown, Folder, Globe, Layers, type LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { folderHasPrefix, getAncestorPaths, normalizeFolder } from '@/lib/folder-utils';
import { formatNumber } from '@/lib/reports/format';
import { nameOf } from '@/lib/reports/spans';
import type { Scope } from '@/lib/reports/model-types';
import { allOf } from '@/lib/reports/words';
import type { Website } from '@/types';

const MOST_MATCHES = 50;

interface ScopePickerProps {
  checks: Website[];
  scope: Scope;
  onScope: (scope: Scope) => void;
}

export function ScopePicker({ checks, scope, onScope }: ScopePickerProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const noun = checks.every((c) => !c.type || c.type === 'website') ? 'site' : 'monitor';
  const all = allOf(checks.length, noun);

  const folders = useMemo(() => {
    const paths = new Set<string>();
    for (const check of checks) {
      const path = normalizeFolder(check.folder);
      if (path) for (const p of [...getAncestorPaths(path), path]) paths.add(p);
    }
    return [...paths].sort((a, b) => a.localeCompare(b))
      .map((path) => ({ path, count: checks.filter((c) => folderHasPrefix(c.folder, path)).length }));
  }, [checks]);

  const words = search.trim().toLowerCase();
  const foundFolders = folders.filter((f) => f.path.toLowerCase().includes(words));
  // A heartbeat's address is its secret ping token, so only its name is searched.
  const foundChecks = checks.filter((c) => `${nameOf(c)} ${c.type === 'heartbeat' ? '' : c.url}`.toLowerCase().includes(words));

  const handleOpen = (next: boolean) => {
    setOpen(next);
    if (next) setSearch('');
  };
  const choose = (next: Scope) => {
    setOpen(false);
    onScope(next);
  };

  const picked = scope.kind === 'check' ? checks.find((c) => c.id === scope.id) : undefined;
  const label = scope.kind === 'all' ? all : scope.kind === 'folder' ? scope.path : picked ? nameOf(picked) : all;
  const Icon = scope.kind === 'all' ? Layers : scope.kind === 'folder' ? Folder : Globe;

  return (
    <Popover open={open} onOpenChange={handleOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="w-full justify-start gap-2 sm:w-60">
          <Icon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Choose what to show"
        className="w-(--radix-popover-trigger-width) p-2 sm:w-80"
        onKeyDown={moveWithArrows}
      >
        <input
          type="search"
          data-option
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={`Find a folder or ${noun}`}
          aria-label={`Find a folder or ${noun}`}
          className="mb-2 h-9 w-full rounded-md border border-input bg-transparent px-2.5 text-base outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
        />
        <div className="max-h-80 overflow-y-auto overscroll-contain p-0.5">
          {!words && <Option icon={Layers} selected={scope.kind === 'all'} onClick={() => choose({ kind: 'all' })}>{all}</Option>}
          {foundFolders.length > 0 && <Heading>Folders</Heading>}
          {foundFolders.map(({ path, count }) => (
            <Option key={path} icon={Folder} count={count} selected={scope.kind === 'folder' && scope.path === path} onClick={() => choose({ kind: 'folder', path })}>
              {path}
            </Option>
          ))}
          {foundChecks.length > 0 && <Heading>{noun === 'site' ? 'Sites' : 'Monitors'}</Heading>}
          {foundChecks.slice(0, MOST_MATCHES).map((check) => (
            <Option key={check.id} icon={Globe} selected={scope.kind === 'check' && scope.id === check.id} onClick={() => choose({ kind: 'check', id: check.id })}>
              {nameOf(check)}
            </Option>
          ))}
          {foundChecks.length > MOST_MATCHES && (
            <p className="px-2 py-2 text-xs text-muted-foreground">
              {formatNumber(foundChecks.length - MOST_MATCHES)} more. Type to find one.
            </p>
          )}
          {foundFolders.length + foundChecks.length === 0 && <p className="p-2 text-sm text-muted-foreground">Nothing matches.</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="mx-2 mt-2.5 mb-1 text-xs font-medium text-muted-foreground">{children}</h3>;
}

interface OptionProps {
  icon: LucideIcon;
  selected: boolean;
  count?: number;
  onClick: () => void;
  children: string;
}

function Option({ icon: Icon, selected, count, onClick, children }: OptionProps) {
  return (
    <button
      type="button"
      data-option
      aria-pressed={selected}
      onClick={onClick}
      className="flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate" title={children}>{children}</span>
      {count !== undefined && <span className="text-xs text-muted-foreground tabular-nums">{formatNumber(count)}</span>}
      {selected && <Check className="ml-auto size-4 shrink-0" />}
    </button>
  );
}

/** Up and down walk through the search field and the options. */
function moveWithArrows(event: KeyboardEvent<HTMLDivElement>) {
  const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  const options = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-option]')];
  const next = options[options.indexOf(document.activeElement as HTMLElement) + step];
  if (!next) return;
  event.preventDefault();
  next.focus();
}
