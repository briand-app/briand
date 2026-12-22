import { computeMemoryRevisionFingerprint } from '@briand/shared/memory';
import { api, ApiError, clearInferenceSessionToken, type Memory } from './api';
import { browserData } from './enbox-client';
import { ensureGatewaySession } from './inference-auth';

export interface ServerStagedConnectorProposal {
  proposalId: string;
  status: 'pending' | 'confirmed' | 'dismissed';
  memory: Memory;
}

export interface GatewayApiOptions {
  expectedOwner?: string;
  timeoutMs?: number;
  friendlyNetworkError?: boolean;
  requireConnectedPhase?: boolean;
  browserData?: {
    getSnapshot(): { phase: string; did?: string };
    localAccess?(expectedOwner?: string): Promise<any>;
  };
}

export async function gatewayApi<T>(
  path: string,
  init: RequestInit = {},
  expectedOwnerOrOptions?: string | GatewayApiOptions,
): Promise<T> {
  const opts: GatewayApiOptions =
    typeof expectedOwnerOrOptions === 'string'
      ? { expectedOwner: expectedOwnerOrOptions }
      : (expectedOwnerOrOptions ?? {});
  const dataClient = opts.browserData ?? browserData;
  const snap = dataClient.getSnapshot();
  const owner = opts.expectedOwner ?? snap.did;
  if (opts.requireConnectedPhase !== false) {
    if (snap.phase !== 'connected' || !snap.did || !dataClient.localAccess) {
      throw new Error('Connect your wallet before using workspace controls.');
    }
  } else if (!owner || !dataClient.localAccess) {
    throw new Error('Connect your wallet first.');
  }
  if (!owner || snap.did !== owner) throw new Error('The connected wallet changed.');
  const enbox = await dataClient.localAccess(owner);
  await ensureGatewaySession(enbox, { requireManagement: true });
  if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  const request: RequestInit & { timeoutMs?: number } = {
    ...init,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    headers: {
      ...Object.fromEntries(new Headers(init.headers).entries()),
      'X-Enbox-Owner': owner,
    },
  };
  const send = async () => {
    try {
      return await api<T>(path, request);
    } catch (error) {
      // The browser's own words for a dropped connection ("Failed to fetch") say nothing to the person waiting.
      if (opts.friendlyNetworkError && error instanceof TypeError) {
        throw new Error('Briand could not be reached. Check your connection and try again.', { cause: error });
      }
      throw error;
    }
  };
  try {
    return await send();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      clearInferenceSessionToken();
      await ensureGatewaySession(enbox, { requireManagement: true });
      if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      return send();
    }
    throw err;
  }
}

interface ConnectorsProposalsResponse {
  serverProposals?: ServerStagedConnectorProposal[];
  unreviewedProposals?: Memory[];
}

let inflightProposals: Promise<ServerStagedConnectorProposal[]> | null = null;
export async function fetchStagedConnectorProposals(): Promise<ServerStagedConnectorProposal[]> {
  if (inflightProposals) return inflightProposals;
  const operation = (async (): Promise<ServerStagedConnectorProposal[]> => {
    const res = await gatewayApi<ConnectorsProposalsResponse>('/connectors');
    if (Array.isArray(res.serverProposals)) {
      return res.serverProposals.filter(sp => sp && sp.status === 'pending' && Boolean(sp.memory));
    }
    if (Array.isArray(res.unreviewedProposals)) {
      return res.unreviewedProposals
        .filter(mem => mem && mem.status === 'unreviewed')
        .map(memory => ({ proposalId: memory.id, status: 'pending' as const, memory }));
    }
    return [];
  })();
  inflightProposals = operation;
  try {
    return await operation;
  } finally {
    if (inflightProposals === operation) inflightProposals = null;
  }
}

export async function confirmStagedConnectorMemory(input: {
  ownerDid: string;
  proposalId: string;
  memory: Memory;
}): Promise<Memory> {
  const { ownerDid, proposalId, memory } = input;
  if (!ownerDid) {
    throw new Error('Connect your Enbox Wallet before approving connector suggestions.');
  }
  const existingMemories = await browserData.memories(ownerDid);
  // Recover cleanly from an interrupted verdict without creating a duplicate DWN memory.
  const alreadyCommitted = existingMemories.find(
    item => item.stagingProposalId === proposalId && item.status !== 'hidden',
  );
  let saved: Memory;
  if (alreadyCommitted) {
    saved = alreadyCommitted;
  } else {
    const predecessorId =
      typeof memory.supersedesId === 'string' && memory.supersedesId.trim() ? memory.supersedesId.trim() : undefined;
    if (predecessorId) {
      const predecessor = existingMemories.find(item => item.id === predecessorId);
      if (!predecessor || predecessor.status !== 'confirmed') {
        throw new Error(
          'The memory this correction updates has changed, been superseded, or is no longer active. Review the current memory before confirming.',
        );
      }
      if (memory.reviewedPredecessorVersion) {
        const computed = await computeMemoryRevisionFingerprint(predecessor.id, existingMemories);
        if (!computed || !computed.bounded || computed.fingerprint !== memory.reviewedPredecessorVersion) {
          throw new Error(
            'The memory this correction updates changed since it was proposed (for example after a merge, edit, or restore). Review the current memory before confirming.',
          );
        }
      }
    }
    const nowIso = new Date().toISOString();
    const nextData = {
      content: memory.content,
      category: memory.category || 'fact',
      kind: memory.kind || 'fact',
      ...(memory.slotKey ? { slotKey: memory.slotKey } : {}),
      ...(predecessorId ? { supersedesId: predecessorId } : {}),
      ...(memory.reviewedPredecessorVersion ? { reviewedPredecessorVersion: memory.reviewedPredecessorVersion } : {}),
      stagingProposalId: proposalId,
      status: 'confirmed',
      // Preserve external/agent provenance so connector-originated memories keep their recall weighting
      originClass: memory.originClass && memory.originClass !== 'user' ? memory.originClass : 'external',
      ...(memory.evidence ? { evidence: memory.evidence } : {}),
      validFrom: memory.validFrom || nowIso,
      ...(memory.provenance ? { provenance: memory.provenance } : {}),
      createdAt: memory.createdAt || nowIso,
      updatedAt: nowIso,
    };
    if (predecessorId) {
      const result = await browserData.supersedeMemory(predecessorId, nextData, ownerDid);
      saved = result.created;
    } else {
      saved = await browserData.createDurable<Memory>('memory', nextData, ownerDid);
    }
  }

  await gatewayApi(`/connectors/proposals/${encodeURIComponent(proposalId)}/verdict`, {
    method: 'POST',
    body: JSON.stringify({
      verdict: 'confirmed',
      committedRecordId: saved.id,
    }),
  });

  return saved;
}

export async function dismissStagedConnectorMemory(proposalId: string): Promise<void> {
  await gatewayApi(`/connectors/proposals/${encodeURIComponent(proposalId)}/verdict`, {
    method: 'POST',
    body: JSON.stringify({ verdict: 'dismissed' }),
  });
}
