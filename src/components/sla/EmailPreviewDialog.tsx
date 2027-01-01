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
  return (
    <Dialog open={!!preview} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-3xl p-0 overflow-hidden gap-0">
        <DialogHeader className="p-5 border-b border-border text-left">
          <DialogTitle className="flex items-center gap-2 pr-6 text-base">
            <Mail className="size-4 shrink-0" />
            {title}
          </DialogTitle>
          <DialogDescription className="truncate">{preview?.subject ?? 'How the monthly email will look'}</DialogDescription>
        </DialogHeader>
        {preview && (
          // Important: style.css sets height auto on every iframe below 768px.
          <iframe title={title} srcDoc={preview.html} sandbox="" className="block h-[70vh]! w-full bg-white" />
        )}
      </DialogContent>
    </Dialog>
  );
}
