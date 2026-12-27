import type { Enbox } from '@enbox/browser';
import type { BriandProtocol, JsonData, RecordType } from '@briand/shared/briand-protocol';
import { updateRemoteRecord } from '@briand/shared/remote-records';
import { withBrowserLock } from '../browser-lock';
import { getActiveBriandProtocol } from '../confidential/vault';
import { mapWithConcurrency } from '../dwn-client-pacing';
import type { BrowserDataClient } from './client';
import { setPendingRecord } from './session';
import { BrowserDataError, corePending, flatten, type DecodedRecordRow, type PendingRecord } from './types';

export class DecodedRecordCache {
  private readonly entries = new Map<string, unknown>();

  clear(): void {
    this.entries.clear();
  }

  private get<T>(key: string): { hit: true; value: T } | { hit: false } {
    if (!this.entries.has(key)) return { hit: false };
    const value = this.entries.get(key) as T;
    this.entries.delete(key);
    this.entries.set(key, value);
    return { hit: true, value };
  }

  private remember(key: string, value: unknown): void {
    if (this.entries.has(key)) this.entries.delete(key);
    this.entries.set(key, value);
    while (this.entries.size > 2000) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  async decodeRecordValue<T>(
    api: Enbox,
    protocol: typeof BriandProtocol,
    path: string,
    record: { id: string; timestamp?: string; dataCid?: string; dataSize?: number; value(): Promise<unknown> },
    owner: string,
    remote: boolean,
  ): Promise<T> {
    const canKey =
      typeof record.timestamp === 'string' &&
      record.timestamp.length > 0 &&
      typeof record.dataCid === 'string' &&
      record.dataCid.length > 0;
    const key = canKey
      ? `${owner}\0${protocol.definition.module}\0${path}\0${record.id}\0${record.timestamp}\0${record.dataCid}`
      : undefined;
    if (key) {
      const cached = this.get<T>(key);
      if (cached.hit) return cached.value;
      // Inline payloads (<= 30_000 bytes) are already embedded in RecordsQuery replies
      // and decode directly from memory without an extra IndexedDB read or HTTP RecordsRead.
      const needsRemoteData = record.dataSize === undefined || record.dataSize > 30_000;
      if (remote && needsRemoteData) {
        try {
          const local = await (api.using(protocol as any) as any).records.read(path, record.id);
          if (local && local.timestamp === record.timestamp && local.dataCid === record.dataCid) {
            const value = (await local.value()) as T;
            this.remember(key, value);
            return value;
          }
        } catch {
          // Local synced record unavailable or mocked environment without local read; fall back to remote record.value().
        }
      }
    }
    const value = (await record.value()) as T;
    if (key) this.remember(key, value);
    return value;
  }

  async queryPaginatedRecords<T>(
    api: Enbox,
    protocol: typeof BriandProtocol,
    path: string,
    owner: string,
    remote: boolean,
  ): Promise<DecodedRecordRow<T>[]> {
    const items: DecodedRecordRow<T>[] = [];
    let page = await (api.using(protocol as any) as any).records.query(path, {
      ...(remote ? { from: owner } : {}),
      pagination: { limit: 100 },
    });
    while (page) {
      const decoded = await mapWithConcurrency<any, DecodedRecordRow<T>>(page.records, 8, async record => ({
        id: record.id,
        contextId: record.contextId,
        dateCreated: record.dateCreated,
        timestamp: record.timestamp,
        dataCid: record.dataCid,
        value: await this.decodeRecordValue<T>(api, protocol, path, record, owner, remote),
      }));
      items.push(...decoded);
      const next = await page.next();
      if (!next) break;
      page = next;
    }
    return items;
  }
}

export function dedupeInFlight<T>(
  cache: Map<string, Promise<unknown>>,
  key: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  if (key) {
    const existing = cache.get(key);
    if (existing) return existing as Promise<T>;
  }
  const task = run();
  if (key) cache.set(key, task);
  return task.finally(() => {
    if (key && cache.get(key) === task) cache.delete(key);
  });
}

export async function flushPendingRecords(client: BrowserDataClient, owner: string): Promise<{ remaining: number }> {
  const api = await client.localAccess(owner);
  const pending = (await client.readLocalState<PendingRecord[]>(owner, 'pending-records')) || [];
  if (!pending.length) return { remaining: 0 };
  await api.agent.sync.sync('push', { did: owner });
  const activeProtocol = getActiveBriandProtocol();
  const typed = api.using(activeProtocol);
  const confirmed = new Map<string, string | undefined>();
  for (const item of pending) {
    const local = await typed.records.read(item.type, item.id);
    if (!local) {
      confirmed.set(item.id, item.version);
      continue;
    }
    const remote = await typed.records.read(item.type, { from: owner, filter: { recordId: item.id } });
    if (
      remote &&
      (remote.timestamp > local.timestamp || (remote.timestamp === local.timestamp && remote.dataCid === local.dataCid))
    )
      confirmed.set(item.id, item.version);
  }
  await client.changePending(owner, items =>
    items.filter(item => !confirmed.has(item.id) || confirmed.get(item.id) !== item.version),
  );
  return { remaining: ((await client.readLocalState<PendingRecord[]>(owner, 'pending-records')) || []).length };
}

export async function listCoreRecords<T extends JsonData = JsonData>(
  client: BrowserDataClient,
  type: RecordType,
  expectedOwner?: string,
): Promise<({ id: string } & T)[]> {
  const dedupOwner = expectedOwner ?? client.snapshot.did;
  const inflightKey = dedupOwner ? `${dedupOwner}\0${type}` : undefined;
  return dedupeInFlight(client.listInFlight, inflightKey, async () => {
    const api = await client.localAccess(expectedOwner);
    const owner = api.connectedDid;
    const records = new Map<string, { id: string } & T>();
    const versions = new Map<string, { timestamp: string; dataCid: string | undefined }>();
    const pending = ((await client.readLocalState<PendingRecord[]>(owner, 'pending-records')) || []).filter(
      item => corePending(item) && item.type === type,
    );
    let remoteError: unknown;
    let localQuerySucceeded = false;
    try {
      for (const item of await client.decodedCache.queryPaginatedRecords<T>(
        api,
        getActiveBriandProtocol(),
        type,
        owner,
        true,
      )) {
        records.set(item.id, { ...item.value, id: item.id });
        versions.set(item.id, { timestamp: item.timestamp, dataCid: item.dataCid });
      }
    } catch (error) {
      remoteError = error;
      try {
        for (const item of await client.decodedCache.queryPaginatedRecords<T>(
          api,
          getActiveBriandProtocol(),
          type,
          owner,
          false,
        )) {
          records.set(item.id, { ...item.value, id: item.id });
        }
        localQuerySucceeded = true;
      } catch {
        /* Local synced query unavailable; pending items still merge below. */
      }
    }
    const confirmed = new Map<string, string | undefined>();
    for (const item of pending) {
      const local = await api.using(getActiveBriandProtocol()).records.read(type, item.id);
      if (!local) continue;
      const remote = versions.get(item.id);
      if (
        !remoteError &&
        remote &&
        (remote.timestamp > local.timestamp ||
          (remote.timestamp === local.timestamp && remote.dataCid === local.dataCid))
      ) {
        confirmed.set(item.id, item.version);
        continue;
      }
      records.set(item.id, { ...((await local.value()) as T), id: local.id, pendingSync: true });
    }
    if (confirmed.size)
      await client.changePending(owner, items =>
        items.filter(item => !confirmed.has(item.id) || confirmed.get(item.id) !== item.version),
      );
    client.readStatus.set(owner + ':' + type, !remoteError);
    if (remoteError && !records.size && !localQuerySucceeded) throw remoteError;
    if (client.enbox !== api) throw new BrowserDataError('The connected wallet changed while loading data.', 409);
    return [...records.values()];
  });
}

export async function updateCoreRecord<T>(
  client: BrowserDataClient,
  type: RecordType,
  id: string,
  changes: JsonData,
  expectedOwner?: string,
): Promise<T> {
  const api = await client.access(expectedOwner);
  const activeProtocol = getActiveBriandProtocol();
  const record = await api
    .using(activeProtocol)
    .records.read(type, { from: api.connectedDid, filter: { recordId: id } });
  if (!record) throw new BrowserDataError('Record not found in your data store.', 404);
  await updateRemoteRecord(
    api,
    record,
    new Blob([JSON.stringify({ ...(await record.value()), ...changes })], { type: 'application/json' }),
  );
  const confirmed = await api
    .using(activeProtocol)
    .records.read(type, { from: api.connectedDid, filter: { recordId: id } });
  if (!confirmed) throw new BrowserDataError('The remote update is not confirmed yet. Reload before retrying.');
  const result = flatten<JsonData & { id: string }>({ id: confirmed.id, data: await confirmed.value() });
  client.changed({ owner: api.connectedDid, type, id: confirmed.id, record: result });
  return result as T;
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number | { code?: number }; statusCode?: number; code?: number };
  return (
    e.status === 404 ||
    (typeof e.status === 'object' && e.status?.code === 404) ||
    e.statusCode === 404 ||
    e.code === 404
  );
}

export async function removeCoreRecordWithApi(
  client: BrowserDataClient,
  api: Enbox,
  owner: string,
  type: RecordType,
  id: string,
): Promise<void> {
  const guard = async () => {
    await client.localAccess(owner);
    if (client.enbox !== api)
      throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  };
  const erase = async () => {
    await guard();
    const activeProtocol = getActiveBriandProtocol();
    let deleteError: unknown;
    try {
      await api.using(activeProtocol).records.delete(type, { from: owner, recordId: id });
    } catch (err) {
      if (!isNotFoundError(err)) throw err;
      deleteError = err;
    }
    let remaining: unknown;
    try {
      remaining = await api.using(activeProtocol).records.read(type, { from: owner, filter: { recordId: id } });
    } catch (readErr) {
      throw deleteError ?? readErr;
    }
    if (remaining)
      throw (
        deleteError ?? new BrowserDataError('The remote deletion is not confirmed yet. Reload before retrying.', 503)
      );
    // A pending local write must not reappear in list() after its remote
    // deletion, or remain forever in the synchronization journal.
    await guard();
    const local = await api.using(activeProtocol).records.read(type, id);
    if (local) await api.using(activeProtocol).records.delete(type, { recordId: id });
    await setPendingRecord(client, owner, { protocol: 'core', type, id });
    await guard();
    client.changed({ owner, type, id, deleted: true });
  };
  return type === 'memory' ? withBrowserLock('enbox-memory:' + owner + ':' + id, erase) : erase();
}

export async function listBriandPathRecords<T extends Record<string, unknown> = Record<string, unknown>>(
  client: BrowserDataClient,
  path: 'review' | 'receipt' | 'app' | 'appVersion' | 'policy' | 'trace' | 'feedback',
  owner?: string,
): Promise<Array<{ id: string; contextId?: string; createdAt: string; updatedAt: string; data: T }>> {
  const dedupOwner = owner ?? client.snapshot.did;
  const inflightKey = dedupOwner ? `${dedupOwner}\0${path}` : undefined;
  return dedupeInFlight(client.briandPathInFlight, inflightKey, async () => {
    const api = await client.localAccess(owner);
    const target = api.connectedDid;
    const toRow = (item: DecodedRecordRow<T>) => ({
      id: item.id,
      contextId: item.contextId,
      createdAt: item.dateCreated,
      updatedAt: item.timestamp,
      data: item.value,
    });
    try {
      return (
        await client.decodedCache.queryPaginatedRecords<T>(api, getActiveBriandProtocol(), path, target, true)
      ).map(toRow);
    } catch {
      return (
        await client.decodedCache
          .queryPaginatedRecords<T>(api, getActiveBriandProtocol(), path, target, false)
          .catch(() => [])
      ).map(toRow);
    }
  });
}
