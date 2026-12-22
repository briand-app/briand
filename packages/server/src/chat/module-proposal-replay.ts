import { createHash } from 'node:crypto';
import { moduleFingerprintSource } from '@briand/shared/module-directory';
import { buildIdentityKey, prepareModuleIngestionBatch } from '@briand/shared/module-ingestion';
import {
  MODULE_PROPOSAL_WAIT_CODE,
  type ModuleProposalCheckpoint,
  type ModuleProposalIngestionOutcome,
  type ModuleProposalIngestionState,
} from '@briand/shared/module-proposal';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError, JobWaitError } from '../background-job-runner.js';
import type { CaptureInput } from '../capture-service.js';
import type { ChatSaveEntry, ModuleProposalReplayContext } from './types.js';

const PROPOSAL_INITIAL_CHUNK_KEY_RE = /^proposal-initial:([^:]+):chunk-\d+$/;
const MAX_INGESTION_CHUNK_STEPS = 64;

function recomputeIngestionCounts(ingestion: ModuleProposalIngestionState): void {
  const counts = { saved: 0, unchanged: 0, dismissed: 0, blocked: 0, rejected: 0, failed: 0 };
  for (const entry of ingestion.outcomes) counts[entry.status] += 1;
  ingestion.counts = counts;
}

function recordIngestionOutcome(ingestion: ModuleProposalIngestionState, entry: ModuleProposalIngestionOutcome): void {
  const idx = ingestion.outcomes.findIndex(o => o.type === entry.type && o.identityKey === entry.identityKey);
  if (idx >= 0) ingestion.outcomes[idx] = entry;
  else ingestion.outcomes.push(entry);
}

function addUniqueKey(map: Record<string, string[]>, typeName: string, key: string): void {
  const list = map[typeName] ?? (map[typeName] = []);
  if (!list.includes(key)) list.push(key);
}

/**
 * Scrubs raw row payloads and capture checkpoints from a settled proposal save entry so
 * dismissed or unused private records are never retained in the encrypted SQLite ledger.
 */
function scrubProposalSaveTask(saveTask: ChatSaveEntry): void {
  saveTask.input = {
    ...saveTask.input,
    candidates: undefined,
  };
  saveTask.checkpoint = undefined;
  if (saveTask.outcome && isRecord(saveTask.outcome.result) && Array.isArray(saveTask.outcome.result.records)) {
    saveTask.outcome = {
      ...saveTask.outcome,
      result: {
        ...saveTask.outcome.result,
        records: (saveTask.outcome.result.records as Array<Record<string, unknown>>).map(r => ({
          ...(typeof r.candidateId === 'string' ? { candidateId: r.candidateId } : {}),
          ...(typeof r.module === 'string' ? { module: r.module } : {}),
          ...(typeof r.path === 'string' ? { path: r.path } : {}),
          ...(typeof r.recordId === 'string' ? { recordId: r.recordId } : {}),
          ...(typeof r.contextId === 'string' ? { contextId: r.contextId } : {}),
          ...(typeof r.operation === 'string' ? { operation: r.operation } : {}),
          ...(typeof r.status === 'string' ? { status: r.status } : {}),
        })),
      },
    };
  }
}

async function verifyImportedProposal(
  ctx: ModuleProposalReplayContext,
  proposal: ModuleProposalCheckpoint,
): Promise<void> {
  const moduleUri = proposal.bundle.definition.module;
  ctx.noteStep('module-proposal-verify', `Verifying ${proposal.draft.title}`, 'running', 'verifying_private_module');
  // Refresh the directory directly from the worker and verify contract + access before any write.
  const refreshedDirectory = await ctx.refreshDirectory();
  const installed = refreshedDirectory.find(item => item.bundle.definition.module === moduleUri);
  if (!installed) {
    throw new JobExecutionError(
      'PROPOSAL_DEFINITION_MISSING',
      `The private collection "${proposal.draft.title}" was not found in your directory yet. Retry once syncing finishes.`,
      true,
    );
  }
  const liveContractHash = createHash('sha256').update(moduleFingerprintSource(installed.bundle)).digest('hex');
  if (liveContractHash !== proposal.contractHash) {
    throw new JobExecutionError(
      'PROPOSAL_CONTRACT_MISMATCH',
      `The stored definition for "${proposal.draft.title}" does not match the approved proposal contract.`,
      false,
    );
  }
  const accessCheck = await ctx.workspace.data(
    ctx.owner,
    { operation: 'check-access', module: moduleUri, access: 'write' },
    ctx.context,
  );
  if (!accessCheck.ready) {
    throw new JobWaitError(
      'waiting_permission',
      'CAPTURE_MODULE_ACCESS_REQUIRED',
      `Allow ${proposal.draft.title} access in your Enbox wallet to continue.`,
      { permissionRequest: { modules: [moduleUri], access: 'write' }, moduleProposal: proposal.summary },
    );
  }
  ctx.noteStep('module-proposal-verify', `Verified ${proposal.draft.title}`, 'completed', 'verifying_private_module');
}

async function reconcileProposalSaveTask(
  ctx: ModuleProposalReplayContext,
  proposal: ModuleProposalCheckpoint,
  ingestion: ModuleProposalIngestionState,
  chunkKey: string,
  chunkType: string,
): Promise<void> {
  const saveTask = ctx.state.saves?.[chunkKey];
  if (!saveTask?.outcome) return;
  const savedCandidates = saveTask.input.candidates ?? [];
  if (!savedCandidates.length) {
    scrubProposalSaveTask(saveTask);
    return;
  }
  const outcomeRecords =
    isRecord(saveTask.outcome.result) && Array.isArray(saveTask.outcome.result.records)
      ? (saveTask.outcome.result.records as Array<{
          candidateId?: string;
          recordId?: string;
          status?: string;
        }>)
      : [];
  const chunkTypeDef = proposal.draft.types.find(t => t.name === chunkType);
  if (!chunkTypeDef) return;
  const expectedSavedIds = outcomeRecords
    .filter((r): r is { candidateId?: string; recordId: string; status: 'saved' } =>
      Boolean(r && r.status === 'saved' && typeof r.recordId === 'string' && r.recordId.length > 0),
    )
    .map(r => r.recordId);

  const moduleUri = proposal.bundle.definition.module;
  let liveAfter = await ctx.workspace.capture.records(ctx.owner, moduleUri, chunkType, ctx.context);
  let liveById = new Map(liveAfter.map(r => [r.id, r]));
  // Absorb a transient empty or stale readback right after confirmed writes before settling.
  for (let attempt = 0; attempt < 2 && expectedSavedIds.some(id => !liveById.has(id)); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)));
    liveAfter = await ctx.workspace.capture.records(ctx.owner, moduleUri, chunkType, ctx.context);
    liveById = new Map(liveAfter.map(r => [r.id, r]));
  }
  if (expectedSavedIds.some(id => !liveById.has(id))) {
    // Preserve the settled saveTask and retry cleanly rather than falsely claiming 0 saved
    // or poisoning failedKeysByType on a transient DWN read lag.
    throw new JobExecutionError(
      'PROPOSAL_READBACK_PENDING',
      `Saved records for ${chunkType} have not appeared in decrypted readback yet; retrying verification.`,
      true,
    );
  }

  for (let idx = 0; idx < savedCandidates.length; idx++) {
    const cand = savedCandidates[idx];
    const stagedIdKey = buildIdentityKey(chunkTypeDef, cand.data) ?? `idx:${idx}`;
    const rec = outcomeRecords[idx];
    if (rec?.status === 'saved' || rec?.status === 'duplicate') {
      const confirmed = rec.recordId ? liveById.get(rec.recordId) : undefined;
      const liveIdKey = confirmed ? (buildIdentityKey(chunkTypeDef, confirmed.data) ?? stagedIdKey) : stagedIdKey;
      addUniqueKey(ingestion.completedKeysByType, chunkType, stagedIdKey);
      if (liveIdKey !== stagedIdKey) {
        addUniqueKey(ingestion.completedKeysByType, chunkType, liveIdKey);
      }
      recordIngestionOutcome(ingestion, {
        type: chunkType,
        identityKey: liveIdKey,
        status: rec.status === 'saved' ? 'saved' : 'unchanged',
        recordId: rec.recordId,
        operationId: rec.candidateId,
      });
    } else if (rec?.status === 'disabled') {
      addUniqueKey(ingestion.failedKeysByType, chunkType, stagedIdKey);
      recordIngestionOutcome(ingestion, {
        type: chunkType,
        identityKey: stagedIdKey,
        status: 'dismissed',
        reason: 'Dismissed by owner during confirmation.',
      });
    } else {
      addUniqueKey(ingestion.failedKeysByType, chunkType, stagedIdKey);
      recordIngestionOutcome(ingestion, {
        type: chunkType,
        identityKey: stagedIdKey,
        status: 'failed',
        reason: 'Record was not saved.',
      });
    }
  }
  scrubProposalSaveTask(saveTask);
  recomputeIngestionCounts(ingestion);
  ctx.persist('module_proposal_resumed');
}

async function runStagedProposalIngestion(
  ctx: ModuleProposalReplayContext,
  proposal: ModuleProposalCheckpoint,
  stagedRows: Record<string, Record<string, unknown>[]>,
): Promise<void> {
  const moduleUri = proposal.bundle.definition.module;
  const ingestion: ModuleProposalIngestionState = (proposal.ingestionState ??= {
    snapshotId: `prop-${proposal.proposalId.slice(-12)}`,
    rollbackOrder: [],
    completedKeysByType: {},
    failedKeysByType: {},
    outcomes: [],
    counts: { saved: 0, unchanged: 0, dismissed: 0, blocked: 0, rejected: 0, failed: 0 },
  });

  // First reconcile any proposal-initial chunks that just finished on resume
  // so saved vs dismissed outcomes are recorded before recomputing downstream layers.
  for (const [saveKey, saveTask] of Object.entries(ctx.state.saves ?? {})) {
    if (!saveTask.outcome || !saveKey.startsWith('proposal-initial:')) continue;
    const match = PROPOSAL_INITIAL_CHUNK_KEY_RE.exec(saveKey);
    if (match) await reconcileProposalSaveTask(ctx, proposal, ingestion, saveKey, match[1]);
  }

  // Execute one dependency layer chunk (<=50 rows) at a time, verifying decrypted readback
  // and recomputing cross-layer integrity after every owner decision before unblocking children.
  let ingestionSettled = false;
  for (let guard = 0; guard < MAX_INGESTION_CHUNK_STEPS; guard++) {
    const existingByType: Record<
      string,
      Array<{ recordId: string; updatedAt: string; data: Record<string, unknown> }>
    > = {};
    for (const type of proposal.draft.types) {
      const liveRows = await ctx.workspace.capture.records(ctx.owner, moduleUri, type.name, ctx.context);
      existingByType[type.name] = liveRows.map(r => ({
        recordId: r.id,
        updatedAt: r.updatedAt,
        data: r.data,
      }));
    }
    const batch = prepareModuleIngestionBatch({
      draft: proposal.draft,
      incomingByType: stagedRows,
      existingByType,
      completedKeysByType: ingestion.completedKeysByType,
      failedKeysByType: ingestion.failedKeysByType,
      snapshotId: ingestion.snapshotId,
    });
    ingestion.rollbackOrder = batch.rollbackOrder;

    if (!batch.chunks.length) {
      // Record terminal outcomes for any remaining unchanged, blocked/unlinked, or rejected rows.
      for (const typeName of batch.layerOrder) {
        const completedSet = new Set(ingestion.completedKeysByType[typeName] ?? []);
        for (const row of batch.rowsByType[typeName] ?? []) {
          const idKey = row.identityKey ?? `idx:${row.index}`;
          if (completedSet.has(idKey)) continue;
          if (ingestion.outcomes.some(o => o.type === typeName && o.identityKey === idKey)) continue;
          if (row.status === 'unchanged') {
            recordIngestionOutcome(ingestion, {
              type: typeName,
              identityKey: idKey,
              status: 'unchanged',
              recordId: row.existingRecordId,
            });
          } else if (row.status === 'unlinked') {
            recordIngestionOutcome(ingestion, {
              type: typeName,
              identityKey: idKey,
              status: 'blocked',
              reason: row.issues.map(i => i.message).join(' '),
            });
          } else if (row.status === 'rejected') {
            recordIngestionOutcome(ingestion, {
              type: typeName,
              identityKey: idKey,
              status: 'rejected',
              reason: row.issues.map(i => i.message).join(' '),
            });
          }
        }
      }
      recomputeIngestionCounts(ingestion);
      ctx.persist('module_proposal_resumed');
      ingestionSettled = true;
      break;
    }

    const chunk = batch.chunks[0];
    const chunkKey = `proposal-initial:${chunk.type}:chunk-${chunk.chunkIndex}`;
    if (ctx.state.saves?.[chunkKey]?.outcome) {
      // Progress guard: never silently drop rows if a chunk key already has a settled outcome.
      recomputeIngestionCounts(ingestion);
      ctx.persist('module_proposal_resumed');
      throw new JobExecutionError(
        'PROPOSAL_INGESTION_STALLED',
        `Initial import could not advance past already-settled chunk ${chunkKey}.`,
        false,
      );
    }
    const chunkCandidates: NonNullable<CaptureInput['candidates']> = chunk.rows.map(row => ({
      module: moduleUri,
      path: chunk.type,
      data: row.normalized!,
      excerpt: ctx.input.text,
      confidence: 0.99,
    }));

    // First batch ALWAYS requires explicit owner confirmation, independent of automatic policy.
    await ctx.saveRecords(chunkKey, chunkCandidates, { directRequest: false, requireReview: true });
    await reconcileProposalSaveTask(ctx, proposal, ingestion, chunkKey, chunk.type);
  }
  if (!ingestionSettled) {
    recomputeIngestionCounts(ingestion);
    ctx.persist('module_proposal_resumed');
    throw new JobExecutionError(
      'PROPOSAL_INGESTION_LIMIT',
      'Initial import exceeded maximum chunk steps; preserving saved progress.',
      false,
    );
  }
  // Ensure every proposal-initial save entry has all raw candidate payloads scrubbed from checkpoint.
  for (const [saveKey, saveTask] of Object.entries(ctx.state.saves ?? {})) {
    if (saveKey.startsWith('proposal-initial:')) scrubProposalSaveTask(saveTask);
  }
}

/**
 * Rehydrates a pending/importing module proposal wait after restart or an intervening wallet wait,
 * or verifies an owner-approved private collection and replays its staged first-batch ingestion.
 */
export async function replayModuleProposal(ctx: ModuleProposalReplayContext): Promise<void> {
  const proposal = ctx.state.moduleProposal;
  if (!proposal) return;

  if (proposal.status === 'pending' || proposal.status === 'importing') {
    throw new JobWaitError(
      'waiting_review',
      MODULE_PROPOSAL_WAIT_CODE,
      proposal.status === 'importing'
        ? `Importing private collection “${proposal.summary.title}”…`
        : `Review the proposed private collection “${proposal.summary.title}” before creating it.`,
      { moduleProposal: proposal.summary },
    );
  }
  if (proposal.status !== 'imported' || proposal.resumedDone) return;

  if (!ctx.state.userMessage) await ctx.ensureUserMessage();
  await verifyImportedProposal(ctx, proposal);

  if (proposal.stagedRows && Object.keys(proposal.stagedRows).length) {
    await runStagedProposalIngestion(ctx, proposal, proposal.stagedRows);
  }

  // Clear private staged rows once the first-batch pipeline settles so unused rows are not retained.
  proposal.stagedRows = undefined;
  proposal.resumedDone = true;
  ctx.persist('module_proposal_resumed');
}
