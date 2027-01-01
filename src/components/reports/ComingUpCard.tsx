import { useEffect, useRef, useState } from 'react';
import { Check, ShieldAlert } from 'lucide-react';
import type { AccountReport } from '@/api/account-report';
import { noneComingUpText, unknownExpiryText } from '@/lib/reports/coming-up';
import { formatCount, formatDate } from '@/lib/reports/format';
import type { ComingUpItem, ReportAction, ReportModel } from '@/lib/reports/model-types';
import './reports.css';
import './replay.css';

const FIRST = 5;
const MORE = 20;
/** The right end of the line. Nothing is listed earlier than this. */
const LINE_DAYS = 60;

interface ComingUpCardProps {
  model: ReportModel;
  report: AccountReport;
  onAction: (action: ReportAction) => void;
}

/** Certificates and domains that run out soon, the first one on top. */
export function ComingUpCard({ model, report }: ComingUpCardProps) {
  const { comingUp, solo, expiryUnknown } = model;
  const unknown = unknownExpiryText(expiryUnknown);
  const [limit, setLimit] = useState(FIRST);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (focusIndex !== null) (list.current?.children[focusIndex] as HTMLElement | undefined)?.focus();
  }, [focusIndex]);

  const shown = comingUp.slice(0, limit);
  const left = comingUp.length - shown.length;
  return (
    <section className="rp-card" aria-labelledby="soon-title">
      <div className="rp-card-head"><div>
        <h3 id="soon-title">Coming up</h3>
        {comingUp.length > 0 && <p>Certificates and domains that expire soon.</p>}
      </div></div>
        {comingUp.length ? (
          <>
            <ul ref={list}>
              {shown.map((item) => <ExpiryRow key={`${item.checkId}:${item.kind}`} item={item} solo={solo} timeZone={report.timeZone} />)}
            </ul>
            <div className="up-scale" aria-hidden="true"><div><span>Today</span><span>{LINE_DAYS} days</span></div></div>
            {left > 0 && (
              <button type="button" className="rp-button mt-4" onClick={() => { setFocusIndex(limit); setLimit(limit + MORE); }}>
                Show {Math.min(left, MORE)} more
              </button>
            )}
            {unknown && <p className="mt-4 text-sm text-muted-foreground">{unknown}</p>}
          </>
        ) : (
          <p className="up-none">{expiryUnknown === 0 && <Check className="size-4 text-success" aria-hidden="true" />}{noneComingUpText(expiryUnknown)}</p>
        )}
    </section>
  );
}

function ExpiryRow({ item, solo, timeZone }: { item: ComingUpItem; solo: boolean; timeZone: string }) {
  const kind = item.kind === 'certificate' ? 'Certificate' : 'Domain';
  const expired = item.days < 0;
  const verb = expired ? 'expired' : 'expires';
  const tone = expired ? 'up-expired' : item.urgent ? 'up-urgent' : '';
  const left = expired ? 'Expired' : item.days <= 0 ? 'today' : item.days === 1 ? 'tomorrow' : `in ${formatCount(item.days, 'day')}`;
  const date = formatDate(item.expiresMs, timeZone);
  return (
    <li className={`up ${tone}`} tabIndex={-1}>
      <b className="up-name">{solo ? kind : item.name}</b>
      <span className="up-date">{solo ? `${expired ? 'Expired' : 'Expires'} on ${date}` : `${kind} ${verb} on ${date}`}</span>
      <span className="up-left">
        {(expired || item.urgent) && <ShieldAlert className="size-4" aria-hidden="true" />}
        {left}
      </span>
      <span className="up-line" aria-hidden="true"><i style={{ left: `${Math.min(100, Math.max(0, (item.days / LINE_DAYS) * 100))}%` }} /></span>
    </li>
  );
}
