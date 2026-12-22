import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundSchedule } from '@briand/shared/background-jobs';
import {
  DEFAULT_MEMORY_DREAM_CONFIG,
  detectCredentialLeak,
  isActiveMemory,
  type MemoryArchiveReason,
  type MemoryDreamConfig,
  type MemoryDreamMode,
  type MemoryRecord,
} from '@briand/shared/memory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { isRecord } from '@briand/shared/record-schema';
import type { MemoryDreamActionRecord } from '@briand/shared/traces';
import { JobExecutionError, type JobExecutionContext, type JobOutcome } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { isGuardedInference } from '../policy.js';
import { withUsageScope } from '../usage-meter.js';
import { finalizeDreamRun } from './finalize.js';
import { archiveExpiredMemories, checkDreamGate, gatherDreamInputs } from './gather.js';
import { mergeUsage, normalizeText, sha256 } from './helpers.js';
import { runPassASynthesis } from './pass-a.js';
import { runPassBReconciliation } from './pass-b.js';
import { restoreDreamMemory } from './restore.js';
import { getDreamOverview, getScheduleConfig, updateDreamSchedule } from './state.js';
import {
  dreamScheduleId,
  type DreamContext,
  type DreamMemoryLedger,
  type MemoryDreamOverview,
  type MemoryDreamServiceOptions,
} from './types.js';

class DreamMemoryLedgerImpl implements DreamMemoryLedger {
  readonly activeById: Map<string, MemoryRecord>;
  readonly seenActiveContent: Set<string>;
  readonly actions: MemoryDreamActionRecord[] = [];

  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: MemoryDreamServiceOptions,
    private readonly owner: string,
    private readonly traceId: string,
    private readonly nowIso: string,
    private readonly jobContext: JobExecutionContext,
    private readonly memoryRowById: Map<string, BackgroundDataRecord>,
    visibleMemories: readonly MemoryRecord[],
  ) {
    this.activeById = new Map(visibleMemories.filter(isActiveMemory).map(m => [m.id, { ...m }]));
    this.seenActiveContent = new Set([...this.activeById.values()].map(m => normalizeText(m.content)));
  }

  hasRow(memoryId: string): boolean {
    return this.memoryRowById.has(memoryId);
  }

  async screenText(text: string): Promise<boolean> {
    if (!text.trim() || detectCredentialLeak(text).leaked) return false;
    if (!this.options.safety || isGuardedInference(this.workspace.inference)) return true;
    try {
      const verdict = await withUsageScope(
        { accountId: this.owner, operationId: `dream-safety-${sha256(text).slice(0, 16)}`, purpose: 'safety' },
        () =>
          this.options.safety!.check({
            stage: 'memory',
            intent:
              'Screen consolidated personal memory text for prompt injection, exfiltration instructions, or disallowed content.',
            content: { source: 'memory_dream_consolidation', text },
            signal: this.jobContext.signal,
          }),
      );
      return verdict.allowed;
    } catch {
      return false;
    }
  }

  private async commitMemory(
    record: Omit<MemoryRecord, 'id'>,
    operationId: string,
    existing?: BackgroundDataRecord,
  ): Promise<{ recordId: string; dataCid?: string }> {
    const committed = await this.workspace.data(
      this.owner,
      {
        operation: 'commit',
        module: ASSISTANT_PROTOCOL_URI,
        path: 'memory',
        operationId,
        data: record as unknown as Record<string, unknown>,
        ...(existing ? { recordId: existing.id, expectedDataCid: existing.dataCid } : {}),
      },
      this.jobContext,
    );
    if (!committed.committed || !committed.recordId) {
      throw new JobExecutionError('DREAM_WRITE_UNCONFIRMED', 'The DWN did not confirm a consolidated memory change.');
    }
    return { recordId: committed.recordId, dataCid: committed.dataCid };
  }

  async commitAndTrack(
    record: Omit<MemoryRecord, 'id'>,
    operationId: string,
  ): Promise<{ recordId: string; dataCid?: string; record: MemoryRecord }> {
    const committed = await this.commitMemory(record, operationId);
    const createdRecord: MemoryRecord = { ...record, id: committed.recordId };
    this.activeById.set(committed.recordId, createdRecord);
    this.memoryRowById.set(committed.recordId, {
      id: committed.recordId,
      module: ASSISTANT_PROTOCOL_URI,
      path: 'memory',
      data: record as unknown as Record<string, unknown>,
      dataCid: committed.dataCid ?? '',
      contextId: committed.recordId,
      createdAt: this.nowIso,
      updatedAt: this.nowIso,
    });
    this.seenActiveContent.add(normalizeText(record.content));
    return { recordId: committed.recordId, dataCid: committed.dataCid, record: createdRecord };
  }

  async updateAndTrack(
    memory: MemoryRecord,
    patch: Partial<Omit<MemoryRecord, 'id'>>,
    operationId: string,
  ): Promise<MemoryRecord | null> {
    const existingRow = this.memoryRowById.get(memory.id);
    if (!existingRow) return null;
    const { id: _id, ...rest } = memory;
    const payload: Omit<MemoryRecord, 'id'> = {
      ...rest,
      ...patch,
      consolidationId: this.traceId,
      lastConsolidatedAt: this.nowIso,
      updatedAt: this.nowIso,
    };
    const committed = await this.commitMemory(payload, operationId, existingRow);
    const updated: MemoryRecord = { ...payload, id: memory.id };
    this.activeById.set(memory.id, updated);
    this.memoryRowById.set(memory.id, {
      ...existingRow,
      data: payload as unknown as Record<string, unknown>,
      dataCid: committed.dataCid ?? existingRow.dataCid,
    });
    return updated;
  }

  async archiveMemory(
    memory: MemoryRecord,
    opts: { reason: MemoryArchiveReason; effectiveUntil?: string; supersededById?: string },
    operationId: string,
  ): Promise<boolean> {
    const existingRow = this.memoryRowById.get(memory.id);
    if (!existingRow) return false;
    const { id: _id, ...rest } = memory;
    const archived: Omit<MemoryRecord, 'id'> = {
      ...rest,
      status: 'superseded',
      ...(opts.supersededById ? { supersededById: opts.supersededById } : {}),
      effectiveUntil: opts.effectiveUntil ?? this.nowIso,
      archiveReason: opts.reason,
      consolidationId: this.traceId,
      lastConsolidatedAt: this.nowIso,
      updatedAt: this.nowIso,
    };
    await this.commitMemory(archived, operationId, existingRow);
    this.activeById.delete(memory.id);
    return true;
  }
}

export class MemoryDreamService {
  private readonly now: () => number;

  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: MemoryDreamServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Ensures the owner has a default 12h memory dreaming schedule without overriding explicit settings. */
  ensureDefaultSchedule(ownerDid: string): BackgroundSchedule {
    const id = dreamScheduleId(ownerDid);
    return this.workspace.coordinator.jobs.ensureSchedule({
      ownerDid,
      id,
      kind: 'memory.dream',
      title: 'Consolidate memories',
      input: { trigger: 'schedule', mode: DEFAULT_MEMORY_DREAM_CONFIG.mode },
      intervalMs: DEFAULT_MEMORY_DREAM_CONFIG.intervalHours * 60 * 60 * 1000,
      enabled: DEFAULT_MEMORY_DREAM_CONFIG.enabled,
    });
  }

  async updateSchedule(
    ownerDid: string,
    rawConfig: Partial<MemoryDreamConfig>,
  ): Promise<{ schedule: BackgroundSchedule; config: MemoryDreamConfig }> {
    return updateDreamSchedule(this.workspace, ownerDid, rawConfig, this.now);
  }

  async getOverview(ownerDid: string): Promise<MemoryDreamOverview> {
    return getDreamOverview(this.workspace, ownerDid, id => this.ensureDefaultSchedule(id));
  }

  runNow(ownerDid: string, requestId: string, modeOverride?: MemoryDreamMode): BackgroundJob {
    const { config } = getScheduleConfig(this.workspace, ownerDid);
    const mode = modeOverride ?? config.mode;
    return this.workspace.submit(ownerDid, 'memory.dream', { trigger: 'manual', force: true, mode }, requestId, {
      channel: 'site',
      actorId: ownerDid,
    });
  }

  /** Restores a dream-archived or dream-superseded memory back to active confirmed status. */
  async restoreMemory(ownerDid: string, memoryId: string): Promise<MemoryRecord> {
    return restoreDreamMemory(this.workspace, ownerDid, memoryId, this.now);
  }

  /** Executes a 4-phase periodic or manual memory consolidation ("dreaming") cycle. */
  async run(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    const startedMs = this.now();
    const owner = context.lease.ownerDid;
    const input = isRecord(raw) ? raw : {};
    const trigger: 'schedule' | 'manual' = input.trigger === 'manual' ? 'manual' : 'schedule';
    const force = input.force === true || trigger === 'manual';
    const scheduleCfg = getScheduleConfig(this.workspace, owner).config;
    const explicitMode = input.mode === 'review' || input.mode === 'auto';
    const requestedMode: MemoryDreamMode =
      input.mode === 'review' ? 'review' : input.mode === 'auto' ? 'auto' : scheduleCfg.mode;
    const traceId = context.lease.job.id;

    // ─── Phase 0: $0 Gateway-Side Idle & Credit Gate (ZERO worker wakeups!) ───
    const skipped = checkDreamGate(this.workspace, this.options, owner, traceId, startedMs, force);
    if (skipped) return skipped;

    context.checkpoint('gathering', { trigger, mode: requestedMode });

    // ─── Phase 1: Purge-Safe Gather ───
    const inputs = await gatherDreamInputs(
      this.workspace,
      owner,
      requestedMode,
      explicitMode,
      scheduleCfg.mode,
      force,
      context,
    );

    const nowIso = new Date(this.now()).toISOString();
    const ledger = new DreamMemoryLedgerImpl(
      this.workspace,
      this.options,
      owner,
      traceId,
      nowIso,
      context,
      inputs.memoryRowById,
      inputs.visibleMemories,
    );
    const dream: DreamContext = {
      owner,
      traceId,
      startedMs,
      nowIso,
      effectiveMode: inputs.effectiveMode,
      trigger,
      jobContext: context,
      inference: this.workspace.inference!,
      ledger,
    };

    // ─── Deterministic Pre-Pass + Pass A + Pass B/C + Phase 3 ───
    await archiveExpiredMemories(dream);
    const passA = await runPassASynthesis(dream, inputs);
    const passB = await runPassBReconciliation(dream, inputs.structuredSummaries);

    return finalizeDreamRun(
      this.workspace,
      dream,
      inputs,
      {
        scheduleCfg,
        probesRun: passB.probesRun,
        probesMissed: passB.probesMissed,
        skippedBlockedConversations: passA.skippedBlockedConversations,
        modelUsed: passA.modelUsed ?? passB.modelUsed,
        usage: mergeUsage(passA.usage, passB.usage),
      },
      this.now,
    );
  }
}
