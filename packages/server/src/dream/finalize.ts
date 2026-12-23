import type { MemoryDreamConfig, MemoryDreamState } from '@briand/shared/memory';
import type { MemoryDreamTrace, TraceUsage } from '@briand/shared/traces';
import type { JobOutcome } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { sha256 } from './helpers.js';
import { getScheduleConfig, readDreamState, writeDreamState } from './state.js';
import type { DreamContext, DreamGatheredInputs } from './types.js';

interface DreamFinalizeMetrics {
  scheduleCfg: MemoryDreamConfig;
  skippedBlockedConversations: number;
  modelUsed?: string;
  usage?: TraceUsage;
}

/** Phase 3: Dream Journal Trace + Watermark Persistence + Backlog Re-Arming. */
export async function finalizeDreamRun(
  workspace: BackgroundWorkspace,
  dream: DreamContext,
  inputs: DreamGatheredInputs,
  metrics: DreamFinalizeMetrics,
  now: () => number,
): Promise<JobOutcome> {
  const { owner, traceId, startedMs, nowIso, effectiveMode, trigger, jobContext, ledger } = dream;
  const { actions } = ledger;
  const { selectedConversations, visibleMemories, structuredSummaries, prevState, stateRecord, eligibleConversations } =
    inputs;

  const appliedCount = actions.filter(a => a.applied).length;
  const reviewCount = actions.filter(a => !a.applied).length;
  const summaryParts: string[] = [];
  if (appliedCount > 0) summaryParts.push(`${appliedCount} update${appliedCount === 1 ? '' : 's'} applied`);
  if (reviewCount > 0) summaryParts.push(`${reviewCount} item${reviewCount === 1 ? '' : 's'} ready for review`);
  if (!summaryParts.length) summaryParts.push('All memories look consistent and up to date');
  const summary = `${summaryParts.join(', ')} (${selectedConversations.length} conversation${selectedConversations.length === 1 ? '' : 's'}, ${visibleMemories.length} memor${visibleMemories.length === 1 ? 'y' : 'ies'} checked).`;

  const finishedMs = now();
  const dreamTrace: MemoryDreamTrace = {
    schemaVersion: 1,
    traceId,
    kind: 'memory.dream',
    status: 'completed',
    mode: effectiveMode,
    trigger,
    conversationsScanned: selectedConversations.length,
    memoriesScanned: visibleMemories.length,
    recordsScanned: structuredSummaries.length,
    ...(metrics.skippedBlockedConversations > 0
      ? { skippedBlockedConversations: metrics.skippedBlockedConversations }
      : {}),
    actions,
    summary,
    ...(metrics.modelUsed ? { model: metrics.modelUsed } : {}),
    ...(metrics.usage ? { usage: metrics.usage } : {}),
    durationMs: Math.max(0, finishedMs - startedMs),
    createdAt: nowIso,
    updatedAt: new Date(finishedMs).toISOString(),
  };

  await writeTraceBestEffort(workspace, owner, dreamTrace, jobContext);

  // Re-read the live dream-state record right before committing so a mid-run `updateDreamSchedule`
  // edit does not cause a non-retryable 409 conflict or get clobbered by stale gather-time state.
  const live = await readDreamState(workspace, owner, jobContext);
  const effectivePrevState = live.state ?? prevState;
  const effectiveStateRecord = live.record ?? stateRecord;
  const liveScheduleCfg = getScheduleConfig(workspace, owner).config;

  const batchMax = selectedConversations.reduce<string | undefined>(
    (max, conv) => (!max || conv.updatedAt.localeCompare(max) > 0 ? conv.updatedAt : max),
    undefined,
  );
  const nextWatermark = batchMax
    ? effectivePrevState?.watermarkAt && effectivePrevState.watermarkAt.localeCompare(batchMax) > 0
      ? effectivePrevState.watermarkAt
      : batchMax
    : (effectivePrevState?.watermarkAt ?? nowIso);
  const nextWatermarkMs = Date.parse(nextWatermark);
  const seenAtWatermark = new Set<string>(
    effectivePrevState?.watermarkAt && Date.parse(effectivePrevState.watermarkAt) === nextWatermarkMs
      ? (effectivePrevState.watermarkSeenIds ?? [])
      : [],
  );
  for (const conv of selectedConversations) {
    if (Date.parse(conv.updatedAt) === nextWatermarkMs) {
      seenAtWatermark.add(conv.id);
    }
  }
  const nextWatermarkSeenIds = [...seenAtWatermark].slice(-200);
  const mergedConfig = live.state?.config
    ? { ...live.state.config, ...liveScheduleCfg }
    : { ...metrics.scheduleCfg, ...liveScheduleCfg };
  const nextState: MemoryDreamState = {
    schemaVersion: 1,
    config: mergedConfig,
    watermarkAt: nextWatermark,
    ...(nextWatermarkSeenIds.length ? { watermarkSeenIds: nextWatermarkSeenIds } : {}),
    lastDreamAt: nowIso,
    lastTraceId: traceId,
    lastStatus: 'completed',
    lastSummary: summary,
  };
  await writeDreamState(
    workspace,
    owner,
    nextState,
    `dream-state:${traceId}:${sha256(effectiveStateRecord?.dataCid ?? 'init').slice(0, 12)}`,
    now,
    jobContext,
    effectiveStateRecord,
  );
  workspace.coordinator.jobs.recordDreamCompleted(owner, finishedMs);
  if (trigger !== 'manual' && eligibleConversations.length > selectedConversations.length) {
    // Keep backlog eligible for the next scheduled tick instead of idle-skipping remaining chats.
    workspace.coordinator.jobs.recordOwnerActivity(owner, finishedMs + 1);
  }

  return {
    result: {
      status: 'completed',
      traceId,
      mode: effectiveMode,
      trigger,
      conversationsScanned: selectedConversations.length,
      memoriesScanned: visibleMemories.length,
      recordsScanned: structuredSummaries.length,
      appliedCount,
      reviewCount,
      summary,
    },
  };
}
