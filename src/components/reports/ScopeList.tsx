import { memo, useDeferredValue, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Check, Folder, Layers } from 'lucide-react';
import { useLocalStorage } from '@/hooks/useLocalStorage';
import { getTypeIcon } from '@/lib/check-utils';
import { getFolderGroupClasses } from '@/lib/folder-utils';
import { formatNumber } from '@/lib/reports/format';
import { nameOf } from '@/lib/reports/spans';
import type { Scope } from '@/lib/reports/model-types';
import { firstRows } from '@/lib/reports/setup';
import { allOf } from '@/lib/reports/words';
import { findInGroups, folderGroups, nounOf, type FolderGroup } from '@/lib/scope-options';
import { cn } from '@/lib/utils';
import type { Website } from '@/types';

/** Written by the Checks page, so a folder has the same colour here. */
const COLORS_KEY = 'checks-folder-view-colors-v1';
const NO_COLORS: Record<string, string> = {};

/** Rows drawn at first, and again each time the reader gets near the end. */
const ROWS = 120;
const GRID = 'sm:grid sm:grid-cols-2 sm:gap-x-3 lg:grid-cols-3';

interface ScopeListProps {
  checks: Website[];
  /** Null: nothing chosen yet. */
  scope: Scope | null;
  onScope: (scope: Scope) => void;
  /** On the page itself instead of in a menu: wider, and "all" stands apart from the list. */
  onPage?: boolean;
  /** Shown first, under a label of their own. */
  troubled?: Website[];
  autoFocus?: boolean;
}

/** Search field and list of everything a report can be about. Used by the picker and by the first visit. */
export function ScopeList({ checks, scope, onScope, onPage = false, troubled = [], autoFocus }: ScopeListProps) {
  const noun = nounOf(checks);
  const [colors] = useLocalStorage(COLORS_KEY, NO_COLORS);
  const [search, setSearch] = useState('');
  // Typing stays quick while a long list follows.
  const words = useDeferredValue(search);
  const groups = useMemo(() => folderGroups(checks), [checks]);
  const found = useMemo(() => findInGroups(groups, words), [groups, words]);
  const [drawn, setDrawn] = useState({ words, rows: ROWS });
  const rows = drawn.words === words ? drawn.rows : ROWS;
  const part = useMemo(() => firstRows(found, rows), [found, rows]);
  const searching = words.trim() !== '';
  const hasTroubled = !searching && troubled.length > 0;
  const plain = groups.length === 1 && groups[0].path === null;
  const placeholder = plain ? `Find a ${noun}` : `Find a folder or ${noun}`;
  const pick = (event: { target: EventTarget }) => {
    const option = (event.target as Element).closest<HTMLElement>('[data-kind]');
    if (!option) return;
    const { kind, value = '' } = option.dataset;
    onScope(kind === 'check' ? { kind, id: value } : kind === 'folder' ? { kind, path: value } : { kind: 'all' });
  };

  const everything = (
    <Option
      kind="all"
      icon={<Layers className="size-4 shrink-0 text-muted-foreground" />}
      selected={scope?.kind === 'all'}
      className={onPage ? 'min-h-10 border border-input px-3 font-medium sm:w-auto sm:shrink-0' : undefined}
    >
      {allOf(checks.length, noun)}
    </Option>
  );

  return (
    <div onClick={pick} onKeyDown={moveWithArrows}>
      <div className={onPage ? 'mb-4 flex flex-col gap-3 sm:flex-row' : 'mb-2'}>
        <input
          type="search"
          data-option
          autoFocus={autoFocus}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={placeholder}
          aria-label={placeholder}
          className={cn(
            'w-full rounded-md border border-input bg-transparent px-2.5 text-base outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring sm:text-sm',
            onPage ? 'h-10 sm:max-w-sm' : 'h-9',
          )}
        />
        {onPage && everything}
      </div>
      <div
        className={cn('overflow-y-auto p-0.5', onPage ? 'max-h-[60dvh]' : 'max-h-96 overscroll-contain')}
        onScroll={({ currentTarget: box }) => {
          if (part.more && box.scrollHeight - box.scrollTop - box.clientHeight < 800) setDrawn({ words, rows: rows + ROWS });
        }}
      >
        {!onPage && !searching && everything}
        {hasTroubled && (
          <div role="group" aria-label={TROUBLED} className="mb-4">
            <h3 className={LABEL}>{TROUBLED}</h3>
            <div className={onPage ? GRID : undefined}>{troubled.map((c) => <CheckOption key={c.id} check={c} selected={false} />)}</div>
          </div>
        )}
        {hasTroubled && plain && <h3 className={LABEL}>Full list</h3>}
        <Groups
          groups={part.groups}
          plain={plain}
          onPage={onPage}
          colors={colors}
          folder={scope?.kind === 'folder' ? scope.path : null}
          check={scope?.kind === 'check' ? scope.id : null}
        />
        {found.length === 0 && <p role="status" className="p-2 text-sm text-muted-foreground">Nothing matches.</p>}
      </div>
    </div>
  );
}

const TROUBLED = 'Had trouble lately';
const LABEL = 'mx-2 mt-3 mb-1 text-xs font-medium text-muted-foreground';

interface GroupsProps {
  groups: FolderGroup[];
  /** No folders at all: a list without headings. */
  plain: boolean;
  onPage: boolean;
  colors: Record<string, string>;
  folder: string | null;
  check: string | null;
}

const Groups = memo(function Groups({ groups, plain, onPage, colors, folder, check }: GroupsProps) {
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
        ) : !plain && <h3 className={LABEL}>No folder</h3>}
        <div className={onPage ? GRID : undefined}>
          {group.checks.map((c) => <CheckOption key={c.id} check={c} selected={check === c.id} className={plain ? undefined : 'pl-4'} />)}
        </div>
      </div>
    );
  });
});

function CheckOption({ check, selected, className }: { check: Website; selected: boolean; className?: string }) {
  return (
    <Option kind="check" value={check.id} icon={getTypeIcon(check.type, 'size-4 shrink-0 text-muted-foreground')} selected={selected} className={className}>
      {nameOf(check)}
    </Option>
  );
}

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

/** The arrow keys walk through the search field and the options, as they stand on the screen. */
function moveWithArrows(event: KeyboardEvent<HTMLDivElement>) {
  const { key, currentTarget } = event;
  const from = document.activeElement as HTMLElement;
  const options = [...currentTarget.querySelectorAll<HTMLElement>('[data-option]')];
  let next: HTMLElement | undefined;
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const here = from.getBoundingClientRect();
    let best = Infinity;
    for (const option of options) {
      const box = option.getBoundingClientRect();
      const away = key === 'ArrowDown' ? box.top - here.bottom : here.top - box.bottom;
      // The nearest row first, then the nearest column in it.
      const score = away * 1e4 + Math.abs(box.left - here.left);
      if (away > -2 && score < best) [best, next] = [score, option];
    }
  } else if ((key === 'ArrowLeft' || key === 'ArrowRight') && from.tagName !== 'INPUT') {
    next = options[options.indexOf(from) + (key === 'ArrowRight' ? 1 : -1)];
  }
  if (!next) return;
  event.preventDefault();
  next.focus();
}
