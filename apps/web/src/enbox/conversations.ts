import { attachmentRecordIds } from '@briand/shared/attachments';
import { mapWithConcurrency } from '../dwn-client-pacing';
import type { BrowserDataClient } from './client';
import { removeCoreRecordWithApi } from './records';
import { BrowserDataError } from './types';

export async function deleteConversationRecord(
  client: BrowserDataClient,
  id: string,
  expectedOwner?: string,
): Promise<void> {
  const api = await client.access(expectedOwner);
  const owner = api.connectedDid;
  const cleanupKey = 'attachment-cleanup:' + id;
  const [messages, traces, feedbacks] = await Promise.all([
    client.list('message', owner),
    client.list('trace', owner),
    client.list('feedback', owner),
  ]);
  if (!client.readCompleteness('message', owner))
    throw new BrowserDataError(
      'All message references must load before deleting a conversation with attachments. Retry when connected.',
      503,
    );
  if (!client.readCompleteness('trace', owner))
    throw new BrowserDataError(
      'All session trace records must load before deleting this conversation. Retry when connected.',
      503,
    );
  const retained = new Set(
    messages.filter(record => record.conversationId !== id).flatMap(record => attachmentRecordIds(record.attachments)),
  );
  const previous = (await client.readLocalState<string[]>(owner, cleanupKey)) ?? [];
  const attachments = [
    ...new Set([
      ...previous,
      ...messages
        .filter(record => record.conversationId === id)
        .flatMap(record => attachmentRecordIds(record.attachments)),
    ]),
  ].filter(recordId => !retained.has(recordId));
  // Persist the deletion work before removing the message references that
  // identify its files; an interrupted cleanup can retry the same IDs.
  await client.writeLocalState(owner, cleanupKey, attachments);
  const targetMessages = messages.filter(record => record.conversationId === id);
  const targetTraces = traces.filter(record => record.conversationId === id);
  const targetFeedbacks = feedbacks.filter(record => record.conversationId === id);
  await mapWithConcurrency(targetMessages, 4, record =>
    removeCoreRecordWithApi(client, api, owner, 'message', record.id),
  );
  await mapWithConcurrency(targetTraces, 4, record => removeCoreRecordWithApi(client, api, owner, 'trace', record.id));
  await mapWithConcurrency(targetFeedbacks, 4, record =>
    removeCoreRecordWithApi(client, api, owner, 'feedback', record.id).catch(() => {}),
  );
  if (attachments.length) {
    const remainingMessages = await client.list('message', owner);
    if (!client.readCompleteness('message', owner))
      throw new BrowserDataError(
        'The browser could not verify all attachment references. Retry deletion when connected.',
        503,
      );
    const { BrowserAttachmentStore } = await import('../attachment-store');
    const attachmentStore = new BrowserAttachmentStore(client);
    for (let i = 0; i < attachments.length; i++) {
      await attachmentStore.remove(owner, attachments[i], { verifiedApi: api, preloadedMessages: remainingMessages });
      await client.writeLocalState(owner, cleanupKey, attachments.slice(i + 1));
    }
  }
  await removeCoreRecordWithApi(client, api, owner, 'conversation', id);
  await client.writeLocalState(owner, cleanupKey, []);
}
