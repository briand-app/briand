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
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { writeBinaryRecord } from './outbox.js';
import { BackgroundDwnError, remoteError, type OutboxContext } from './types.js';

const PAGE_CONTEXT_ID_RE = /^[a-zA-Z0-9]+\/[a-zA-Z0-9]+$/;

async function readNotebookDeltas(enbox: Enbox, pageContextId: string): Promise<NotebookDeltaRecord[]> {
  const deltas: NotebookDeltaRecord[] = [];
  let cursor: unknown;
  for (let page = 0; page < 10; page++) {
    const result = await enbox.dwn.records.query({
      from: enbox.connectedDid,
      filter: { module: NOTEBOOK_PROTOCOL_URI, modulePath: 'notebook/page/delta', contextId: pageContextId },
      pagination: { limit: 100, ...(cursor ? { cursor: cursor as any } : {}) },
    });
    if (result.status.code !== 200) throw remoteError(result.status.code);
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
  const existingDeltas = await readNotebookDeltas(enbox, op.pageContextId);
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
              operationId: `${op.operationId}:repub`,
              parentContextId: op.pageContextId,
              bytes: Buffer.from(republish.delta),
              dataFormat: 'application/octet-stream',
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
