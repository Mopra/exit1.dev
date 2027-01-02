import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronDown, Folder, FolderSymlink, Loader2, LogOut, RefreshCw } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { toast } from 'sonner';

import { teamAccountLabel, useAccount, type FolderInvitation } from '@/AccountProvider';
import SharedCheckHistory from '@/components/shared/SharedCheckHistory';
import { PageContainer, PageHeader } from '@/components/layout';
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
  StatusBadge,
} from '@/components/ui';
import ConfirmationModal from '@/components/ui/ConfirmationModal';
import EmptyState from '@/components/ui/EmptyState';
import { functions } from '@/firebase';
import { useSharedChecks, type SharedAccount, type SharedCheck } from '@/hooks/useSharedChecks';
import { httpsCallable } from '@/lib/callable';
import { cn } from '@/lib/utils';

const CARD = 'bg-card border-0 shadow-lg';
const CARD_HEADER = 'p-4 sm:p-6 lg:p-8';
const CARD_CONTENT = 'pt-0 pb-4 sm:pb-6 lg:pb-8 px-4 sm:px-6 lg:px-8';
// As many columns as fit: one on a phone, three or four on a wide screen.
const GRID = 'grid gap-2 grid-cols-[repeat(auto-fill,minmax(min(100%,24rem),1fr))]';

const ownerLabel = (account: SharedAccount) => account.ownerName || 'Someone';

function messageOf(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : '';
  return message && message.toLowerCase() !== 'internal' ? message : fallback;
}

function byFolder(checks: SharedCheck[]): Array<[string, SharedCheck[]]> {
  const groups = new Map<string, SharedCheck[]>();
  for (const check of checks) groups.set(check.folder, [...(groups.get(check.folder) ?? []), check]);
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

function CheckRow({ check }: { check: SharedCheck }) {
  const [open, setOpen] = React.useState(false);
  const panelId = `shared-history-${check.id}`;
  const details = [
    check.responseTime !== null && check.status !== 'offline' ? `${Math.round(check.responseTime)} ms` : null,
    check.lastChecked !== null ? `checked ${formatDistanceToNow(check.lastChecked, { addSuffix: true })}` : 'not checked yet',
  ].filter(Boolean).join(' · ');

  return (
    <li className={cn('rounded-lg border', open && 'col-span-full')}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full cursor-pointer items-center gap-3 rounded-lg p-4 text-left hover:bg-muted/40"
      >
        <span className="min-w-0 flex-1">
          <span className="block break-words font-medium">{check.name}</span>
          {check.url && check.url !== check.name && (
            <span className="block truncate text-sm text-muted-foreground">{check.url}</span>
          )}
          {check.lastError && <span className="block text-sm text-destructive">{check.lastError}</span>}
          <span className="block text-xs text-muted-foreground">{details}</span>
        </span>
        <span className="shrink-0"><StatusBadge status={check.status} /></span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div id={panelId} className="border-t p-4">
          {/* An open check takes the whole row. The hour boxes stay near square. */}
          <div className="max-w-3xl">
            <SharedCheckHistory checkId={check.id} />
          </div>
        </div>
      )}
    </li>
  );
}

function AccountCard({ account, busy, onLeave }: { account: SharedAccount; busy: boolean; onLeave: () => void }) {
  const groups = React.useMemo(() => byFolder(account.checks), [account.checks]);
  return (
    <Card className={CARD}>
      <CardHeader className={CARD_HEADER}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle className="text-xl">Shared by {ownerLabel(account)}</CardTitle>
            <CardDescription>View only. Open a check to see its last 7 days.</CardDescription>
          </div>
          <Button variant="outline" size="sm" className="cursor-pointer" disabled={busy} onClick={onLeave}>
            <LogOut className="mr-2 h-4 w-4" />
            Leave
          </Button>
        </div>
      </CardHeader>
      <CardContent className={cn(CARD_CONTENT, 'space-y-6')}>
        {account.state === 'paused' && (
          <p className="text-sm text-muted-foreground">Paused: the owner's plan no longer includes sharing.</p>
        )}
        {account.state === 'unavailable' && (
          <p className="text-sm text-muted-foreground">These checks can't be loaded right now. We'll try again in a few minutes.</p>
        )}
        {account.state === 'active' && groups.length === 0 && (
          <p className="text-sm text-muted-foreground">There are no checks in the shared folders right now.</p>
        )}
        {groups.map(([folder, checks]) => (
          <section key={folder} className="space-y-2">
            <h3 className="flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <Folder className="h-4 w-4 shrink-0" />
              <span className="truncate">{folder}</span>
            </h3>
            <ul className={GRID}>
              {checks.map((check) => <CheckRow key={check.id} check={check} />)}
            </ul>
          </section>
        ))}
      </CardContent>
    </Card>
  );
}

export default function SharedWithMe() {
  const account = useAccount();
  const { accounts, error, refresh, refreshing, updatedAt } = useSharedChecks();
  const [searchParams, setSearchParams] = useSearchParams();
  const linkInviteId = searchParams.get('invite');
  const [busy, setBusy] = React.useState<string | null>(null);
  const [leaving, setLeaving] = React.useState<SharedAccount | null>(null);

  // An invite link opened with a login that hasn't verified the invited
  // address still gets a card, so accepting can say what is wrong.
  const invites = React.useMemo<Array<Partial<FolderInvitation> & { id: string }>>(() => {
    const known = account.folderInvites;
    if (!linkInviteId || account.loading || known.some((i) => i.id === linkInviteId)) return known;
    return [{ id: linkInviteId }, ...known];
  }, [account.folderInvites, account.loading, linkInviteId]);

  const answer = async (inviteId: string, accept: boolean) => {
    setBusy(inviteId);
    try {
      await httpsCallable(functions, accept ? 'acceptFolderInvite' : 'declineFolderInvite')({ inviteId });
      toast.success(accept ? 'Done. The checks are listed below.' : 'Invite declined');
      if (linkInviteId === inviteId) setSearchParams({}, { replace: true });
      await Promise.all([account.refresh(), refresh()]);
    } catch (e) {
      toast.error(messageOf(e, accept ? 'Could not accept the invite.' : 'Could not decline the invite.'));
    } finally {
      setBusy(null);
    }
  };

  const leave = async (shared: SharedAccount) => {
    setBusy(shared.accountId);
    try {
      await httpsCallable(functions, 'leaveFolderShare')({ ownerUid: shared.accountId });
      toast.success(`You no longer see checks from ${ownerLabel(shared)}`);
      await Promise.all([account.refresh(), refresh()]);
    } catch (e) {
      toast.error(messageOf(e, 'Could not leave. Please try again.'));
    } finally {
      setBusy(null);
      setLeaving(null);
    }
  };

  return (
    <>
      <PageContainer>
        <PageHeader
          title="Shared with me"
          description="Checks other people let you look at"
          icon={FolderSymlink}
          actions={(error || (accounts && accounts.length > 0)) && (
            <>
              {updatedAt && (
                <span className="text-sm text-muted-foreground">
                  Updated at {new Date(updatedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
                </span>
              )}
              <Button variant="outline" size="sm" className="cursor-pointer" disabled={refreshing} onClick={() => void refresh()}>
                <RefreshCw className={cn('mr-2 h-4 w-4', refreshing && 'animate-spin')} />
                Refresh
              </Button>
            </>
          )}
        />
        <div className="w-full space-y-6 px-4 pb-10 sm:px-6 lg:px-8">
          {invites.length > 0 && (
            <Card className={CARD}>
              <CardHeader className={CARD_HEADER}>
                <CardTitle className="text-xl">Invitations</CardTitle>
                <CardDescription>Accept to see these checks here. Your own account stays as it is.</CardDescription>
              </CardHeader>
              <CardContent className={cn(CARD_CONTENT, GRID, 'gap-3')}>
                {invites.map((invite) => (
                  <div key={invite.id} className="flex flex-col gap-3 rounded-lg border p-4">
                    <div className="min-w-0">
                      <div className="truncate font-medium">
                        {invite.folders ? teamAccountLabel({ ownerName: invite.ownerName ?? null, ownerEmail: invite.ownerEmail ?? null }) : 'Invite'}
                      </div>
                      <div className="text-sm text-muted-foreground">
                        {invite.folders ? `Wants to share ${invite.folders.join(', ')} with you, view only.` : 'Opened from an invite link.'}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-2">
                      <Button size="sm" className="cursor-pointer" disabled={!!busy} onClick={() => answer(invite.id, true)}>
                        {busy === invite.id && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Accept
                      </Button>
                      {invite.folders && (
                        <Button size="sm" variant="outline" className="cursor-pointer" disabled={!!busy} onClick={() => answer(invite.id, false)}>
                          Decline
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          )}

          {error && (
            <Alert variant="destructive">
              <AlertDescription>
                {accounts ? 'Could not refresh. You are looking at the last answer we got.' : 'Could not load the shared checks. We\'ll try again in a few minutes.'}
              </AlertDescription>
            </Alert>
          )}

          {!accounts && !error && (
            <Card className={CARD}>
              <CardContent className={cn(GRID, 'p-4 sm:p-6 lg:p-8')}>
                {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
              </CardContent>
            </Card>
          )}

          {accounts?.length === 0 && invites.length === 0 && (
            <EmptyState
              icon={FolderSymlink}
              title="Nothing is shared with you"
              description="When someone shares a folder of checks with you, it shows up here."
            />
          )}

          {accounts?.map((shared) => (
            <AccountCard key={shared.accountId} account={shared} busy={!!busy} onLeave={() => setLeaving(shared)} />
          ))}
        </div>
      </PageContainer>

      <ConfirmationModal
        isOpen={!!leaving}
        onClose={() => setLeaving(null)}
        onConfirm={() => leaving && leave(leaving)}
        title="Stop seeing these checks?"
        message={leaving ? `The checks from ${ownerLabel(leaving)} disappear from your account. They can invite you again.` : ''}
        confirmText="Leave"
        variant="destructive"
      />
    </>
  );
}
