import type { Enbox } from '@enbox/browser';
import type { JsonData, RecordType } from '@briand/shared/briand-protocol';
import { getActiveBriandProtocol } from '../confidential/vault';
import type { ModuleAccess } from '@briand/shared/record-schema';
import { ACCESS_PERMISSIONS as accessPermissions, hasDelegatedModuleGrants } from '../browser-protocols';
import { hasModulePermission } from './auth-helpers';
import type { BrowserDataClient } from './client';
import { BrowserDataError, corePending, pendingVersion, type PendingRecord } from './types';

type PendingMatch = { protocol: 'core' | 'attachments'; type?: PendingRecord['type']; id: string };

const matchesPending = (item: PendingRecord, match: PendingMatch): boolean =>
  item.id === match.id &&
  (match.protocol === 'attachments'
    ? item.protocol === 'attachments'
    : corePending(item) && (!match.type || item.type === match.type));

export async function countPendingRecords(
  client: BrowserDataClient,
  owner: string,
  secrets?: { get(key: string): Promise<Uint8Array | undefined> },
): Promise<number> {
  if (!secrets) return 0;
  const raw = await secrets.get('enbox:local-assistant:' + (await client.approvalKey(owner)) + ':pending-records');
  return raw ? (JSON.parse(new TextDecoder().decode(raw)) as unknown[]).length : 0;
}

export function setPendingRecord(
  client: BrowserDataClient,
  owner: string,
  match: PendingMatch,
  entry?: PendingRecord,
): Promise<void> {
  return client.changePending(owner, items => {
    const filtered = items.filter(item => !matchesPending(item, match));
    return entry ? [...filtered, entry] : filtered;
  });
}

export async function hasPendingRecord(
  client: BrowserDataClient,
  owner: string,
  match: PendingMatch,
): Promise<boolean> {
  return ((await client.readLocalState<PendingRecord[]>(owner, 'pending-records')) ?? []).some(item =>
    matchesPending(item, match),
  );
}

export async function checkIsAuthorized(
  client: BrowserDataClient,
  protocolUri: string,
  access: ModuleAccess,
): Promise<boolean> {
  const { snapshot, enbox: api } = client;
  if (
    snapshot.phase !== 'connected' ||
    !api ||
    !['active', 'expiring-soon', 'definition-outdated'].includes(snapshot.connection || '')
  )
    return false;
  for (const permission of accessPermissions[access]) {
    if (!(await hasModulePermission(api, protocolUri, permission, true))) return false;
  }
  return client.enbox === api;
}

/** Ensures an active browser session. `'local'` uses the already-approved local
 * encrypted DWN without network revocation checks so offline work stays durable. */
export async function ensureAccess(
  client: BrowserDataClient,
  mode: 'remote' | 'local',
  expectedOwner?: string,
): Promise<Enbox> {
  await client.initialize();
  const api = client.enbox;
  const remote = mode === 'remote';
  if (remote && (!api || client.snapshot.phase !== 'connected'))
    throw new BrowserDataError('Connect this browser to your Enbox Wallet to access your data.', 401);
  if (!api || (expectedOwner && api.connectedDid !== expectedOwner))
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  const auth = await client.auth();
  if (!remote && !auth.session)
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  const status = await auth.getConnectionStatus({ checkRevoked: remote });
  if (
    client.enbox !== api ||
    (remote ? Boolean(expectedOwner && api.connectedDid !== expectedOwner) : auth.session?.did !== api.connectedDid)
  )
    throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
  if (!['active', 'expiring-soon'].includes(status.state)) {
    client.publish({ ...client.snapshot, connection: status.state, expiresAt: status.expiresAt });
    throw new BrowserDataError(
      remote
        ? 'Renew this browser’s wallet access to read or save records.'
        : 'Renew the browser wallet before continuing.',
      401,
    );
  }
  return api;
}

export async function checkProtocolAuthorized(
  client: BrowserDataClient,
  owner: string,
  protocol: string,
  requireDelete = false,
): Promise<boolean> {
  try {
    const api = await client.localAccess(owner);
    const ok = await hasDelegatedModuleGrants(
      api,
      protocol,
      requireDelete ? accessPermissions.delete : accessPermissions.write,
    );
    if (!ok) return false;
    await client.localAccess(owner);
    return true;
  } catch {
    return false;
  }
}

export async function createDurableRecord<T>(
  client: BrowserDataClient,
  type: RecordType,
  data: JsonData,
  owner: string,
): Promise<T> {
  const api = await client.localAccess(owner);
  const record = await api.using(getActiveBriandProtocol()).records.create(type, { data });
  await setPendingRecord(
    client,
    owner,
    { protocol: 'core', type, id: record.id },
    { type, id: record.id, version: pendingVersion(record) },
  );
  const result = { ...(await record.value()), id: record.id, pendingSync: true };
  client.changed({ owner, type, id: record.id, record: result });
  return result as T;
}

export async function updateDurableRecord<T>(
  client: BrowserDataClient,
  type: RecordType,
  id: string,
  changes: JsonData,
  owner: string,
): Promise<T> {
  const api = await client.localAccess(owner);
  const record = await api.using(getActiveBriandProtocol()).records.read(type, id);
  if (!record) throw new BrowserDataError('The local operation record is unavailable.', 404);
  await record.update({ data: { ...(await record.value()), ...changes } });
  await setPendingRecord(client, owner, { protocol: 'core', type, id }, { type, id, version: pendingVersion(record) });
  const result = { ...(await record.value()), id, pendingSync: true };
  client.changed({ owner, type, id, record: result });
  return result as T;
}

export async function disconnectSession(client: BrowserDataClient, options?: { force?: boolean }): Promise<void> {
  const owner = client.snapshot.did;
  if (owner && !options?.force) {
    const auth = await client.auth();
    const secrets = auth.agent?.secrets ?? client.enbox?.agent?.secrets;
    if (await countPendingRecords(client, owner, secrets)) {
      await client.flushPending(owner);
      if (await countPendingRecords(client, owner, secrets))
        throw new BrowserDataError('Some changes are saved only on this device. Sync them before disconnecting.', 409);
    }
  }
  const auth = await client.auth();
  await auth.disconnect({ clearStorage: true });
  client.clearReadCaches();
  client.resetRemoteGrantSyncCooldown();
  client.enbox?.close();
  client.enbox = undefined;
  client.publish({ phase: 'disconnected' });
}
