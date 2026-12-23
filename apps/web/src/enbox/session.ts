import type { AuthManager, Enbox } from '@enbox/browser';
import { BriandProtocol, type JsonData, type RecordType } from '@briand/shared/briand-protocol';
import type { ModuleAccess } from '@briand/shared/record-schema';
import { ACCESS_PERMISSIONS as accessPermissions, hasDelegatedModuleGrants } from '../browser-protocols';
import type { ConversationCrdtStore } from '../conversation-crdt';
import { hasModulePermission } from './auth-helpers';
import {
  BrowserDataError,
  corePending,
  pendingVersion,
  type BrowserRecordEvent,
  type BrowserSnapshot,
  type PendingRecord,
} from './types';

export interface SessionAccessContext {
  auth: () => Promise<AuthManager>;
  initialize: () => Promise<BrowserSnapshot>;
  localAccess: (expectedOwner?: string) => Promise<Enbox>;
  getEnbox: () => Enbox | undefined;
  setEnbox: (next: Enbox | undefined) => void;
  getSnapshot: () => BrowserSnapshot;
  publish: (next: BrowserSnapshot) => BrowserSnapshot;
  approvalKey: (did: string) => Promise<string>;
  readLocalState: <T>(owner: string, key: string) => Promise<T | undefined>;
  readPendingRecordsCount: (
    owner: string,
    secrets?: { get(key: string): Promise<Uint8Array | undefined> },
  ) => Promise<number>;
  flushPending: (owner?: string) => Promise<{ remaining: number }>;
  getConversationCrdt: () => ConversationCrdtStore | undefined;
  getDirtySessionCount: (owner: string) => number;
  clearDirtySessions: (owner: string) => void;
  clearReadCaches: () => void;
  resetRemoteGrantSyncCooldown: () => void;
  changePending: (owner: string, change: (items: PendingRecord[]) => PendingRecord[]) => Promise<void>;
  changed: (event: BrowserRecordEvent) => void;
}

export async function countPendingRecords(
  approvalKey: (did: string) => Promise<string>,
  owner: string,
  secrets?: { get(key: string): Promise<Uint8Array | undefined> },
): Promise<number> {
  if (!secrets) return 0;
  const raw = await secrets.get('enbox:local-assistant:' + (await approvalKey(owner)) + ':pending-records');
  return raw ? (JSON.parse(new TextDecoder().decode(raw)) as unknown[]).length : 0;
}

export async function readLocalSecretsState<T>(
  ctx: SessionAccessContext,
  owner: string,
  key: string,
): Promise<T | undefined> {
  const api = await ctx.localAccess(owner);
  const data = await api.agent.secrets.get('enbox:local-assistant:' + (await ctx.approvalKey(owner)) + ':' + key);
  return data ? (JSON.parse(new TextDecoder().decode(data)) as T) : undefined;
}

export async function writeLocalSecretsState(
  ctx: SessionAccessContext,
  owner: string,
  key: string,
  value: unknown,
): Promise<void> {
  const api = await ctx.localAccess(owner);
  await api.agent.secrets.put(
    'enbox:local-assistant:' + (await ctx.approvalKey(owner)) + ':' + key,
    new TextEncoder().encode(JSON.stringify(value)),
  );
}

export async function rememberPendingAttachmentRecord(
  ctx: SessionAccessContext,
  owner: string,
  record: { id: string; timestamp: string; dataCid?: string },
): Promise<void> {
  await ctx.changePending(owner, items => [
    ...items.filter(item => item.protocol !== 'attachments' || item.id !== record.id),
    { protocol: 'attachments', type: 'attachment', id: record.id, version: pendingVersion(record) },
  ]);
}

export async function isAttachmentPendingRecord(
  ctx: SessionAccessContext,
  owner: string,
  id: string,
): Promise<boolean> {
  return ((await ctx.readLocalState<PendingRecord[]>(owner, 'pending-records')) ?? []).some(
    item => item.protocol === 'attachments' && item.id === id,
  );
}

export async function forgetPendingAttachmentRecord(
  ctx: SessionAccessContext,
  owner: string,
  id: string,
): Promise<void> {
  await ctx.changePending(owner, items => items.filter(item => item.protocol !== 'attachments' || item.id !== id));
}

export async function isCoreRecordPendingRecord(
  ctx: SessionAccessContext,
  owner: string,
  type: RecordType,
  id: string,
): Promise<boolean> {
  return ((await ctx.readLocalState<PendingRecord[]>(owner, 'pending-records')) ?? []).some(
    item => corePending(item) && item.type === type && item.id === id,
  );
}

export async function rememberPendingSessionBatch(
  ctx: SessionAccessContext,
  owner: string,
  records: readonly { type: 'session' | 'session/delta'; id: string; timestamp: string; dataCid?: string }[],
): Promise<void> {
  if (!records.length) return;
  const added = new Map(
    records.map(record => [
      record.id,
      { protocol: 'sessions' as const, type: record.type, id: record.id, version: pendingVersion(record) },
    ]),
  );
  await ctx.changePending(owner, items => [
    ...items.filter(item => item.protocol !== 'sessions' || !added.has(item.id)),
    ...added.values(),
  ]);
}

export async function checkIsAuthorized(
  ctx: SessionAccessContext,
  protocolUri: string,
  access: ModuleAccess,
): Promise<boolean> {
  const snapshot = ctx.getSnapshot();
  const api = ctx.getEnbox();
  if (
    snapshot.phase !== 'connected' ||
    !api ||
    !['active', 'expiring-soon', 'definition-outdated'].includes(snapshot.connection || '')
  )
    return false;
  for (const permission of accessPermissions[access]) {
    if (!(await hasModulePermission(api, protocolUri, permission, true))) return false;
  }
  return ctx.getEnbox() === api;
}

export async function ensureAccess(ctx: SessionAccessContext, expectedOwner?: string): Promise<Enbox> {
  await ctx.initialize();
  const api = ctx.getEnbox();
  if (!api || ctx.getSnapshot().phase !== 'connected')
    throw new BrowserDataError('Connect this browser to your Enbox Wallet to access your data.', 401);
  if (expectedOwner && api.connectedDid !== expectedOwner)
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  const auth = await ctx.auth();
  const status = await auth.getConnectionStatus({ checkRevoked: true });
  if (ctx.getEnbox() !== api || (expectedOwner && api.connectedDid !== expectedOwner))
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  if (!['active', 'expiring-soon'].includes(status.state)) {
    ctx.publish({ ...ctx.getSnapshot(), connection: status.state, expiresAt: status.expiresAt });
    throw new BrowserDataError('Renew this browser’s wallet access to read or save records.', 401);
  }
  return api;
}

/** Local persistence uses the already-approved browser session and its own
 * encrypted DWN. A network outage must not discard a completed model reply. */
export async function ensureLocalAccess(ctx: SessionAccessContext, expectedOwner?: string): Promise<Enbox> {
  await ctx.initialize();
  const api = ctx.getEnbox();
  const auth = await ctx.auth();
  if (!api || !auth.session || (expectedOwner && api.connectedDid !== expectedOwner))
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  const status = await auth.getConnectionStatus({ checkRevoked: false });
  if (ctx.getEnbox() !== api || auth.session?.did !== api.connectedDid)
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  if (!['active', 'expiring-soon'].includes(status.state)) {
    ctx.publish({ ...ctx.getSnapshot(), connection: status.state, expiresAt: status.expiresAt });
    throw new BrowserDataError('Renew the browser wallet before continuing.', 401);
  }
  return api;
}

export async function checkProtocolAuthorized(
  ctx: SessionAccessContext,
  owner: string,
  protocol: string,
  requireDelete = false,
): Promise<boolean> {
  try {
    const api = await ctx.localAccess(owner);
    const ok = await hasDelegatedModuleGrants(
      api,
      protocol,
      requireDelete ? accessPermissions.delete : accessPermissions.write,
    );
    if (!ok) return false;
    await ctx.localAccess(owner);
    return true;
  } catch {
    return false;
  }
}

export async function createDurableRecord<T>(
  ctx: SessionAccessContext,
  type: RecordType,
  data: JsonData,
  owner: string,
): Promise<T> {
  const api = await ctx.localAccess(owner);
  const record = await api.using(BriandProtocol).records.create(type, { data });
  await ctx.changePending(owner, items => [
    ...items.filter(item => !corePending(item) || item.type !== type || item.id !== record.id),
    { type, id: record.id, version: pendingVersion(record) },
  ]);
  const result = { ...(await record.value()), id: record.id, pendingSync: true };
  ctx.changed({ owner, type, id: record.id, record: result });
  return result as T;
}

export async function updateDurableRecord<T>(
  ctx: SessionAccessContext,
  type: RecordType,
  id: string,
  changes: JsonData,
  owner: string,
): Promise<T> {
  const api = await ctx.localAccess(owner);
  const record = await api.using(BriandProtocol).records.read(type, id);
  if (!record) throw new BrowserDataError('The local operation record is unavailable.', 404);
  await record.update({ data: { ...(await record.value()), ...changes } });
  await ctx.changePending(owner, items => [
    ...items.filter(item => !corePending(item) || item.type !== type || item.id !== id),
    { type, id, version: pendingVersion(record) },
  ]);
  const result = { ...(await record.value()), id, pendingSync: true };
  ctx.changed({ owner, type, id, record: result });
  return result as T;
}

export async function disconnectSession(ctx: SessionAccessContext, options?: { force?: boolean }): Promise<void> {
  const owner = ctx.getSnapshot().did;
  if (owner && !options?.force) {
    const auth = await ctx.auth();
    const secrets = auth.agent?.secrets ?? ctx.getEnbox()?.agent?.secrets;
    const pendingCount = await ctx.readPendingRecordsCount(owner, secrets);
    const hasDirtySessions = ctx.getDirtySessionCount(owner) > 0;
    if (pendingCount || hasDirtySessions) {
      await ctx.flushPending(owner);
      const remainingCount = await ctx.readPendingRecordsCount(owner, secrets);
      if (remainingCount || ctx.getDirtySessionCount(owner) > 0)
        throw new BrowserDataError('Some changes are saved only on this device. Sync them before disconnecting.', 409);
    }
  }
  if (owner)
    await ctx
      .getConversationCrdt()
      ?.closeOwner(owner, { clearPersistence: true, force: options?.force })
      .catch(err => {
        if (!options?.force) throw err;
      });
  if (owner) {
    ctx.clearDirtySessions(owner);
  }
  if (owner) {
    const { clearBrowserIndex } = await import('../index-data');
    await clearBrowserIndex(owner).catch(() => {});
  }
  const auth = await ctx.auth();
  await auth.disconnect({ clearStorage: true });
  ctx.clearReadCaches();
  ctx.resetRemoteGrantSyncCooldown();
  ctx.getEnbox()?.close();
  ctx.setEnbox(undefined);
  ctx.publish({ phase: 'disconnected' });
}
