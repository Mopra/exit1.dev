import React from 'react';
import { groupMaintenance, type MaintenanceGroup, type PageCheck } from '../../lib/status-page-health';
import { formatIncidentTime } from './incident-meta';

const MAX_NAMES = 5;

const nameList = (names: string[]) =>
  names.length > MAX_NAMES
    ? `${names.slice(0, MAX_NAMES).join(', ')} and ${names.length - MAX_NAMES} more`
    : names.join(', ');

const Time: React.FC<{ ts: number }> = ({ ts }) => (
  <time dateTime={new Date(ts).toISOString()} title={new Date(ts).toString()}>
    {formatIncidentTime(ts)}
  </time>
);

const When: React.FC<{ group: MaintenanceGroup }> = ({ group }) => {
  if (group.kind === 'active') {
    return group.endsAt !== null ? <>Expected to end <Time ts={group.endsAt} /></> : <>In progress</>;
  }
  return <><Time ts={group.startsAt!} /> to <Time ts={group.endsAt!} /></>;
};

/** Maintenance in progress and planned next, above the checks on the public page. */
export const MaintenanceNotice: React.FC<{ checks: readonly PageCheck[] }> = ({ checks }) => {
  const groups = groupMaintenance(checks);
  if (groups.length === 0) return null;

  return (
    <section aria-label="Maintenance" className="mb-6">
      <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {groups.map((group) => {
          const active = group.kind === 'active';
          return (
            <li key={`${group.kind}-${group.startsAt}-${group.endsAt}`} className="flex gap-4 px-5 py-4">
              <span className={`w-1 shrink-0 self-stretch rounded-[2px] ${active ? 'bg-warning' : 'bg-muted-foreground/40'}`} />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-sm font-semibold text-foreground">
                  {active ? 'Under maintenance' : 'Upcoming maintenance'}
                </div>
                <div className="break-words text-sm text-muted-foreground" title={group.names.join(', ')}>
                  {nameList(group.names)}
                </div>
                <div className="text-xs text-muted-foreground"><When group={group} /></div>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
};
