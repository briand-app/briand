import type { CollabDoc, DurableDeltaMeta } from '@enbox/crdt';
import { createYjs1Doc } from '@enbox/crdt/yjs1';
import type * as Y from 'yjs';
import { attachmentRecordIds } from './attachments';

export interface SessionConversation {
  id: string;
  title: string;
  createdAt?: string;
  updatedAt?: string;
}
export interface SessionMessageLike {
  id: string;
  logicalId?: string;
  conversationId?: string;
  role: 'user' | 'assistant';
  createdAt: string;
  replyTo?: string;
  attachments?: unknown;
}
export interface SessionMessageRef {
  logicalId: string;
  recordId: string;
  role: 'user' | 'assistant';
  createdAt: string;
  afterId?: string;
  replyTo?: string;
  attachmentIds?: string[];
}
export interface SessionSnapshot {
  conversationId: string;
  title?: string;
  hasExplicitTitle: boolean;
  deleted: boolean;
  messages: SessionMessageRef[];
  deletedMessageIds: string[];
}
const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
const titleText = (value: string) => value.trim().slice(0, 120);
const compare = (a: SessionMessageRef, b: SessionMessageRef) =>
  a.createdAt.localeCompare(b.createdAt) || a.logicalId.localeCompare(b.logicalId);
function reference(value: unknown): SessionMessageRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const entry = value as Record<string, unknown>;
  if (
    !identifier(entry.logicalId) ||
    !identifier(entry.recordId) ||
    !['user', 'assistant'].includes(String(entry.role)) ||
    typeof entry.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(entry.createdAt))
  )
    return;
  return {
    logicalId: entry.logicalId,
    recordId: entry.recordId,
    role: entry.role as 'user' | 'assistant',
    createdAt: new Date(entry.createdAt).toISOString(),
    ...(identifier(entry.afterId) && entry.afterId !== entry.logicalId ? { afterId: entry.afterId } : {}),
    ...(identifier(entry.replyTo) && entry.replyTo !== entry.logicalId ? { replyTo: entry.replyTo } : {}),
    ...(Array.isArray(entry.attachmentIds)
      ? { attachmentIds: [...new Set(entry.attachmentIds.filter(identifier))].slice(0, 4) }
      : {}),
  };
}
/** Stable topological ordering, with deterministic fallback for invalid cycles
 * and concurrent siblings. A remote clock cannot place a reply before its cause. */
export function orderSessionMessages(values: readonly SessionMessageRef[]): SessionMessageRef[] {
  const refs = new Map(values.map(value => [value.logicalId, value]));
  const byRecord = new Map(values.map(value => [value.recordId, value.logicalId]));
  const children = new Map<string, Set<string>>(),
    indegree = new Map<string, number>();
  for (const value of refs.values()) {
    const parents = new Set(
      [value.afterId, value.replyTo].flatMap(id => {
        const parent = id ? (refs.has(id) ? id : byRecord.get(id)) : undefined;
        return parent && parent !== value.logicalId ? [parent] : [];
      }),
    );
    indegree.set(value.logicalId, parents.size);
    for (const parent of parents) {
      const next = children.get(parent) ?? new Set<string>();
      next.add(value.logicalId);
      children.set(parent, next);
    }
  }
  const ordered = [...refs.values()].sort(compare),
    ready = ordered.filter(value => !indegree.get(value.logicalId));
  const result: SessionMessageRef[] = [];
  let cursor = 0;
  while (refs.size) {
    let next = ready.shift();
    if (!next) {
      while (cursor < ordered.length && !refs.has(ordered[cursor].logicalId)) cursor++;
      next = ordered[cursor++];
    }
    if (!next || !refs.has(next.logicalId)) continue;
    refs.delete(next.logicalId);
    result.push(next);
    for (const child of children.get(next.logicalId) ?? []) {
      const count = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, count);
      if (count === 0 && refs.has(child)) {
        const value = refs.get(child)!;
        let low = 0,
          high = ready.length;
        while (low < high) {
          const middle = (low + high) >>> 1;
          if (compare(ready[middle], value) <= 0) low = middle + 1;
          else high = middle;
        }
        ready.splice(low, 0, value);
      }
    }
  }
  return result;
}

/** Structured Yjs state inside the SDK's framed CollabDoc and durable shadow.
 * Only membership/title/order/deletion live here; message bodies remain DWN
 * records. Native writes are local edits; remote frames use applyDurable. */
export class SessionDocument {
  readonly doc: CollabDoc;
  private readonly native: Y.Doc;
  private readonly metadata: Y.Map<unknown>;
  private readonly members: Y.Map<unknown>;
  private readonly tombstones: Y.Map<unknown>;
  constructor(
    readonly conversationId: string,
    doc: CollabDoc = createYjs1Doc(),
  ) {
    if (!identifier(conversationId)) throw new Error('Invalid conversation identity.');
    this.doc = doc;
    this.native = doc.unwrap() as Y.Doc;
    this.metadata = this.native.getMap('session-metadata');
    this.members = this.native.getMap('session-members');
    this.tombstones = this.native.getMap('session-tombstones');
  }
  seedLegacy(conversation: SessionConversation, messages: readonly SessionMessageLike[]): void {
    if (conversation.id !== this.conversationId) throw new Error('The conversation changed.');
    this.native.transact(() => {
      if (!this.metadata.has('initialTitle') && typeof conversation.title === 'string')
        this.metadata.set('initialTitle', titleText(conversation.title));
      for (const message of messages) {
        if (message.conversationId !== undefined && message.conversationId !== this.conversationId) continue;
        const logicalId = message.logicalId ?? message.id;
        if (this.members.has(logicalId) || this.tombstones.has(logicalId)) continue;
        const value = reference({
          logicalId,
          recordId: message.id,
          role: message.role,
          createdAt: message.createdAt,
          replyTo: message.replyTo,
          attachmentIds: attachmentRecordIds(message.attachments),
        });
        if (value) this.members.set(logicalId, value);
      }
    });
  }
  upsertMessage(input: SessionMessageRef): void {
    const value = reference(input);
    if (!value) throw new Error('Invalid conversation message reference.');
    if (this.tombstones.has(value.logicalId) || this.metadata.get('deleted') === true) return;
    if (JSON.stringify(this.members.get(value.logicalId)) !== JSON.stringify(value))
      this.members.set(value.logicalId, value);
  }
  rename(title: string): void {
    const value = titleText(title);
    if (!value) throw new Error('A conversation title is required.');
    if (this.metadata.get('deleted') !== true && this.metadata.get('title') !== value)
      this.metadata.set('title', value);
  }
  removeMessage(logicalId: string): void {
    if (!identifier(logicalId)) throw new Error('Invalid message identity.');
    if (!this.tombstones.has(logicalId)) this.tombstones.set(logicalId, true);
  }
  removeConversation(): void {
    if (this.metadata.get('deleted') !== true) this.metadata.set('deleted', true);
  }
  snapshot(): SessionSnapshot {
    const explicit = this.metadata.get('title');
    const initial = this.metadata.get('initialTitle');
    const deleted = this.metadata.get('deleted') === true;
    const deletedMessageIds = [...this.tombstones.keys()].filter(identifier).sort();
    const removed = new Set(deletedMessageIds);
    const messages = deleted
      ? []
      : [...this.members.entries()].flatMap(([key, value]) => {
          const ref = reference(value);
          return ref && ref.logicalId === key && !removed.has(key) ? [ref] : [];
        });
    return {
      conversationId: this.conversationId,
      ...(typeof explicit === 'string'
        ? { title: titleText(explicit) }
        : typeof initial === 'string'
          ? { title: titleText(initial) }
          : {}),
      hasExplicitTitle: typeof explicit === 'string',
      deleted,
      messages: orderSessionMessages(messages),
      deletedMessageIds,
    };
  }
  applyDurable(frame: Uint8Array, meta: DurableDeltaMeta = {}) {
    const result = this.doc.applyDurable(frame, meta);
    if (!result.applied) throw new Error('Unsupported or invalid session CRDT frame.');
    return result;
  }
  exportFrame() {
    return this.doc.encodeFullState();
  }
}

/** Resolve only native records from this conversation. A CRDT reference never
 * authorizes fetching a different conversation or relabeling its message role. */
export function projectSessionMessages<T extends SessionMessageLike>(
  snapshot: SessionSnapshot,
  records: readonly T[],
): T[] {
  if (snapshot.deleted) return [];
  const removed = new Set(snapshot.deletedMessageIds);
  const local = records.filter(
    item =>
      item.conversationId === snapshot.conversationId &&
      ['user', 'assistant'].includes(item.role) &&
      identifier(item.id) &&
      !removed.has(item.logicalId ?? item.id) &&
      !removed.has(item.id),
  );
  const byRecord = new Map(local.map(item => [item.id, item]));
  const selected = new Map<string, T>();
  const refs: SessionMessageRef[] = [];
  for (const ref of snapshot.messages) {
    const item = byRecord.get(ref.recordId);
    if (!item || (item.logicalId ?? item.id) !== ref.logicalId || item.role !== ref.role) continue;
    selected.set(ref.logicalId, item);
    refs.push(ref);
  }
  // Unadopted legacy rows remain visible. Their next write/open with complete
  // history can enroll them; this keeps older clients and old chats readable.
  for (const item of [...local].sort((a, b) => a.id.localeCompare(b.id))) {
    const logicalId = item.logicalId ?? item.id;
    if (selected.has(logicalId)) continue;
    const ref = reference({
      logicalId,
      recordId: item.id,
      role: item.role,
      createdAt: item.createdAt,
      replyTo: item.replyTo,
    });
    if (!ref) continue;
    selected.set(logicalId, item);
    refs.push(ref);
  }
  return orderSessionMessages(refs).map(ref => selected.get(ref.logicalId)!);
}
