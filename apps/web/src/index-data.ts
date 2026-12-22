import { browserData } from './enbox-client';
import { BrowserProtocolService } from './browser-protocols';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import {
  protocolPaths,
  type ProtocolBundle,
  type ProtocolDetail,
  type ProtocolRecord,
} from '@briand/shared/record-schema';
import { LocalMemoryIndex, type IndexSource } from './memory-index';
import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { browserConversationCrdt } from './conversation-crdt';
import type { SessionMessageLike } from '@briand/shared/session-crdt';
import { detectCredentialLeak, isActiveMemory, resolveMemorySet, type MemoryRecord } from '@briand/shared/memory';
import { purgeTargetDigest } from '@briand/shared/purge-plan';

const assistantProtocolUri = BriandProtocol.definition.module;
const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
const observers = new Map<string, Set<() => void>>();
const dirtyWatchers = new Map<string, () => void>();
const ownerChangeVersion = new Map<string, number>();
const refreshedVersion = new Map<string, number>();
const refreshingCount = new Map<string, number>();
const supportedIndexRecordTypes = new Set<string>(['memory', 'message', 'conversation', 'trace', 'feedback']);

export function hasRefreshedBrowserIndex(owner: string): boolean {
  return refreshedVersion.has(owner);
}
export function needsBrowserIndexRefresh(owner: string): boolean {
  const synced = refreshedVersion.get(owner);
  if (synced === undefined) return true;
  return synced < (ownerChangeVersion.get(owner) ?? 0);
}
/** Marks an already-initialized owner index dirty so the next Search open refreshes automatically.
 * No-op before the owner's first Search refresh so initial login stays lazy. */
export function markBrowserIndexDirty(owner: string): void {
  if (!refreshedVersion.has(owner) && !refreshingCount.has(owner)) return;
  ownerChangeVersion.set(owner, (ownerChangeVersion.get(owner) ?? 0) + 1);
}
function stopOwnerDirtyWatcher(owner: string) {
  dirtyWatchers.get(owner)?.();
  dirtyWatchers.delete(owner);
}
function ensureBrowserIndexDirtyWatcher(owner: string) {
  if (dirtyWatchers.has(owner)) return;
  const stopRecords = browserData.subscribeRecords(event => {
    if (event.owner !== owner || !supportedIndexRecordTypes.has(event.type)) return;
    if (!observers.get(owner)?.size || refreshingCount.has(owner)) {
      markBrowserIndexDirty(owner);
    }
  });
  const stopGrants = browserData.subscribeGrants(addedModules => {
    if (!addedModules.length) return;
    if (browserData.getSnapshot().did === owner) markBrowserIndexDirty(owner);
  });
  dirtyWatchers.set(owner, () => {
    stopRecords();
    stopGrants();
  });
}
export function resetBrowserIndexState(owner: string): void {
  refreshedVersion.delete(owner);
  ownerChangeVersion.delete(owner);
  stopOwnerDirtyWatcher(owner);
}
function stopOwnerObservers(owner: string) {
  for (const stop of observers.get(owner) ?? []) stop();
  observers.delete(owner);
}
type RawRecord = Record<string, unknown> & { id: string };
export type AssistantIndexType = 'memory' | 'message' | 'conversation' | 'trace' | 'feedback';
function extractSourceConversationIds(record: Record<string, unknown> | undefined): string[] {
  if (!record) return [];
  const ids = new Set<string>();
  if (typeof record.sourceConversationId === 'string' && record.sourceConversationId)
    ids.add(record.sourceConversationId);
  if (typeof record.conversationId === 'string' && record.conversationId) ids.add(record.conversationId);
  if (Array.isArray(record.sourceConversationIds)) {
    for (const cid of record.sourceConversationIds) if (typeof cid === 'string' && cid) ids.add(cid);
  }
  const evidence = record.evidence;
  if (Array.isArray(evidence)) {
    for (const entry of evidence) {
      if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).conversationId === 'string') {
        const cid = (entry as { conversationId: string }).conversationId;
        if (cid) ids.add(cid);
      }
    }
  } else if (evidence && typeof evidence === 'object') {
    const evObj = evidence as Record<string, unknown>;
    if (Array.isArray(evObj.sourceConversationIds)) {
      for (const cid of evObj.sourceConversationIds) if (typeof cid === 'string' && cid) ids.add(cid);
    }
    if (typeof evObj.conversationId === 'string' && evObj.conversationId) ids.add(evObj.conversationId);
  }
  return [...ids];
}
export function assistantIndexSource(type: AssistantIndexType, record: RawRecord): IndexSource {
  const attachments = type === 'message' ? sanitizeAttachmentRefs(record.attachments) : [];
  const attachmentText = attachments
    .map(
      ref =>
        `Attachment: ${ref.filename} (${ref.mimeType}). ${ref.analysis?.coverage || 'No analysis available.'}\n${ref.analysis?.status === 'ready' ? ref.analysis.text || '' : ''}`,
    )
    .join('\n\n');
  const memoryExternal = type === 'memory' && (record.originClass === 'agent' || record.originClass === 'external');
  const derivedConversationId =
    type === 'conversation'
      ? record.id
      : typeof record.conversationId === 'string'
        ? record.conversationId
        : typeof record.sourceConversationId === 'string'
          ? record.sourceConversationId
          : extractSourceConversationIds(record)[0];
  return {
    recordId: record.id,
    protocol: assistantProtocolUri,
    path: type,
    kind: type === 'memory' || type === 'message' ? type : 'record',
    trust:
      type === 'trace' || (type === 'message' && record.role === 'assistant')
        ? 'assistant'
        : attachments.length || memoryExternal
          ? 'external'
          : 'user',
    text:
      type === 'conversation'
        ? String(record.title || '')
        : type === 'trace'
          ? ''
          : type === 'feedback'
            ? [
                typeof record.rating === 'string' ? `Feedback (${record.rating})` : '',
                typeof record.note === 'string' ? record.note : '',
              ]
                .filter(Boolean)
                .join(': ')
            : [typeof record.content === 'string' ? record.content : '', attachmentText].filter(Boolean).join('\n\n'),
    // Raw reasoning, tool results and policy configuration are deliberately not
    // promoted into factual search. Trace metadata is still locally discoverable.
    data:
      type === 'memory'
        ? {
            category: record.category,
            kind: record.kind,
            status: record.status,
            originClass: record.originClass,
            slotKey: record.slotKey,
          }
        : type === 'trace'
          ? {
              kind: record.kind,
              status: record.status,
              model: record.model,
              durationMs: record.durationMs,
              appId: record.appId,
            }
          : type === 'feedback'
            ? { rating: record.rating, targetMessageId: record.targetMessageId }
            : undefined,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : undefined,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : undefined,
    version: String(record.dataCid || record.updatedAt || record.createdAt || ''),
    conversationId: derivedConversationId,
    sourceMessageId:
      type === 'message' ? record.id : typeof record.sourceMessageId === 'string' ? record.sourceMessageId : undefined,
  };
}
export function protocolIndexSource(protocol: string, record: ProtocolRecord): IndexSource {
  const recData = record.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : undefined;
  const derivedConversationId = extractSourceConversationIds(recData)[0];
  return {
    recordId: record.id,
    protocol,
    path: record.path,
    kind: 'record',
    trust: 'external',
    data: record.data,
    ...(derivedConversationId ? { conversationId: derivedConversationId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    version: record.updatedAt,
  };
}
export interface IndexConversationProjection {
  conversation: RawRecord;
  messages: RawRecord[];
  crdtEnabled: boolean;
  deleted: boolean;
  deletedMessageIds?: readonly string[];
}
export interface IndexDataDependencies {
  checkOwner(owner: string): Promise<void>;
  approvedBundles(): Promise<ProtocolBundle[]>;
  list(type: AssistantIndexType, owner: string): Promise<RawRecord[]>;
  readCompleteness(type: AssistantIndexType, owner: string): boolean;
  purgedDigests?(owner: string): Promise<ReadonlySet<string>>;
  projectConversation?(
    owner: string,
    conversation: RawRecord,
    messages: RawRecord[],
  ): Promise<IndexConversationProjection>;
  describe(id: string): Promise<ProtocolDetail>;
  records(
    id: string,
    input: { path: string; limit: number; cursor?: string },
  ): Promise<{ records: ProtocolRecord[]; incomplete: boolean; nextCursor?: string }>;
}
export interface RefreshIndexOptions {
  signal?: AbortSignal;
  background?: boolean;
  /** Explicit test seam; production never supplies remote inference or API access. */
  dependencies?: IndexDataDependencies;
  maxRecords?: number;
  maxBytes?: number;
}
async function dependencies(owner: string): Promise<IndexDataDependencies> {
  const protocols = new BrowserProtocolService({
    getEnbox: () => browserData.access(owner),
    authorizeProtocol: async () => {
      throw new Error('Indexing cannot request new wallet permissions.');
    },
    isAuthorized: uri => browserData.isAuthorized(uri),
  });
  return {
    checkOwner: async expected => {
      await browserData.localAccess(expected);
    },
    approvedBundles: () => browserData.approvedBundles(),
    list: (type, expected) => browserData.list(type, expected),
    readCompleteness: (type, expected) => browserData.readCompleteness(type, expected),
    purgedDigests: expected => browserData.purgedTargetDigests(expected),
    describe: id => protocols.describe(id),
    records: (id, input) => protocols.records(id, input),
    projectConversation: async (expected, conversation, messages) => {
      const result = await browserConversationCrdt.project(
        expected,
        { ...conversation, title: typeof conversation.title === 'string' ? conversation.title : '' },
        messages as unknown as SessionMessageLike[],
      );
      return {
        ...result,
        conversation: result.conversation as RawRecord,
        messages: result.messages as unknown as RawRecord[],
      };
    },
  };
}

interface IndexRead {
  rows: RawRecord[];
  complete: boolean;
}
const isIndexable = (type: AssistantIndexType, row: RawRecord) =>
  row &&
  typeof row.id === 'string' &&
  (type === 'conversation'
    ? typeof row.title === 'string'
    : type === 'trace'
      ? typeof row.createdAt === 'string' && row.kind !== 'trace.chunk'
      : type === 'feedback'
        ? typeof row.createdAt === 'string' && typeof row.rating === 'string'
        : typeof row.content === 'string' &&
          (type === 'memory'
            ? row.content.length <= 2000
            : ['user', 'assistant'].includes(String(row.role)) && typeof row.createdAt === 'string'));
function cachedReads(
  deps: IndexDataDependencies,
  owner: string,
  guard: () => Promise<void>,
  replacement?: { type: AssistantIndexType; record: RawRecord },
) {
  const reads = new Map<AssistantIndexType, Promise<IndexRead>>();
  return (type: AssistantIndexType) => {
    let pending = reads.get(type);
    if (!pending) {
      pending = (async () => {
        await guard();
        let rows: RawRecord[] = [];
        let complete = false;
        try {
          rows = await deps.list(type, owner);
          await guard();
          complete = deps.readCompleteness(type, owner);
        } catch {
          await guard();
        }
        if (replacement?.type === type)
          rows = [...rows.filter(row => row.id !== replacement.record.id), replacement.record];
        const valid = rows.filter(row => isIndexable(type, row));
        return { rows: valid, complete: complete && valid.length === rows.length };
      })();
      reads.set(type, pending);
    }
    return pending;
  };
}
/** Project each conversation once for this read batch. An unavailable projection
 * is not an empty authoritative snapshot and cannot erase unrelated cache rows. */
function indexProjector(
  index: LocalMemoryIndex,
  owner: string,
  deps: IndexDataDependencies,
  read: (type: AssistantIndexType) => Promise<IndexRead>,
  guard: () => Promise<void>,
) {
  const projections = new Map<
    string,
    Promise<(IndexConversationProjection & { removedIds: Set<string> }) | undefined>
  >();
  const conversation = async (conversationId: string) => {
    let pending = projections.get(conversationId);
    if (!pending) {
      pending = (async () => {
        const [conversations, messages] = await Promise.all([read('conversation'), read('message')]);
        await guard();
        const raw = conversations.rows.find(row => row.id === conversationId) || { id: conversationId, title: '' };
        const scoped = messages.rows.filter(row => row.conversationId === conversationId);
        let result: IndexConversationProjection;
        try {
          result = deps.projectConversation
            ? await deps.projectConversation(owner, raw, scoped)
            : { conversation: raw, messages: scoped, crdtEnabled: false, deleted: false, deletedMessageIds: [] };
          await guard();
        } catch {
          await guard();
          return;
        }
        if (result.conversation.id !== conversationId) return;
        const removedIds = new Set<string>();
        const tombstones = new Set((result.deletedMessageIds || []).filter(value => typeof value === 'string'));
        if (result.deleted === true) {
          await index.suppressConversation(assistantProtocolUri, conversationId);
          await guard();
        }
        const selected = new Set(result.messages.map(row => row.id));
        const logical = new Set(
          result.messages.map(row => (typeof row.logicalId === 'string' ? row.logicalId : row.id)),
        );
        for (const row of scoped) {
          const logicalId = typeof row.logicalId === 'string' ? row.logicalId : row.id;
          if (tombstones.has(row.id) || tombstones.has(logicalId)) {
            removedIds.add(row.id);
            removedIds.add(logicalId);
            await index.suppressSource(assistantProtocolUri, row.id);
            await guard();
          } else if (!selected.has(row.id) && logical.has(logicalId)) {
            await index.removeSource(assistantProtocolUri, row.id);
            await guard();
          }
        }
        return { ...result, removedIds };
      })();
      projections.set(conversationId, pending);
    }
    return pending;
  };
  let purgedPromise: Promise<ReadonlySet<string>> | undefined;
  const getPurged = () =>
    (purgedPromise ??= deps.purgedDigests ? deps.purgedDigests(owner) : Promise.resolve(new Set<string>()));
  const convDigestCache = new Map<string, Promise<string>>();
  const conversationTargetDigest = (cid: string) => {
    let cached = convDigestCache.get(cid);
    if (!cached) {
      cached = purgeTargetDigest('conversation', cid);
      convDigestCache.set(cid, cached);
    }
    return cached;
  };
  const hasPurgedConversationLineage = async (
    suppressed: ReadonlySet<string>,
    ...records: (Record<string, unknown> | undefined)[]
  ): Promise<string[]> => {
    if (!suppressed.size) return [];
    const cids = new Set<string>();
    for (const rec of records) for (const cid of extractSourceConversationIds(rec)) cids.add(cid);
    const matched: string[] = [];
    for (const cid of cids) {
      if (suppressed.has(await conversationTargetDigest(cid))) matched.push(cid);
    }
    return matched;
  };
  return async (type: AssistantIndexType, rows: RawRecord[]): Promise<IndexRead> => {
    if (type === 'memory') {
      const [fullRead, suppressed] = await Promise.all([read('memory'), getPurged()]);
      await guard();
      const rawById = new Map(fullRead.rows.map(r => [r.id, r]));
      for (const r of rows) if (!rawById.has(r.id)) rawById.set(r.id, r);
      const resolvedAll = resolveMemorySet(fullRead.rows as unknown as MemoryRecord[]);
      const resolvedMap = new Map(resolvedAll.map(item => [item.id, item]));
      const purgedIds = new Set<string>();
      const purgedConvIds = new Set<string>();
      if (suppressed.size) {
        const candidateIds = new Set<string>([...resolvedAll.map(i => i.id), ...rows.map(r => r.id)]);
        for (const id of candidateIds) {
          if (suppressed.has(await purgeTargetDigest('memory', id))) {
            purgedIds.add(id);
          }
          const matchedConvs = await hasPurgedConversationLineage(
            suppressed,
            rawById.get(id),
            resolvedMap.get(id) as unknown as Record<string, unknown>,
          );
          if (matchedConvs.length) {
            purgedIds.add(id);
            for (const cid of matchedConvs) purgedConvIds.add(cid);
          }
        }
      }
      for (const cid of purgedConvIds) {
        await index.suppressConversation(assistantProtocolUri, cid);
        await guard();
      }
      for (const id of purgedIds) {
        await index.suppressSource(assistantProtocolUri, id);
        await guard();
      }
      for (const item of resolvedAll) {
        if (!isActiveMemory(item) && !purgedIds.has(item.id)) {
          await index.removeSource(assistantProtocolUri, item.id);
          await guard();
        }
      }
      const activeRows: RawRecord[] = [];
      for (const row of rows) {
        const resolved = resolvedMap.get(row.id);
        if (!resolved || !isActiveMemory(resolved) || purgedIds.has(row.id)) continue;
        if (detectCredentialLeak(resolved.content).leaked) continue;
        activeRows.push({ ...row, ...resolved, id: row.id });
      }
      return { rows: activeRows, complete: true };
    }
    const suppressed = await getPurged();
    await guard();
    const projected: RawRecord[] = [];
    let complete = true;
    const groups = new Map<string, RawRecord[]>();
    for (const row of rows) {
      const key =
        type === 'conversation' ? row.id : typeof row.conversationId === 'string' ? row.conversationId : undefined;
      if (!key) {
        const matchedConvs = await hasPurgedConversationLineage(suppressed, row);
        if (matchedConvs.length) {
          for (const cid of matchedConvs) {
            await index.suppressConversation(assistantProtocolUri, cid);
            await guard();
          }
          await index.suppressSource(assistantProtocolUri, row.id);
          await guard();
          continue;
        }
        projected.push(row);
        continue;
      }
      let group = groups.get(key);
      if (!group) groups.set(key, (group = []));
      group.push(row);
    }
    for (const [conversationId, group] of groups) {
      if (suppressed.size && suppressed.has(await conversationTargetDigest(conversationId))) {
        await index.suppressConversation(assistantProtocolUri, conversationId);
        await guard();
        for (const row of group) {
          await index.suppressSource(assistantProtocolUri, row.id);
          await guard();
        }
        continue;
      }
      const view = await conversation(conversationId);
      await guard();
      if (!view) {
        complete = false;
        continue;
      }
      if (view.deleted) continue;
      if (type === 'conversation') {
        for (const row of group) projected.push({ ...row, ...view.conversation, id: row.id });
        continue;
      }
      if (type === 'message') {
        const wanted = new Set(group.map(row => row.id));
        for (const row of view.messages) {
          if (!wanted.has(row.id) || row.conversationId !== conversationId || view.removedIds.has(row.id)) continue;
          if (suppressed.size && suppressed.has(await purgeTargetDigest('message', row.id))) {
            await index.suppressSource(assistantProtocolUri, row.id);
            await guard();
            continue;
          }
          projected.push(row);
        }
        continue;
      }
      const tombstones = new Set(view.deletedMessageIds || []);
      for (const row of group) {
        const matchedConvs = await hasPurgedConversationLineage(suppressed, row);
        if (matchedConvs.length) {
          for (const cid of matchedConvs) {
            await index.suppressConversation(assistantProtocolUri, cid);
            await guard();
          }
          await index.suppressSource(assistantProtocolUri, row.id);
          await guard();
          continue;
        }
        const parent = typeof row.userMessageId === 'string' ? row.userMessageId : undefined;
        if (parent && (view.removedIds.has(parent) || tombstones.has(parent))) {
          await index.suppressSource(assistantProtocolUri, row.id);
          await guard();
          continue;
        }
        projected.push(row);
      }
    }
    return { rows: projected, complete };
  };
}

/** Read only through the browser's existing DWN grants. A failed or capped
 * refresh never treats missing rows as deletion; it retains the offline index
 * and explicitly records incomplete coverage. No inference service is used. */
export async function refreshBrowserIndex(
  index: LocalMemoryIndex,
  owner: string,
  options: RefreshIndexOptions = {},
): Promise<void> {
  if (index.ownerDid !== owner) throw new Error('The index belongs to a different wallet.');
  ensureBrowserIndexDirtyWatcher(owner);
  const startedVersion = ownerChangeVersion.get(owner) ?? 0;
  refreshingCount.set(owner, (refreshingCount.get(owner) ?? 0) + 1);
  try {
    const deps = options.dependencies ?? (await dependencies(owner));
    const guard = async () => {
      options.signal?.throwIfAborted();
      await deps.checkOwner(owner);
      options.signal?.throwIfAborted();
    };
    await guard();
    const bundles = await deps.approvedBundles();
    await guard();
    await index.setAuthorizedProtocols([assistantProtocolUri, ...bundles.map(bundle => bundle.definition.module)]);
    await guard();
    const maxRecords = Math.max(1, Math.min(options.maxRecords ?? 1000, 5000));
    const maxBytes = Math.max(1024, Math.min(options.maxBytes ?? 5_000_000, 8_000_000));
    let scanned = 0,
      bytes = 0;
    let remainingScopes = 5 + bundles.flatMap(bundle => protocolPaths(bundle)).filter(path => path.supported).length;
    const budget = () => {
      const count = Math.max(1, remainingScopes--);
      return {
        records: Math.ceil(Math.max(0, maxRecords - scanned) / count),
        bytes: Math.ceil(Math.max(0, maxBytes - bytes) / count),
      };
    };
    const read = cachedReads(deps, owner, guard);
    const project = indexProjector(index, owner, deps, read, guard);
    for (const type of ['memory', 'message', 'conversation', 'trace', 'feedback'] as const) {
      const allowance = budget();
      let scopeBytes = 0;
      const loaded = await read(type);
      await guard();
      const view = await project(type, loaded.rows);
      await guard();
      const valid = view.rows;
      let complete = loaded.complete && view.complete;
      const sources: IndexSource[] = [];
      for (const row of valid) {
        const source = assistantIndexSource(type, row);
        const size = byteLength(source);
        if (sources.length >= allowance.records || scopeBytes + size > allowance.bytes) {
          complete = false;
          break;
        }
        scanned++;
        bytes += size;
        scopeBytes += size;
        sources.push(source);
      }
      await index.reconcileScope('enbox:' + type, sources, {
        complete,
        status: complete ? 'complete' : 'partial',
        reason: complete ? undefined : 'Some records could not be read or exceeded this refresh limit.',
      });
      await guard();
    }
    const suppressedForProtocols = deps.purgedDigests ? await deps.purgedDigests(owner) : new Set<string>();
    await guard();
    for (const bundle of bundles) {
      await guard();
      let detail: ProtocolDetail | undefined;
      try {
        detail = await deps.describe(bundle.id);
        await guard();
      } catch {
        await guard();
      }
      const paths = detail?.paths ?? protocolPaths(bundle);
      for (const path of paths) {
        await guard();
        const scope = bundle.definition.module + ':' + path.path;
        if (!path.supported) {
          await index.reconcileScope(scope, [], {
            complete: false,
            status: 'unsupported',
            reason: path.reason || 'This path uses a format or structure that the local index cannot read.',
          });
          await guard();
          continue;
        }
        const allowance = budget();
        let scopeBytes = 0;
        const pageLimit = Math.max(1, Math.min(100, allowance.records));
        if (!detail?.authorized) {
          await index.reconcileScope(scope, [], {
            complete: false,
            status: 'failed',
            reason: 'The browser could not verify read access to this path.',
          });
          await guard();
          continue;
        }
        const collected: IndexSource[] = [];
        let cursor: string | undefined;
        let complete = false;
        let reason: string | undefined;
        let failed = false;
        const seenCursors = new Set<string>();
        do {
          if (collected.length >= allowance.records || scopeBytes >= allowance.bytes) {
            reason = 'This path reached its share of the bounded refresh budget. Other paths retain their own share.';
            break;
          }
          try {
            const page = await deps.records(bundle.id, {
              path: path.path,
              limit: pageLimit,
              ...(cursor ? { cursor } : {}),
            });
            await guard();
            let capped = false;
            for (const record of page.records) {
              if (suppressedForProtocols.size && record.data && typeof record.data === 'object') {
                const cids = extractSourceConversationIds(record.data as Record<string, unknown>);
                let recordPurged = false;
                for (const cid of cids) {
                  if (suppressedForProtocols.has(await purgeTargetDigest('conversation', cid))) {
                    recordPurged = true;
                    break;
                  }
                }
                if (recordPurged) {
                  await index.suppressSource(bundle.definition.module, record.id);
                  await guard();
                  continue;
                }
              }
              const source = protocolIndexSource(bundle.definition.module, record);
              const size = byteLength(source);
              if (collected.length >= allowance.records || scopeBytes + size > allowance.bytes) {
                capped = true;
                reason =
                  'This path reached its share of the bounded refresh budget. Other paths retain their own share.';
                break;
              }
              scanned++;
              bytes += size;
              scopeBytes += size;
              collected.push(source);
            }
            if (capped) break;
            if (!page.incomplete && !page.nextCursor) {
              complete = true;
              break;
            }
            if (!page.nextCursor || seenCursors.has(page.nextCursor)) {
              reason = 'The DWN did not provide a new continuation for this incomplete path.';
              break;
            }
            cursor = page.nextCursor;
            seenCursors.add(cursor);
          } catch {
            await guard();
            failed = true;
            reason = 'The browser could not finish reading this path. Cached records remain available.';
            break;
          }
          if (options.background) await new Promise<void>(resolve => setTimeout(resolve, 0));
          await guard();
        } while (cursor);
        try {
          await index.reconcileScope(scope, collected, {
            complete,
            status: complete ? 'complete' : failed ? 'failed' : 'partial',
            reason,
          });
        } catch {
          await guard();
          await index.reconcileScope(scope, [], {
            complete: false,
            status: 'partial',
            reason: 'The local index reached its storage limit. Cached records remain available.',
          });
        }
        await guard();
      }
    }
    const prev = refreshedVersion.get(owner) ?? -1;
    if (startedVersion > prev) refreshedVersion.set(owner, startedVersion);
  } finally {
    const remaining = (refreshingCount.get(owner) ?? 1) - 1;
    if (remaining <= 0) refreshingCount.delete(owner);
    else refreshingCount.set(owner, remaining);
    if (!refreshedVersion.has(owner) && !refreshingCount.has(owner)) {
      stopOwnerDirtyWatcher(owner);
      ownerChangeVersion.delete(owner);
    }
  }
}

/** Grant state is durable: open search handles check it before returning data,
 * including across tabs before BroadcastChannel invalidation is delivered. */
export async function restrictBrowserIndex(owner: string, protocols: readonly string[] = []): Promise<void> {
  refreshedVersion.delete(owner);
  ownerChangeVersion.delete(owner);
  if (!protocols.length) {
    stopOwnerDirtyWatcher(owner);
    stopOwnerObservers(owner);
    LocalMemoryIndex.closeOwner(owner);
  }
  const index = await LocalMemoryIndex.open(owner);
  try {
    await index.setAuthorizedProtocols(protocols);
  } finally {
    index.close();
  }
}
export async function clearBrowserIndex(owner: string): Promise<void> {
  resetBrowserIndexState(owner);
  stopOwnerObservers(owner);
  LocalMemoryIndex.closeOwner(owner);
  const index = await LocalMemoryIndex.open(owner);
  try {
    await index.clear();
  } finally {
    index.close();
  }
}

/** Apply a confirmed/local durable CRUD notification through the same logical
 * view used by refresh. Native deletion notifications identify exact records. */
export async function applyBrowserIndexEvent(
  index: LocalMemoryIndex,
  owner: string,
  event: { type: AssistantIndexType; id: string; record?: Record<string, unknown>; deleted?: boolean },
  deps?: IndexDataDependencies,
): Promise<void> {
  const access = deps ?? (await dependencies(owner));
  const guard = async () => {
    await access.checkOwner(owner);
  };
  await guard();
  if (event.deleted) {
    if (event.type === 'conversation') await index.suppressConversation(assistantProtocolUri, event.id);
    if (event.type === 'memory') await index.removeSource(assistantProtocolUri, event.id);
    else await index.suppressSource(assistantProtocolUri, event.id);
    await guard();
    return;
  }
  if (!event.record) return;
  const row = { ...event.record, id: event.id };
  if (!isIndexable(event.type, row)) return;
  const bundles = await access.approvedBundles();
  await guard();
  await index.setAuthorizedProtocols([assistantProtocolUri, ...bundles.map(bundle => bundle.definition.module)]);
  await guard();
  const read = cachedReads(access, owner, guard, { type: event.type, record: row });
  const project = indexProjector(index, owner, access, read, guard);
  const view = await project(event.type, [row]);
  await guard();
  if (view.rows.length)
    await index.upsertSources(
      view.rows.map(record => assistantIndexSource(event.type, record)),
      { scope: 'enbox:' + event.type },
    );
  else if (event.type === 'memory') await index.removeSource(assistantProtocolUri, event.id);
  await guard();
}

/** Observe local/confirmed browser CRUD so edits and deletion are reflected in
 * offline search immediately, without waiting for another inference turn. */
export function attachBrowserIndexUpdates(
  owner: string,
  onError?: (error: unknown) => void,
  onApplied?: () => void,
): () => void {
  let stopped = false;
  let pendingEvents = 0;
  let tail: Promise<unknown> = Promise.resolve();
  let opened: LocalMemoryIndex | undefined;
  const unsubscribe = browserData.subscribeRecords(event => {
    if (stopped || event.owner !== owner || !supportedIndexRecordTypes.has(event.type)) return;
    pendingEvents++;
    tail = tail
      .catch(() => {})
      .then(async () => {
        if (stopped) {
          markBrowserIndexDirty(owner);
          return;
        }
        await browserData.localAccess(owner);
        if (stopped) {
          markBrowserIndexDirty(owner);
          return;
        }
        if (!opened) opened = await LocalMemoryIndex.open(owner);
        if (stopped) {
          markBrowserIndexDirty(owner);
          return;
        }
        const deps = await dependencies(owner);
        const check = deps.checkOwner;
        deps.checkOwner = async expected => {
          if (stopped) throw new Error('The local index observer was stopped.');
          await check(expected);
          if (stopped) throw new Error('The local index observer was stopped.');
        };
        await applyBrowserIndexEvent(opened, owner, { ...event, type: event.type as AssistantIndexType }, deps);
        if (!stopped) onApplied?.();
      })
      .catch(error => {
        markBrowserIndexDirty(owner);
        if (!stopped) onError?.(error);
      })
      .finally(() => {
        pendingEvents = Math.max(0, pendingEvents - 1);
      });
  });
  const stop = () => {
    stopped = true;
    unsubscribe();
    observers.get(owner)?.delete(stop);
    if (pendingEvents > 0) markBrowserIndexDirty(owner);
    void tail.finally(() => opened?.close());
  };
  const active = observers.get(owner) ?? new Set<() => void>();
  active.add(stop);
  observers.set(owner, active);
  return stop;
}
