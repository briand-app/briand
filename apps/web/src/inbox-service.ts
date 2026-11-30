import { isIncompleteOrToolMarkupWorkerOutput } from '@briand/shared/worker-triggers';
import { ApiError, type Memory } from './api';
import { gatewayApi } from './approval-service';
import { browserWorkers, type PendingFleetProposalItem } from './workers-client';

export interface ServerStagedConnectorProposal {
  proposalId: string;
  status: 'pending' | 'confirmed' | 'dismissed';
  memory: Memory;
}

export interface PreparedConnectorModuleDraft {
  draftId: string;
  entryId: string;
  actorSpiffeId: string;
  idempotencyKey: string;
  protocol: string;
  path: string;
  data: Record<string, unknown>;
  status: 'pending' | 'confirmed' | 'dismissed';
  createdAt: string;
}

interface ConnectorsQueueResponse {
  serverProposals?: ServerStagedConnectorProposal[];
  unreviewedProposals?: Memory[];
  preparedDrafts?: PreparedConnectorModuleDraft[];
}

export interface RemoteInboxSnapshot {
  workerProposals: PendingFleetProposalItem[];
  connectorProposals: ServerStagedConnectorProposal[];
  preparedDrafts: PreparedConnectorModuleDraft[];
}

let inflightSnapshot: Promise<RemoteInboxSnapshot> | null = null;
export async function fetchRemoteInboxSnapshot(): Promise<RemoteInboxSnapshot> {
  if (inflightSnapshot) return inflightSnapshot;
  const operation = (async (): Promise<RemoteInboxSnapshot> => {
    let fleetErr: unknown;
    let connErr: unknown;
    const [fleetRes, connRes] = await Promise.all([
      browserWorkers.listPendingProposals().catch(err => {
        fleetErr = err;
        return { proposals: [] };
      }),
      gatewayApi<ConnectorsQueueResponse>('/connectors').catch((err): ConnectorsQueueResponse => {
        connErr = err;
        return {};
      }),
    ]);

    for (const err of [fleetErr, connErr]) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 429)) {
        throw err;
      }
    }
    if (fleetErr && connErr) {
      throw fleetErr;
    }

    const workerProposals = (fleetRes.proposals ?? []).filter(item => {
      if (item.status !== 'pending') return false;
      const rawContent =
        typeof item.recordData?.content === 'string' && item.recordData.content.trim()
          ? item.recordData.content
          : item.summary;
      if (isIncompleteOrToolMarkupWorkerOutput(rawContent)) {
        void browserWorkers.rejectProposal(item.slotIndex, item.proposalId).catch(() => {});
        return false;
      }
      return true;
    });

    const connectorProposals: ServerStagedConnectorProposal[] = [];
    if (Array.isArray(connRes.serverProposals)) {
      for (const sp of connRes.serverProposals) {
        if (sp && sp.status === 'pending' && sp.memory) {
          connectorProposals.push(sp);
        }
      }
    } else if (Array.isArray(connRes.unreviewedProposals)) {
      for (const mem of connRes.unreviewedProposals) {
        if (mem && mem.status === 'unreviewed') {
          connectorProposals.push({
            proposalId: mem.id,
            status: 'pending',
            memory: mem,
          });
        }
      }
    }

    const preparedDrafts = Array.isArray(connRes.preparedDrafts)
      ? connRes.preparedDrafts.filter(draft => draft && draft.status === 'pending')
      : [];

    return {
      workerProposals,
      connectorProposals,
      preparedDrafts,
    };
  })();
  inflightSnapshot = operation;
  try {
    return await operation;
  } finally {
    if (inflightSnapshot === operation) {
      inflightSnapshot = null;
    }
  }
}
