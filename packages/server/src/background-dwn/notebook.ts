import { DwnInterface } from '@enbox/agent';
import type { Enbox } from '@enbox/api';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { findModule } from '@briand/shared/module-directory';
import {
  classifyNotebookWriteResult,
  hydrateNotebookText,
  NOTEBOOK_PROTOCOL_URI,
  notebookSquashFloorTimestamp,
  planNotebookEdit,
  type NotebookDeltaRecord,
} from '@briand/shared/notebook-crdt';
import { canonicalJson, type ProtocolBundle } from '@briand/shared/record-schema';
import { executeOutboxWrite, writeBinaryRecord } from './outbox.js';
import { BackgroundDwnError, digest, remoteError, type OutboxContext } from './types.js';

const PAGE_CONTEXT_ID_RE = /^[a-zA-Z0-9]+\/[a-zA-Z0-9]+$/;
const MAX_NOTEBOOK_DELTA_PAGES = 200;

class NotebookNoopError extends Error {
  constructor(
    readonly text: string,
    readonly deltaCount: number,
  ) {
    super('Notebook edit is a no-op.');
  }
}

async function readNotebookDeltas(
  enbox: Enbox,
  pageContextId: string,
  options: { unsentOnRefusal?: boolean; maxPages?: number } = {},
): Promise<NotebookDeltaRecord[]> {
  const maxPages = options.maxPages ?? MAX_NOTEBOOK_DELTA_PAGES;
  const deltas: NotebookDeltaRecord[] = [];
  const seenCursors = new Set<string>();
  let cursor: unknown;
  for (let page = 0; ; page++) {
    if (page >= maxPages) {
      throw new BackgroundDwnError(
        'This notebook page has too many unsquashed edits to load safely.',
        'NOTEBOOK_DELTA_LIMIT_EXCEEDED',
        422,
      );
    }
    const result = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
      pagination: { limit: 100, ...(cursor ? { cursor: cursor as any } : {}) },
    });
    if (result.status.code !== 200) {
      const err = remoteError(result.status.code);
      if (options.unsentOnRefusal && (result.status.code === 401 || result.status.code === 403)) {
        throw Object.assign(err, { unsent: true });
      }
      throw err;
    }
    for (const record of result.records ?? []) {
      const blob = await record.data.blob();
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const descriptor = record.rawMessage?.descriptor as { squash?: boolean; messageTimestamp?: string } | undefined;
      deltas.push({
        recordId: record.id,
        bytes,
        snapshot: descriptor?.squash === true,
        ...(typeof descriptor?.messageTimestamp === 'string' ? { messageTimestamp: descriptor.messageTimestamp } : {}),
      });
    }
    if (!result.cursor || !result.records?.length) break;
    const cursorKey = JSON.stringify(result.cursor);
    if (seenCursors.has(cursorKey)) {
      throw new BackgroundDwnError(
        'The DWN returned a stalled pagination cursor while reading this notebook page.',
        'NOTEBOOK_PAGINATION_STALLED',
        502,
      );
    }
    seenCursors.add(cursorKey);
    cursor = result.cursor;
  }
  return deltas;
}

export async function readNotebookPage(
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'notebook-read' }>,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  if (!allowedModules.includes(NOTEBOOK_PROTOCOL_URI)) {
    throw new BackgroundDwnError('Authorize Notebook access to read page text.', 'BACKGROUND_PERMISSION_REQUIRED', 403);
  }
  if (!op.pageContextId || op.pageContextId.length > 600 || !PAGE_CONTEXT_ID_RE.test(op.pageContextId)) {
    throw new BackgroundDwnError('Provide a valid notebook page contextId.', 'INVALID_PARENT', 400);
  }
  const deltas = await readNotebookDeltas(enbox, op.pageContextId);
  const text = hydrateNotebookText(deltas);
  return { notebookPage: { pageContextId: op.pageContextId, text, deltaCount: deltas.length } };
}

export async function handleWriteNotebook(
  ctx: OutboxContext,
  enbox: Enbox,
  op: Extract<BackgroundDataOperation, { operation: 'notebook-write' }>,
  assertActive: () => void,
  allowedModules: readonly string[],
): Promise<BackgroundDataResult> {
  if (!allowedModules.includes(NOTEBOOK_PROTOCOL_URI)) {
    throw new BackgroundDwnError(
      'Authorize Notebook access to write page text.',
      'BACKGROUND_PERMISSION_REQUIRED',
      403,
    );
  }
  if (
    !op.operationId ||
    op.operationId.length > 240 ||
    typeof op.text !== 'string' ||
    Buffer.byteLength(op.text, 'utf8') > 1_048_576
  ) {
    throw new BackgroundDwnError('Invalid notebook write operation.', 'INVALID_BACKGROUND_WRITE', 400);
  }
  if (!op.pageContextId || op.pageContextId.length > 600 || !PAGE_CONTEXT_ID_RE.test(op.pageContextId)) {
    throw new BackgroundDwnError('Provide a valid notebook page contextId.', 'INVALID_PARENT', 400);
  }
  const notebookBundle =
    (await ctx.resolveBundle(NOTEBOOK_PROTOCOL_URI, enbox)) ?? findModule(NOTEBOOK_PROTOCOL_URI)?.bundle;
  if (!notebookBundle || notebookBundle.definition.module !== NOTEBOOK_PROTOCOL_URI) {
    throw new BackgroundDwnError('Notebook module definition is unavailable.', 'BACKGROUND_MODULE_MISSING', 409);
  }
  return ctx.runSingleFlight(`notebook:${op.operationId}`, () =>
    writeNotebookDelta(ctx, enbox, notebookBundle, op, assertActive),
  );
}

async function writeNotebookDelta(
  ctx: OutboxContext,
  enbox: Enbox,
  bundle: ProtocolBundle,
  op: Extract<BackgroundDataOperation, { operation: 'notebook-write' }>,
  assertActive: () => void,
): Promise<BackgroundDataResult> {
  const semanticHash = digest(
    canonicalJson({
      pageContextId: op.pageContextId,
      mode: op.mode,
      text: op.text,
    }),
  );

  // Check/replay any existing outbox row by semantic digest before calling planNotebookEdit
  // (which creates a fresh random Yjs clientID and different delta bytes on every call).
  const existingRow = (ctx.db
    .prepare('SELECT operation_id, digest, state, record_id, data_cid FROM background_dwn_outbox WHERE operation_id=?')
    .get(op.operationId) ??
    ctx.db
      .prepare(
        'SELECT operation_id, digest, state, record_id, data_cid FROM background_dwn_outbox WHERE operation_id=?',
      )
      .get(`${op.operationId}:repub`)) as
    | { operation_id: string; digest: string; state: string; record_id: string; data_cid: string }
    | undefined;

  if (existingRow) {
    if (existingRow.state === 'forgotten') {
      throw new BackgroundDwnError('This source was forgotten.', 'SOURCE_FORGOTTEN', 410);
    }
    if (existingRow.digest !== semanticHash) {
      throw new BackgroundDwnError(
        'This operation key was already used for different binary data.',
        'BACKGROUND_OPERATION_CONFLICT',
        409,
      );
    }
    let fallbackPlanned: ReturnType<typeof planNotebookEdit> | undefined;
    try {
      try {
        const written = await executeOutboxWrite(ctx, {
          enbox,
          bundle,
          module: NOTEBOOK_PROTOCOL_URI,
          path: 'notebook/page/delta',
          operationId: existingRow.operation_id,
          sourceJobId: op.sourceJobId,
          hash: semanticHash,
          conflictMessage: 'This operation key was already used for different binary data.',
          recordConflictMessage: 'The binary record already exists with different content.',
          encryptionErrorMessage: 'The delegate could not prepare an encrypted binary write.',
          assertActive,
          prepare: async delegatedGrant => {
            const deltas = await readNotebookDeltas(enbox, op.pageContextId, { unsentOnRefusal: true });
            fallbackPlanned = planNotebookEdit(deltas, { mode: op.mode, text: op.text });
            if (!fallbackPlanned.delta || !fallbackPlanned.delta.byteLength) {
              throw new NotebookNoopError(fallbackPlanned.text, deltas.length);
            }
            assertActive();
            const draft = await enbox.agent.processDwnRequest({
              author: enbox.connectedDid,
              target: enbox.connectedDid,
              granteeDid: enbox.delegateDid,
              messageType: DwnInterface.RecordsWrite,
              store: false,
              messageParams: {
                module: NOTEBOOK_PROTOCOL_URI,
                modulePath: 'notebook/page/delta',
                dataFormat: 'application/octet-stream',
                delegatedGrant,
                parentContextId: op.pageContextId,
              },
              dataStream: new Blob([new Uint8Array(fallbackPlanned.delta)], { type: 'application/octet-stream' }),
            });
            return { draft };
          },
        });
        const hydrated = await readNotebookDeltas(enbox, op.pageContextId);
        return {
          committed: true,
          recordId: written.recordId,
          dataCid: written.dataCid,
          notebookPage: {
            pageContextId: op.pageContextId,
            text: hydrateNotebookText(hydrated),
            deltaCount: hydrated.length,
            deltaRecordId: written.recordId,
          },
        };
      } catch (error) {
        if (error instanceof NotebookNoopError) {
          return {
            committed: true,
            notebookPage: { pageContextId: op.pageContextId, text: error.text, deltaCount: error.deltaCount },
          };
        }
        const dwnReply = (
          error as { dwnReply?: { code?: number; errorCode?: string; info?: { squashFloorTimestamp?: string } } }
        )?.dwnReply;
        if (
          dwnReply &&
          classifyNotebookWriteResult({
            code: dwnReply.code ?? 409,
            errorCode: dwnReply.errorCode,
            info: dwnReply.info,
          }) === 'backstop'
        ) {
          const floor = notebookSquashFloorTimestamp({
            code: dwnReply.code ?? 409,
            errorCode: dwnReply.errorCode,
            info: dwnReply.info,
          });
          const existingDeltas = await readNotebookDeltas(enbox, op.pageContextId, { unsentOnRefusal: true });
          const replanned = fallbackPlanned ?? planNotebookEdit(existingDeltas, { mode: op.mode, text: op.text });
          if (!fallbackPlanned) fallbackPlanned = replanned;
          const republish = replanned.republish(floor);
          if (republish && republish.delta.byteLength) {
            const written = await writeBinaryRecord(
              ctx,
              enbox,
              bundle,
              {
                module: NOTEBOOK_PROTOCOL_URI,
                path: 'notebook/page/delta',
                operationId: op.operationId,
                parentContextId: op.pageContextId,
                bytes: Buffer.from(republish.delta),
                dataFormat: 'application/octet-stream',
                digest: semanticHash,
                ...(republish.messageTimestamp ? { messageTimestamp: republish.messageTimestamp } : {}),
                ...(op.sourceJobId ? { sourceJobId: op.sourceJobId } : {}),
              },
              assertActive,
            );
            return {
              committed: true,
              recordId: written.recordId,
              dataCid: written.dataCid,
              notebookPage: {
                pageContextId: op.pageContextId,
                text: replanned.text,
                deltaCount: existingDeltas.length + 1,
                deltaRecordId: written.recordId,
              },
            };
          }
        }
        throw error;
      }
    } finally {
      fallbackPlanned?.destroy();
    }
  }

  const existingDeltas = await readNotebookDeltas(enbox, op.pageContextId, { unsentOnRefusal: true });
  const planned = planNotebookEdit(existingDeltas, { mode: op.mode, text: op.text });
  try {
    if (!planned.delta || !planned.delta.byteLength) {
      return {
        committed: true,
        notebookPage: { pageContextId: op.pageContextId, text: planned.text, deltaCount: existingDeltas.length },
      };
    }
    try {
      const written = await writeBinaryRecord(
        ctx,
        enbox,
        bundle,
        {
          module: NOTEBOOK_PROTOCOL_URI,
          path: 'notebook/page/delta',
          operationId: op.operationId,
          parentContextId: op.pageContextId,
          bytes: Buffer.from(planned.delta),
          dataFormat: 'application/octet-stream',
          digest: semanticHash,
          ...(op.sourceJobId ? { sourceJobId: op.sourceJobId } : {}),
        },
        assertActive,
      );
      return {
        committed: true,
        recordId: written.recordId,
        dataCid: written.dataCid,
        notebookPage: {
          pageContextId: op.pageContextId,
          text: planned.text,
          deltaCount: existingDeltas.length + 1,
          deltaRecordId: written.recordId,
        },
      };
    } catch (error) {
      const dwnReply = (
        error as { dwnReply?: { code?: number; errorCode?: string; info?: { squashFloorTimestamp?: string } } }
      )?.dwnReply;
      if (
        dwnReply &&
        classifyNotebookWriteResult({
          code: dwnReply.code ?? 409,
          errorCode: dwnReply.errorCode,
          info: dwnReply.info,
        }) === 'backstop'
      ) {
        const floor = notebookSquashFloorTimestamp({
          code: dwnReply.code ?? 409,
          errorCode: dwnReply.errorCode,
          info: dwnReply.info,
        });
        const republish = planned.republish(floor);
        if (republish && republish.delta.byteLength) {
          const written = await writeBinaryRecord(
            ctx,
            enbox,
            bundle,
            {
              module: NOTEBOOK_PROTOCOL_URI,
              path: 'notebook/page/delta',
              operationId: op.operationId,
              parentContextId: op.pageContextId,
              bytes: Buffer.from(republish.delta),
              dataFormat: 'application/octet-stream',
              digest: semanticHash,
              ...(republish.messageTimestamp ? { messageTimestamp: republish.messageTimestamp } : {}),
              ...(op.sourceJobId ? { sourceJobId: op.sourceJobId } : {}),
            },
            assertActive,
          );
          return {
            committed: true,
            recordId: written.recordId,
            dataCid: written.dataCid,
            notebookPage: {
              pageContextId: op.pageContextId,
              text: planned.text,
              deltaCount: existingDeltas.length + 1,
              deltaRecordId: written.recordId,
            },
          };
        }
      }
      throw error;
    }
  } finally {
    planned.destroy();
  }
}
