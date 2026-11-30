import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import type { WorkerProposalRecord } from '@briand/shared/worker-node-protocol';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { FleetLedger } from '../fleet-ledger.js';

/**
 * Workers and their proposals can no longer be created, but existing accounts
 * still hold them: the Inbox reviews their proposals and Forget purges them.
 * These fixtures write that legacy state the way the retired runtime left it.
 */

export type LegacyProposal = WorkerProposalRecord & { id: string };

export function legacyProposal(
  input: Pick<WorkerProposalRecord, 'proposalId' | 'workerDid' | 'slotIndex' | 'title' | 'summary'> &
    Partial<WorkerProposalRecord>,
): LegacyProposal {
  return {
    schemaVersion: 1,
    runId: `run-${input.proposalId}`,
    targetProtocol: 'https://briand.app/modules/briand/v1',
    targetPath: 'memory',
    recordData: { content: input.summary },
    diffSummary: `Adds: ${input.title}`,
    status: 'pending',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...input,
    id: input.proposalId,
  };
}

/**
 * Seeds a legacy worker in the Gateway ledger and its key-free mirror. With
 * `machineDataDir` (an already-woken local machine) the same node is written to
 * the machine's own state, so verdicts and purges reach both planes.
 */
export function seedLegacyWorker(
  coordinator: CloudCoordinator,
  ledger: FleetLedger,
  input: {
    accountId: string;
    slotIndex: number;
    workerDid: string;
    name: string;
    role: string;
    proposals?: LegacyProposal[];
    machineDataDir?: string;
  },
): void {
  const slot = ledger.registerWorker(input.accountId, input);
  const { slot: _slot, ...mirror } = coordinator.getWorkerNodeState(input.accountId, input.slotIndex);
  const proposals = input.proposals ?? [];
  const last = proposals.at(-1);
  const node = {
    ...mirror,
    proposals,
    context: {
      ...mirror.context,
      ...(last ? { summary: `Last proposal: ${last.summary}` } : {}),
      workingState: { ...mirror.context.workingState, ...(last ? { lastProposalId: last.id } : {}) },
    },
  };
  ledger.saveNodeSnapshot(input.accountId, input.slotIndex, node);
  if (proposals.some(p => p.status === 'pending')) {
    ledger.setWorkerStatus(input.accountId, input.slotIndex, 'proposal_ready');
  }
  if (!input.machineDataDir) return;

  const db = new DatabaseSync(join(input.machineDataDir, 'worker-state.sqlite'));
  try {
    db.prepare(`
      INSERT OR REPLACE INTO worker_slots (
        slot_index, slot_json, registration_entry_json, grants_json, sealed_vault_envelope_json,
        worker_public_key_jwk_json, context_json, memories_json, runs_json, thinking_json,
        actions_json, traces_json, proposals_json, updated_at
      ) VALUES (?, ?, ?, '[]', NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.slotIndex,
      JSON.stringify(slot),
      JSON.stringify(node.registrationEntry),
      JSON.stringify(node.context),
      JSON.stringify(node.memories),
      JSON.stringify(node.runs),
      JSON.stringify(node.thinking),
      JSON.stringify(node.actions),
      JSON.stringify(node.traces),
      JSON.stringify(node.proposals),
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
}
