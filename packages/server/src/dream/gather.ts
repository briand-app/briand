import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  detectCredentialLeak,
  normalizeMemoryRecord,
  scrubSecretFields,
  type MemoryDreamMode,
  type MemoryDreamState,
  type MemoryRecord,
} from '@briand/shared/memory';
import { captureReadablePaths } from '@briand/shared/module-directory';
import { recordTitle } from '@briand/shared/record-display';
import { isReservedModule } from '@briand/shared/reserved-modules';
import type { JobExecutionContext, JobOutcome } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { filterActiveOwnerMemories, suppressedDigestsFromPurgeRows } from '../memory.js';
import { isPurgedOrForgotten } from './helpers.js';
import { readDreamState } from './state.js';
import {
  MAX_DREAM_CONVERSATIONS,
  MAX_RECORDS_PER_MODULE,
  MAX_STRUCTURED_MODULES,
  QUIET_SWEEP_INTERVAL_MS,
  type DreamContext,
  type DreamGatheredInputs,
  type DreamMessage,
  type EligibleConversation,
  type MemoryDreamServiceOptions,
  type StructuredSummary,
} from './types.js';

/** Phase 0: $0 Gateway-Side Idle & Credit Gate — MUST return before ANY worker/DWN calls. */
export function checkDreamGate(
  workspace: BackgroundWorkspace,
  options: MemoryDreamServiceOptions,
  owner: string,
  traceId: string,
  startedMs: number,
  force: boolean,
): JobOutcome | null {
  if (!workspace.inference) {
    return {
      result: { status: 'skipped', skipReason: 'inference_unavailable', summary: 'Inference is not configured.' },
    };
  }
  if (force) return null;

  if (options.canRunDream && !options.canRunDream(owner)) {
    return {
      result: {
        status: 'skipped',
        skipReason: 'low_credits',
        summary: 'Skipped automatic consolidation to preserve remaining AI credits.',
      },
    };
  }
  const otherWaiting = workspace.coordinator.jobs
    .list(owner, { kind: 'memory.dream', activeOnly: true, limit: 10 })
    .some(job => job.id !== traceId && job.status === 'waiting_permission');
  if (otherWaiting) {
    return {
      result: {
        status: 'skipped',
        skipReason: 'awaiting_permission',
        summary: 'Waiting for wallet access on a previous consolidation.',
      },
    };
  }
  const activity = workspace.coordinator.jobs.getOwnerActivity(owner);
  const quietSweepDue = activity.lastDreamAt > 0 && startedMs - activity.lastDreamAt >= QUIET_SWEEP_INTERVAL_MS;
  if (activity.lastDreamAt > 0 && activity.lastActivityAt <= activity.lastDreamAt && !quietSweepDue) {
    return {
      result: {
        status: 'skipped',
        skipReason: 'no_new_activity',
        summary: 'No new conversations or memory changes since the last consolidation.',
      },
    };
  }
  return null;
}

async function gatherConversationsAndMessages(
  rawConvRows: BackgroundDataRecord[],
  rawMsgRows: BackgroundDataRecord[],
  prevState: MemoryDreamState | null,
  force: boolean,
  suppressed: ReadonlySet<string>,
  isForgotten: (id?: string) => boolean,
): Promise<{
  eligibleConversations: EligibleConversation[];
  selectedConversations: EligibleConversation[];
  messagesByConv: Map<string, DreamMessage[]>;
}> {
  const watermarkMs = prevState?.watermarkAt ? Date.parse(prevState.watermarkAt) : 0;
  const validWatermark = Number.isFinite(watermarkMs) ? watermarkMs : 0;
  const prevWatermarkSeenIds = new Set(prevState?.watermarkSeenIds ?? []);
  const digestCache = new Map<string, boolean>();

  const eligibleConversations: EligibleConversation[] = [];
  for (const row of rawConvRows) {
    const externalId = typeof row.data.externalId === 'string' ? row.data.externalId : undefined;
    if (
      await isPurgedOrForgotten('conversation', row.id, {
        isForgotten,
        suppressed,
        extraIds: [externalId],
        digestCache,
      })
    ) {
      continue;
    }
    const updatedAt = typeof row.data.updatedAt === 'string' ? row.data.updatedAt : row.updatedAt;
    const updatedMs = Date.parse(updatedAt);
    if (validWatermark > 0 && Number.isFinite(updatedMs) && !force) {
      if (updatedMs < validWatermark) continue;
      if (updatedMs === validWatermark && prevWatermarkSeenIds.has(row.id)) continue;
    }
    eligibleConversations.push({
      id: row.id,
      title: typeof row.data.title === 'string' ? row.data.title.slice(0, 140) : 'Conversation',
      updatedAt,
      ...(typeof row.data.externalSource === 'string' ? { externalSource: row.data.externalSource } : {}),
    });
  }
  // Manual forced runs prioritize the most recently updated chats so `runNow` scans recent
  // activity instead of the 20 oldest chats forever. Scheduled runs process oldest unprocessed
  // conversations first so advancing the watermark never skips older backlog conversations.
  if (force) {
    eligibleConversations.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  } else {
    eligibleConversations.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
  }
  const selectedConversations = eligibleConversations.slice(0, MAX_DREAM_CONVERSATIONS);
  const selectedConvIds = new Set(selectedConversations.map(c => c.id));

  const messagesByConv = new Map<string, DreamMessage[]>();
  for (const row of rawMsgRows) {
    const convId = typeof row.data.conversationId === 'string' ? row.data.conversationId : '';
    if (!convId || !selectedConvIds.has(convId)) continue;
    if (await isPurgedOrForgotten('message', row.id, { isForgotten, suppressed, digestCache })) continue;
    const role = row.data.role === 'user' || row.data.role === 'assistant' ? row.data.role : undefined;
    const content = typeof row.data.content === 'string' ? row.data.content.trim() : '';
    if (!role || !content || detectCredentialLeak(content).leaked) continue;
    const list = messagesByConv.get(convId) ?? [];
    list.push({
      id: row.id,
      role,
      content: content.slice(0, 2000),
      createdAt: typeof row.data.createdAt === 'string' ? row.data.createdAt : row.createdAt,
    });
    messagesByConv.set(convId, list);
  }
  for (const list of messagesByConv.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  return { eligibleConversations, selectedConversations, messagesByConv };
}

async function gatherStructuredSummaries(
  workspace: BackgroundWorkspace,
  owner: string,
  authorizedModules: readonly string[],
  context: JobExecutionContext,
): Promise<StructuredSummary[]> {
  const structuredSummaries: StructuredSummary[] = [];
  const authorizedDomainModules = authorizedModules.filter(uri => !isReservedModule(uri));
  if (authorizedDomainModules.length === 0) return structuredSummaries;

  const directory = await workspace.capture.directory(owner, context).catch(() => []);
  for (const moduleUri of authorizedDomainModules.slice(0, MAX_STRUCTURED_MODULES)) {
    const entry = directory.find(item => item.bundle.definition.module === moduleUri);
    if (!entry) continue;
    const rootPaths = captureReadablePaths(entry.bundle)
      .filter(p => !p.parentPath)
      .slice(0, 2);
    for (const pathInfo of rootPaths) {
      try {
        const rows = await workspace.capture.records(owner, moduleUri, pathInfo.path, context);
        for (const row of rows.slice(0, MAX_RECORDS_PER_MODULE)) {
          const clean = scrubSecretFields(row.data);
          const serialized = JSON.stringify(clean);
          if (detectCredentialLeak(serialized).leaked) continue;
          const compact: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(clean).slice(0, 8)) {
            compact[k] = typeof v === 'string' ? v.slice(0, 160) : v;
          }
          structuredSummaries.push({
            module: moduleUri,
            label: entry.bundle.label,
            path: pathInfo.path,
            recordId: row.id,
            title: recordTitle(clean) ?? pathInfo.path,
            summary: compact,
          });
        }
      } catch {
        /* Never fail or request permissions during dream read-only structured scan. */
      }
    }
  }
  return structuredSummaries;
}

/** Phase 1: Purge-Safe Gather of memories, conversations, messages, and read-only structured records. */
export async function gatherDreamInputs(
  workspace: BackgroundWorkspace,
  owner: string,
  requestedMode: MemoryDreamMode,
  explicitMode: boolean,
  scheduleMode: MemoryDreamMode,
  force: boolean,
  context: JobExecutionContext,
): Promise<DreamGatheredInputs> {
  const [{ record: stateRecord, state: prevState }, purgeRows] = await Promise.all([
    readDreamState(workspace, owner, context),
    workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'purge', context),
  ]);
  const effectiveMode: MemoryDreamMode = explicitMode ? requestedMode : (prevState?.config?.mode ?? scheduleMode);

  const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
  const jobs = workspace.coordinator.jobs;
  const isForgotten = (id?: string) => Boolean(id && jobs.isForgottenSource(owner, id));

  const [rawMemoryRows, rawConvRows, rawMsgRows, status] = await Promise.all([
    workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory', context),
    workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'conversation', context),
    workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message', context),
    workspace.data(owner, { operation: 'status' }, context),
  ]);

  const memoryRowById = new Map(rawMemoryRows.map(row => [row.id, row]));
  const parsedMemories = rawMemoryRows.map(row =>
    normalizeMemoryRecord({ ...row.data, id: row.id } as unknown as MemoryRecord),
  );
  const visibleMemories = (
    await filterActiveOwnerMemories(parsedMemories, { suppressedDigests: suppressed, isForgotten })
  ).filter(mem => mem.status !== 'hidden' && !detectCredentialLeak(mem.content).leaked);

  const { eligibleConversations, selectedConversations, messagesByConv } = await gatherConversationsAndMessages(
    rawConvRows,
    rawMsgRows,
    prevState,
    force,
    suppressed,
    isForgotten,
  );
  const structuredSummaries = await gatherStructuredSummaries(workspace, owner, status.modules ?? [], context);

  return {
    stateRecord,
    prevState,
    effectiveMode,
    memoryRowById,
    visibleMemories,
    eligibleConversations,
    selectedConversations,
    messagesByConv,
    structuredSummaries,
  };
}

/** Deterministic Pre-Pass: Archive explicitly expired time-bounded facts. */
export async function archiveExpiredMemories(dream: DreamContext): Promise<void> {
  const { ledger, effectiveMode, startedMs, traceId } = dream;
  for (const mem of [...ledger.activeById.values()]) {
    if (!mem.expiresAt) continue;
    const expMs = Date.parse(mem.expiresAt);
    if (!Number.isFinite(expMs) || expMs > startedMs) continue;
    if (!ledger.hasRow(mem.id)) continue;
    if (effectiveMode === 'auto' && mem.status === 'confirmed') {
      await ledger.archiveMemory(
        mem,
        { reason: 'expired', effectiveUntil: mem.expiresAt },
        `dream:${traceId}:expire:${mem.id}`,
      );
      ledger.actions.push({
        type: 'archived',
        memoryId: mem.id,
        previousContent: mem.content,
        slotKey: mem.slotKey,
        reason: `Time-bounded fact expired on ${mem.expiresAt.slice(0, 10)}.`,
        applied: true,
      });
    } else {
      ledger.actions.push({
        type: 'staged_review',
        memoryId: mem.id,
        content: mem.content,
        slotKey: mem.slotKey,
        reason: `Time-bounded fact expired on ${mem.expiresAt.slice(0, 10)}; awaiting review.`,
        applied: false,
      });
    }
  }
}
