import * as React from 'react';
import { toast } from 'sonner';
import { Eye, Loader2 } from 'lucide-react';
import { Button, Card, CardContent, Textarea } from '@/components/ui';
import { EmailPreviewDialog, type EmailPreview } from '@/components/sla/EmailPreviewDialog';
import type { NoteDrafts } from '@/components/sla/useNoteDrafts';
import { apiClient } from '@/api/client';
import { SLA_NOTE_MAX_LENGTH, noteDelivery, noteDeliveryText, periodLabel } from '@/lib/sla';
import type { SlaReport } from '@/types';

/**
 * The note for the client in one month's email. The page holds what is typed
 * (useNoteDrafts), so it survives a look at another month. Mount with a key per
 * report and month.
 */
export function ClientNoteCard({
  report,
  period,
  sentAt,
  canEdit,
  sends,
  ready,
  drafts,
}: {
  report: SlaReport;
  period: string;
  /** When this month's email went out, null when it did not, undefined while that loads. */
  sentAt: number | null | undefined;
  canEdit: boolean;
  /** False off Pro: no emails go out, so nothing is said about when. */
  sends: boolean;
  /** True once the month has numbers. The preview waits for that, or it would show another month. */
  ready: boolean;
  drafts: NoteDrafts;
}) {
  const saved = report.notes?.[period] ?? '';
  const [saving, setSaving] = React.useState(false);
  const [previewing, setPreviewing] = React.useState(false);
  const [preview, setPreview] = React.useState<EmailPreview | null>(null);

  // Nothing typed: the saved note shows, also when a teammate changes it.
  const value = drafts.textFor(period) ?? saved;
  const text = value.trim();
  const dirty = drafts.unsaved.includes(period);
  // While it loads the line stays blank but keeps its place, so nothing jumps.
  const delivery = !sends ? null : sentAt === undefined
    ? '\u00a0'
    : noteDeliveryText(noteDelivery(report, period, sentAt, Date.now()), period, report.timezone, canEdit);

  const save = async () => {
    setSaving(true);
    const res = await apiClient.setSlaReportNote(report.id, period, text);
    setSaving(false);
    if (!res.success) {
      toast.error(res.error ?? 'Could not save the note');
      return;
    }
    drafts.markSaved(period, text);
    toast.success(text ? 'Note saved' : 'Note removed');
  };

  const openPreview = async () => {
    setPreviewing(true);
    const res = await apiClient.previewSlaReportEmail(report.id, { kind: 'client', note: text }, period);
    setPreviewing(false);
    if (!res.success || !res.data?.html) {
      toast.error(res.error ?? 'Could not build the preview');
      return;
    }
    setPreview(res.data);
  };

  return (
    <Card className="flex h-full flex-col rounded-xl bg-card border-0 shadow-lg">
      <CardContent className="flex flex-1 flex-col gap-4 px-4 pt-5 pb-6 sm:px-8 sm:pt-7 sm:pb-8">
        <div>
          <h3 id="client-note-title" className="text-xl leading-tight font-semibold tracking-tight">Note for the client, {periodLabel(period)}</h3>
          {delivery && <p id="client-note-delivery" className="mt-1 text-sm text-pretty text-muted-foreground">{delivery}</p>}
        </div>

        {canEdit ? (
          <>
            <Textarea
              value={value}
              onChange={(e) => drafts.setText(period, e.target.value)}
              maxLength={SLA_NOTE_MAX_LENGTH}
              rows={4}
              className="min-h-28 flex-1"
              placeholder="What you did for them this month, in your own words."
              aria-labelledby="client-note-title"
              aria-describedby={delivery ? 'client-note-delivery' : undefined}
              disabled={saving}
            />
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="font-mono text-xs tabular-nums text-muted-foreground">
                {value.length} / {SLA_NOTE_MAX_LENGTH}
              </span>
              <div className="flex items-center gap-2">
                <Button type="button" size="sm" variant="outline" className="gap-2 cursor-pointer" onClick={openPreview} disabled={previewing || !ready}>
                  {previewing ? <Loader2 className="size-4 animate-spin" /> : <Eye className="size-4" />}
                  Preview email
                </Button>
                <Button type="button" size="sm" className="gap-2 cursor-pointer" onClick={save} disabled={!dirty || saving}>
                  {saving && <Loader2 className="size-4 animate-spin" />}
                  Save note
                </Button>
              </div>
            </div>
          </>
        ) : saved ? (
          <p className="text-sm whitespace-pre-wrap break-words max-w-3xl">{saved}</p>
        ) : (
          <p className="text-sm text-muted-foreground">No note for this month.</p>
        )}
      </CardContent>

      <EmailPreviewDialog preview={preview} onClose={() => setPreview(null)} />
    </Card>
  );
}
