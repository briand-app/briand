import type { Enbox } from '@enbox/browser';
import { attachmentRecordIds } from '@briand/shared/attachments';
import type { JsonData, RecordType } from '@briand/shared/briand-protocol';
import type { AnyTraceRecord, FeedbackRecord } from '@briand/shared/traces';
import type { Conversation, Message, Run } from '../api';
import type { ConversationCrdtStore } from '../conversation-crdt';
import { mapWithConcurrency } from '../dwn-client-pacing';
import { BrowserDataError, nowIso, type BrowserRecordEvent } from './types';

export interface ConversationsContext {
  access: (expectedOwner?: string) => Promise<Enbox>;
  localAccess: (expectedOwner?: string) => Promise<Enbox>;
  list: <T extends JsonData = JsonData>(type: RecordType, expectedOwner?: string) => Promise<({ id: string } & T)[]>;
  update: <T>(type: RecordType, id: string, changes: JsonData, expectedOwner?: string) => Promise<T>;
  remove: (type: RecordType, id: string, expectedOwner?: string) => Promise<void>;
  removeWithApi: (api: Enbox, owner: string, type: RecordType, id: string) => Promise<void>;
  createDurable: <T>(type: RecordType, data: JsonData, owner: string) => Promise<T>;
  readCompleteness: (type: RecordType, owner: string) => boolean;
  readLocalState: <T>(owner: string, key: string) => Promise<T | undefined>;
  writeLocalState: (owner: string, key: string, value: unknown) => Promise<void>;
  sessionsAuthorized: (owner: string) => Promise<boolean>;
  changed: (event: BrowserRecordEvent) => void;
  getConversationCrdt: () => ConversationCrdtStore | undefined;
  removeAttachment: (
    owner: string,
    recordId: string,
    options: { verifiedApi: Enbox; preloadedMessages: Array<{ id: string } & JsonData> },
  ) => Promise<void>;
}

export async function listConversations(ctx: ConversationsContext, owner?: string): Promise<Conversation[]> {
  const expected = (await ctx.localAccess(owner)).connectedDid;
  const rows = (await ctx.list('conversation', expected)).map(item => item as unknown as Conversation);
  const crdt = ctx.getConversationCrdt();
  const result: Conversation[] = [];
  for (let offset = 0; offset < rows.length; offset += 4) {
    await ctx.localAccess(expected);
    const projected = await Promise.all(
      rows.slice(offset, offset + 4).map(async row => {
        if (!crdt) return row;
        const view = await crdt.project(expected, row, []);
        return view.deleted ? undefined : view.conversation;
      }),
    );
    await ctx.localAccess(expected);
    for (const row of projected) if (row) result.push(row);
  }
  await ctx.localAccess(expected);
  return result.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.id.localeCompare(b.id));
}

export async function renameConversationRecord(
  ctx: ConversationsContext,
  id: string,
  title: string,
  expectedOwner?: string,
): Promise<Conversation> {
  const owner = (await ctx.localAccess(expectedOwner)).connectedDid;
  const existing = (await ctx.list('conversation', owner)).find(item => item.id === id);
  if (!existing) throw new BrowserDataError('Conversation not found in your data store.', 404);
  const crdt = ctx.getConversationCrdt();
  if (crdt && (await ctx.sessionsAuthorized(owner)))
    await crdt.rename(owner, existing as unknown as Conversation, title);
  return ctx.update<Conversation>('conversation', id, { title, updatedAt: nowIso() }, owner);
}

export async function deleteConversationRecord(
  ctx: ConversationsContext,
  id: string,
  expectedOwner?: string,
): Promise<void> {
  const api = await ctx.access(expectedOwner);
  const owner = api.connectedDid;
  const cleanupKey = 'attachment-cleanup:' + id;
  const [messages, traces, feedbacks] = await Promise.all([
    ctx.list('message', owner),
    ctx.list('trace', owner),
    ctx.list('feedback', owner),
  ]);
  if (!ctx.readCompleteness('message', owner))
    throw new BrowserDataError(
      'All message references must load before deleting a conversation with attachments. Retry when connected.',
      503,
    );
  if (!ctx.readCompleteness('trace', owner))
    throw new BrowserDataError(
      'All session trace records must load before deleting this conversation. Retry when connected.',
      503,
    );
  const retained = new Set(
    messages.filter(record => record.conversationId !== id).flatMap(record => attachmentRecordIds(record.attachments)),
  );
  const previous = (await ctx.readLocalState<string[]>(owner, cleanupKey)) ?? [];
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
  await ctx.writeLocalState(owner, cleanupKey, attachments);
  const targetMessages = messages.filter(record => record.conversationId === id);
  const targetTraces = traces.filter(record => record.conversationId === id);
  const targetFeedbacks = feedbacks.filter(record => record.conversationId === id);
  await mapWithConcurrency(targetMessages, 4, record => ctx.removeWithApi(api, owner, 'message', record.id));
  await mapWithConcurrency(targetTraces, 4, record => ctx.removeWithApi(api, owner, 'trace', record.id));
  await mapWithConcurrency(targetFeedbacks, 4, record =>
    ctx.removeWithApi(api, owner, 'feedback', record.id).catch(() => {}),
  );
  if (attachments.length) {
    const remainingMessages = await ctx.list('message', owner);
    if (!ctx.readCompleteness('message', owner))
      throw new BrowserDataError(
        'The browser could not verify all attachment references. Retry deletion when connected.',
        503,
      );
    for (let i = 0; i < attachments.length; i++) {
      await ctx.removeAttachment(owner, attachments[i], { verifiedApi: api, preloadedMessages: remainingMessages });
      await ctx.writeLocalState(owner, cleanupKey, attachments.slice(i + 1));
    }
  }
  const crdt = ctx.getConversationCrdt();
  if (crdt && (await ctx.sessionsAuthorized(owner))) {
    try {
      await crdt.removeConversation(owner, id);
    } catch (error) {
      if (!(error instanceof BrowserDataError && error.status === 404)) throw error;
    }
    // The logical deletion is already durable locally. Search must honor it
    // even if the following remote compatibility-record cleanup fails.
    ctx.changed({ owner, type: 'conversation', id, deleted: true });
  }
  await ctx.removeWithApi(api, owner, 'conversation', id);
  await ctx.writeLocalState(owner, cleanupKey, []);
}

const byMessageOrder = (a: Message, b: Message) =>
  String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id);

export async function listConversationMessages(
  ctx: ConversationsContext,
  conversationId: string,
  owner?: string,
): Promise<Message[]> {
  const expected = (await ctx.localAccess(owner)).connectedDid;
  const rows = (await ctx.list('message', expected))
    .filter(item => item.conversationId === conversationId)
    .map(item => item as unknown as Message)
    .sort(byMessageOrder);
  const crdt = ctx.getConversationCrdt();
  if (!crdt) return rows;
  const view = await crdt.project(expected, { id: conversationId, title: '' }, rows);
  await ctx.localAccess(expected);
  return view.messages;
}

export async function listAllProjectedMessages(
  ctx: ConversationsContext,
  conversations: ReadonlyArray<Pick<Conversation, 'id'>>,
  owner?: string,
): Promise<Message[]> {
  const expected = (await ctx.localAccess(owner)).connectedDid;
  const active = new Set(conversations.map(c => c.id));
  if (!active.size) return [];
  const grouped = new Map<string, Message[]>();
  for (const row of await ctx.list('message', expected)) {
    const msg = row as unknown as Message;
    const cid = msg.conversationId;
    if (!cid || !active.has(cid)) continue;
    const list = grouped.get(cid);
    if (list) list.push(msg);
    else grouped.set(cid, [msg]);
  }
  const crdt = ctx.getConversationCrdt();
  const batches = await mapWithConcurrency([...grouped.entries()], 4, async ([conversationId, group]) => {
    group.sort(byMessageOrder);
    if (!crdt) return group;
    const view = await crdt.project(expected, { id: conversationId, title: '' }, group);
    return view.deleted ? [] : view.messages;
  });
  await ctx.localAccess(expected);
  return batches.flat();
}

export async function deleteConversationMessages(
  ctx: ConversationsContext,
  conversationId: string,
  items: Array<{ id: string; logicalId?: string }>,
  owner?: string,
): Promise<void> {
  if (!items.length) return;
  const expected = (await ctx.localAccess(owner)).connectedDid;
  const crdt = ctx.getConversationCrdt();
  const hasCrdt = crdt && (await ctx.sessionsAuthorized(expected));
  for (const item of items) {
    if (hasCrdt) {
      await crdt.removeMessage(expected, conversationId, item.logicalId ?? item.id);
    }
    await ctx.remove('message', item.id, expected).catch(() => {});
    ctx.changed({ owner: expected, type: 'message', id: item.id, deleted: true });
  }
}

const byTraceOrder = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
  String(a.id ?? a.traceId ?? '').localeCompare(String(b.id ?? b.traceId ?? ''));

export async function listConversationRuns(
  ctx: ConversationsContext,
  conversationId: string,
  owner?: string,
): Promise<Run[]> {
  return (await ctx.list('trace', owner))
    .filter(item => item.conversationId === conversationId)
    .sort(byTraceOrder) as unknown as Run[];
}

export async function listAllTraces(ctx: ConversationsContext, owner?: string): Promise<AnyTraceRecord[]> {
  return (await ctx.list('trace', owner)).sort(byTraceOrder) as unknown as AnyTraceRecord[];
}

export async function listConversationFeedbacks(
  ctx: ConversationsContext,
  conversationId: string,
  owner?: string,
): Promise<(FeedbackRecord & { id: string })[]> {
  return (await ctx.list('feedback', owner))
    .filter(item => item.conversationId === conversationId)
    .map(item => item as unknown as FeedbackRecord & { id: string })
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
}

export async function saveConversationFeedback(
  ctx: ConversationsContext,
  data: FeedbackRecord,
  owner?: string,
): Promise<FeedbackRecord & { id: string }> {
  const expected = owner ?? (await ctx.localAccess()).connectedDid;
  return ctx.createDurable<FeedbackRecord & { id: string }>('feedback', data as unknown as JsonData, expected);
}
