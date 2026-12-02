import { useState } from 'react';
import { Check, Database, LoaderCircle, RotateCcw } from 'lucide-react';
import { moduleTitle } from '@briand/shared/module-directory';
import type { SavedReceiptSummary } from './api';
import { browserBackground } from './background-client';
import { findDirectoryBundle } from './browser-protocols';
import { withApprovalReason } from './wallet-approval';
import { errorText } from './ui';

function collectionLabel(uri: string): string {
  const bundle = findDirectoryBundle(uri);
  return (bundle ? moduleTitle(bundle) : undefined) ?? uri.split('/').slice(-2, -1)[0] ?? 'Collection';
}

/**
 * Compact post-save receipt strip rendered right under an assistant reply.
 * Shows clickable collection pills (for 1 or N collections) and an inline Undo button.
 */
export function InlineSaveReceipt({
  savedModules,
  savedReceipts,
  onOpenModule,
}: {
  savedModules?: readonly string[];
  savedReceipts?: readonly SavedReceiptSummary[];
  onOpenModule(moduleUri: string): void;
}) {
  const [undoState, setUndoState] = useState<'idle' | 'working' | 'undone'>('idle');
  const [undoError, setUndoError] = useState('');

  const receipts = (savedReceipts ?? []).filter(item => item && typeof item.module === 'string');
  const modules = [...new Set([
    ...receipts.map(item => item.module),
    ...(savedModules ?? []).filter((uri): uri is string => typeof uri === 'string'),
  ])];
  if (!modules.length) return null;

  const undoable = receipts.filter(item => item.status === 'saved' || item.status === 'deleted');
  const deletedCount = undoable.filter(item => item.status === 'deleted').length;
  const savedCount = undoable.filter(item => item.status === 'saved').length;
  const duplicateCount = receipts.filter(item => item.status === 'duplicate').length;
  const allDeleted = deletedCount > 0 && savedCount === 0;

  const summaryPrefix = (() => {
    if (undoState === 'undone') return allDeleted ? 'Restored in' : 'Undone in';
    if (allDeleted) return deletedCount === 1 ? 'Removed 1 item from' : `Removed ${deletedCount} items from`;
    if (savedCount > 0) return savedCount === 1 ? 'Saved 1 item to' : `Saved ${savedCount} items to`;
    if (duplicateCount > 0) return duplicateCount === 1 ? 'Already saved in' : `Already saved (${duplicateCount}) in`;
    return 'Saved to';
  })();

  const handleUndo = async () => {
    if (undoState !== 'idle' || !undoable.length) return;
    setUndoState('working');
    setUndoError('');
    try {
      const undoModules = [...new Set(undoable.map(item => item.module))];
      const neededAccess = allDeleted ? 'write' : 'delete';
      await withApprovalReason(
        { purpose: allDeleted ? 'Restore the removed records.' : 'Undo the records Briand just saved.' },
        () => browserBackground.authorize(undoModules, true, neededAccess),
      );
      await Promise.all(
        undoable.map(item =>
          browserBackground.submit('capture.undo', { operationId: item.operationId }, `undo:${item.operationId}`),
        ),
      );
      setUndoState('undone');
    } catch (problem) {
      setUndoError(errorText(problem));
      setUndoState('idle');
    }
  };

  return (
    <div className={`inline-save-receipt${undoState === 'undone' ? ' is-undone' : ''}`} role="status">
      <span className="inline-save-receipt-label">
        <Check size={13} aria-hidden="true" />
        <span>{summaryPrefix}</span>
      </span>
      <span className="inline-save-receipt-pills">
        {modules.map(uri => (
          <button
            key={uri}
            type="button"
            className="inline-save-pill"
            onClick={() => onOpenModule(uri)}
          >
            <Database size={12} aria-hidden="true" />
            <span>{collectionLabel(uri)}</span>
          </button>
        ))}
      </span>
      {undoable.length > 0 && undoState !== 'undone' && (
        <button
          type="button"
          className="text-button inline-save-undo"
          disabled={undoState === 'working'}
          onClick={() => void handleUndo()}
        >
          {undoState === 'working'
            ? <><LoaderCircle size={12} className="spin" /> Undoing…</>
            : <><RotateCcw size={12} /> {allDeleted ? 'Restore' : 'Undo'}</>}
        </button>
      )}
      {undoError && <span className="inline-save-error" role="alert">{undoError}</span>}
    </div>
  );
}
