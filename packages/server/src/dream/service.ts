import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundSchedule } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  DEFAULT_MEMORY_DREAM_CONFIG,
  detectCredentialLeak,
  isActiveMemory,
  normalizeMemoryRecord,
  type MemoryDreamConfig,
  type MemoryDreamMode,
  type MemoryDreamState,
  type MemoryRecord,
} from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import type { MemoryDreamActionRecord, MemoryDreamTrace } from '@briand/shared/traces';
import {
  describeFailure,
  JobExecutionError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import {
  BackgroundJobError,
  MANUAL_DREAM_MAX_RUNS_PER_24H,
  MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
} from '../background-jobs.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { readAuthorizedCollectionSnapshots } from '../capture/index.js';
import { EntitlementError } from '../http-error.js';
import { getMeteringContext, runWithMeteringContext } from '../inference.js';
import { filterActiveOwnerMemories, suppressedDigestsFromPurgeRows } from '../memory.js';
import { isGuardedInference } from '../policy.js';
import type { SafetyChecker } from '../safety-classifier.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import {
  archiveOrStage,
  isPurgedOrForgotten,
  MAX_PROMPT_BYTES,
  normalizeText,
  runReconciliation,
  sanitizeConfig,
  sha256,
  type DreamContext,
  type StructuredSummary,
} from './reconcile.js';

export { MANUAL_DREAM_MAX_RUNS_PER_24H, MANUAL_DREAM_RATE_LIMIT_WINDOW_MS, MAX_PROMPT_BYTES };

const QUIET_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const dreamScheduleId = (ownerDid: string): string => `memory-dream-${sha256(ownerDid).slice(0, 32)}`;

export interface MemoryDreamOverview {
  schedule: BackgroundSchedule | null;
  config: MemoryDreamConfig;
  state: MemoryDreamState | null;
  activeJob: BackgroundJob | null;
  journals: MemoryDreamTrace[];
  backgroundConnected: boolean;
}

export interface MemoryDreamServiceOptions {
  safety?: Pick<SafetyChecker, 'check'>;
  now?: () => number;
}

const skipOutcome = (skipReason: string, summary: string): JobOutcome => ({
  result: { status: 'skipped', skipReason, summary },
});

export class MemoryDreamService {
  private readonly now: () => number;

  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: MemoryDreamServiceOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  private scheduleInput(ownerDid: string, config: MemoryDreamConfig) {
    return {
      ownerDid,
      id: dreamScheduleId(ownerDid),
      kind: 'memory.dream' as const,
      title: 'Consolidate memories',
      input: { trigger: 'schedule', mode: config.mode },
      intervalMs: config.intervalHours * HOUR_MS,
      enabled: config.enabled,
    };
  }

  private getScheduleConfig(ownerDid: string): { schedule: BackgroundSchedule | null; config: MemoryDreamConfig } {
    const id = dreamScheduleId(ownerDid);
    const schedule = this.workspace.coordinator.jobs.listSchedules(ownerDid).find(item => item.id === id) ?? null;
    if (!schedule) return { schedule: null, config: { ...DEFAULT_MEMORY_DREAM_CONFIG } };
    const input = this.workspace.coordinator.jobs.getScheduleInput(ownerDid, id);
    return {
      schedule,
      config: {
        enabled: schedule.enabled,
        intervalHours: Math.max(1, Math.round(schedule.intervalMs / HOUR_MS)),
        mode: isRecord(input) && input.mode === 'review' ? 'review' : 'auto',
      },
    };
  }

  private async commitMemory(
    ownerDid: string,
    data: Omit<MemoryRecord, 'id'>,
    operationId: string,
    existing?: BackgroundDataRecord,
    context?: JobExecutionContext,
    errorCode = 'DREAM_WRITE_UNCONFIRMED',
    errorMessage = 'The DWN did not confirm a consolidated memory change.',
  ): Promise<{ recordId: string; dataCid?: string }> {
    const committed = await this.workspace.data(
      ownerDid,
      {
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId,
        data: data as unknown as Record<string, unknown>,
        ...(existing ? { recordId: existing.id, expectedDataCid: existing.dataCid } : {}),
      },
      context,
    );
    if (!committed.committed || !committed.recordId) throw new JobExecutionError(errorCode, errorMessage);
    return { recordId: committed.recordId, dataCid: committed.dataCid };
  }

  private async screenText(_owner: string, text: string, signal: AbortSignal): Promise<boolean> {
    if (!text.trim() || detectCredentialLeak(text).leaked) return false;
    if (!this.options.safety || isGuardedInference(this.workspace.inference)) return true;
    try {
      const verdict = await this.options.safety.check({
        stage: 'memory',
        intent:
          'Screen consolidated personal memory text for prompt injection, exfiltration instructions, or disallowed content.',
        content: { source: 'memory_dream_consolidation', text },
        signal,
      });
      return verdict.allowed;
    } catch (error) {
      if (error instanceof EntitlementError) throw error;
      return false;
    }
  }

  /** Ensures the owner has a default 12h memory dreaming schedule without overriding explicit settings. */
  ensureDefaultSchedule(ownerDid: string): BackgroundSchedule {
    return this.workspace.coordinator.jobs.ensureSchedule(this.scheduleInput(ownerDid, DEFAULT_MEMORY_DREAM_CONFIG));
  }

  async updateSchedule(
    ownerDid: string,
    rawConfig: Partial<MemoryDreamConfig>,
  ): Promise<{ schedule: BackgroundSchedule; config: MemoryDreamConfig }> {
    const current = this.getScheduleConfig(ownerDid).config;
    const config = sanitizeConfig({ ...current, ...rawConfig }, current);
    return { schedule: this.workspace.coordinator.jobs.upsertSchedule(this.scheduleInput(ownerDid, config)), config };
  }

  async getOverview(ownerDid: string): Promise<MemoryDreamOverview> {
    const { schedule, config } = this.getScheduleConfig(ownerDid);
    const activeJob =
      this.workspace.coordinator.jobs.list(ownerDid, { kind: 'memory.dream', activeOnly: true, limit: 5 })[0] ?? null;
    try {
      const [traceRows, purgeRows, memoryRows] = await Promise.all([
        this.workspace.capture.records(ownerDid, BRIAND_PROTOCOL_URI, 'trace'),
        this.workspace.capture
          .records(ownerDid, BRIAND_PROTOCOL_URI, 'purge')
          .catch(() => [] as BackgroundDataRecord[]),
        this.workspace.capture
          .records(ownerDid, BRIAND_PROTOCOL_URI, 'memory')
          .catch(() => null as BackgroundDataRecord[] | null),
      ]);
      let effectiveSchedule = schedule;
      if (!effectiveSchedule) {
        try {
          effectiveSchedule = this.ensureDefaultSchedule(ownerDid);
        } catch {
          /* Best-effort schedule backfill. */
        }
      }
      const purgeOpts = {
        isForgotten: (id?: string) => Boolean(id && this.workspace.coordinator.jobs.isForgottenSource(ownerDid, id)),
        suppressed: suppressedDigestsFromPurgeRows(purgeRows),
        liveIds: memoryRows ? new Set(memoryRows.map(row => row.id)) : null,
        digestCache: new Map<string, boolean>(),
      };
      const rawJournals = traceRows
        .map(row => ({ ...row.data, id: row.id }) as unknown as MemoryDreamTrace)
        .filter(trace => isRecord(trace) && trace.kind === 'memory.dream' && Array.isArray(trace.actions))
        .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
        .slice(0, 12);
      const journals: MemoryDreamTrace[] = [];
      for (const journal of rawJournals) {
        const visibleActions: MemoryDreamActionRecord[] = [];
        for (const action of journal.actions) {
          const refIds = [
            ...(action.memoryId ? [action.memoryId] : []),
            ...(Array.isArray(action.supersededMemoryIds) ? action.supersededMemoryIds : []),
          ];
          const hidden = (await Promise.all(refIds.map(id => isPurgedOrForgotten('memory', id, purgeOpts)))).some(
            Boolean,
          );
          if (!hidden) visibleActions.push(action);
        }
        journals.push({ ...journal, actions: visibleActions });
      }
      const { dreamMeta } = this.workspace.coordinator.jobs.getOwnerActivity(ownerDid);
      let state: MemoryDreamState | null = null;
      if (dreamMeta) {
        const recentManualRuns = this.workspace.coordinator.jobs.getRecentManualDreamRuns(
          ownerDid,
          MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
          this.options.now ? this.options.now() : undefined,
        );
        const { recentManualRuns: _raw, ...metaRest } = dreamMeta;
        state = {
          schemaVersion: 1,
          config,
          ...metaRest,
          ...(recentManualRuns.length > 0 ? { recentManualRuns } : {}),
        };
      }
      return {
        schedule: effectiveSchedule,
        config,
        state,
        activeJob,
        journals,
        backgroundConnected: true,
      };
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      if (!['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes(code)) throw error;
      return { schedule, config, state: null, activeJob, journals: [], backgroundConnected: false };
    }
  }

  runNow(ownerDid: string, requestId: string, modeOverride?: MemoryDreamMode): BackgroundJob {
    const mode = modeOverride ?? this.getScheduleConfig(ownerDid).config.mode;
    const jobs = this.workspace.coordinator.jobs;
    const nowOverride = this.options.now ? this.options.now() : undefined;
    const cleanRequestId = requestId.trim();
    const idempotencyKey = `memory.dream:${cleanRequestId}`;
    const existingJob = jobs.findByIdempotencyKey(ownerDid, idempotencyKey);
    if (!existingJob) {
      const recentManualRuns = jobs.getRecentManualDreamRuns(ownerDid, MANUAL_DREAM_RATE_LIMIT_WINDOW_MS, nowOverride);
      if (recentManualRuns.length >= MANUAL_DREAM_MAX_RUNS_PER_24H) {
        throw new BackgroundJobError(
          'You can run manual memory cleanup up to twice every 24 hours. Automatic cleanup will continue on schedule.',
          'DREAM_RATE_LIMITED',
          429,
        );
      }
      if (recentManualRuns.some(entry => entry.requestId === cleanRequestId)) {
        throw new BackgroundJobError(
          'That manual memory cleanup request was already admitted. Start a new request to run another cleanup.',
          'DREAM_REQUEST_ALREADY_ADMITTED',
          409,
        );
      }
    }
    const job = this.workspace.submit(
      ownerDid,
      'memory.dream',
      { trigger: 'manual', force: true, mode },
      cleanRequestId,
      {
        channel: 'site',
        actorId: ownerDid,
      },
    );
    jobs.recordManualDreamRun(
      ownerDid,
      cleanRequestId,
      nowOverride,
      MANUAL_DREAM_RATE_LIMIT_WINDOW_MS,
      MANUAL_DREAM_MAX_RUNS_PER_24H,
    );
    return job;
  }

  /** Restores a dream-archived or dream-superseded memory back to active confirmed status. */
  async restoreMemory(ownerDid: string, memoryId: string): Promise<MemoryRecord> {
    const cleanId = memoryId.trim();
    if (!cleanId || cleanId.length > 200) {
      throw new JobExecutionError('INVALID_MEMORY_ID', 'Choose a valid memory to restore.', false);
    }
    const allRows = await this.workspace.capture.records(ownerDid, BRIAND_PROTOCOL_URI, 'memory');
    const found = allRows.find(row => row.id === cleanId);
    if (!found) throw new JobExecutionError('MEMORY_NOT_FOUND', 'That memory could not be found.', false);

    const foundData = found.data as Record<string, unknown>;
    const purgeRows = await this.workspace.capture
      .records(ownerDid, BRIAND_PROTOCOL_URI, 'purge')
      .catch(() => [] as BackgroundDataRecord[]);
    if (
      foundData.status === 'hidden' ||
      (await isPurgedOrForgotten('memory', cleanId, {
        isForgotten: id => Boolean(id && this.workspace.coordinator.jobs.isForgottenSource(ownerDid, id)),
        suppressed: suppressedDigestsFromPurgeRows(purgeRows),
      }))
    ) {
      throw new JobExecutionError('MEMORY_HIDDEN', 'Hidden or forgotten memories cannot be restored.', false);
    }

    const nowIso = new Date(this.now()).toISOString();
    const foundConsolidationId = typeof foundData.consolidationId === 'string' ? foundData.consolidationId : undefined;
    const foundSupersededById = typeof foundData.supersededById === 'string' ? foundData.supersededById : undefined;
    for (const successor of allRows) {
      const succData = successor.data as Record<string, unknown>;
      if (
        successor.id === cleanId ||
        succData.status === 'hidden' ||
        succData.status === 'unreviewed' ||
        succData.supersedesId !== cleanId
      ) {
        continue;
      }
      const { supersedesId: _s, ...succRest } = succData;
      const isDreamReplacement =
        (Boolean(foundConsolidationId) && succData.consolidationId === foundConsolidationId) ||
        successor.id === foundSupersededById;
      const { id: _succId, ...succPayload } = normalizeMemoryRecord({
        ...succRest,
        id: successor.id,
        ...(isDreamReplacement
          ? { status: 'superseded', supersededById: cleanId, effectiveUntil: nowIso, archiveReason: 'reconciled' }
          : {}),
        updatedAt: nowIso,
      } as MemoryRecord);
      await this.commitMemory(
        ownerDid,
        succPayload,
        `dream-restore-unlink:${cleanId}:${successor.id}:${successor.dataCid.slice(0, 16)}`,
        successor,
        undefined,
        'MEMORY_RESTORE_UNCONFIRMED',
        'The DWN did not confirm updating the superseding memory.',
      );
    }

    const { supersededById: _s, effectiveUntil: _e, archiveReason: _a, ...rest } = foundData;
    const restored = normalizeMemoryRecord({
      ...rest,
      id: found.id,
      status: 'confirmed',
      updatedAt: nowIso,
    } as MemoryRecord);
    const { id: _id, ...payload } = restored;
    await this.commitMemory(
      ownerDid,
      payload,
      `dream-restore:${found.id}:${found.dataCid.slice(0, 16)}`,
      found,
      undefined,
      'MEMORY_RESTORE_UNCONFIRMED',
      'The DWN did not confirm restoring this memory.',
    );
    this.workspace.coordinator.jobs.recordOwnerActivity(ownerDid, this.now());
    return restored;
  }

  private checkGate(owner: string, jobId: string, startedMs: number, force: boolean): JobOutcome | null {
    if (!this.workspace.inference) return skipOutcome('inference_unavailable', 'Inference is not configured.');
    if (force) return null;
    const otherWaiting = this.workspace.coordinator.jobs
      .list(owner, { kind: 'memory.dream', activeOnly: true, limit: 10 })
      .some(job => job.id !== jobId && job.status === 'waiting_permission');
    if (otherWaiting) {
      return skipOutcome('awaiting_permission', 'Waiting for wallet access on a previous consolidation.');
    }
    const activity = this.workspace.coordinator.jobs.getOwnerActivity(owner);
    const quietSweepDue = activity.lastDreamAt > 0 && startedMs - activity.lastDreamAt >= QUIET_SWEEP_INTERVAL_MS;
    const previousRunIncomplete =
      activity.dreamMeta?.lastStatus === 'skipped' || activity.dreamMeta?.lastStatus === 'failed';
    if (
      activity.lastDreamAt > 0 &&
      activity.lastActivityAt <= activity.lastDreamAt &&
      !quietSweepDue &&
      !previousRunIncomplete
    ) {
      return skipOutcome('no_new_activity', 'No new conversations or memory changes since the last consolidation.');
    }
    return null;
  }

  /** Executes a periodic or manual memory consolidation ("dreaming") cycle. */
  async run(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    const traceId = context.lease.job.id;
    const existingCtx = getMeteringContext();
    if (existingCtx?.category === 'dream' && existingCtx.taskId === traceId) {
      return this.executeDreamRun(raw, context);
    }
    return runWithMeteringContext({ taskId: traceId, category: 'dream', singleCall: false }, () =>
      this.executeDreamRun(raw, context),
    );
  }

  private async executeDreamRun(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    const startedMs = this.now();
    const owner = context.lease.ownerDid;
    const input = isRecord(raw) ? raw : {};
    const trigger: 'schedule' | 'manual' = input.trigger === 'manual' ? 'manual' : 'schedule';
    const force = input.force === true || trigger === 'manual';
    const scheduleCfg = this.getScheduleConfig(owner).config;
    const effectiveMode: MemoryDreamMode =
      input.mode === 'review' || input.mode === 'auto' ? input.mode : scheduleCfg.mode;
    const jobId = context.lease.job.id;

    // Phase 0: $0 Gateway-Side Idle & Credit Gate (ZERO worker wakeups!)
    const skipped = this.checkGate(owner, jobId, startedMs, force);
    if (skipped) return skipped;

    const priorTraceId = this.workspace.coordinator.jobs.getOwnerActivity(owner).dreamMeta?.lastTraceId;
    const attempt = Math.max(1, context.lease.job.attempts ?? 1);
    const journalTraceId =
      attempt > 1 && (priorTraceId === jobId || priorTraceId?.startsWith(`${jobId}:attempt-`))
        ? `${jobId}:attempt-${attempt}`
        : jobId;

    context.checkpoint('gathering', { trigger, mode: effectiveMode });

    // Phase 1: Purge-Safe Gather of memories & read-only structured records
    const [purgeRows, rawMemoryRows, status] = await Promise.all([
      this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'purge', context),
      this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory', context),
      this.workspace.data(owner, { operation: 'status' }, context),
    ]);
    const memoryRowById = new Map(rawMemoryRows.map(row => [row.id, row]));
    const parsedMemories = rawMemoryRows.map(row =>
      normalizeMemoryRecord({ ...row.data, id: row.id } as unknown as MemoryRecord),
    );
    const visibleMemories = (
      await filterActiveOwnerMemories(parsedMemories, {
        suppressedDigests: suppressedDigestsFromPurgeRows(purgeRows),
        isForgotten: id => Boolean(id && this.workspace.coordinator.jobs.isForgottenSource(owner, id)),
      })
    ).filter(mem => mem.status !== 'hidden' && !detectCredentialLeak(mem.content).leaked);

    const snapshots = await readAuthorizedCollectionSnapshots(this.workspace, {
      owner,
      context,
      authorizedModules: status.modules ?? [],
      maxModules: 8,
      maxPathsPerModule: 2,
      maxRecordsPerPath: 15,
      maxFieldsPerRecord: 8,
      maxStringLength: 160,
    });
    const structuredSummaries: StructuredSummary[] = snapshots.flatMap(s =>
      s.records.map(r => ({
        module: s.module,
        label: s.label,
        path: s.path,
        recordId: r.id,
        title: r.title,
        summary: r.data,
      })),
    );

    const nowIso = new Date(this.now()).toISOString();
    const activeById = new Map<string, MemoryRecord>(visibleMemories.filter(isActiveMemory).map(m => [m.id, { ...m }]));
    const seenActiveContent = new Set([...activeById.values()].map(m => normalizeText(m.content)));
    let didMutateMemory = false;
    const write: DreamContext['write'] = async (payload, operationId, existingId) => {
      const existingRow = existingId ? memoryRowById.get(existingId) : undefined;
      if (existingId && !existingRow) return null;
      const committed = await this.commitMemory(owner, payload, operationId, existingRow, context);
      didMutateMemory = true;
      const id = committed.recordId;
      const record: MemoryRecord = { ...payload, id };
      memoryRowById.set(id, {
        ...(existingRow ?? { id, module: BRIAND_PROTOCOL_URI, path: 'memory', contextId: id, createdAt: nowIso }),
        data: payload as unknown as Record<string, unknown>,
        dataCid: committed.dataCid ?? existingRow?.dataCid ?? '',
        updatedAt: nowIso,
      });
      if (payload.status === 'superseded') activeById.delete(id);
      else {
        activeById.set(id, record);
        seenActiveContent.add(normalizeText(payload.content));
      }
      return record;
    };
    const dream: DreamContext = {
      owner,
      traceId: jobId,
      nowIso,
      effectiveMode,
      jobContext: context,
      inference: this.workspace.inference!,
      activeById,
      seenActiveContent,
      actions: [],
      screenText: text => this.screenText(owner, text, context.signal),
      write,
      archive: async (memory, opts, operationId) => {
        const { id: _id, ...rest } = memory;
        return Boolean(
          await write(
            {
              ...rest,
              status: 'superseded',
              ...(opts.supersededById ? { supersededById: opts.supersededById } : {}),
              effectiveUntil: opts.effectiveUntil ?? nowIso,
              archiveReason: opts.reason,
              consolidationId: jobId,
              lastConsolidatedAt: nowIso,
              updatedAt: nowIso,
            },
            operationId,
            memory.id,
          ),
        );
      },
    };

    const formatActionParts = (applied: number, review: number): string[] => [
      ...(applied ? [`${applied} update${applied === 1 ? '' : 's'} applied`] : []),
      ...(review ? [`${review} item${review === 1 ? '' : 's'} ready for review`] : []),
    ];
    const finishWithTrace = async (opts: {
      status: 'completed' | 'skipped' | 'failed';
      skipReason?: string;
      summary: string;
      model?: string;
      usage?: MemoryDreamTrace['usage'];
      error?: MemoryDreamTrace['error'];
      applied: number;
      review: number;
    }): Promise<JobOutcome> => {
      const finishedMs = this.now();
      const base = {
        status: opts.status,
        ...(opts.skipReason ? { skipReason: opts.skipReason } : {}),
        traceId: journalTraceId,
        mode: effectiveMode,
        trigger,
        conversationsScanned: 0,
        memoriesScanned: visibleMemories.length,
        recordsScanned: structuredSummaries.length,
        summary: opts.summary,
      };
      const dreamTrace: MemoryDreamTrace = {
        schemaVersion: 1,
        kind: 'memory.dream',
        ...base,
        actions: dream.actions,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.usage ? { usage: opts.usage } : {}),
        ...(opts.error ? { error: opts.error } : {}),
        durationMs: Math.max(0, finishedMs - startedMs),
        createdAt: nowIso,
        updatedAt: new Date(finishedMs).toISOString(),
      };
      const traceContext: JobExecutionContext =
        context.deadlineExceeded?.() && context.cleanupSignal && context.assertLeaseActive
          ? {
              ...context,
              signal: context.cleanupSignal,
              assertActive: context.assertLeaseActive,
            }
          : context;
      await writeTraceBestEffort(this.workspace, owner, dreamTrace, traceContext);
      this.workspace.coordinator.jobs.recordDreamCompleted(owner, finishedMs, {
        lastDreamAt: nowIso,
        lastTraceId: journalTraceId,
        lastStatus: opts.status,
        lastSummary: opts.summary,
      });
      return { result: { ...base, appliedCount: opts.applied, reviewCount: opts.review } };
    };

    let passB: Awaited<ReturnType<typeof runReconciliation>>;
    try {
      // Deterministic Pre-Pass: Archive explicitly expired time-bounded facts
      for (const mem of [...activeById.values()]) {
        const expMs = mem.expiresAt ? Date.parse(mem.expiresAt) : Number.NaN;
        if (!Number.isFinite(expMs) || expMs > startedMs || !memoryRowById.has(mem.id)) continue;
        const expDay = mem.expiresAt!.slice(0, 10);
        await archiveOrStage(dream, mem, {
          opId: `dream:${jobId}:expire:${mem.id}`,
          reason: `Time-bounded fact expired on ${expDay}.`,
          reviewReason: `Time-bounded fact expired on ${expDay}; awaiting review.`,
          effectiveUntil: mem.expiresAt,
        });
      }

      // Reconciliation Pass
      passB = await runReconciliation(dream, structuredSummaries);
    } catch (error) {
      const appliedCount = dream.actions.filter(a => a.applied).length;
      const reviewCount = dream.actions.length - appliedCount;
      const hasMutations = appliedCount > 0 || didMutateMemory;
      if (
        error instanceof EntitlementError &&
        (error.code === 'DREAM_SAFETY_CAP_REACHED' || error.code === 'AI_PLAN_EXPIRED')
      ) {
        const pauseSummary =
          error.code === 'AI_PLAN_EXPIRED'
            ? 'Memory consolidation paused because your Private AI plan has expired.'
            : 'Memory consolidation paused for this run; it will continue on the next scheduled run.';
        if (hasMutations) {
          const parts = formatActionParts(appliedCount, reviewCount);
          const partialSummary = parts.length ? `${parts.join(', ')} before pausing. ${pauseSummary}` : pauseSummary;
          return finishWithTrace({
            status: 'skipped',
            skipReason: 'deferred',
            summary: partialSummary,
            model: dream.modelUsed,
            usage: dream.usage,
            applied: appliedCount,
            review: reviewCount,
          });
        }
        return skipOutcome('deferred', pauseSummary);
      }
      if (hasMutations) {
        const isAppOwnedError = error instanceof EntitlementError || error instanceof JobExecutionError;
        const failureCode = isAppOwnedError ? error.code : describeFailure(error).code;
        const failureReason =
          isAppOwnedError && error.message.trim()
            ? error.message.trim()
            : 'Memory consolidation was interrupted by an error.';
        const parts = formatActionParts(appliedCount, reviewCount);
        const partialSummary = parts.length
          ? `${parts.join(', ')} before stopping. ${failureReason}`
          : `Memory changes were partially applied before stopping. ${failureReason}`;
        try {
          await finishWithTrace({
            status: 'failed',
            summary: partialSummary,
            model: dream.modelUsed,
            usage: dream.usage,
            error: { code: failureCode, message: failureReason },
            applied: appliedCount,
            review: reviewCount,
          });
        } catch {
          /* Best-effort partial trace recording must never mask the original failure. */
        }
      }
      throw error;
    }

    // Phase 3: Journal Trace + Gateway SQLite State Persistence
    const appliedCount = dream.actions.filter(a => a.applied).length;
    const reviewCount = dream.actions.length - appliedCount;
    const parts = formatActionParts(appliedCount, reviewCount);
    const summary = `${parts.length ? parts.join(', ') : 'All memories look consistent and up to date'} (${visibleMemories.length} memor${visibleMemories.length === 1 ? 'y' : 'ies'} checked).`;
    return finishWithTrace({
      status: 'completed',
      summary,
      model: passB.modelUsed,
      usage: passB.usage,
      applied: appliedCount,
      review: reviewCount,
    });
  }
}
