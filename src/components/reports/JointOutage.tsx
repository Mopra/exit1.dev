import { useMemo, useState } from 'react';
import type { AccountReport } from '@/api/account-report';
import { jointTimeline, outageLength, percentAt, replayTimeline } from '@/lib/replay-timeline';
import { withFacts } from '@/lib/replay-facts';
import { formatCount, formatDateTime } from '@/lib/reports/format';
import type { OutageEvent, ReportModel } from '@/lib/reports/model-types';
import type { Website } from '@/types';
import { OutageReplay, TimelineAxis, TimelineBar } from './OutageReplay';
import { SharedCause } from './SharedCause';
import './replay.css';

const FIRST_LANES = 10;
const MORE_LANES = 20;
/** A bar this small has no room for its length: nowhere, and in a narrow card. */
const ROOM_FOR_LENGTH = 16;
const ROOM_WHEN_NARROW = 36;

interface JointOutageProps {
  event: OutageEvent;
  checks: ReadonlyMap<string, Website>;
  report: AccountReport;
  noun: ReportModel['noun'];
  /** The outage whose own replay is open. */
  selectedId: string | null;
  onSelect: (outageId: string | null) => void;
  playKey: number;
}

/** Outages that began within 5 minutes of each other, one lane each on the same axis. */
export function JointOutage({ event, checks, report, noun, selectedId, onSelect, playKey }: JointOutageProps) {
  const joint = useMemo(() => jointTimeline(event, checks, report), [event, checks, report]);
  const [limit, setLimit] = useState(FIRST_LANES);
  // The chosen lane is always among the shown ones, also when it was chosen from elsewhere.
  const shown = joint.lanes.slice(0, Math.max(limit, joint.lanes.findIndex((l) => l.outage.id === selectedId) + 1));
  const left = joint.lanes.length - shown.length;
  const selected = joint.lanes.find((l) => l.outage.id === selectedId);
  const timeline = useMemo(
    () => {
      if (!selected) return undefined;
      const check = checks.get(selected.outage.checkId);
      return withFacts(replayTimeline(selected.outage, check, report), selected.outage, report, check);
    },
    [selected, checks, report],
  );

  return (
    <div className="ot">
      <div className="ot-screen">
        <div className="ot-lanes ot-joint">
          {joint.band && (
            <div className="ot-over" aria-hidden="true">
              <div className="ot-band" style={{ left: `${percentAt(joint, joint.band.fromMs)}%`, width: `${percentAt(joint, joint.band.toMs) - percentAt(joint, joint.band.fromMs)}%` }}>
                <span>{joint.band.label}</span>
              </div>
            </div>
          )}
          {shown.map((lane) => {
            const from = percentAt(joint, lane.solid.fromMs);
            const width = percentAt(joint, lane.solid.toMs) - from;
            return (
              <button
                key={lane.outage.id} type="button" className="ot-lane" aria-pressed={lane.outage.id === selectedId}
                aria-label={`${lane.name}, ${lane.when}, ${outageLength(lane.outage, report)}. Replay it`}
                onClick={() => onSelect(lane.outage.id === selectedId ? null : lane.outage.id)}
              >
                <span className="ot-name" title={lane.name}><span>{lane.name}</span><small>{lane.when}</small></span>
                <span className="ot-track">
                  <TimelineBar segments={lane.segments} view={joint} />
                  {width > ROOM_FOR_LENGTH && (
                    <span className={`ot-length${width < ROOM_WHEN_NARROW ? ' ot-wide-only' : ''}`} style={{ left: `${from}%`, width: `${width}%` }}>{lane.length}</span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
        <TimelineAxis view={joint} timeZone={report.timeZone} />
      </div>
      {left > 0 && (
        <button type="button" className="rp-button mt-4" onClick={() => setLimit(shown.length + MORE_LANES)}>
          Show {Math.min(left, MORE_LANES)} more of {formatCount(joint.lanes.length, noun)}
        </button>
      )}
      <SharedCause event={event} checks={checks} />
      {!selected && <p className="ot-note ot-note-close">Pick a {noun} above to replay its own outage.</p>}
      {selected && timeline && (
        <>
          <h4 className="ot-title">{selected.name}</h4>
          <OutageReplay
            key={selected.outage.id} timeline={timeline} timeZone={report.timeZone} playKey={playKey}
            label={`Replay of ${selected.name}, ${formatDateTime(selected.outage.startMs, report.timeZone)}`}
          />
        </>
      )}
      {joint.hasGap && <GapNote />}
    </div>
  );
}

export function GapNote() {
  return (
    <p className="ot-note">
      The striped parts are the gap between two checks. The real end lies inside one, and the real start inside one or a little earlier, which is why we say about.
    </p>
  );
}
