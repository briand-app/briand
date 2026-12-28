import { computePurgePreview, type PurgePreviewPlan } from '@briand/shared/purge-plan';
import { gatewayApi } from './approval-service';
import { isConfidentialMode } from './confidential/config';
import {
  QUEUE_ENVELOPE_VERSION,
  decryptQueueEnvelope,
  type EncryptedQueueEnvelope,
  type QueueEnvelopeDirection,
  type QueueEnvelopeField,
} from './confidential/contracts';
import { confidentialTransport } from './confidential/transport';
import { clearCachedWorkspaceUserKey, getCachedWorkspaceUserKey } from './confidential/vault';
import { clearAllOwnerDrafts, clearSavedDraft } from './chat/draft-storage';
import { browserData } from './enbox';

const VALID_QUEUE_JOB_ID_RE = /^[a-zA-Z0-9_-]{8,96}$/;

function isEnvelopeCandidate(value: unknown): value is EncryptedQueueEnvelope {
  if (!value || typeof value !== 'object') return false;
  const e = value as Partial<EncryptedQueueEnvelope>;
  return (
    typeof e.workspace === 'string' &&
    typeof e.jobId === 'string' &&
    typeof e.keyId === 'string' &&
    typeof e.field === 'string' &&
    typeof e.direction === 'string' &&
    typeof e.nonce === 'string' &&
    typeof e.ciphertext === 'string' &&
    e.version === QUEUE_ENVELOPE_VERSION
  );
}

function containsAnyTargetId(value: unknown, targetIds: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return targetIds.has(value);
  if (Array.isArray(value)) return value.some(item => containsAnyTargetId(item, targetIds));
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      if (containsAnyTargetId(entry, targetIds)) return true;
    }
  }
  return false;
}

async function deleteForgottenConfidentialQueueJobs(
  owner: string,
  plan: PurgePreviewPlan,
  forgottenJobIds: readonly string[],
): Promise<void> {
  const idsToDelete = new Set<string>(forgottenJobIds.filter(id => VALID_QUEUE_JOB_ID_RE.test(id)));
  const targetIds = new Set<string>([plan.target.id, ...plan.allMemoryIds, ...plan.messageIds].filter(Boolean));
  const cachedKey = getCachedWorkspaceUserKey(owner);
  if (cachedKey && targetIds.size > 0) {
    try {
      const listRes = await confidentialTransport.relayJson<{ jobs?: Array<Record<string, unknown>> }>(
        '/v1/queue/jobs',
        {},
        owner,
      );
      const jobs = Array.isArray(listRes?.jobs) ? listRes.jobs : [];
      for (const job of jobs) {
        const jobId = typeof job.jobId === 'string' ? job.jobId : '';
        if (!VALID_QUEUE_JOB_ID_RE.test(jobId) || idsToDelete.has(jobId)) continue;
        const slots: Array<{ slot: unknown; field: QueueEnvelopeField; direction: QueueEnvelopeDirection }> = [
          { slot: job.submission, field: 'submission', direction: 'browser_to_worker' },
          { slot: job.result, field: 'result', direction: 'worker_to_browser' },
          { slot: job.error, field: 'error', direction: 'worker_to_browser' },
          { slot: job.checkpoint_ct, field: 'checkpoint_ct', direction: 'worker_to_queue' },
          ...(Array.isArray(job.events)
            ? job.events.map(slot => ({
                slot,
                field: 'event' as const,
                direction: 'worker_to_browser' as const,
              }))
            : []),
        ];
        for (const { slot, field, direction } of slots) {
          if (!isEnvelopeCandidate(slot)) continue;
          try {
            const decrypted = await decryptQueueEnvelope(cachedKey.rawBytes, slot, {
              workspace: slot.workspace,
              jobId: slot.jobId,
              keyId: slot.keyId,
              field,
              direction,
              version: QUEUE_ENVELOPE_VERSION,
            });
            if (containsAnyTargetId(decrypted, targetIds)) {
              idsToDelete.add(jobId);
              break;
            }
          } catch {
            /* Skip unreadable slots (e.g. rotated keyId). */
          }
        }
      }
    } catch {
      /* Still delete any worker-returned forgottenJobIds even if listing failed. */
    }
  }
  if (idsToDelete.size === 0) return;
  await Promise.allSettled(
    [...idsToDelete].map(id =>
      confidentialTransport.relayFetch(`/v1/queue/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }, owner),
    ),
  );
}

export async function previewCleanForget(
  target: { type: 'memory' | 'conversation'; id: string; label?: string },
  expectedOwner?: string,
): Promise<PurgePreviewPlan> {
  const snap = browserData.getSnapshot();
  const owner = expectedOwner || snap.did;
  const memories = owner ? await browserData.memories(owner) : [];
  let messages: { id: string; conversationId?: string }[] = [];
  if (target.type === 'conversation' && owner) {
    try {
      const m = await browserData.messages(target.id, owner);
      messages = m.map(item => ({ id: item.id, conversationId: item.conversationId || target.id }));
    } catch {
      /* Proceed with memory preview even if conversation messages are unavailable. */
    }
  }

  return computePurgePreview({
    target,
    memories,
    messages,
  });
}

export async function executeCleanForget(plan: PurgePreviewPlan, expectedOwner?: string): Promise<void> {
  const snap = browserData.getSnapshot();
  const owner = expectedOwner || snap.did;
  if (!owner) throw new Error('Connect your wallet before forgetting records.');

  // 1. Write durable hashed suppression tombstone FIRST so offline sync replicas cannot resurrect forgotten items
  await browserData.recordPurgeTombstone({
    targetType: plan.target.type,
    targetId: plan.target.id,
    cascadedMemoryIds: plan.allMemoryIds,
    cascadedMessageIds: plan.messageIds,
    expectedOwner: owner,
  });

  // 2. Scrub server-side job and background DWN state (pinned to owner; encrypted over TDX channel in confidential mode)
  let forgottenJobIds: string[] = [];
  try {
    const forgetRes = await gatewayApi<{ ok?: boolean; forgottenJobIds?: string[] }>(
      '/background/forget',
      {
        method: 'POST',
        body: JSON.stringify({
          recordIds: [...plan.allMemoryIds, ...plan.messageIds],
          ...(plan.target.type === 'conversation' ? { conversationIds: [plan.target.id] } : {}),
        }),
      },
      {
        expectedOwner: owner,
        timeoutMs: 240_000,
        friendlyNetworkError: true,
        requireConnectedPhase: false,
      },
    );
    if (Array.isArray(forgetRes?.forgottenJobIds)) {
      forgottenJobIds = forgetRes.forgottenJobIds.filter((id): id is string => typeof id === 'string');
    }
  } catch {
    /* Local DWN erasure still completes if the background service is offline. */
  }

  // 3. Remove matching encrypted queue entries (including earlier sessions scanned client-side with K_user)
  if (isConfidentialMode()) {
    try {
      await deleteForgottenConfidentialQueueJobs(owner, plan, forgottenJobIds);
    } catch {
      /* Local DWN erasure still completes if the relay queue is offline. */
    }
  }

  // 4. Delete derived memories and the primary target from the user's DWN
  await Promise.allSettled(plan.derivedMemoryIds.map(derivedId => browserData.forgetMemory(derivedId, owner)));
  if (plan.target.type === 'memory') {
    await browserData.forgetMemory(plan.target.id, owner);
  } else {
    await browserData.deleteConversation(plan.target.id, owner);
    clearSavedDraft(owner, plan.target.id);
  }
}

/** Full confidential account queue purge (only for explicit account purge, not single-item Forget). */
export async function purgeConfidentialAccountQueue(expectedOwner?: string): Promise<void> {
  const owner = expectedOwner || browserData.getSnapshot().did;
  if (!owner) throw new Error('Connect your wallet before purging account data.');
  clearAllOwnerDrafts(owner);
  if (isConfidentialMode()) {
    await confidentialTransport.relayJson('/v1/queue/purge', { method: 'POST', body: JSON.stringify({}) }, owner);
    clearCachedWorkspaceUserKey(owner);
  }
}
