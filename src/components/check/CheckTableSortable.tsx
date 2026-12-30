import React, { useCallback, createContext, useContext } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical } from 'lucide-react';
import { TableRow, TableCell } from '../ui';
import { FolderGroupHeaderRow } from './FolderGroupHeaderRow';
import { FOLDER_SORT_ID_PREFIX } from './check-table-types';
import type { SyntheticListenerMap } from '@dnd-kit/core/dist/hooks/utilities';
import type { DraggableAttributes } from '@dnd-kit/core';

// Context to thread sortable drag listeners from the row wrapper to the grip handle
const DragHandleContext = createContext<{ listeners?: SyntheticListenerMap; attributes?: DraggableAttributes }>({});

// Wraps a table row to make it sortable via @dnd-kit
export function SortableCheckRow({ id, disabled, children, className, rowRef, style, ...rest }: {
  id: string;
  disabled?: boolean;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onClick?: () => void;
  /** Extra ref for the <tr> (lazy-render viewport tracking), composed with dnd-kit's node ref. */
  rowRef?: (el: Element | null) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled });
  const setRefs = useCallback((el: HTMLTableRowElement | null) => {
    setNodeRef(el);
    rowRef?.(el);
  }, [setNodeRef, rowRef]);
  return (
    <DragHandleContext.Provider value={{ listeners, attributes }}>
      <TableRow
        ref={setRefs}
        className={`${className ?? ''} ${isDragging ? 'opacity-30 shadow-lg relative z-10' : ''}`}
        style={{
          ...style,
          transform: CSS.Translate.toString(transform),
          transition,
        }}
        {...rest}
      >
        {children}
      </TableRow>
    </DragHandleContext.Provider>
  );
}

// Drag handle that receives sortable listeners from the row wrapper's context
export function CheckRowDragHandle({ canDrag, disabled }: { checkId?: string; canDrag: boolean; disabled?: boolean }) {
  const { listeners, attributes } = useContext(DragHandleContext);
  return (
    <TableCell className={`px-4 py-4 ${disabled ? 'opacity-50' : ''}`}>
      <div className="flex items-center justify-center">
        <div
          className={`p-2 rounded-lg transition-all duration-200 ease-out ${canDrag ? 'text-muted-foreground hover:text-foreground hover:bg-primary/10 cursor-grab active:cursor-grabbing' : 'text-muted-foreground cursor-not-allowed'}`}
          {...(canDrag ? listeners : {})}
          {...(canDrag ? attributes : {})}
          aria-label={canDrag ? `Drag to reorder` : 'Custom ordering disabled'}
          title={canDrag ? 'Drag to reorder' : 'Custom ordering disabled when sorting by other columns'}
        >
          <GripVertical className={`w-4 h-4 ${canDrag ? 'hover:scale-110' : 'opacity-50'}`} />
        </div>
      </div>
    </TableCell>
  );
}

type FolderHeaderRowBaseProps = React.ComponentProps<typeof FolderGroupHeaderRow>;

export function SortableFolderHeaderRow({ folderKey, ...rest }: FolderHeaderRowBaseProps & { folderKey: string }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver } = useSortable({
    id: `${FOLDER_SORT_ID_PREFIX}${folderKey}`,
    data: { type: 'folder', folderKey, isFolderSource: true },
  });
  return (
    <FolderGroupHeaderRow
      {...rest}
      rowRef={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      isOver={isOver}
      isDragging={isDragging}
      dragListeners={listeners}
      dragAttributes={attributes}
    />
  );
}
