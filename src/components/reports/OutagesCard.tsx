import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { AccountReport } from '@/api/account-report';
import { beganBefore, byLength, countWord, eventLength, nameIn, outageUntil, partNote, replayTimeline } from '@/lib/replay-timeline';
import { outageCause, withFacts } from '@/lib/replay-facts';
import { allOurs } from '@/lib/reports/cause-words';
import { factsNote } from '@/lib/report-facts';
import { formatCount, formatDate, formatDateTime, formatTime, joinNames } from '@/lib/reports/format';
import { heldOf } from '@/lib/reports/held';
import type { OutageEvent, Period, ReportAction, ReportModel } from '@/lib/reports/model-types';
import { inThese } from '@/lib/reports/words';
import type { Website } from '@/types';
import { HeldLine } from './HeldAlarms';
import { GapNote, JointOutage } from './JointOutage';
import { OutageReplay } from './OutageReplay';
import './reports.css';
import './replay.css';

const FIRST = 5;
const MORE = 20;

interface OutagesCardProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
  /** An event or outage asked for elsewhere on the page. Every new object is a new request. */
  openEvent?: { id: string; nonce: number } | null;
}

/** Which event is open, which lane in it, and how often a replay was asked for. */
interface Open { eventId: string | null; outageId: string | null; playKey: number }

/** Every outage in the period, gathered in events. One is open at a time, and can be replayed. */
export function OutagesCard({ model, report, onAction, openEvent = null }: OutagesCardProps) {
  const { events, rows, solo, noun } = model;
  const checks = useMemo(() => new Map(rows.map((r) => [r.check.id, r.check])), [rows]);
  const [open, setOpen] = useState<Open | null>(null); // null: nobody chose yet, so the first one is open
  const [limit, setLimit] = useState(FIRST);
  const [handled, setHandled] = useState<OutagesCardProps['openEvent']>(null);
  const [focus, setFocus] = useState<{ eventId: string; scroll: boolean } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const held = useMemo(() => (solo ? [] : heldOf(model, report)), [solo, model, report]);

  // A request waits until its event is in the model: the page may still be changing period.
  if (openEvent && openEvent !== handled) {
    const index = events.findIndex((e) => e.id === openEvent.id || e.outages.some((o) => o.id === openEvent.id));
    if (index >= 0) {
      const event = events[index];
      const lane = event.outages.length > 1 && openEvent.id !== event.id ? openEvent.id : null;
      setHandled(openEvent);
      setOpen({ eventId: event.id, outageId: lane, playKey: (open?.playKey ?? 0) + 1 });
      if (index >= limit) setLimit(FIRST + Math.ceil((index + 1 - FIRST) / MORE) * MORE);
      setFocus({ eventId: event.id, scroll: true });
    }
  }

  useEffect(() => {
    if (!focus) return;
    const row = list.current?.querySelector(`[data-event="${CSS.escape(focus.eventId)}"]`);
    if (focus.scroll) {
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      row?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: 'start' });
    }
    row?.querySelector('button')?.focus({ preventScroll: focus.scroll });
  }, [focus]);

  if (!events.length) {
    if (!held.length) return null;
    return (
      <section className="rp-card" aria-labelledby="outages-title">
        <div className="rp-card-head"><div>
          <h3 id="outages-title">Outages</h3>
          <p>{rows.every((r) => r.noOutage) ? 'We saw no outage' : 'No outage counted'} {inThese(model.period.n)}.</p>
        </div></div>
        <HeldLine held={held} days={model.period.n} onAction={onAction} />
      </section>
    );
  }

  const openId = open && (open.eventId === null || events.some((e) => e.id === open.eventId)) ? open.eventId : events[0].id;
  const shown = events.slice(0, limit);
  const left = events.length - shown.length;
  const count = events.reduce((sum, e) => sum + e.outages.length, 0);
  const behind = factsNote(model, report);
  const zone = report.timeZone === 'UTC' ? 'Times are UTC.' : `Times are in your time zone, ${report.timeZone.replace(/_/g, ' ')}.`;

  return (
    <section className="rp-card" aria-labelledby="outages-title">
      <div className="rp-card-head"><div>
        <h3 id="outages-title">Outages</h3>
        <p>
          {formatCount(count, 'outage')}
          {count !== events.length && ` in ${formatCount(events.length, 'event')}`}
          {events.length > 1 ? ', most down time first. Open one to replay it. ' : '. '}
          {zone}
          {behind && ` ${behind}`}
        </p>
      </div></div>
        <ul ref={list}>
          {shown.map((event) => (
            <EventRow
              key={event.id} event={event} checks={checks} report={report} period={model.period} solo={solo} noun={noun}
              open={event.id === openId} outageId={open?.outageId ?? null} playKey={open?.eventId === event.id ? open.playKey : 0}
              onToggle={() => setOpen({ eventId: event.id === openId ? null : event.id, outageId: null, playKey: (open?.playKey ?? 0) + 1 })}
              onSelect={(outageId) => setOpen({ eventId: event.id, outageId, playKey: (open?.playKey ?? 0) + 1 })}
              onShowAll={() => onAction({ type: 'scope', scope: { kind: 'all' } })}
            />
          ))}
        </ul>
        {left > 0 && (
          <div className="rp-more">
            <button
              type="button" className="rp-button"
              onClick={() => {
                setLimit(limit + MORE);
                setFocus({ eventId: events[limit].id, scroll: false });
              }}
            >
              Show {Math.min(left, MORE)} more
            </button>
            {left > MORE && <span>{formatCount(left, 'event')} not shown</span>}
          </div>
        )}
        <HeldLine held={held} days={model.period.n} onAction={onAction} />
    </section>
  );
}

interface EventRowProps {
  event: OutageEvent;
  checks: ReadonlyMap<string, Website>;
  report: AccountReport;
  period: Period;
  solo: boolean;
  noun: ReportModel['noun'];
  open: boolean;
  outageId: string | null;
  playKey: number;
  onToggle: () => void;
  onSelect: (outageId: string | null) => void;
  onShowAll: () => void;
}

function EventRow({ event, checks, report, period, solo, noun, open, outageId, playKey, onToggle, onSelect, onShowAll }: EventRowProps) {
  const tz = report.timeZone;
  const joint = event.outages.length > 1;
  const first = event.outages[0];
  const names = byLength(event.outages).map((o) => nameIn(checks, o));
  const ongoing = event.outages.filter((o) => o.ongoing).length;
  const until = outageUntil(first, report);
  const cause = joint ? null : outageCause(first);
  const ours = allOurs(event.outages);
  const title = joint ? `${countWord(event.outages.length)} ${ours ? 'counted as down' : 'went down'} together` : solo ? cause ?? until : names[0];
  const end = joint || title === until ? null : until;
  const still = ours ? 'Still counted as down' : 'Still down';
  const early = beganBefore(event, report, period);
  const part = partNote(event, report, period);

  return (
    <li className="ev" data-event={event.id}>
      <button type="button" className="ev-row" aria-expanded={open} onClick={onToggle}>
        <span className="ev-when">{formatDate(event.startMs, tz)}<span>, {formatTime(event.startMs, tz)}</span></span>
        <span className="ev-what">
          <span className="ev-title">{title}</span>
          {joint && <span className="ev-detail">{joinNames(names, 3)}</span>}
          {early && <span className="ev-detail">{early}</span>}
          {end && <span className="ev-detail">{cause && !solo && `${cause}. `}<span className={ongoing ? 'ev-ongoing' : undefined}>{end}</span></span>}
          {joint && ongoing > 0 && <span className="ev-detail ev-ongoing">{ongoing === event.outages.length ? still : `${ongoing} ${still.toLowerCase()}`}</span>}
        </span>
        <span className="ev-length">{eventLength(event, report, period)}</span>
        <ChevronDown className="ev-chevron size-4" aria-hidden="true" />
      </button>
      {open && (
        <div className="ev-body">
          {joint
            ? <JointOutage event={event} checks={checks} report={report} noun={noun} selectedId={outageId} onSelect={onSelect} playKey={playKey} />
            : <SingleOutage event={event} check={checks.get(first.checkId)} name={names[0]} report={report} playKey={playKey} />}
          {part && <p className="ot-note">{part}</p>}
          {event.hidden > 0 && (
            <p className="ot-hidden">
              {formatCount(event.hidden, 'more monitor')} outside this filter went down within the same 5 minutes.{' '}
              <button type="button" className="rp-link" onClick={onShowAll}>Show all</button>
            </p>
          )}
        </div>
      )}
    </li>
  );
}

function SingleOutage({ event, check, name, report, playKey }: {
  event: OutageEvent; check: Website | undefined; name: string; report: AccountReport; playKey: number;
}) {
  const outage = event.outages[0];
  const timeline = useMemo(() => withFacts(replayTimeline(outage, check, report), outage, report, check), [outage, check, report]);
  return (
    <OutageReplay
      timeline={timeline} timeZone={report.timeZone} playKey={playKey}
      label={`Replay of ${name}, ${formatDateTime(outage.startMs, report.timeZone)}`}
      note={timeline.hasGap && <GapNote />}
    />
  );
}
