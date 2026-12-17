import { createYjs1Doc } from '@enbox/crdt/yjs1';
import { classifyWriteResult, squashFloorTimestamp, type DeltaWriteStatusInput } from '@enbox/crdt/enbox';

/** Canonical Enbox Notebook module URI (interoperable with `notesd`). */
export const NOTEBOOK_PROTOCOL_URI = 'https://enbox.id/modules/notebook/v1';

export interface NotebookDeltaRecord {
  recordId: string;
  bytes: Uint8Array;
  snapshot?: boolean;
  messageTimestamp?: string;
}

/**
 * Hydrate the Markdown text body of a `notebook/page` from its durable
 * `@enbox/crdt/yjs1` delta records using the exact same `CollabDoc` / `DEFAULT_TEXT_KEY`
 * structure that `notesd` reads and writes.
 */
export function hydrateNotebookText(deltas: readonly NotebookDeltaRecord[]): string {
  const doc = createYjs1Doc();
  try {
    for (const delta of deltas) {
      if (!delta.bytes.byteLength) continue;
      doc.applyDurable(delta.bytes, {
        recordId: delta.recordId,
        snapshot: delta.snapshot === true,
        ...(delta.messageTimestamp ? { messageTimestamp: delta.messageTimestamp } : {}),
      });
    }
    return doc.getText();
  } finally {
    doc.destroy();
  }
}

export interface PlannedNotebookEdit {
  delta: Uint8Array | null;
  text: string;
  republish(afterSquashTs?: string): { delta: Uint8Array; messageTimestamp?: string } | null;
  destroy(): void;
}

/**
 * Hydrate an existing (or empty) `notebook/page` into an `@enbox/crdt/yjs1` `CollabDoc`,
 * apply a `create`, `append`, or `replace` text edit, and emit a non-squashing incremental
 * residual delta ready for encrypted write at `notebook/page/delta`.
 */
export function planNotebookEdit(
  existingDeltas: readonly NotebookDeltaRecord[],
  edit: { mode: 'create' | 'append' | 'replace'; text: string },
): PlannedNotebookEdit {
  const doc = createYjs1Doc();
  for (const delta of existingDeltas) {
    if (!delta.bytes.byteLength) continue;
    doc.applyDurable(delta.bytes, {
      recordId: delta.recordId,
      snapshot: delta.snapshot === true,
      ...(delta.messageTimestamp ? { messageTimestamp: delta.messageTimestamp } : {}),
    });
  }
  const current = doc.getText();
  if (edit.mode === 'append') {
    const prefix = current.length > 0 && !current.endsWith('\n') ? '\n\n' : '';
    if (edit.text.length > 0) {
      doc.insertText(current.length, prefix + edit.text);
    }
  } else {
    if (current !== edit.text) {
      doc.replaceText(0, current.length, edit.text);
    }
  }
  const plan = doc.planFlush({ canSnapshot: false });
  return {
    delta: plan.kind === 'noop' ? null : plan.delta,
    text: doc.getText(),
    republish(afterSquashTs?: string) {
      return doc.planRepublish(afterSquashTs ? { afterSquashTs } : undefined);
    },
    destroy() {
      doc.destroy();
    },
  };
}

export { classifyWriteResult as classifyNotebookWriteResult, squashFloorTimestamp as notebookSquashFloorTimestamp };
export type { DeltaWriteStatusInput };
