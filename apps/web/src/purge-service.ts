import { computePurgePreview, type PurgePreviewPlan } from '@briand/shared/purge-plan';
import { gatewayApi } from './approval-service';
import { isConfidentialMode } from './confidential/config';
import { confidentialTransport } from './confidential/transport';
import { clearCachedWorkspaceUserKey } from './confidential/vault';
import { browserData } from './enbox';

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
  try {
    await gatewayApi(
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
  } catch {
    /* Local DWN erasure still completes if the background service is offline. */
  }

  // 4. Delete derived memories and the primary target from the user's DWN
  await Promise.allSettled(plan.derivedMemoryIds.map(derivedId => browserData.forgetMemory(derivedId, owner)));
  if (plan.target.type === 'memory') {
    await browserData.forgetMemory(plan.target.id, owner);
  } else {
    await browserData.deleteConversation(plan.target.id, owner);
  }
}

/** Full confidential account queue purge (only for explicit account purge, not single-item Forget). */
export async function purgeConfidentialAccountQueue(expectedOwner?: string): Promise<void> {
  const owner = expectedOwner || browserData.getSnapshot().did;
  if (!owner) throw new Error('Connect your wallet before purging account data.');
  if (isConfidentialMode()) {
    await confidentialTransport.relayFetch('/v1/queue/purge', { method: 'POST', body: JSON.stringify({}) }, owner);
    clearCachedWorkspaceUserKey(owner);
  }
}
