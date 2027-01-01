import * as React from 'react';
import { Mail } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui';

export interface EmailPreview {
  html: string;
  subject?: string;
}

/** The monthly email in a dialog. The frame is fully sandboxed: no scripts, no links out. */
export function EmailPreviewDialog({
  preview,
  onClose,
  title = 'Email preview',
}: {
  preview: EmailPreview | null;
  onClose: () => void;
  title?: string;
}) {
  const open = !!preview;
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const frameRef = React.useRef<HTMLIFrameElement>(null);

  // Keys pressed inside the sandboxed frame never reach this page, so Escape
  // only works while the focus is out here. A click in the mail gives the focus
  // straight back. Tab may still go in: that is how a keyboard user scrolls it.
  React.useEffect(() => {
    if (!open) return;
    let tabbing = false;
    const onKeyDown = (e: KeyboardEvent) => { tabbing = e.key === 'Tab'; };
    const onKeyUp = () => { tabbing = false; };
    const onBlur = () => {
      const byTab = tabbing;
      tabbing = false;
      setTimeout(() => {
        if (!byTab && frameRef.current && document.activeElement === frameRef.current) dialogRef.current?.focus();
      });
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        ref={dialogRef}
        className="sm:max-w-3xl p-0 overflow-hidden gap-0 outline-none"
        // The first thing that can take the focus is the frame, so take it here instead.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          dialogRef.current?.focus();
        }}
      >
        <DialogHeader className="p-5 border-b border-border text-left">
          <DialogTitle className="flex items-center gap-2 pr-6 text-base">
            <Mail className="size-4 shrink-0" />
            {title}
          </DialogTitle>
          <DialogDescription className="truncate">{preview?.subject ?? 'How the monthly email will look'}</DialogDescription>
        </DialogHeader>
        {preview && (
          // Important: style.css sets height auto on every iframe below 768px.
          <iframe ref={frameRef} title={title} srcDoc={preview.html} sandbox="" className="block h-[70vh]! w-full bg-white" />
        )}
      </DialogContent>
    </Dialog>
  );
}
