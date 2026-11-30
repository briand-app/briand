import { AssistantProtocol } from '@briand/shared/protocol';
import {
  computePurgePreview,
  type WorkerNodePurgeSnapshot,
  type PurgePreviewPlan,
} from '@briand/shared/purge-plan';
import { browserData } from './enbox-client';
import { LocalMemoryIndex } from './memory-index';
import { browserWorkers } from './workers-client';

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
      const [m, r] = await Promise.all([
        browserData.messages(target.id, owner),
        browserData.runs(target.id, owner),
      ]);
      messages = m.map(item => ({ id: item.id, conversationId: item.conversationId || target.id }));
      runs = r.map(item => ({ id: item.id, conversationId: target.id, recalledMemoryIds: item.recalledMemoryIds }));
    } catch {
      /* Proceed with memory + worker slot inspection even if conversation messages are unavailable. */
    }
  }

  const workerNodes: WorkerNodePurgeSnapshot[] = [];
  if (owner) {
    try {
      const overview = await browserWorkers.getStatus();
      const inspected = await Promise.all(
        (overview.workers ?? []).map(async (worker): Promise<WorkerNodePurgeSnapshot | null> => {
          try {
            const node = await browserWorkers.inspectWorkerSlot(worker.slotIndex);
            return {
              slotIndex: worker.slotIndex,
              workerName: worker.name,
              context: node.context,
              memories: node.memories,
              proposals: node.proposals,
              actions: node.actions,
            };
          } catch {
            return null;
          }
        }),
      );
      for (const item of inspected) {
        if (item) workerNodes.push(item);
      }
    } catch {
      /* Fleet server may be offline; local DWN + index preview still works. */
    }
  }

  return computePurgePreview({
    target,
    memories,
    messages,
    runs,
    workerNodes,
  });
}

export async function executeCleanForget(
  plan: PurgePreviewPlan,
  expectedOwner?: string,
): Promise<void> {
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

  // 2. Evict and suppress matching sources in LocalMemoryIndex
  let index: LocalMemoryIndex | undefined;
  try {
    index = await LocalMemoryIndex.open(owner);
    if (plan.target.type === 'conversation') {
      await index.suppressConversation(AssistantProtocol.definition.module, plan.target.id);
    }
    for (const memId of plan.allMemoryIds) {
      await index.removeSource(AssistantProtocol.definition.module, memId);
      await index.suppressSource(AssistantProtocol.definition.module, memId);
    }
    for (const msgId of plan.messageIds) {
      await index.suppressSource(AssistantProtocol.definition.module, msgId);
    }
  } catch {
    /* Index may be closed or unavailable in non-IndexedDB environments */
  } finally {
    index?.close();
  }

  // 3. Scrub worker slot references on the Fleet backend when worker slots exist or are impacted
  try {
    await browserWorkers.purgeWorkerReferences({
      recordIds: [...plan.allMemoryIds, ...plan.messageIds],
      ...(plan.target.type === 'conversation' ? { conversationIds: [plan.target.id] } : {}),
    });
  } catch {
    /* Local DWN erasure still completes if the Fleet backend is offline. */
  }

  // 4. Delete derived memories and the primary target from the user's DWN
  await Promise.allSettled(
    plan.derivedMemoryIds.map(derivedId => browserData.forgetMemory(derivedId)),
  );
  if (plan.target.type === 'memory') {
    await browserData.forgetMemory(plan.target.id);
  } else {
    await browserData.deleteConversation(plan.target.id, owner);
  }
}
