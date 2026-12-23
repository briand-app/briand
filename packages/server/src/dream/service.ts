import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundSchedule } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  DEFAULT_MEMORY_DREAM_CONFIG,
  detectCredentialLeak,
  isActiveMemory,
  normalizeMemoryRecord,
  type MemoryArchiveReason,
  type MemoryDreamConfig,
  type MemoryDreamMode,
  type MemoryDreamState,
  type MemoryRecord,
} from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import { reassembleTraceChunks, type MemoryDreamActionRecord, type MemoryDreamTrace } from '@briand/shared/traces';
import { JobExecutionError, type JobExecutionContext, type JobOutcome } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { readAuthorizedCollectionSnapshots } from '../capture/index.js';
import { filterActiveOwnerMemories, suppressedDigestsFromPurgeRows } from '../memory.js';
import { isGuardedInference } from '../policy.js';
import type { SafetyChecker } from '../safety-classifier.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { withUsageScope } from '../usage-meter.js';
import {
  isPurgedOrForgotten,
  MAX_PROMPT_BYTES,
  normalizeText,
  runReconciliation,
  sanitizeConfig,
  sha256,
  type DreamContext,
  type StructuredSummary,
} from './reconcile.js';

export { MAX_PROMPT_BYTES };

const DREAM_STATE_KEY = 'memory:dream-state';
export const MIN_DREAM_CREDITS_MICROS = 150_000;
const QUIET_SWEEP_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STRUCTURED_MODULES = 8;
const MAX_RECORDS_PER_MODULE = 15;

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
  /** Optional credit-floor check on Gateway before waking BriandWorkerDO (returns false to skip at $0). */
  canRunDream?: (ownerDid: string) => boolean;
  now?: () => number;
}

export class DreamMemoryLedger {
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
        module: BRIAND_PROTOCOL_URI,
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
      module: BRIAND_PROTOCOL_URI,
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
    this.seenActiveContent.add(normalizeText(payload.content));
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

  private getScheduleConfig(ownerDid: string): { schedule: BackgroundSchedule | null; config: MemoryDreamConfig } {
    const id = dreamScheduleId(ownerDid);
    const schedule = this.workspace.coordinator.jobs.listSchedules(ownerDid).find(item => item.id === id) ?? null;
    if (!schedule) return { schedule: null, config: { ...DEFAULT_MEMORY_DREAM_CONFIG } };
    const input = this.workspace.coordinator.jobs.getScheduleInput(ownerDid, id);
    const mode: MemoryDreamMode = isRecord(input) && input.mode === 'review' ? 'review' : 'auto';
    return {
      schedule,
      config: {
        enabled: schedule.enabled,
        intervalHours: Math.max(1, Math.round(schedule.intervalMs / (60 * 60 * 1000))),
        mode,
      },
    };
  }

  private async readDreamState(
    ownerDid: string,
    context?: JobExecutionContext,
  ): Promise<{ record: BackgroundDataRecord | null; state: MemoryDreamState | null }> {
    const rows = await this.workspace.capture.records(ownerDid, BRIAND_PROTOCOL_URI, 'opReceipt', context, {
      key: sha256(DREAM_STATE_KEY),
    });
    const row = rows[0] ?? null;
    if (!row || !isRecord(row.data) || !isRecord(row.data.value)) return { record: row, state: null };
    const raw = row.data.value as Record<string, unknown>;
    return {
      record: row,
      state: {
        schemaVersion: 1,
        config: sanitizeConfig(raw.config),
        ...(typeof raw.lastDreamAt === 'string' ? { lastDreamAt: raw.lastDreamAt } : {}),
        ...(typeof raw.lastTraceId === 'string' ? { lastTraceId: raw.lastTraceId } : {}),
        ...(typeof raw.lastStatus === 'string' ? { lastStatus: raw.lastStatus as MemoryDreamState['lastStatus'] } : {}),
        ...(typeof raw.lastSummary === 'string' ? { lastSummary: raw.lastSummary } : {}),
      },
    };
  }

  private async writeDreamState(
    ownerDid: string,
    state: MemoryDreamState,
    operationId: string,
    context?: JobExecutionContext,
    known?: BackgroundDataRecord | null,
  ): Promise<void> {
    await this.workspace.capture.upsertModule(
      ownerDid,
      BRIAND_PROTOCOL_URI,
      'opReceipt',
      DREAM_STATE_KEY,
      { key: DREAM_STATE_KEY, value: state, updatedAt: new Date(this.now()).toISOString() },
      operationId,
      context,
      known,
    );
  }

  /** Ensures the owner has a default 12h memory dreaming schedule without overriding explicit settings. */
  ensureDefaultSchedule(ownerDid: string): BackgroundSchedule {
    return this.workspace.coordinator.jobs.ensureSchedule({
      ownerDid,
      id: dreamScheduleId(ownerDid),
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
    const current = this.getScheduleConfig(ownerDid).config;
    const config = sanitizeConfig({ ...current, ...rawConfig }, current);
    const schedule = this.workspace.coordinator.jobs.upsertSchedule({
      ownerDid,
      id: dreamScheduleId(ownerDid),
      kind: 'memory.dream',
      title: 'Consolidate memories',
      input: { trigger: 'schedule', mode: config.mode },
      intervalMs: config.intervalHours * 60 * 60 * 1000,
      enabled: config.enabled,
    });
    try {
      const existing = await this.readDreamState(ownerDid);
      await this.writeDreamState(
        ownerDid,
        { schemaVersion: 1, ...(existing.state ?? {}), config },
        `dream-config:${this.now()}`,
        undefined,
        existing.record,
      );
    } catch {
      /* Worker may be sleeping or not yet connected; Gateway SQLite schedule remains authoritative. */
    }
    return { schedule, config };
  }

  async getOverview(ownerDid: string): Promise<MemoryDreamOverview> {
    const { schedule, config } = this.getScheduleConfig(ownerDid);
    const activeJob =
      this.workspace.coordinator.jobs.list(ownerDid, { kind: 'memory.dream', activeOnly: true, limit: 5 })[0] ?? null;
    try {
      const [{ state }, traceRows, purgeRows, memoryRows] = await Promise.all([
        this.readDreamState(ownerDid),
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
      const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
      const liveMemoryIds = memoryRows ? new Set(memoryRows.map(row => row.id)) : null;
      const isForgotten = (id?: string) =>
        Boolean(id && this.workspace.coordinator.jobs.isForgottenSource(ownerDid, id));
      const digestCache = new Map<string, boolean>();
      const rawJournals = reassembleTraceChunks(traceRows.map(row => ({ ...row.data, id: row.id })))
        .filter((trace): trace is MemoryDreamTrace => trace.kind === 'memory.dream')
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
          let forgotten = false;
          for (const refId of refIds) {
            if (
              await isPurgedOrForgotten('memory', refId, {
                isForgotten,
                suppressed,
                liveIds: liveMemoryIds,
                digestCache,
              })
            ) {
              forgotten = true;
              break;
            }
          }
          if (!forgotten) visibleActions.push(action);
        }
        journals.push({ ...journal, actions: visibleActions });
      }
      return {
        schedule: effectiveSchedule,
        config: state?.config ? sanitizeConfig({ ...state.config, ...config }) : config,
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
    return this.workspace.submit(ownerDid, 'memory.dream', { trigger: 'manual', force: true, mode }, requestId, {
      channel: 'site',
      actorId: ownerDid,
    });
  }

  /** Restores a dream-archived or dream-superseded memory back to active confirmed status. */
  async restoreMemory(ownerDid: string, memoryId: string): Promise<MemoryRecord> {
    const cleanId = memoryId.trim();
    if (!cleanId || cleanId.length > 200) {
      throw new JobExecutionError('INVALID_MEMORY_ID', 'Choose a valid memory to restore.', false);
    }
    const allRows = await this.workspace.capture.records(ownerDid, BRIAND_PROTOCOL_URI, 'memory');
    const found = allRows.find(row => row.id === cleanId);
    if (!found) {
      throw new JobExecutionError('MEMORY_NOT_FOUND', 'That memory could not be found.', false);
    }
    const foundData = found.data as Record<string, unknown>;
    const isForgotten = (id?: string) => Boolean(id && this.workspace.coordinator.jobs.isForgottenSource(ownerDid, id));
    if (foundData.status === 'hidden' || isForgotten(cleanId)) {
      throw new JobExecutionError('MEMORY_HIDDEN', 'Hidden or forgotten memories cannot be restored.', false);
    }
    const purgeRows = await this.workspace.capture
      .records(ownerDid, BRIAND_PROTOCOL_URI, 'purge')
      .catch(() => [] as BackgroundDataRecord[]);
    if (
      await isPurgedOrForgotten('memory', cleanId, {
        isForgotten,
        suppressed: suppressedDigestsFromPurgeRows(purgeRows),
      })
    ) {
      throw new JobExecutionError('MEMORY_HIDDEN', 'Hidden or forgotten memories cannot be restored.', false);
    }

    const nowIso = new Date(this.now()).toISOString();
    const foundConsolidationId = typeof foundData.consolidationId === 'string' ? foundData.consolidationId : undefined;
    const foundSupersededById = typeof foundData.supersededById === 'string' ? foundData.supersededById : undefined;
    for (const successor of allRows) {
      if (successor.id === cleanId) continue;
      const succData = successor.data as Record<string, unknown>;
      if (succData.status === 'hidden' || succData.status === 'unreviewed' || succData.supersedesId !== cleanId) {
        continue;
      }
      const { supersedesId: _supersedesId, ...succRest } = succData;
      const isDreamReplacement =
        (Boolean(foundConsolidationId) && succData.consolidationId === foundConsolidationId) ||
        successor.id === foundSupersededById;
      const updatedSucc = normalizeMemoryRecord({
        ...succRest,
        id: successor.id,
        ...(isDreamReplacement
          ? {
              status: 'superseded' as const,
              supersededById: cleanId,
              effectiveUntil: nowIso,
              archiveReason: 'reconciled' as const,
            }
          : {}),
        updatedAt: nowIso,
      } as MemoryRecord);
      const { id: _succId, ...succPayload } = updatedSucc;
      const committedSucc = await this.workspace.data(ownerDid, {
        operation: 'commit',
        module: BRIAND_PROTOCOL_URI,
        path: 'memory',
        operationId: `dream-restore-unlink:${cleanId}:${successor.id}:${successor.dataCid.slice(0, 16)}`,
        recordId: successor.id,
        expectedDataCid: successor.dataCid,
        data: succPayload,
      });
      if (!committedSucc.committed) {
        throw new JobExecutionError(
          'MEMORY_RESTORE_UNCONFIRMED',
          'The DWN did not confirm updating the superseding memory.',
        );
      }
    }

    const {
      supersededById: _supersededById,
      effectiveUntil: _effectiveUntil,
      archiveReason: _archiveReason,
      ...rest
    } = foundData;
    const restored = normalizeMemoryRecord({
      ...rest,
      id: found.id,
      status: 'confirmed',
      updatedAt: nowIso,
    } as MemoryRecord);
    const { id: _id, ...payload } = restored;
    const committed = await this.workspace.data(ownerDid, {
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path: 'memory',
      operationId: `dream-restore:${found.id}:${found.dataCid.slice(0, 16)}`,
      recordId: found.id,
      expectedDataCid: found.dataCid,
      data: payload,
    });
    if (!committed.committed) {
      throw new JobExecutionError('MEMORY_RESTORE_UNCONFIRMED', 'The DWN did not confirm restoring this memory.');
    }
    this.workspace.coordinator.jobs.recordOwnerActivity(ownerDid, this.now());
    return restored;
  }

  private checkGate(owner: string, traceId: string, startedMs: number, force: boolean): JobOutcome | null {
    if (!this.workspace.inference) {
      return {
        result: { status: 'skipped', skipReason: 'inference_unavailable', summary: 'Inference is not configured.' },
      };
    }
    if (force) return null;
    if (this.options.canRunDream && !this.options.canRunDream(owner)) {
      return {
        result: {
          status: 'skipped',
          skipReason: 'low_credits',
          summary: 'Skipped automatic consolidation to preserve remaining AI credits.',
        },
      };
    }
    const otherWaiting = this.workspace.coordinator.jobs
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
    const activity = this.workspace.coordinator.jobs.getOwnerActivity(owner);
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

  /** Executes a periodic or manual memory consolidation ("dreaming") cycle. */
  async run(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    const startedMs = this.now();
    const owner = context.lease.ownerDid;
    const input = isRecord(raw) ? raw : {};
    const trigger: 'schedule' | 'manual' = input.trigger === 'manual' ? 'manual' : 'schedule';
    const force = input.force === true || trigger === 'manual';
    const scheduleCfg = this.getScheduleConfig(owner).config;
    const explicitMode = input.mode === 'review' || input.mode === 'auto';
    const requestedMode: MemoryDreamMode =
      input.mode === 'review' ? 'review' : input.mode === 'auto' ? 'auto' : scheduleCfg.mode;
    const traceId = context.lease.job.id;

    // Phase 0: $0 Gateway-Side Idle & Credit Gate (ZERO worker wakeups!)
    const skipped = this.checkGate(owner, traceId, startedMs, force);
    if (skipped) return skipped;

    context.checkpoint('gathering', { trigger, mode: requestedMode });

    // Phase 1: Purge-Safe Gather of memories & read-only structured records
    const [{ record: stateRecord, state: prevState }, purgeRows, rawMemoryRows, status] = await Promise.all([
      this.readDreamState(owner, context),
      this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'purge', context),
      this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory', context),
      this.workspace.data(owner, { operation: 'status' }, context),
    ]);
    const effectiveMode: MemoryDreamMode = explicitMode ? requestedMode : (prevState?.config?.mode ?? scheduleCfg.mode);
    const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
    const isForgotten = (id?: string) => Boolean(id && this.workspace.coordinator.jobs.isForgottenSource(owner, id));
    const memoryRowById = new Map(rawMemoryRows.map(row => [row.id, row]));
    const parsedMemories = rawMemoryRows.map(row =>
      normalizeMemoryRecord({ ...row.data, id: row.id } as unknown as MemoryRecord),
    );
    const visibleMemories = (
      await filterActiveOwnerMemories(parsedMemories, { suppressedDigests: suppressed, isForgotten })
    ).filter(mem => mem.status !== 'hidden' && !detectCredentialLeak(mem.content).leaked);

    const snapshots = await readAuthorizedCollectionSnapshots(this.workspace, {
      owner,
      context,
      authorizedModules: status.modules ?? [],
      maxModules: MAX_STRUCTURED_MODULES,
      maxPathsPerModule: 2,
      maxRecordsPerPath: MAX_RECORDS_PER_MODULE,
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
    const ledger = new DreamMemoryLedger(
      this.workspace,
      this.options,
      owner,
      traceId,
      nowIso,
      context,
      memoryRowById,
      visibleMemories,
    );
    const dream: DreamContext = {
      owner,
      traceId,
      startedMs,
      nowIso,
      effectiveMode,
      trigger,
      jobContext: context,
      inference: this.workspace.inference!,
      ledger,
    };

    // Deterministic Pre-Pass: Archive explicitly expired time-bounded facts
    for (const mem of [...ledger.activeById.values()]) {
      if (!mem.expiresAt) continue;
      const expMs = Date.parse(mem.expiresAt);
      if (!Number.isFinite(expMs) || expMs > startedMs || !ledger.hasRow(mem.id)) continue;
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

    // Reconciliation Pass
    const passB = await runReconciliation(dream, structuredSummaries);

    // Phase 3: Journal Trace + State Persistence
    const appliedCount = ledger.actions.filter(a => a.applied).length;
    const reviewCount = ledger.actions.filter(a => !a.applied).length;
    const summaryParts: string[] = [];
    if (appliedCount > 0) summaryParts.push(`${appliedCount} update${appliedCount === 1 ? '' : 's'} applied`);
    if (reviewCount > 0) summaryParts.push(`${reviewCount} item${reviewCount === 1 ? '' : 's'} ready for review`);
    if (!summaryParts.length) summaryParts.push('All memories look consistent and up to date');
    const summary = `${summaryParts.join(', ')} (${visibleMemories.length} memor${visibleMemories.length === 1 ? 'y' : 'ies'} checked).`;

    const finishedMs = this.now();
    const dreamTrace: MemoryDreamTrace = {
      schemaVersion: 1,
      traceId,
      kind: 'memory.dream',
      status: 'completed',
      mode: effectiveMode,
      trigger,
      conversationsScanned: 0,
      memoriesScanned: visibleMemories.length,
      recordsScanned: structuredSummaries.length,
      actions: ledger.actions,
      summary,
      ...(passB.modelUsed ? { model: passB.modelUsed } : {}),
      ...(passB.usage ? { usage: passB.usage } : {}),
      durationMs: Math.max(0, finishedMs - startedMs),
      createdAt: nowIso,
      updatedAt: new Date(finishedMs).toISOString(),
    };
    await writeTraceBestEffort(this.workspace, owner, dreamTrace, context);

    // Re-read live dream-state before committing so a mid-run updateSchedule never hits 409.
    const live = await this.readDreamState(owner, context);
    const effectiveStateRecord = live.record ?? stateRecord;
    const liveScheduleCfg = this.getScheduleConfig(owner).config;
    const mergedConfig = live.state?.config
      ? { ...live.state.config, ...liveScheduleCfg }
      : { ...scheduleCfg, ...liveScheduleCfg };
    await this.writeDreamState(
      owner,
      {
        schemaVersion: 1,
        config: mergedConfig,
        lastDreamAt: nowIso,
        lastTraceId: traceId,
        lastStatus: 'completed',
        lastSummary: summary,
      },
      `dream-state:${traceId}:${sha256(effectiveStateRecord?.dataCid ?? 'init').slice(0, 12)}`,
      context,
      effectiveStateRecord,
    );
    this.workspace.coordinator.jobs.recordDreamCompleted(owner, finishedMs);

    return {
      result: {
        status: 'completed',
        traceId,
        mode: effectiveMode,
        trigger,
        conversationsScanned: 0,
        memoriesScanned: visibleMemories.length,
        recordsScanned: structuredSummaries.length,
        appliedCount,
        reviewCount,
        summary,
      },
    };
  }
}
