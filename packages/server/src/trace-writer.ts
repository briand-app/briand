import { createHash } from 'node:crypto';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { AnyTraceRecord } from '@briand/shared/traces';
import { describeFailure, type JobExecutionContext } from './background-job-runner.js';
import type { CaptureService } from './capture/index.js';

export interface TraceUpsertTarget {
  capture: Pick<CaptureService, 'upsertModule'>;
}

/** Leave comfortable headroom below BriandProtocol's 2 MiB JSON limit after envelope overhead. */
export const MAX_SINGLE_TRACE_BYTES = 1_800_000;

const BULKY_FIELDS =
  'systemPrompt saves recalledMemories rounds passes planningAttempts codeAttempts outcomes actions toolRuns reasoningDetails'.split(
    ' ',
  );

function fitTracePayload(trace: AnyTraceRecord): { data: Record<string, unknown>; trimmed: boolean } {
  const data: Record<string, unknown> = { ...(trace as unknown as Record<string, unknown>) };
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') <= MAX_SINGLE_TRACE_BYTES) return { data, trimmed: false };
  for (const field of BULKY_FIELDS) {
    if (!(field in data)) continue;
    delete data[field];
    if (Buffer.byteLength(JSON.stringify(data), 'utf8') <= MAX_SINGLE_TRACE_BYTES) return { data, trimmed: true };
  }
  return {
    trimmed: true,
    data: {
      schemaVersion: 1,
      traceId: trace.traceId,
      kind: trace.kind,
      status: trace.status,
      createdAt: trace.createdAt,
      ...('conversationId' in trace && trace.conversationId ? { conversationId: trace.conversationId } : {}),
      ...('appId' in trace && trace.appId ? { appId: trace.appId } : {}),
      ...('updatedAt' in trace && trace.updatedAt ? { updatedAt: trace.updatedAt } : {}),
    },
  };
}

/** Persists an execution trace in one encrypted Briand DWN record, trimming bulky fields if needed to stay under 1.8 MiB. */
export async function writeTrace(
  workspace: TraceUpsertTarget,
  owner: string,
  trace: AnyTraceRecord,
  context?: JobExecutionContext,
): Promise<{ id: string; trimmed: boolean }> {
  const { data, trimmed } = fitTracePayload(trace);
  const digest = createHash('sha256').update(JSON.stringify(data)).digest('hex').slice(0, 16);
  const id = await workspace.capture.upsertModule(
    owner,
    BRIAND_PROTOCOL_URI,
    'trace',
    trace.traceId,
    data,
    `trace:${trace.traceId}:${digest}`,
    context,
  );
  return { id, trimmed };
}

/** Writes a trace on a best-effort basis without failing the surrounding job if storage/permissions reject it. */
export async function writeTraceBestEffort(
  workspace: TraceUpsertTarget,
  owner: string,
  trace: AnyTraceRecord,
  context?: JobExecutionContext,
): Promise<{ id: string; trimmed: boolean } | undefined> {
  try {
    return await writeTrace(workspace, owner, trace, context);
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'trace_write_failed',
        kind: trace.kind,
        traceId: trace.traceId,
        ...describeFailure(error),
      }),
    );
    return undefined;
  }
}
