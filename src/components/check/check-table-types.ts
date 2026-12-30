// Types and plain constants of the checks table, shared by CheckTable and its row.
import type React from 'react';
import type { Website } from '../../types';
import type { SilentState } from './SilentCheckLabel';

export type CheckTableColumnKey =
  | 'order'
  | 'status'
  | 'nameUrl'
  | 'type'
  | 'responseTime'
  | 'lastChecked'
  | 'checkInterval'
  | 'quickActions';

export type CheckTableColumnVisibility = Record<CheckTableColumnKey, boolean>;

export const DEFAULT_CHECKS_TABLE_COLUMN_VISIBILITY: CheckTableColumnVisibility = {
  order: true,
  status: true,
  nameUrl: true,
  type: true,
  responseTime: true,
  lastChecked: true,
  checkInterval: true,
  quickActions: true,
};

export const FOLDER_SORT_ID_PREFIX = 'folder:';

export interface CheckTableRowProps {
  check: Website;
  /** True only in `custom` sort mode — gates the @dnd-kit useSortable hook. */
  draggable: boolean;
  /** Current visible column count — the lazy placeholder cell spans all of them. */
  colCount: number;
  /** Rows above the fold render content immediately instead of waiting for the observer. */
  initiallyVisible: boolean;
  isMobile: boolean;
  columnVisibility: CheckTableColumnVisibility;
  isSelected: boolean;
  isOptimistic: boolean;
  isFolderUpdating: boolean;
  isManuallyChecking: boolean;
  isNano: boolean;
  /**
   * Tier 2b: live fields render from Firestore (WS fallback), where timing
   * data can be up to an hour stale. Boolean (not the Set) so row memo
   * only busts for rows whose staleness actually flipped.
   */
  isStale: boolean;
  silent?: SilentState;
  onTurnOnEmail?: (id: string) => void;
  onUseGet?: (id: string) => void;
  searchQuery: string;
  folderColor?: string;
  folderOptions: string[];
  onSelect: (id: string, event?: React.MouseEvent) => void;
  onCheckNow: (id: string) => void;
  onToggleStatus: (id: string, disabled: boolean) => void;
  onToggleMaintenance?: (check: Website) => void;
  onCancelScheduledMaintenance?: (check: Website) => void;
  onEditRecurringMaintenance?: (check: Website) => void;
  onDeleteRecurringMaintenance?: (check: Website) => void;
  onRefreshMetadata?: (check: Website) => void | Promise<void>;
  onEdit: (check: Website) => void;
  onDuplicate?: (check: Website) => void;
  onDeleteClick: (check: Website) => void;
  onSetFolder?: (id: string, folder: string | null) => void | Promise<void>;
  onViewDetails: (id: string) => void;
  onOpenNewFolder: (check: Website) => void;
  /**
   * One-off row motion: `enter` for a check that was just added, `land` for
   * one that was just dropped after a drag, `reveal` for rows of a folder
   * that was just expanded (staggered by `revealIndex`), `leave` while a
   * deleted row fades out before it is removed.
   */
  motion?: RowMotion;
  revealIndex?: number;
}

export type RowMotion = 'enter' | 'land' | 'reveal' | 'leave';

export function getDisplayUrl(check: Website): string {
  if (check.type === 'heartbeat' && check.heartbeatToken) {
    return `https://vps.exit1.dev/heartbeat/${check.heartbeatToken}`;
  }
  // Domain-only checks store a synthetic `domain://example.com` URL —
  // show the bare domain to the user.
  if (check.type === 'domain') {
    return check.domainExpiry?.domain ?? check.url.replace(/^domain:\/\//, '');
  }

  return check.url;
}
