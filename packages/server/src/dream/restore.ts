import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { JobExecutionError } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { suppressedDigestsFromPurgeRows } from '../memory.js';
import { isPurgedOrForgotten } from './helpers.js';

/** Restores a dream-archived or dream-superseded memory back to active confirmed status. */
export async function restoreDreamMemory(
  workspace: BackgroundWorkspace,
  ownerDid: string,
  memoryId: string,
  now: () => number,
): Promise<MemoryRecord> {
  const cleanId = memoryId.trim();
  if (!cleanId || cleanId.length > 200) {
    throw new JobExecutionError('INVALID_MEMORY_ID', 'Choose a valid memory to restore.', false);
  }
  const allRows =
    (
      await workspace.data(ownerDid, {
        operation: 'query',
        module: ASSISTANT_PROTOCOL_URI,
        path: 'memory',
      })
    ).records ?? [];
  const found = allRows.find(row => row.id === cleanId);
  if (!found) {
    throw new JobExecutionError('MEMORY_NOT_FOUND', 'That memory could not be found.', false);
  }
  const foundData = found.data as Record<string, unknown>;
  const isForgotten = (id?: string) => Boolean(id && workspace.coordinator.jobs.isForgottenSource(ownerDid, id));
  if (foundData.status === 'hidden' || isForgotten(cleanId)) {
    throw new JobExecutionError('MEMORY_HIDDEN', 'Hidden or forgotten memories cannot be restored.', false);
  }
  const purgeRows = await workspace.capture
    .records(ownerDid, DATA_PROTOCOL_URI, 'purge')
    .catch(() => [] as BackgroundDataRecord[]);
  const suppressed = suppressedDigestsFromPurgeRows(purgeRows);
  if (await isPurgedOrForgotten('memory', cleanId, { isForgotten, suppressed })) {
    throw new JobExecutionError('MEMORY_HIDDEN', 'Hidden or forgotten memories cannot be restored.', false);
  }

  const nowIso = new Date(now()).toISOString();
  const foundConsolidationId = typeof foundData.consolidationId === 'string' ? foundData.consolidationId : undefined;
  const foundSupersededById = typeof foundData.supersededById === 'string' ? foundData.supersededById : undefined;

  // Clear incoming `supersedesId` links on effective (non-hidden, non-unreviewed) successors so
  // resolveMemorySet() does not re-mark the restored memory as superseded on the next read,
  // while leaving pending unreviewed proposals intact for owner review.
  const successors = allRows.filter(row => {
    if (row.id === cleanId) return false;
    const data = row.data as Record<string, unknown>;
    return data.status !== 'hidden' && data.status !== 'unreviewed' && data.supersedesId === cleanId;
  });
  for (const successor of successors) {
    const succData = successor.data as Record<string, unknown>;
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
    const committedSucc = await workspace.data(ownerDid, {
      operation: 'commit',
      module: ASSISTANT_PROTOCOL_URI,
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
  const committed = await workspace.data(ownerDid, {
    operation: 'commit',
    module: ASSISTANT_PROTOCOL_URI,
    path: 'memory',
    operationId: `dream-restore:${found.id}:${found.dataCid.slice(0, 16)}`,
    recordId: found.id,
    expectedDataCid: found.dataCid,
    data: payload,
  });
  if (!committed.committed) {
    throw new JobExecutionError('MEMORY_RESTORE_UNCONFIRMED', 'The DWN did not confirm restoring this memory.');
  }
  workspace.coordinator.jobs.recordOwnerActivity(ownerDid, now());
  return restored;
}
