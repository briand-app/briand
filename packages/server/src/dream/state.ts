import type { BackgroundDataRecord } from '@briand/shared/background-data';
import type { BackgroundSchedule } from '@briand/shared/background-jobs';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import {
  DEFAULT_MEMORY_DREAM_CONFIG,
  type MemoryDreamConfig,
  type MemoryDreamMode,
  type MemoryDreamState,
} from '@briand/shared/memory';
import { ASSISTANT_PROTOCOL_URI, BRIAND_PROTOCOL_URI } from '@briand/shared/protocol';
import { isRecord } from '@briand/shared/record-schema';
import { reassembleTraceChunks, type MemoryDreamActionRecord, type MemoryDreamTrace } from '@briand/shared/traces';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { suppressedDigestsFromPurgeRows } from '../memory.js';
import { isPurgedOrForgotten, sanitizeConfig, sha256 } from './helpers.js';
import { DREAM_STATE_KEY, dreamScheduleId, type DreamStateRecord, type MemoryDreamOverview } from './types.js';

export function getScheduleConfig(
  workspace: BackgroundWorkspace,
  ownerDid: string,
): { schedule: BackgroundSchedule | null; config: MemoryDreamConfig } {
  const id = dreamScheduleId(ownerDid);
  const schedule = workspace.coordinator.jobs.listSchedules(ownerDid).find(item => item.id === id) ?? null;
  if (!schedule) return { schedule: null, config: { ...DEFAULT_MEMORY_DREAM_CONFIG } };
  const input = workspace.coordinator.jobs.getScheduleInput(ownerDid, id);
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

export async function readDreamState(
  workspace: BackgroundWorkspace,
  ownerDid: string,
  context?: JobExecutionContext,
): Promise<DreamStateRecord> {
  const rows = await workspace.capture.records(ownerDid, BRIAND_PROTOCOL_URI, 'opReceipt', context, {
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
      ...(typeof raw.watermarkAt === 'string' ? { watermarkAt: raw.watermarkAt } : {}),
      ...(Array.isArray(raw.watermarkSeenIds)
        ? {
            watermarkSeenIds: raw.watermarkSeenIds
              .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
              .slice(0, 200),
          }
        : {}),
      ...(typeof raw.lastDreamAt === 'string' ? { lastDreamAt: raw.lastDreamAt } : {}),
      ...(typeof raw.lastTraceId === 'string' ? { lastTraceId: raw.lastTraceId } : {}),
      ...(typeof raw.lastStatus === 'string' ? { lastStatus: raw.lastStatus as MemoryDreamState['lastStatus'] } : {}),
      ...(typeof raw.lastSummary === 'string' ? { lastSummary: raw.lastSummary } : {}),
    },
  };
}

export async function writeDreamState(
  workspace: BackgroundWorkspace,
  ownerDid: string,
  state: MemoryDreamState,
  operationId: string,
  now: () => number,
  context?: JobExecutionContext,
  known?: BackgroundDataRecord | null,
): Promise<void> {
  const nowIso = new Date(now()).toISOString();
  await workspace.capture.upsertModule(
    ownerDid,
    BRIAND_PROTOCOL_URI,
    'opReceipt',
    DREAM_STATE_KEY,
    { key: DREAM_STATE_KEY, value: state, updatedAt: nowIso },
    operationId,
    context,
    known,
  );
}

export async function updateDreamSchedule(
  workspace: BackgroundWorkspace,
  ownerDid: string,
  rawConfig: Partial<MemoryDreamConfig>,
  now: () => number,
): Promise<{ schedule: BackgroundSchedule; config: MemoryDreamConfig }> {
  const current = getScheduleConfig(workspace, ownerDid).config;
  const config = sanitizeConfig({ ...current, ...rawConfig }, current);
  const id = dreamScheduleId(ownerDid);
  // Keep schedule payload completely free of conversation/memory IDs so forgetSources() never deletes it.
  const schedule = workspace.coordinator.jobs.upsertSchedule({
    ownerDid,
    id,
    kind: 'memory.dream',
    title: 'Consolidate memories',
    input: { trigger: 'schedule', mode: config.mode },
    intervalMs: config.intervalHours * 60 * 60 * 1000,
    enabled: config.enabled,
  });
  // Mirror config to encrypted DWN state best-effort if worker session is active.
  try {
    const existing = await readDreamState(workspace, ownerDid);
    const nextState: MemoryDreamState = {
      schemaVersion: 1,
      ...(existing.state ?? {}),
      config,
    };
    await writeDreamState(workspace, ownerDid, nextState, `dream-config:${now()}`, now, undefined, existing.record);
  } catch {
    /* Worker may be sleeping or not yet connected; Gateway SQLite schedule remains authoritative. */
  }
  return { schedule, config };
}

export async function getDreamOverview(
  workspace: BackgroundWorkspace,
  ownerDid: string,
  ensureDefaultSchedule: (ownerDid: string) => BackgroundSchedule,
): Promise<MemoryDreamOverview> {
  const { schedule, config } = getScheduleConfig(workspace, ownerDid);
  const activeJob =
    workspace.coordinator.jobs.list(ownerDid, { kind: 'memory.dream', activeOnly: true, limit: 5 })[0] ?? null;
  try {
    const [{ state }, traceRows, purgeRows, memoryRows] = await Promise.all([
      readDreamState(workspace, ownerDid),
      workspace.capture.records(ownerDid, BRIAND_PROTOCOL_URI, 'trace'),
      workspace.capture.records(ownerDid, DATA_PROTOCOL_URI, 'purge').catch(() => [] as BackgroundDataRecord[]),
      workspace.capture
        .records(ownerDid, ASSISTANT_PROTOCOL_URI, 'memory')
        .catch(() => null as BackgroundDataRecord[] | null),
    ]);
    // Backfill default schedule for existing connected sessions that predate periodic dreaming
    // without overriding any explicit user preference (ensureDefaultSchedule is a no-op if present).
    let effectiveSchedule = schedule;
    if (!effectiveSchedule) {
      try {
        effectiveSchedule = ensureDefaultSchedule(ownerDid);
      } catch {
        /* Best-effort schedule backfill. */
      }
    }
    const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
    const liveMemoryIds = memoryRows ? new Set(memoryRows.map(row => row.id)) : null;
    const isForgotten = (id?: string) => Boolean(id && workspace.coordinator.jobs.isForgottenSource(ownerDid, id));
    const digestCache = new Map<string, boolean>();

    const traces = reassembleTraceChunks(traceRows.map(row => ({ ...row.data, id: row.id })));
    const rawJournals = traces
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
