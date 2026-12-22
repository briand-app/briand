import MiniSearch from 'minisearch';
import { sha256Hex as digest } from '@briand/shared/capability-contract';
import { isSecretFieldKey } from '@briand/shared/memory';

export type IndexKind = 'memory' | 'message' | 'record';
export type SourceTrust = 'user' | 'assistant' | 'external';
export interface IndexSource {
  recordId: string;
  protocol: string;
  path: string;
  kind: IndexKind;
  trust: SourceTrust;
  text?: string;
  title?: string;
  data?: unknown;
  conversationId?: string;
  createdAt?: string;
  updatedAt?: string;
  version?: string;
  sourceMessageId?: string;
}
export interface IndexedEntities {
  emails: string[];
  phones: string[];
  names: string[];
  projects: string[];
}
export interface IndexHit extends Omit<IndexSource, 'data'> {
  id: string;
  sourceId: string;
  text: string;
  score: number;
  entities: IndexedEntities;
  dates: string[];
  fields: Record<string, string[]>;
  sourceTruncated: boolean;
}
export interface IndexScope {
  scope: string;
  complete: boolean;
  updatedAt: string;
  recordCount: number;
  status?: 'complete' | 'partial' | 'failed' | 'unsupported';
  reason?: string;
}
export interface IndexCoverage {
  complete: boolean;
  scopeLimited: true;
  scopes: IndexScope[];
  indexedSources: number;
  indexedChunks: number;
  truncatedSources: number;
}
export interface SearchOptions {
  limit?: number;
  protocol?: string;
  path?: string;
  kind?: IndexKind;
  kinds?: IndexKind[];
  includeAssistant?: boolean;
  excludeConversationId?: string;
  after?: string;
  before?: string;
  entity?: { type: keyof IndexedEntities; value: string };
  field?: { path: string; value: string };
}
interface StoredSource extends Omit<IndexSource, 'data'> {
  owner: string;
  sourceId: string;
  scope: string;
  text: string;
  fingerprint: string;
  entities: IndexedEntities;
  dates: string[];
  fields: Record<string, string[]>;
  truncated: boolean;
}
interface StoredScope extends IndexScope {
  owner: string;
}
interface IndexSettings {
  owner: string;
  protocols: string[];
  hiddenConversations?: string[];
  hiddenSources?: string[];
  suppressionVersion?: number;
}
const hiddenRows = (settings: Partial<IndexSettings> | undefined) => {
  const conversations = new Set(settings?.hiddenConversations || []),
    sources = new Set(settings?.hiddenSources || []);
  return (row: Pick<StoredSource, 'sourceId' | 'protocol' | 'conversationId' | 'kind'>) =>
    sources.has(row.sourceId) ||
    (row.kind !== 'memory' &&
      !!row.conversationId &&
      conversations.has(JSON.stringify([row.protocol, row.conversationId])));
};
interface SearchDocument {
  id: string;
  title: string;
  text: string;
  entities: string;
}
const DATABASE = 'enbox-memory-index-v1';
const MAX_SOURCES = 5000;
const MAX_SERIALIZED_CHARS = 8_000_000;
const MAX_SOURCE_CHARS = 32_000;
const CHUNK_CHARS = 1400;
const CHUNK_OVERLAP = 120;
const lower = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
const unique = (values: string[]) => [...new Set(values)].slice(0, 64);
const isoDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}/.test(value) && Number.isFinite(Date.parse(value)) ? value : undefined;
export const normalizePhone = (value: string) => {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 ? (value.trim().startsWith('+') ? '+' : '') + digits : undefined;
};
function fieldsOf(data: unknown): { fields: Record<string, string[]>; text: string; truncated: boolean } {
  const fields: Record<string, string[]> = Object.create(null);
  const lines: string[] = [];
  let length = 0,
    count = 0,
    truncated = false;
  const visit = (value: unknown, path: string, depth: number) => {
    if (isSecretFieldKey(path)) return;
    if (depth > 8 || count >= 256 || length >= MAX_SOURCE_CHARS) {
      truncated = true;
      return;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      const original = String(value);
      const text = original.slice(0, 2000);
      if (text.length !== original.length) truncated = true;
      const label = path || 'value';
      fields[label] = [...(fields[label] ?? []), text].slice(0, 32);
      const line = `${label}: ${text}`;
      lines.push(line);
      length += line.length;
      count++;
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < Math.min(value.length, 128); i++)
        visit(value[i], path ? `${path}.${i}` : String(i), depth + 1);
      if (value.length > 128) truncated = true;
      return;
    }
    if (value && typeof value === 'object')
      for (const [key, item] of Object.entries(value)) visit(item, path ? `${path}.${key}` : key, depth + 1);
  };
  visit(data, '', 0);
  return {
    fields,
    text: lines.join('\n').slice(0, MAX_SOURCE_CHARS),
    truncated: truncated || length > MAX_SOURCE_CHARS,
  };
}
export function extractIndexFacets(
  text: string,
  fields: Record<string, string[]> = {},
): { entities: IndexedEntities; dates: string[] } {
  // Tokenize first: an unanchored greedy email regex can backtrack quadratically
  // on a long hostile word with no @, blocking the browser's UI thread.
  const emails = text
    .split(/[\s<>()\[\]{}:,;"“”]+/u)
    .filter(token => token.length <= 254)
    .map(token => token.replace(/[.,;:!?]+$/g, ''))
    .filter(token =>
      /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Z0-9](?:[A-Z0-9.-]{0,251}[A-Z0-9])?\.[A-Z]{2,63}$/i.test(token),
    )
    .map(lower);
  const phones: string[] = [],
    names: string[] = [],
    projects: string[] = [];
  for (const [path, values] of Object.entries(fields)) {
    if (/(?:^|\.)(?:phones?|phoneNumbers?|mobile|telephone|tel)(?:\.|$)/i.test(path))
      for (const value of values) {
        const normalized = normalizePhone(value);
        if (normalized) phones.push(normalized);
      }
    if (/(?:^|\.)(?:name|fullName|displayName|firstName|lastName|contactName|personName)$/i.test(path))
      names.push(...values.map(lower));
    if (/(?:^|\.)(?:project|projectName|projectTitle)$/i.test(path)) projects.push(...values.map(lower));
  }
  for (const match of text.matchAll(
    /\bproject(?:\s+is)?\s+(?:named|called)\s+["“]?([\p{L}\p{N}][\p{L}\p{N}_-]{1,80})/giu,
  ))
    projects.push(lower(match[1]));
  const dates = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?\b/g)]
    .map(match => isoDate(match[0]))
    .filter((value): value is string => !!value);
  return {
    entities: { emails: unique(emails), phones: unique(phones), names: unique(names), projects: unique(projects) },
    dates: unique(dates),
  };
}
export function chunkIndexText(text: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < text.length && chunks.length < 32; ) {
    let end = Math.min(start + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const boundary = text.lastIndexOf('\n', end);
      if (boundary > start + CHUNK_CHARS / 2) end = boundary;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end === text.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP);
  }
  return chunks;
}
function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Local index storage failed.'));
  });
}
function complete(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('Local index transaction aborted.'));
    tx.onerror = () => reject(tx.error || new Error('Local index transaction failed.'));
  });
}

/** A rebuildable local index, never an authority or a substitute for DWN grants.
 * Sources/coverage are partitioned by wallet DID; no network calls or model
 * credentials are present. The active browser owner supplies the grant set. */
export class LocalMemoryIndex {
  private static handles = new Map<string, Set<LocalMemoryIndex>>();
  private static epochs = new Map<string, number>();
  private rows = new Map<string, StoredSource>();
  private chunks = new Map<string, Omit<IndexHit, 'score'>>();
  private scopes = new Map<string, IndexScope>();
  private authorized = new Set<string>();
  private searcher = this.newSearcher();
  private tail: Promise<unknown> = Promise.resolve();
  private suppressionVersion = 0;
  private stale = false;
  private closed = false;
  private channel?: BroadcastChannel;
  private readonly instanceId = crypto.randomUUID();
  private constructor(
    readonly ownerDid: string,
    private readonly db: IDBDatabase,
    private readonly name: string,
  ) {}
  static async open(
    ownerDid: string,
    options: { indexedDB?: IDBFactory; databaseName?: string } = {},
  ): Promise<LocalMemoryIndex> {
    if (typeof ownerDid !== 'string' || !ownerDid.startsWith('did:') || ownerDid.length > 2048)
      throw new Error('A verified wallet identity is required for the local index.');
    const factory = options.indexedDB ?? globalThis.indexedDB;
    if (!factory) throw new Error('IndexedDB is unavailable for local memory search.');
    const epoch = this.epochs.get(ownerDid) ?? 0;
    const name = options.databaseName ?? DATABASE;
    const opening = factory.open(name, 1);
    opening.onupgradeneeded = () => {
      const db = opening.result;
      const sources = db.createObjectStore('sources', { keyPath: ['owner', 'sourceId'] });
      sources.createIndex('owner', 'owner');
      const scopes = db.createObjectStore('scopes', { keyPath: ['owner', 'scope'] });
      scopes.createIndex('owner', 'owner');
      db.createObjectStore('settings', { keyPath: 'owner' });
    };
    const index = new LocalMemoryIndex(ownerDid, await request(opening), name);
    await index.load();
    if ((this.epochs.get(ownerDid) ?? 0) !== epoch) {
      index.close();
      throw new Error('This wallet’s local index was closed.');
    }
    const handles = this.handles.get(ownerDid) ?? new Set<LocalMemoryIndex>();
    handles.add(index);
    this.handles.set(ownerDid, handles);
    index.db.onversionchange = () => index.close();
    if (typeof BroadcastChannel !== 'undefined') {
      index.channel = new BroadcastChannel(name);
      index.channel.onmessage = event => {
        if (event.data?.owner === ownerDid && event.data?.instance !== index.instanceId) index.stale = true;
      };
    }
    return index;
  }
  /** Stop active/in-flight handles before logout or known grant revocation. */
  static closeOwner(ownerDid: string) {
    this.epochs.set(ownerDid, (this.epochs.get(ownerDid) ?? 0) + 1);
    for (const handle of this.handles.get(ownerDid) ?? []) handle.close();
    this.handles.delete(ownerDid);
  }
  private newSearcher() {
    return new MiniSearch<SearchDocument>({
      tokenize: text =>
        text
          .replace(/([a-z])([A-Z])/g, '$1 $2')
          .split(/[\s\p{P}]+/u)
          .filter(token => token.length > 0 && token.length <= 128),
      fields: ['title', 'text', 'entities'],
      idField: 'id',
      searchOptions: { boost: { title: 2, entities: 3 }, prefix: true, fuzzy: 0.15, combineWith: 'OR' },
    });
  }
  private async load() {
    const tx = this.db.transaction(['sources', 'scopes', 'settings'], 'readonly');
    const done = complete(tx);
    const [rows, scopes, settings] = await Promise.all([
      request(tx.objectStore('sources').index('owner').getAll(this.ownerDid)) as Promise<StoredSource[]>,
      request(tx.objectStore('scopes').index('owner').getAll(this.ownerDid)) as Promise<StoredScope[]>,
      request(tx.objectStore('settings').get(this.ownerDid)) as Promise<IndexSettings | undefined>,
    ]);
    await done;
    if (this.closed) return;
    this.rows.clear();
    this.chunks.clear();
    this.scopes.clear();
    this.searcher = this.newSearcher();
    this.authorized = new Set(settings?.protocols || []);
    this.suppressionVersion = settings?.suppressionVersion || 0;
    const hidden = hiddenRows(settings);
    for (const scope of scopes)
      this.scopes.set(scope.scope, {
        scope: scope.scope,
        complete: scope.complete,
        updatedAt: scope.updatedAt,
        recordCount: scope.recordCount,
        status: scope.status,
        reason: scope.reason,
      });
    for (const row of rows)
      if (this.authorized.has(row.protocol) && !hidden(row)) {
        this.rows.set(row.sourceId, row);
        this.addChunks(row);
      }
    this.stale = false;
  }
  private addChunks(row: StoredSource) {
    for (const [position, text] of chunkIndexText(row.text).entries()) {
      const id = `idx-${row.sourceId}-${position}`;
      const chunk: Omit<IndexHit, 'score'> = {
        id,
        sourceId: row.sourceId,
        recordId: row.recordId,
        protocol: row.protocol,
        path: row.path,
        kind: row.kind,
        trust: row.trust,
        title: row.title,
        text,
        conversationId: row.conversationId,
        sourceMessageId: row.sourceMessageId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        version: row.version,
        entities: row.entities,
        dates: row.dates,
        fields: row.fields,
        sourceTruncated: row.truncated,
      };
      this.chunks.set(id, chunk);
      this.searcher.add({ id, title: row.title || '', text, entities: Object.values(row.entities).flat().join(' ') });
    }
  }
  private deleteChunks(sourceId: string) {
    for (const [id, chunk] of this.chunks)
      if (chunk.sourceId === sourceId) {
        this.searcher.discard(id);
        this.chunks.delete(id);
      }
  }
  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail
      .catch(() => {})
      .then(async () => {
        if (this.closed) throw new Error('The local index is closed.');
        if (this.stale) await this.load();
        return operation();
      });
    this.tail = run;
    return run;
  }
  private changed() {
    this.channel?.postMessage({ owner: this.ownerDid, instance: this.instanceId });
  }
  private async normalize(source: IndexSource, scope: string): Promise<StoredSource> {
    if (
      !source ||
      typeof source.recordId !== 'string' ||
      !source.recordId ||
      source.recordId.length > 256 ||
      typeof source.protocol !== 'string' ||
      !source.protocol ||
      source.protocol.length > 2048 ||
      typeof source.path !== 'string' ||
      source.path.length > 512 ||
      !['memory', 'message', 'record'].includes(source.kind) ||
      !['user', 'assistant', 'external'].includes(source.trust)
    )
      throw new Error('Invalid local index source.');
    const structured = fieldsOf(source.data);
    const original = [typeof source.text === 'string' ? source.text : '', structured.text].filter(Boolean).join('\n');
    const text = original.slice(0, MAX_SOURCE_CHARS);
    const title = typeof source.title === 'string' ? source.title.slice(0, 300) : undefined;
    const facets = extractIndexFacets([title, text].filter(Boolean).join('\n'), structured.fields);
    const row: StoredSource = {
      owner: this.ownerDid,
      sourceId: await digest(JSON.stringify([source.protocol, source.recordId])),
      scope,
      recordId: source.recordId,
      protocol: source.protocol,
      path: source.path,
      kind: source.kind,
      trust: source.trust,
      text,
      title,
      conversationId: typeof source.conversationId === 'string' ? source.conversationId.slice(0, 256) : undefined,
      createdAt: typeof source.createdAt === 'string' ? source.createdAt : undefined,
      updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : undefined,
      sourceMessageId: typeof source.sourceMessageId === 'string' ? source.sourceMessageId.slice(0, 256) : undefined,
      version: typeof source.version === 'string' ? source.version.slice(0, 256) : undefined,
      fields: structured.fields,
      ...facets,
      truncated: structured.truncated || original.length > MAX_SOURCE_CHARS,
      fingerprint: '',
    };
    row.fingerprint = await digest(JSON.stringify({ ...row, fingerprint: undefined }));
    return row;
  }
  private async put(
    sources: IndexSource[],
    scope?: string,
    completeScope = false,
    details: Pick<IndexScope, 'status' | 'reason'> = {},
  ) {
    if (!Array.isArray(sources) || sources.length > MAX_SOURCES)
      throw new Error('Too many records for one local index operation.');
    if (scope !== undefined && (typeof scope !== 'string' || scope.length > 512))
      throw new Error('Invalid index scope.');
    const normalized: StoredSource[] = [];
    for (const source of sources) {
      if (!this.authorized.has(source.protocol)) throw new Error('This protocol is not authorized for local indexing.');
      normalized.push(await this.normalize(source, scope || `${source.protocol}:${source.path}`));
    }
    const tx = this.db.transaction(['sources', 'scopes', 'settings'], 'readwrite');
    const done = complete(tx);
    const store = tx.objectStore('sources');
    const currentSettings = (await request(tx.objectStore('settings').get(this.ownerDid))) as IndexSettings | undefined;
    if (normalized.some(row => !currentSettings?.protocols?.includes(row.protocol))) {
      tx.abort();
      await done.catch(() => {});
      throw new Error('Index authorization changed. Refresh before indexing these records.');
    }
    const hidden = hiddenRows(currentSettings);
    const accepted = normalized.filter(row => !hidden(row));
    const next = new Map([...this.rows].filter(([, row]) => !hidden(row)));
    if (completeScope) for (const [id, row] of next) if (row.scope === scope) next.delete(id);
    for (const row of accepted) next.set(row.sourceId, row);
    if (
      next.size > MAX_SOURCES ||
      [...next.values()].reduce((sum, row) => sum + JSON.stringify(row).length, 0) > MAX_SERIALIZED_CHARS
    ) {
      tx.abort();
      await done.catch(() => {});
      throw new Error('The local index reached its size limit. Narrow the indexed sources.');
    }
    this.suppressionVersion = currentSettings?.suppressionVersion || 0;
    const removed = [...this.rows.values()].filter(row => !next.has(row.sourceId));
    for (const row of removed) store.delete([this.ownerDid, row.sourceId]);
    for (const row of accepted) if (this.rows.get(row.sourceId)?.fingerprint !== row.fingerprint) store.put(row);
    let updatedScope: StoredScope | undefined;
    if (scope) {
      const previous = this.scopes.get(scope);
      const row: StoredScope = {
        owner: this.ownerDid,
        scope,
        complete: completeScope,
        status: details.status ?? (completeScope ? 'complete' : 'partial'),
        reason: details.reason?.slice(0, 300),
        updatedAt: new Date().toISOString(),
        recordCount: [...next.values()].filter(row => row.scope === scope).length,
      };
      // A partial refresh never claims that omitted records were deleted.
      if (!completeScope && previous?.complete) row.complete = false;
      tx.objectStore('scopes').put(row);
      updatedScope = row;
    }
    await done;
    if (this.closed) return;
    if (updatedScope) {
      const { owner: _owner, ...coverage } = updatedScope;
      this.scopes.set(updatedScope.scope, coverage);
    }
    for (const row of removed) {
      this.deleteChunks(row.sourceId);
      this.rows.delete(row.sourceId);
    }
    for (const row of accepted) {
      if (this.rows.get(row.sourceId)?.fingerprint === row.fingerprint) continue;
      this.deleteChunks(row.sourceId);
      this.rows.set(row.sourceId, row);
      this.addChunks(row);
    }
    this.changed();
  }
  upsertSources(sources: IndexSource[], options: { scope?: string } = {}) {
    return this.serialize(() => this.put(sources, options.scope));
  }
  reconcileScope(
    scope: string,
    sources: IndexSource[],
    options: { complete: boolean } & Pick<IndexScope, 'status' | 'reason'>,
  ) {
    return this.serialize(() => this.put(sources, scope, options.complete, options));
  }
  async setAuthorizedProtocols(protocols: readonly string[]) {
    return this.serialize(async () => {
      if (
        !Array.isArray(protocols) ||
        protocols.length > 100 ||
        protocols.some(p => typeof p !== 'string' || p.length > 2048)
      )
        throw new Error('Invalid local index protocol authorization.');
      const allowed = new Set(protocols);
      const tx = this.db.transaction(['sources', 'settings', 'scopes'], 'readwrite');
      const done = complete(tx);
      const [stored, scopeRows, settings] = await Promise.all([
        request(tx.objectStore('sources').index('owner').getAll(this.ownerDid)) as Promise<StoredSource[]>,
        request(tx.objectStore('scopes').index('owner').getAll(this.ownerDid)) as Promise<StoredScope[]>,
        request(tx.objectStore('settings').get(this.ownerDid)) as Promise<IndexSettings | undefined>,
      ]);
      const hidden = hiddenRows(settings);
      const kept = stored.filter(row => allowed.has(row.protocol) && !hidden(row));
      const removed = stored.filter(row => !allowed.has(row.protocol) || hidden(row));
      for (const row of removed) tx.objectStore('sources').delete([this.ownerDid, row.sourceId]);
      const nextScopes = new Map<string, IndexScope>();
      for (const row of scopeRows) {
        if (!allowed.size) {
          tx.objectStore('scopes').delete([this.ownerDid, row.scope]);
          continue;
        }
        const updated = {
          ...row,
          recordCount: kept.filter(item => item.scope === row.scope).length,
          complete: row.complete && !removed.some(item => item.scope === row.scope),
        };
        tx.objectStore('scopes').put(updated);
        const { owner: _owner, ...coverage } = updated;
        nextScopes.set(row.scope, coverage);
      }
      tx.objectStore('settings').put({ ...settings, owner: this.ownerDid, protocols: [...allowed] });
      this.suppressionVersion = settings?.suppressionVersion || 0;
      await done;
      if (this.closed) return;
      this.authorized = allowed;
      this.scopes = nextScopes;
      this.rows.clear();
      this.chunks.clear();
      this.searcher = this.newSearcher();
      for (const row of kept) {
        this.rows.set(row.sourceId, row);
        this.addChunks(row);
      }
      this.changed();
    });
  }
  removeSource(protocol: string, recordId: string) {
    return this.serialize(async () => {
      const sourceId = await digest(JSON.stringify([protocol, recordId]));
      const row = this.rows.get(sourceId);
      if (!row) return;
      const tx = this.db.transaction(['sources', 'scopes'], 'readwrite');
      const done = complete(tx);
      tx.objectStore('sources').delete([this.ownerDid, sourceId]);
      const scope = this.scopes.get(row.scope);
      const updated = scope
        ? { ...scope, recordCount: Math.max(0, scope.recordCount - 1), updatedAt: new Date().toISOString() }
        : undefined;
      if (updated) tx.objectStore('scopes').put({ owner: this.ownerDid, ...updated });
      await done;
      if (this.closed) return;
      if (updated) this.scopes.set(row.scope, updated);
      this.deleteChunks(sourceId);
      this.rows.delete(sourceId);
      this.changed();
    });
  }
  /** A confirmed CRDT tombstone must survive stale/partial refreshes and tabs. */
  private suppress(key: string, kind: 'conversation' | 'source') {
    return this.serialize(async () => {
      const tx = this.db.transaction(['sources', 'scopes', 'settings'], 'readwrite');
      const done = complete(tx);
      const settings = (await request(tx.objectStore('settings').get(this.ownerDid))) as IndexSettings | undefined;
      const next: IndexSettings = { ...settings, owner: this.ownerDid, protocols: settings?.protocols || [] };
      const field = kind === 'conversation' ? 'hiddenConversations' : 'hiddenSources';
      const values = new Set(next[field] || []);
      values.add(key);
      next[field] = [...values];
      next.suppressionVersion = (settings?.suppressionVersion || 0) + 1;
      tx.objectStore('settings').put(next);
      const hidden = hiddenRows(next);
      const stored = (await request(tx.objectStore('sources').index('owner').getAll(this.ownerDid))) as StoredSource[];
      const kept = stored.filter(row => !hidden(row));
      for (const row of stored) if (hidden(row)) tx.objectStore('sources').delete([this.ownerDid, row.sourceId]);
      const scopes = (await request(tx.objectStore('scopes').index('owner').getAll(this.ownerDid))) as StoredScope[];
      for (const scope of scopes)
        tx.objectStore('scopes').put({ ...scope, recordCount: kept.filter(row => row.scope === scope.scope).length });
      await done;
      if (this.closed) return;
      await this.load();
      this.changed();
    });
  }
  suppressConversation(protocol: string, conversationId: string) {
    return this.suppress(JSON.stringify([protocol, conversationId]), 'conversation');
  }
  async suppressSource(protocol: string, recordId: string) {
    return this.suppress(await digest(JSON.stringify([protocol, recordId])), 'source');
  }
  async clear() {
    return this.serialize(async () => {
      const tx = this.db.transaction(['sources', 'scopes', 'settings'], 'readwrite');
      const done = complete(tx);
      const [sourceKeys, scopeKeys] = await Promise.all([
        request(tx.objectStore('sources').index('owner').getAllKeys(this.ownerDid)),
        request(tx.objectStore('scopes').index('owner').getAllKeys(this.ownerDid)),
      ]);
      for (const key of sourceKeys) tx.objectStore('sources').delete(key);
      for (const key of scopeKeys) tx.objectStore('scopes').delete(key);
      tx.objectStore('settings').delete(this.ownerDid);
      await done;
      this.rows.clear();
      this.chunks.clear();
      this.scopes.clear();
      this.authorized.clear();
      this.searcher = this.newSearcher();
      this.changed();
    });
  }
  async search(query: string, options: SearchOptions = {}): Promise<{ hits: IndexHit[]; coverage: IndexCoverage }> {
    return this.serialize(async () => {
      if (typeof query !== 'string' || query.length > 4000) throw new Error('Local search query is too long.');
      // BroadcastChannel delivery is asynchronous. Recheck the durable grant
      // set so a just-revoked protocol or cleared profile cannot leak from a
      // stale tab before its invalidation message arrives.
      const authTx = this.db.transaction('settings', 'readonly');
      const authDone = complete(authTx);
      const settings = (await request(authTx.objectStore('settings').get(this.ownerDid))) as IndexSettings | undefined;
      await authDone;
      const durableProtocols = settings?.protocols ?? [];
      if (
        (settings?.suppressionVersion || 0) !== this.suppressionVersion ||
        durableProtocols.length !== this.authorized.size ||
        durableProtocols.some(protocol => !this.authorized.has(protocol))
      )
        await this.load();
      const limit = Math.max(0, Math.min(options.limit ?? 8, 30));
      const normalized = lower(query);
      const found = this.searcher.search(query);
      const scored = new Map(found.map(hit => [String(hit.id), hit.score]));
      // Exact entity matches survive punctuation/tokenization differences.
      for (const [id, chunk] of this.chunks)
        if (
          Object.values(chunk.entities)
            .flat()
            .some(entity => entity === normalized || entity === normalizePhone(query))
        )
          scored.set(id, (scored.get(id) || 0) + 15);
      if (!query.trim()) for (const [id] of this.chunks) scored.set(id, 1);
      const after = options.after ? Date.parse(options.after) : undefined;
      // A date-only upper bound includes that whole UTC calendar day.
      const before = options.before
        ? Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(options.before) ? options.before + 'T23:59:59.999Z' : options.before)
        : undefined;
      if ((after !== undefined && !Number.isFinite(after)) || (before !== undefined && !Number.isFinite(before)))
        throw new Error('Use valid dates for local search bounds.');
      const hits: IndexHit[] = [];
      for (const [id, baseScore] of scored) {
        const chunk = this.chunks.get(id)!;
        if (
          !chunk ||
          !this.authorized.has(chunk.protocol) ||
          (options.protocol && chunk.protocol !== options.protocol) ||
          (options.path && chunk.path !== options.path) ||
          (options.kind && chunk.kind !== options.kind) ||
          (options.kinds && !options.kinds.includes(chunk.kind)) ||
          (options.includeAssistant === false && chunk.trust === 'assistant') ||
          (options.excludeConversationId && chunk.conversationId === options.excludeConversationId)
        )
          continue;
        if (options.entity) {
          const expected =
            options.entity.type === 'phones' ? normalizePhone(options.entity.value) : lower(options.entity.value);
          if (!expected || !chunk.entities[options.entity.type]?.includes(expected)) continue;
        }
        if (
          options.field &&
          !chunk.fields[options.field.path]?.some(value => lower(value) === lower(options.field!.value))
        )
          continue;
        const dates = chunk.dates.length ? chunk.dates : [chunk.updatedAt || chunk.createdAt || ''];
        if (
          (after !== undefined || before !== undefined) &&
          !dates.some(value => {
            const time = Date.parse(value);
            return (
              Number.isFinite(time) &&
              (after === undefined || time >= after) &&
              (before === undefined || time <= before)
            );
          })
        )
          continue;
        const modified = Date.parse(chunk.updatedAt || chunk.createdAt || '');
        const age = Number.isFinite(modified) ? Math.max(0, Date.now() - modified) / 86400000 : 365;
        const trust = chunk.trust === 'assistant' ? 0.35 : chunk.trust === 'external' ? 0.8 : 1;
        const memStatus = chunk.kind === 'memory' ? chunk.fields.status?.[0] || 'confirmed' : undefined;
        const memKind = chunk.kind === 'memory' ? chunk.fields.kind?.[0] : undefined;
        const memoryWeight =
          chunk.kind === 'memory'
            ? 1.25 *
              (memStatus === 'confirmed' ? 1.15 : 1) *
              (memKind === 'decision' || memKind === 'constraint' ? 1.15 : 1)
            : 1;
        const score = baseScore * trust * memoryWeight + (1 / (1 + age / 30)) * 0.25;
        let excerpt = chunk.text;
        if (chunk.kind === 'record') {
          const preferred = Object.entries(chunk.fields)
            .filter(([key]) =>
              /(?:^|\.)(?:name|fullName|displayName|organization|company|jobTitle|project|projectName|title|startAt|endAt|expiryDate|location|emails|phones)(?:\.|$)/i.test(
                key,
              ),
            )
            .slice(0, 16)
            .map(([key, values]) => `${key}: ${values.map(value => value.slice(0, 160)).join(', ')}`)
            .join('\n')
            .slice(0, 650);
          if (preferred)
            excerpt = `Record fields from the same source:\n${preferred}\n\nRelevant source excerpt:\n${chunk.text.slice(0, 760)}`;
        }
        hits.push({ ...chunk, text: excerpt.slice(0, 1500), score });
      }
      hits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      // A conversation title is navigation metadata, often the first 70 chars
      // of its opening message. When that conversation has a matching message,
      // present the message instead of a second, duplicate-looking title card.
      // This changes only retrieval presentation; no stored records are removed.
      const matchedConversations = new Set(
        hits
          .filter(hit => hit.kind === 'message' && hit.conversationId)
          .map(hit => JSON.stringify([hit.protocol, hit.conversationId])),
      );
      // Keep a single best chunk per source so long records cannot crowd out the rest.
      const distinct: IndexHit[] = [];
      const seen = new Set<string>();
      for (const hit of hits) {
        if (
          hit.path === 'conversation' &&
          hit.recordId === hit.conversationId &&
          matchedConversations.has(JSON.stringify([hit.protocol, hit.conversationId]))
        )
          continue;
        if (!seen.has(hit.sourceId)) {
          seen.add(hit.sourceId);
          distinct.push(hit);
        }
        if (distinct.length >= limit) break;
      }
      const scopes = [...this.scopes.values()];
      const truncatedSources = [...this.rows.values()].filter(row => row.truncated).length;
      return {
        hits: limit ? distinct : [],
        coverage: {
          complete: scopes.length > 0 && scopes.every(scope => scope.complete) && truncatedSources === 0,
          scopeLimited: true,
          scopes,
          indexedSources: this.rows.size,
          indexedChunks: this.chunks.size,
          truncatedSources,
        },
      };
    });
  }
  close() {
    this.closed = true;
    this.channel?.close();
    this.db.close();
    this.rows.clear();
    this.chunks.clear();
    this.scopes.clear();
    this.searcher = this.newSearcher();
    LocalMemoryIndex.handles.get(this.ownerDid)?.delete(this);
  }
}
