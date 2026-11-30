import { createHash } from 'node:crypto';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { AnyTraceRecord, TraceChunkRecord } from '@briand/shared/traces';
import { describeFailure, type JobExecutionContext } from './background-job-runner.js';
import type { CaptureService } from './capture-service.js';

export interface TraceUpsertTarget {
  capture: Pick<CaptureService, 'upsertModule'>;
}

/** Leave comfortable headroom below BriandProtocol's 2 MiB JSON limit after envelope overhead. */
export const MAX_SINGLE_TRACE_BYTES = 1_800_000;
export const TRACE_CHUNK_PAYLOAD_CHARS = 1_200_000;

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function sliceJsonForChunk(
  text: string,
  cursor: number,
  maxBytes: number,
  buildStub: (payload: string) => Record<string, unknown>,
): { payload: string; nextCursor: number } {
  let length = Math.min(TRACE_CHUNK_PAYLOAD_CHARS, text.length - cursor);
  while (length > 1) {
    let end = cursor + length;
    // Never bisect a UTF-16 surrogate pair across chunk boundaries.
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff && end - 1 > cursor) end -= 1;
    }
    const payload = text.slice(cursor, end);
    if (Buffer.byteLength(JSON.stringify(buildStub(payload)), 'utf8') <= maxBytes) {
      return { payload, nextCursor: end };
    }
    length = Math.max(1, Math.floor((end - cursor) * 0.7));
  }
  const singleEnd = cursor + 1;
  return { payload: text.slice(cursor, singleEnd), nextCursor: singleEnd };
}

async function upsertTraceRow(
  workspace: TraceUpsertTarget,
  owner: string,
  key: string,
  data: Record<string, unknown>,
  context?: JobExecutionContext,
): Promise<string> {
  const digest = sha256(JSON.stringify(data)).slice(0, 16);
  return workspace.capture.upsertModule(
    owner,
    BRIAND_PROTOCOL_URI,
    'trace',
    key,
    data,
    `trace:${key}:${digest}`,
    context,
  );
}

/**
 * Persists any execution trace record in the owner's encrypted Briand DWN module,
 * automatically splitting oversized traces into linked `trace.chunk` records.
 */
export async function writeTrace(
  workspace: TraceUpsertTarget,
  owner: string,
  trace: AnyTraceRecord,
  context?: JobExecutionContext,
): Promise<{ id: string; chunked: boolean; chunkCount: number }> {
  const serialized = JSON.stringify(trace);
  if (Buffer.byteLength(serialized, 'utf8') <= MAX_SINGLE_TRACE_BYTES) {
    const id = await upsertTraceRow(
      workspace,
      owner,
      trace.traceId,
      trace as unknown as Record<string, unknown>,
      context,
    );
    return { id, chunked: false, chunkCount: 0 };
  }

  const conversationId = 'conversationId' in trace ? trace.conversationId : undefined;
  const appId = 'appId' in trace ? trace.appId : undefined;
  const payloads: string[] = [];
  for (let cursor = 0; cursor < serialized.length;) {
    const partIndex = payloads.length;
    const chunkTraceId = `${trace.traceId}:chunk:${partIndex}`;
    const { payload, nextCursor } = sliceJsonForChunk(
      serialized,
      cursor,
      MAX_SINGLE_TRACE_BYTES,
      candidate => ({
        schemaVersion: 1,
        traceId: chunkTraceId,
        kind: 'trace.chunk',
        parentTraceId: trace.traceId,
        ...(conversationId ? { conversationId } : {}),
        ...(appId ? { appId } : {}),
        partIndex,
        totalParts: 9999,
        payload: candidate,
        createdAt: trace.createdAt,
      }),
    );
    payloads.push(payload);
    cursor = nextCursor;
  }

  const chunkIds: string[] = [];
  for (let partIndex = 0; partIndex < payloads.length; partIndex++) {
    const chunk: TraceChunkRecord = {
      schemaVersion: 1,
      traceId: `${trace.traceId}:chunk:${partIndex}`,
      kind: 'trace.chunk',
      parentTraceId: trace.traceId,
      ...(conversationId ? { conversationId } : {}),
      ...(appId ? { appId } : {}),
      partIndex,
      totalParts: payloads.length,
      payload: payloads[partIndex],
      createdAt: trace.createdAt,
    };
    const chunkRecordId = await upsertTraceRow(
      workspace,
      owner,
      chunk.traceId,
      chunk as unknown as Record<string, unknown>,
      context,
    );
    chunkIds.push(chunkRecordId);
  }

  const stub: Record<string, unknown> = {
    schemaVersion: 1,
    traceId: trace.traceId,
    kind: trace.kind,
    ...(conversationId ? { conversationId } : {}),
    ...(appId ? { appId } : {}),
    ...('userMessageId' in trace && trace.userMessageId ? { userMessageId: trace.userMessageId } : {}),
    ...('assistantMessageId' in trace && trace.assistantMessageId ? { assistantMessageId: trace.assistantMessageId } : {}),
    status: trace.status,
    ...('model' in trace && trace.model ? { model: trace.model } : {}),
    ...('usage' in trace && trace.usage ? { usage: trace.usage } : {}),
    ...('durationMs' in trace && trace.durationMs !== undefined ? { durationMs: trace.durationMs } : {}),
    createdAt: trace.createdAt,
    ...('updatedAt' in trace && trace.updatedAt ? { updatedAt: trace.updatedAt } : {}),
    chunked: true,
    chunkIds,
  };
  const id = await upsertTraceRow(workspace, owner, trace.traceId, stub, context);
  return { id, chunked: true, chunkCount: chunkIds.length };
}

/** Writes a trace on a best-effort basis without failing the surrounding job if storage/permissions reject it. */
export async function writeTraceBestEffort(
  workspace: TraceUpsertTarget,
  owner: string,
  trace: AnyTraceRecord,
  context?: JobExecutionContext,
): Promise<{ id: string; chunked: boolean; chunkCount: number } | undefined> {
  try {
    return await writeTrace(workspace, owner, trace, context);
  } catch (error) {
    console.warn(JSON.stringify({
      event: 'trace_write_failed',
      kind: trace.kind,
      traceId: trace.traceId,
      ...describeFailure(error),
    }));
    return undefined;
  }
}
