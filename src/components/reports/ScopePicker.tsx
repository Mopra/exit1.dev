import { memo, useDeferredValue, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, ChevronDown, Folder, Layers } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { getTypeIcon } from '@/lib/check-utils';
import { getFolderGroupClasses } from '@/lib/folder-utils';
import { formatNumber } from '@/lib/reports/format';
import { nameOf } from '@/lib/reports/spans';
import type { Scope } from '@/lib/reports/model-types';
import { allOf } from '@/lib/reports/words';
import { findInGroups, folderGroups, type FolderGroup } from '@/lib/scope-options';
import { cn } from '@/lib/utils';
import type { Website } from '@/types';

/** Written by the Checks page, so a folder has the same colour here. */
const COLORS_KEY = 'checks-folder-view-colors-v1';
const NO_COLORS: Record<string, string> = {};

interface ScopePickerProps {
  checks: Website[];
  scope: Scope;
  onScope: (scope: Scope) => void;
}

export function ScopePicker({ checks, scope, onScope }: ScopePickerProps) {
  const [open, setOpen] = useState(false);
  const noun = checks.every((c) => !c.type || c.type === 'website') ? 'site' : 'monitor';
  const all = allOf(checks.length, noun);
  const picked = scope.kind === 'check' ? checks.find((c) => c.id === scope.id) : undefined;
  const label = scope.kind === 'folder' ? scope.path : picked ? nameOf(picked) : all;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="w-full justify-start gap-2 sm:w-60">
          {scope.kind === 'folder' ? <Folder className="size-4 shrink-0" /> : picked ? getTypeIcon(picked.type, 'size-4 shrink-0') : <Layers className="size-4 shrink-0" />}
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" aria-label="Choose what to show" className="w-(--radix-popover-trigger-width) p-2 sm:w-80" onKeyDown={moveWithArrows}>
        <Choices
          checks={checks}
          all={all}
          noun={noun}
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

function Choices({ checks, all, noun, scope, onScope }: ScopePickerProps & { all: string; noun: string }) {
  const [colors] = useLocalStorage(COLORS_KEY, NO_COLORS);
  const [search, setSearch] = useState('');
  // Typing stays quick while a long list follows.
  const words = useDeferredValue(search);
  const groups = useMemo(() => folderGroups(checks), [checks]);
  const found = useMemo(() => findInGroups(groups, words), [groups, words]);
  const pick = (event: { target: EventTarget }) => {
    const option = (event.target as Element).closest<HTMLElement>('[data-kind]');
    if (!option) return;
    const { kind, value = '' } = option.dataset;
    onScope(kind === 'check' ? { kind, id: value } : kind === 'folder' ? { kind, path: value } : { kind: 'all' });
  };

  return (
    <>
      <input
        type="search"
        data-option
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={`Find a folder or ${noun}`}
        aria-label={`Find a folder or ${noun}`}
        className="mb-2 h-9 w-full rounded-md border border-input bg-transparent px-2.5 text-base outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:text-sm"
      />
      <div className="max-h-96 overflow-y-auto overscroll-contain p-0.5" onClick={pick}>
        {!words.trim() && <Option kind="all" icon={<Layers className="size-4 shrink-0 text-muted-foreground" />} selected={scope.kind === 'all'}>{all}</Option>}
        <Groups
          groups={found}
          plain={groups.length === 1 && groups[0].path === null}
          colors={colors}
          folder={scope.kind === 'folder' ? scope.path : null}
          check={scope.kind === 'check' ? scope.id : null}
        />
        {found.length === 0 && <p className="p-2 text-sm text-muted-foreground">Nothing matches.</p>}
      </div>
    </>
  );
}

interface GroupsProps {
  groups: FolderGroup[];
  /** No folders at all: a list without headings. */
  plain: boolean;
  colors: Record<string, string>;
  folder: string | null;
  check: string | null;
}

const Groups = memo(function Groups({ groups, plain, colors, folder, check }: GroupsProps) {
  return groups.map((group) => {
    const color = getFolderGroupClasses(group.path ? colors[group.path] : null);
    return (
      <div
        key={group.path ?? ''}
        role="group"
        aria-label={group.path ?? 'No folder'}
        // Groups out of view cost nothing to draw. The size is a guess for the scrollbar.
        className="[content-visibility:auto]"
        style={{ containIntrinsicHeight: `auto ${44 + group.checks.length * 36}px` }}
      >
        {group.path ? (
          <Option
            kind="folder"
            value={group.path}
            icon={<Folder className="size-4 shrink-0" />}
            count={group.count}
            selected={folder === group.path}
            className={cn('mt-2 mb-1 min-h-8 font-medium', color.container, color.label || 'text-muted-foreground')}
          >
            {group.path}
          </Option>
        ) : !plain && <h3 className="mx-2 mt-3 mb-1 text-xs font-medium text-muted-foreground">No folder</h3>}
        {group.checks.map((c) => (
          <Option key={c.id} kind="check" value={c.id} icon={getTypeIcon(c.type, 'size-4 shrink-0 text-muted-foreground')} selected={check === c.id} className={plain ? undefined : 'pl-4'}>
            {nameOf(c)}
          </Option>
        ))}
      </div>
    );
  });
});

interface OptionProps {
  kind: Scope['kind'];
  value?: string;
  icon: ReactNode;
  selected: boolean;
  count?: number;
  className?: string;
  children: string;
}

function Option({ kind, value, icon, selected, count, className, children }: OptionProps) {
  return (
    <button
      type="button"
      data-option
      data-kind={kind}
      data-value={value}
      aria-pressed={selected}
      className={cn(
        'flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring',
        className,
      )}
    >
      {icon}
      <span className="truncate" title={children}>{children}</span>
      {count !== undefined && <span className="text-xs tabular-nums opacity-70">{formatNumber(count)}</span>}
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
