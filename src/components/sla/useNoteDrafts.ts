import * as React from 'react';
import { unsavedNoteMonths } from '@/lib/sla';

export interface NoteDrafts {
  /** What is typed for a month, or null when nothing is. */
  textFor: (period: string) => string | null;
  setText: (period: string, text: string) => void;
  /** Call after a save, with the text that was saved. */
  markSaved: (period: string, text: string) => void;
  /** Months with unsaved text, oldest first. */
  unsaved: string[];
}

interface State {
  reportId: string | undefined;
  drafts: Record<string, string>;
  /** Saved, but not in the live report yet. */
  submitted: Record<string, string>;
}

const without = (o: Record<string, string>, key: string) =>
  Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

/**
 * Typed text per report, kept while the tab is open: links and Back do not ask,
 * so the text is still here on return.
 */
const kept = new Map<string, State>();

const stateFor = (reportId: string | undefined): State =>
  (reportId ? kept.get(reportId) : undefined) ?? { reportId, drafts: {}, submitted: {} };

/** Notes typed on the report page, per month, kept until saved. */
export function useNoteDrafts(reportId: string | undefined, notes: Record<string, string> | undefined): NoteDrafts {
  const [state, setState] = React.useState<State>(() => stateFor(reportId));
  // The page stays mounted when the address goes to another report.
  const current: State = state.reportId === reportId ? state : stateFor(reportId);

  const change = (fn: (s: State) => State) =>
    setState((s) => fn(s.reportId === reportId ? s : stateFor(reportId)));

  // The live report shows a saved note a moment after the save returns. Drop
  // the draft then, unless more was typed in the meantime.
  const notesRef = React.useRef(notes);
  React.useEffect(() => {
    const before = notesRef.current;
    notesRef.current = notes;
    setState((s) => {
      let next = s;
      for (const [period, text] of Object.entries(s.submitted)) {
        if ((before?.[period] ?? '') === (notes?.[period] ?? '')) continue;
        next = {
          ...next,
          drafts: next.drafts[period]?.trim() === text ? without(next.drafts, period) : next.drafts,
          submitted: without(next.submitted, period),
        };
      }
      return next;
    });
  }, [notes]);

  React.useEffect(() => {
    if (state.reportId) kept.set(state.reportId, state);
  }, [state]);

  return {
    textFor: (period) => current.drafts[period] ?? null,
    setText: (period, text) => change((s) => ({ ...s, drafts: { ...s.drafts, [period]: text } })),
    markSaved: (period, text) => change((s) => ({ ...s, submitted: { ...s.submitted, [period]: text } })),
    unsaved: unsavedNoteMonths(current.drafts, notes, current.submitted),
  };
}
