import { BriandProtocol } from '@briand/shared/briand-protocol';
import { computePurgePreview, type PurgePreviewPlan } from '@briand/shared/purge-plan';
import { gatewayApi } from './approval-service';
import { browserData } from './enbox-client';
import { markBrowserIndexDirty } from './index-data';
import { LocalMemoryIndex } from './memory-index';

export async function previewCleanForget(
  target: { type: 'memory' | 'conversation'; id: string; label?: string },
  expectedOwner?: string,
): Promise<PurgePreviewPlan> {
  const snap = browserData.getSnapshot();
  const owner = expectedOwner || snap.did;
  const memories = owner ? await browserData.memories(owner) : [];
  let messages: { id: string; conversationId?: string }[] = [];
  let runs: { id: string; conversationId?: string; recalledMemoryIds?: string[] }[] = [];
  if (target.type === 'conversation' && owner) {
    try {
      const [m, r] = await Promise.all([browserData.messages(target.id, owner), browserData.runs(target.id, owner)]);
      messages = m.map(item => ({ id: item.id, conversationId: item.conversationId || target.id }));
      runs = r.map(item => ({ id: item.id, conversationId: target.id, recalledMemoryIds: item.recalledMemoryIds }));
    } catch {
      /* Proceed with memory preview even if conversation messages are unavailable. */
    }
  }

  return computePurgePreview({
    target,
    memories,
    messages,
    runs,
  });
}

export async function executeCleanForget(plan: PurgePreviewPlan, expectedOwner?: string): Promise<void> {
  const snap = browserData.getSnapshot();
  const owner = expectedOwner || snap.did;
  if (!owner) throw new Error('Connect your wallet before forgetting records.');

  // 1. Write durable hashed suppression tombstone FIRST so offline sync replicas cannot resurrect forgotten items
  const tombstone = await browserData.recordPurgeTombstone({
    targetType: plan.target.type,
    targetId: plan.target.id,
    cascadedMemoryIds: plan.allMemoryIds,
    cascadedMessageIds: plan.messageIds,
    expectedOwner: owner,
  });

  // 2. Evict and suppress matching sources in LocalMemoryIndex
  markBrowserIndexDirty(owner);
  let index: LocalMemoryIndex | undefined;
  try {
    index = await LocalMemoryIndex.open(owner);
    if (plan.target.type === 'conversation') {
      await index.suppressConversation(BriandProtocol.definition.module, plan.target.id);
    }
    for (const memId of plan.allMemoryIds) {
      await index.removeSource(BriandProtocol.definition.module, memId);
      await index.suppressSource(BriandProtocol.definition.module, memId);
    }
    for (const msgId of plan.messageIds) {
      await index.suppressSource(BriandProtocol.definition.module, msgId);
    }
  } catch {
    /* Index may be closed or unavailable in non-IndexedDB environments */
  } finally {
    index?.close();
  }

  // 3. Scrub server-side job and background DWN state (pinned to owner so a mid-forget switch cannot target another account)
  try {
    await gatewayApi(
      '/background/forget',
      {
        method: 'POST',
        body: JSON.stringify({
          purgeRecordId: tombstone.purgeId,
          targetType: plan.target.type,
          targetId: plan.target.id,
          recordIds: [...plan.allMemoryIds, ...plan.messageIds],
          memoryIds: plan.allMemoryIds,
          messageIds: plan.messageIds,
          runIds: plan.runIds,
          indexSourceIds: plan.indexSourceIds,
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
