import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Play } from 'lucide-react';
import {
  axisTicks, frameAt, lastFrame, percentAt, toneAt,
  type Frame, type ReplayTimeline, type Segment, type View,
} from '@/lib/replay-timeline';
import { formatDate, formatTime, formatTimeNear } from '@/lib/reports/format';
import { usePlayOnce } from './usePlayOnce';
import './replay.css';

/** Replays that already played by themselves, or by hand, on this visit of the page. */
const played = new Set<string>();

const WIDE_TICKS = 8;
const NARROW_TICKS = 4;

/** One lane's bar: up, the gap between two checks, down. */
export const TimelineBar = memo(function TimelineBar({ segments, view }: { segments: Segment[]; view: View }) {
  return segments.map((s) => {
    const left = percentAt(view, s.fromMs);
    return <i key={`${s.kind}${s.fromMs}`} className={`ot-seg ot-${s.kind}`} style={{ left: `${left}%`, width: `${percentAt(view, s.toMs) - left}%` }} />;
  });
});

/** Both tick sets are drawn and the container's width picks one. */
export const TimelineAxis = memo(function TimelineAxis({ view, timeZone }: { view: View; timeZone: string }) {
  return ([['ot-axis-wide', WIDE_TICKS], ['ot-axis-narrow', NARROW_TICKS]] as const).map(([name, max]) => (
    <div key={name} className={`ot-axis ${name}`} aria-hidden="true">
      {axisTicks(view, timeZone, max).map((t) => <span key={t.atMs} style={{ left: `${percentAt(view, t.atMs)}%` }}>{t.label}</span>)}
    </div>
  ));
});

interface OutageReplayProps {
  timeline: ReplayTimeline;
  timeZone: string;
  /** What is replayed, for screen readers. */
  label: string;
  /** Plays when it changes. 0 leaves the replay resting at the first step. */
  playKey: number;
  note?: ReactNode;
}

/** An outage on black glass: a clock, a bar, and the steps it went through. */
export function OutageReplay({ timeline, timeZone, label, playKey, note }: OutageReplayProps) {
  const [frame, setFrame] = useState<Frame>({ atMs: timeline.steps[0].atMs, step: 0, done: true });
  const raf = useRef(0);
  const latest = useRef(timeline);
  useEffect(() => { latest.current = timeline; }, [timeline]);

  const stop = useCallback(() => cancelAnimationFrame(raf.current), []);
  const play = useCallback(() => {
    stop();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setFrame(lastFrame(latest.current));
      return;
    }
    const began = performance.now();
    const tick = (now: number) => {
      const next = frameAt(latest.current, Math.max(0, now - began));
      setFrame(next);
      if (!next.done) raf.current = requestAnimationFrame(tick);
    };
    raf.current = requestAnimationFrame(tick);
  }, [stop]);

  useEffect(() => {
    if (playKey) {
      played.add(label);
      play();
    }
    return stop;
    // The label names the outage and does not change while it is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playKey, play, stop]);

  // An open replay plays once by itself when it is scrolled into view. Never with reduced motion.
  const [screen, seen] = usePlayOnce<HTMLDivElement>();
  useEffect(() => {
    if (seen !== 'go' || played.has(label) || document.visibilityState !== 'visible') return;
    played.add(label);
    play();
  }, [seen, label, play]);
  // A hidden tab ends it where the outage ends, so nothing plays to nobody.
  useEffect(() => {
    const end = () => {
      if (document.visibilityState === 'visible') return;
      stop();
      setFrame((now) => (now.done ? now : lastFrame(latest.current)));
    };
    document.addEventListener('visibilitychange', end);
    return () => document.removeEventListener('visibilitychange', end);
  }, [stop]);

  const showStep = (step: number) => {
    stop();
    setFrame({ atMs: timeline.steps[step].atMs, step, done: true });
  };

  const now = frame.step < 0 ? timeline.before : timeline.steps[frame.step];
  const left = `${percentAt(timeline, frame.atMs)}%`;
  const [hours, minutes] = formatTime(frame.atMs, timeZone).split(':');

  return (
    <div className="ot" role="group" aria-label={label}>
      <div ref={screen} className="ot-screen">
        <div className="ot-head">
          <div className={`ot-clock ot-tone-${toneAt(timeline, frame.atMs)}`} aria-hidden="true">
            <span className="ot-digits">{hours}<i />{minutes}</span>
            {timeline.showDate && <span className="ot-date">{formatDate(frame.atMs, timeZone)}</span>}
          </div>
          <div className="ot-now" aria-live="polite">
            <b>{now?.title}</b>
            <span>{now?.text}</span>
          </div>
          <button type="button" className="ot-play" onClick={play}>
            <Play className="size-4" aria-hidden="true" />
            Replay
          </button>
        </div>
        <div className="ot-lanes" aria-hidden="true">
          {timeline.lanes.map((lane) => (
            <div key={lane.key} className="ot-lane">
              <span className="ot-name">{lane.label}{lane.detail && <small>{lane.detail}</small>}</span>
              <span className="ot-track">
                <TimelineBar segments={lane.segments} view={timeline} />
                {lane.mark && (
                  <>
                    <i className={`ot-mark ot-mark-${lane.mark.tone}`} style={{ left: `${percentAt(timeline, lane.mark.atMs)}%` }} />
                    <span className="ot-mark-label" style={{ left: `${percentAt(timeline, lane.mark.atMs)}%` }}>{lane.mark.label}</span>
                  </>
                )}
              </span>
            </div>
          ))}
          <div className="ot-over">
            {!frame.done && <div className="ot-veil" style={{ left }} />}
            <div className="ot-hand" style={{ left }} />
          </div>
        </div>
        <TimelineAxis view={timeline} timeZone={timeZone} />
      </div>
      <ol className="ot-steps">
        {timeline.steps.map((step, i) => (
          <li key={step.key}>
            <button type="button" aria-current={frame.step === i ? 'step' : undefined} onClick={() => showStep(i)}>
              <span className="ot-time">
                {!timeline.showSeconds && 'about '}{timeline.showDate && `${formatDate(step.atMs, timeZone)}, `}{formatTimeNear(step.atMs, timeZone, timeline.showSeconds ? 0 : Infinity)}
              </span>
              <b>{step.title}</b>
              <span className="ot-text">{step.text}</span>
            </button>
          </li>
        ))}
      </ol>
      {note}
    </div>
  );
}
