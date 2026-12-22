import { createYjs1Doc } from '@enbox/crdt/yjs1';
import {
  DocumentSessions,
  type DocumentPersistence,
  type DurableDocumentUpdate,
  type DurableWriteRequest,
} from '@enbox/crdt/enbox';
import type { CollabDoc } from '@enbox/crdt';
import { SessionProtocol, SESSION_PROTOCOL_URI, MAX_SESSION_DELTA_BYTES } from '@briand/shared/session-protocol';
import {
  SessionDocument,
  projectSessionMessages,
  type SessionConversation,
  type SessionMessageLike,
} from '@briand/shared/session-crdt';
import { attachmentRecordIds } from '@briand/shared/attachments';
import { sha256Hex as hash } from '@briand/shared/capability-contract';
import { browserData, BrowserDataClient, BrowserDataError } from './enbox-client';
import { errorStatusOf as statusCode } from './error-text';
import { AssistantProtocol } from '@briand/shared/protocol';

interface Anchor {
  id: string;
  contextId: string;
  local: boolean;
}
type BrowserApi = Awaited<ReturnType<BrowserDataClient['localAccess']>>;
type NativeRecordMeta = { type: 'session' | 'session/delta'; id: string; timestamp: string; dataCid?: string };
interface AnchorInventory {
  api: BrowserApi;
  groups: Map<string, Anchor[]>;
  localRecords: Map<string, NativeRecordMeta>;
  remoteRecords: Map<string, { timestamp: string; dataCid?: string }>;
  remoteAvailable: boolean;
  expiresAt: number;
}
interface Entry {
  conversationId: string;
  anchors: Anchor[];
  writeAnchor?: Anchor;
  seen: Set<string>;
  document?: SessionDocument;
  off?: () => void;
}
interface Owner {
  sessions: DocumentSessions<CollabDoc>;
  entries: Map<string, Entry>;
  inventory?: AnchorInventory;
  inventoryPending?: { api: BrowserApi; promise: Promise<AnchorInventory> };
  inventoryEpoch: number;
}
export interface ConversationCrdtOptions {
  persistence?:
    | false
    | ((name: string, doc: CollabDoc, signal: AbortSignal) => DocumentPersistence | Promise<DocumentPersistence>);
  onError?: (error: unknown) => void;
  cacheMs?: number;
  now?: () => number;
}
const namesPrefix = 'enbox:session-crdt:v1:';
class ParentConversationGoneError extends BrowserDataError {
  constructor() {
    super('This conversation was deleted. Start a new conversation to continue.', 404);
  }
}
const id = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
export async function conversationKey(owner: string, conversationId: string) {
  return hash(JSON.stringify([owner, conversationId]));
}

/** Browser-owned structured session CRDT. Existing message bodies stay in
 * assistant/v1; this document merges membership, causal order, title and deletes.
 * Every competing bootstrap anchor is read. No cross-anchor squash is allowed. */
export class ConversationCrdtStore {
  private owners = new Map<string, Owner>();
  constructor(
    private readonly data: BrowserDataClient = browserData,
    private readonly options: ConversationCrdtOptions = {},
  ) {
    data.registerConversationCrdt(this);
  }
  async authorized(owner: string) {
    const allowed = await this.data.sessionsAuthorized(owner);
    if (!allowed) {
      const runtime = this.owners.get(owner);
      if (runtime) this.invalidateInventory(runtime);
    }
    return allowed;
  }
  async ensureAccess(owner: string) {
    await this.data.initialize();
    if (this.data.getSnapshot().did !== owner) throw new BrowserDataError('The connected wallet changed.', 409);
    if (await this.authorized(owner)) return;
    await this.data.connect([], true);
    await this.data.localAccess(owner);
    if (!(await this.authorized(owner)))
      throw new BrowserDataError(
        'Approve this browser’s conversation synchronization permissions in Enbox Wallet.',
        403,
      );
  }
  private async access(owner: string) {
    const api = await this.data.localAccess(owner);
    if (!(await this.authorized(owner)))
      throw new BrowserDataError('Enable conversation synchronization in this browser first.', 403);
    await this.data.localAccess(owner);
    return api;
  }
  private async fence(owner: string, runtime?: Owner) {
    await this.data.localAccess(owner);
    if (runtime && this.owners.get(owner) !== runtime)
      throw new BrowserDataError('The conversation session was closed.', 409);
  }
  private runtime(owner: string): Owner {
    let runtime = this.owners.get(owner);
    if (runtime) return runtime;
    const entries = new Map<string, Entry>();
    const persistence =
      this.options.persistence === false
        ? undefined
        : async (key: string, doc: CollabDoc, signal: AbortSignal) => {
            const name = namesPrefix + (await hash(owner)) + ':' + key;
            signal.throwIfAborted();
            if (typeof this.options.persistence === 'function') return this.options.persistence(name, doc, signal);
            const { createIndexedDbPersistence } = await import('@enbox/crdt/yjs1/indexeddb');
            signal.throwIfAborted();
            return createIndexedDbPersistence(name, doc);
          };
    runtime = {
      entries,
      inventoryEpoch: 0,
      sessions: new DocumentSessions({
        createDocument: createYjs1Doc,
        persistence,
        timers: { idleMs: 1500, backstopMs: 15000, convergenceMs: 1000 },
        onError: (key, error) => {
          this.data.setConversationPending(owner, key, true);
          this.options.onError?.(error);
        },
      }),
    };
    this.owners.set(owner, runtime);
    return runtime;
  }
  private invalidateInventory(runtime: Owner) {
    runtime.inventory = undefined;
    runtime.inventoryEpoch++;
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private async inventoryFence(owner: string, runtime: Owner, api: BrowserApi) {
    await this.fence(owner, runtime);
    if ((await this.data.localAccess(owner)) !== api)
      throw new BrowserDataError('Wallet access changed while loading conversation synchronization.', 409);
  }
  /** One owner-wide inventory replaces N repeated root queries for N legacy
   * chats. Only metadata is cached; selected conversations still read deltas. */
  private async inventory(owner: string, runtime: Owner, api: BrowserApi): Promise<AnchorInventory> {
    const cached = runtime.inventory;
    if (cached?.api === api && cached.expiresAt > this.now()) return cached;
    if (cached && cached.api !== api) this.invalidateInventory(runtime);
    if (runtime.inventoryPending?.api === api) return runtime.inventoryPending.promise;
    const epoch = runtime.inventoryEpoch;
    const task = this.scanInventory(owner, runtime, api).then(inventory => {
      if (runtime.inventoryEpoch === epoch && this.owners.get(owner) === runtime) runtime.inventory = inventory;
      return inventory;
    });
    const pending = { api, promise: task };
    runtime.inventoryPending = pending;
    try {
      return await task;
    } finally {
      if (runtime.inventoryPending === pending) runtime.inventoryPending = undefined;
    }
  }
  private async scanInventory(owner: string, runtime: Owner, api: BrowserApi): Promise<AnchorInventory> {
    const typed = api.using(SessionProtocol);
    const grouped = new Map<string, Map<string, Anchor>>();
    const localRecords = new Map<string, NativeRecordMeta>(),
      remoteRecords = new Map<string, { timestamp: string; dataCid?: string }>();
    const assigned = new Map<string, string>(),
      keys = new Map<string, string>();
    let observations = 0;
    const query = async (remote: boolean) => {
      const page = await typed.records.query('session', {
        ...(remote ? { from: owner } : {}),
        pagination: { limit: 100 },
      });
      await this.inventoryFence(owner, runtime, api);
      for await (const record of page) {
        if (++observations > 10_000)
          throw new BrowserDataError(
            'The conversation synchronization directory exceeds this browser’s supported size.',
            409,
          );
        await this.inventoryFence(owner, runtime, api);
        const value = await record.value();
        await this.inventoryFence(owner, runtime, api);
        if (
          record.module !== SESSION_PROTOCOL_URI ||
          record.modulePath !== 'session' ||
          !value ||
          typeof value !== 'object' ||
          value.schemaVersion !== 1 ||
          !id(value.conversationId)
        )
          continue;
        let key = keys.get(value.conversationId);
        if (!key) {
          key = await conversationKey(owner, value.conversationId);
          keys.set(value.conversationId, key);
          await this.inventoryFence(owner, runtime, api);
        }
        if (record.tags?.conversationKey !== key) continue;
        const prior = assigned.get(record.id);
        if (prior && prior !== value.conversationId)
          throw new BrowserDataError('A conversation synchronization anchor has conflicting identities.', 409);
        if (!prior && assigned.size >= 5000)
          throw new BrowserDataError(
            'The conversation synchronization directory exceeds this browser’s supported size.',
            409,
          );
        const anchors = grouped.get(value.conversationId) ?? new Map<string, Anchor>();
        if (anchors.size >= 64 && !anchors.has(record.id))
          throw new BrowserDataError('This conversation has too many competing synchronization anchors.', 409);
        const previous = anchors.get(record.id);
        anchors.set(record.id, { id: record.id, contextId: record.contextId, local: !remote || !!previous?.local });
        grouped.set(value.conversationId, anchors);
        assigned.set(record.id, value.conversationId);
        if (remote) remoteRecords.set(record.id, { timestamp: record.timestamp, dataCid: record.dataCid });
        else
          localRecords.set(record.id, {
            type: 'session',
            id: record.id,
            timestamp: record.timestamp,
            dataCid: record.dataCid,
          });
      }
    };
    await query(false);
    let remoteAvailable = true;
    try {
      await this.data.access(owner);
      await this.inventoryFence(owner, runtime, api);
      await query(true);
    } catch (error) {
      await this.inventoryFence(owner, runtime, api);
      if ([400, 401, 403, 409].includes(statusCode(error) ?? 0)) throw error;
      remoteAvailable = false;
    }
    const ttl = Math.max(0, this.options.cacheMs ?? 15_000);
    return {
      api,
      groups: new Map(
        [...grouped].map(([conversationId, anchors]) => [
          conversationId,
          [...anchors.values()].sort((a, b) => a.id.localeCompare(b.id)),
        ]),
      ),
      localRecords,
      remoteRecords,
      remoteAvailable,
      expiresAt: this.now() + (remoteAvailable ? ttl : Math.min(ttl, 1000)),
    };
  }
  private async readFrames(owner: string, conversationId: string, entry: Entry): Promise<DurableDocumentUpdate[]> {
    const api = await this.access(owner);
    const typed = api.using(SessionProtocol);
    const runtime = this.runtime(owner);
    const inventory = await this.inventory(owner, runtime, api);
    await this.inventoryFence(owner, runtime, api);
    const localRecords = new Map<string, NativeRecordMeta>();
    const remoteRecords = new Map<string, { timestamp: string; dataCid?: string }>();
    entry.anchors = inventory.groups.get(conversationId) ?? [];
    entry.writeAnchor = entry.anchors.find(anchor => anchor.local);
    for (const anchor of entry.anchors) {
      const local = inventory.localRecords.get(anchor.id),
        remote = inventory.remoteRecords.get(anchor.id);
      if (local) localRecords.set(anchor.id, local);
      if (remote) remoteRecords.set(anchor.id, remote);
    }
    const updates = new Map<string, DurableDocumentUpdate>();
    let bytes = 0,
      records = 0;
    for (const anchor of entry.anchors) {
      const queryDeltas = async (remote: boolean) => {
        const page = await typed.records.query('session/delta', {
          ...(remote ? { from: owner } : {}),
          within: anchor.contextId,
          pagination: { limit: 100 },
        });
        await this.fence(owner);
        for await (const record of page) {
          await this.fence(owner);
          if (
            record.module !== SESSION_PROTOCOL_URI ||
            record.modulePath !== 'session/delta' ||
            record.parentId !== anchor.id
          )
            continue;
          if (remote) remoteRecords.set(record.id, { timestamp: record.timestamp, dataCid: record.dataCid });
          else
            localRecords.set(record.id, {
              type: 'session/delta',
              id: record.id,
              timestamp: record.timestamp,
              dataCid: record.dataCid,
            });
          if (++records > 10_000)
            throw new BrowserDataError(
              'This conversation needs a larger synchronization window before continuing.',
              409,
            );
          if (entry.seen.has(record.id) || updates.has(record.id)) continue;
          const frame = await record.value();
          await this.fence(owner);
          if (!(frame instanceof Uint8Array) || frame.byteLength > MAX_SESSION_DELTA_BYTES || record.squash)
            throw new BrowserDataError('An unsupported conversation synchronization frame was found.', 409);
          bytes += frame.byteLength;
          if (bytes > 16 * 1024 * 1024)
            throw new BrowserDataError(
              'This conversation needs a larger synchronization window before continuing.',
              409,
            );
          updates.set(record.id, { recordId: record.id, data: frame, messageTimestamp: record.timestamp });
        }
      };
      if (anchor.local) await queryDeltas(false);
      if (inventory.remoteAvailable)
        try {
          await queryDeltas(true);
        } catch (error) {
          await this.fence(owner);
          if ([400, 401, 403, 409].includes(statusCode(error) ?? 0)) throw error;
        }
    }
    const unconfirmed = [...localRecords.values()].filter(record => {
      const remote = remoteRecords.get(record.id);
      return (
        !remote ||
        !(
          remote.timestamp > record.timestamp ||
          (remote.timestamp === record.timestamp && remote.dataCid === record.dataCid)
        )
      );
    });
    await this.data.rememberPendingSessionRecords(owner, unconfirmed);
    await this.fence(owner);
    return [...updates.values()];
  }
  private async assertParent(owner: string, conversationId: string) {
    const api = await this.access(owner);
    const typed = api.using(AssistantProtocol);
    const local = await typed.records.read('conversation', conversationId);
    await this.fence(owner);
    let remote;
    try {
      await this.data.access(owner);
      remote = await typed.records.read('conversation', { from: owner, filter: { recordId: conversationId } });
      await this.fence(owner);
    } catch (error) {
      await this.fence(owner);
      if ([400, 401, 403, 409].includes(statusCode(error) ?? 0)) throw error;
      if (local) return;
      throw new BrowserDataError('This conversation is unavailable while offline.', 503);
    }
    if (remote) return;
    if (local && (await this.data.coreRecordIsPending(owner, 'conversation', conversationId))) return;
    throw new ParentConversationGoneError();
  }
  private async write(owner: string, runtime: Owner, entry: Entry, request: DurableWriteRequest) {
    await this.fence(owner, runtime);
    if (request.squash || request.data.byteLength > MAX_SESSION_DELTA_BYTES)
      throw new BrowserDataError('This conversation update exceeds its supported frame size.', 413);
    await this.assertParent(owner, entry.conversationId);
    const api = await this.access(owner);
    const typed = api.using(SessionProtocol);
    let anchor = entry.writeAnchor;
    if (anchor && !(await typed.records.read('session', anchor.id))) anchor = undefined;
    await this.fence(owner, runtime);
    if (!anchor) {
      const key = await conversationKey(owner, entry.conversationId);
      await this.fence(owner, runtime);
      const roots = await typed.records.query('session', {
        filter: { tags: { conversationKey: key } },
        pagination: { limit: 100 },
      });
      await this.fence(owner, runtime);
      const choices: Anchor[] = [];
      for await (const record of roots) {
        const value = await record.value();
        await this.fence(owner, runtime);
        if (value.schemaVersion === 1 && value.conversationId === entry.conversationId)
          choices.push({ id: record.id, contextId: record.contextId, local: true });
      }
      anchor = choices.sort((a, b) => a.id.localeCompare(b.id))[0];
      if (!anchor) {
        const record = await typed.records.create('session', {
          data: { schemaVersion: 1, conversationId: entry.conversationId, createdAt: new Date().toISOString() },
          tags: { conversationKey: key },
        });
        this.invalidateInventory(runtime);
        await this.fence(owner, runtime);
        await this.data.rememberPendingSession(owner, 'session', record);
        anchor = { id: record.id, contextId: record.contextId, local: true };
      }
      entry.writeAnchor = anchor;
    }
    const record = await typed.records.create('session/delta', {
      data: request.data,
      parentContextId: anchor.contextId,
      ...(request.messageTimestamp ? { messageTimestamp: request.messageTimestamp } : {}),
      ...(request.dateCreated ? { dateCreated: request.dateCreated } : {}),
    });
    await this.fence(owner, runtime);
    await this.data.rememberPendingSession(owner, 'session/delta', record);
    await this.fence(owner, runtime);
    entry.seen.add(record.id);
    return record;
  }
  private async open(owner: string, conversationId: string) {
    if (!id(conversationId)) throw new BrowserDataError('Invalid conversation identity.');
    const runtime = this.runtime(owner);
    let entry = runtime.entries.get(conversationId);
    if (!entry) {
      entry = { conversationId, anchors: [], seen: new Set() };
      runtime.entries.set(conversationId, entry);
    }
    const selected = entry;
    const updates = await this.readFrames(owner, conversationId, entry);
    await this.fence(owner, runtime);
    let session;
    try {
      session = await runtime.sessions.open(conversationId, {
        create: request => this.write(owner, runtime, selected, request),
        writable: true,
        canSquash: false,
        updates,
        recover: this.options.persistence !== false && typeof indexedDB !== 'undefined',
      });
    } catch (error) {
      this.data.setConversationPending(owner, conversationId, runtime.sessions.hasPending());
      throw error;
    }
    await this.fence(owner, runtime);
    for (const update of updates) if (update.recordId) entry.seen.add(update.recordId);
    entry.document ??= new SessionDocument(conversationId, session.doc);
    entry.off ??= session.doc.onLocalUpdate(() => this.data.setConversationPending(owner, conversationId, true));
    return { runtime, entry, document: entry.document };
  }
  private async commit(owner: string, runtime: Owner, conversationId: string) {
    try {
      await runtime.sessions.drain(conversationId);
      await this.fence(owner, runtime);
      this.data.setConversationPending(owner, conversationId, false);
    } catch (error) {
      if (error instanceof ParentConversationGoneError) {
        const entry = runtime.entries.get(conversationId);
        entry?.off?.();
        await runtime.sessions.discard(conversationId, { clearPersistence: true });
        runtime.entries.delete(conversationId);
        this.data.setConversationPending(owner, conversationId, false);
      }
      throw error;
    }
  }
  async adopt(
    owner: string,
    conversation: SessionConversation,
    messages: readonly SessionMessageLike[],
  ): Promise<void> {
    await this.assertParent(owner, conversation.id);
    const { runtime, document } = await this.open(owner, conversation.id);
    // Bound each initial write; histories do not become one huge seed frame.
    if (!messages.length) {
      document.seedLegacy(conversation, []);
      await this.commit(owner, runtime, conversation.id);
    }
    for (let offset = 0; offset < messages.length; offset += 100) {
      document.seedLegacy(conversation, messages.slice(offset, offset + 100));
      await this.commit(owner, runtime, conversation.id);
    }
  }
  async addMessage(
    owner: string,
    conversation: SessionConversation,
    message: SessionMessageLike,
    options: { logicalId?: string; afterId?: string; replyTo?: string } = {},
  ): Promise<void> {
    if (message.conversationId !== undefined && message.conversationId !== conversation.id)
      throw new BrowserDataError('The message belongs to another conversation.', 409);
    if (message.role === 'user' && typeof window !== 'undefined') {
      const hooks = window as unknown as { __enboxCrdtAppendFailures?: number };
      if (typeof hooks.__enboxCrdtAppendFailures === 'number' && hooks.__enboxCrdtAppendFailures > 0) {
        hooks.__enboxCrdtAppendFailures -= 1;
        throw new BrowserDataError('Conversation update was interrupted. Retry the same draft.', 503);
      }
    }
    await this.assertParent(owner, conversation.id);
    const { runtime, document } = await this.open(owner, conversation.id);
    document.seedLegacy(conversation, []);
    document.upsertMessage({
      logicalId: options.logicalId ?? message.logicalId ?? message.id,
      recordId: message.id,
      role: message.role,
      createdAt: message.createdAt,
      ...(options.afterId ? { afterId: options.afterId } : {}),
      ...((options.replyTo ?? message.replyTo) ? { replyTo: options.replyTo ?? message.replyTo } : {}),
      attachmentIds: attachmentRecordIds(message.attachments),
    });
    await this.commit(owner, runtime, conversation.id);
  }
  async rename(owner: string, conversation: SessionConversation, title: string) {
    await this.assertParent(owner, conversation.id);
    const { runtime, document } = await this.open(owner, conversation.id);
    document.seedLegacy(conversation, []);
    document.rename(title);
    await this.commit(owner, runtime, conversation.id);
  }
  async removeMessage(owner: string, conversationId: string, logicalId: string) {
    await this.assertParent(owner, conversationId);
    const { runtime, document } = await this.open(owner, conversationId);
    document.removeMessage(logicalId);
    await this.commit(owner, runtime, conversationId);
  }
  async removeConversation(owner: string, conversationId: string) {
    await this.assertParent(owner, conversationId);
    const { runtime, document } = await this.open(owner, conversationId);
    document.removeConversation();
    await this.commit(owner, runtime, conversationId);
  }
  async project<C extends SessionConversation, T extends SessionMessageLike>(
    owner: string,
    conversation: C,
    messages: readonly T[],
  ): Promise<{ conversation: C; messages: T[]; crdtEnabled: boolean; deleted: boolean; deletedMessageIds: string[] }> {
    await this.data.localAccess(owner);
    if (!(await this.authorized(owner))) {
      await this.data.localAccess(owner);
      return {
        conversation,
        messages: messages.filter(
          item => item.conversationId === conversation.id && ['user', 'assistant'].includes(item.role),
        ),
        crdtEnabled: false,
        deleted: false,
        deletedMessageIds: [],
      };
    }
    const { document } = await this.open(owner, conversation.id);
    const snapshot = document.snapshot();
    return {
      conversation: {
        ...conversation,
        ...(snapshot.hasExplicitTitle && snapshot.title ? { title: snapshot.title } : {}),
      },
      messages: projectSessionMessages(snapshot, messages),
      crdtEnabled: true,
      deleted: snapshot.deleted,
      deletedMessageIds: snapshot.deletedMessageIds,
    };
  }
  async drainOwner(owner: string) {
    const runtime = this.owners.get(owner);
    if (runtime) {
      for (const key of runtime.entries.keys()) await this.commit(owner, runtime, key);
      await this.fence(owner, runtime);
    }
  }
  async closeOwner(owner: string, options: { clearPersistence?: boolean } = {}) {
    const runtime = this.owners.get(owner);
    if (!runtime) return;
    await this.drainOwner(owner);
    await this.fence(owner, runtime);
    for (const entry of runtime.entries.values()) entry.off?.();
    if (options.clearPersistence)
      for (const key of runtime.entries.keys()) await runtime.sessions.discard(key, { clearPersistence: true });
    await runtime.sessions.dispose();
    if (this.owners.get(owner) === runtime) this.owners.delete(owner);
  }
}
export const browserConversationCrdt = new ConversationCrdtStore();
