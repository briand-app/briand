import { DwnInterface, ensureDelegateX25519PrivateKey } from '@enbox/agent';
import { type Enbox, defineApplicationManifest } from '@enbox/browser';
import { Convert } from '@enbox/common';
import { DataStream, PermissionsModule } from '@enbox/dwn-sdk-js';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { filterSessionForKeyLocker, validateKeyLockerDelegatedScope } from '@briand/shared/key-locker-scope';
import type { ModuleAccess } from '@briand/shared/record-schema';
import {
  ACCESS_PERMISSIONS as accessPermissions,
  browserTypedProtocol,
  findDirectoryBundle,
} from '../browser-protocols';
import { getActiveInternalWorkspaceBundle } from '../confidential/vault';
import { baseIdentityBundles, buildApplicationManifest, mergeStoredSessionRevocations } from './auth-helpers';
import type { BrowserDataClient } from './client';
import { ACCESS_RANK, BrowserDataError, type ApprovedBundle } from './types';

/** Discovers active grants minted on the owner's remote DWN for this browser's
 * delegate (for example via wallet cross-device inheritance or sibling fan-out)
 * and imports them locally without opening another wallet prompt. */
export async function syncRemoteGrantsForClient(
  client: BrowserDataClient,
  api: Enbox,
  ownerDid: string,
  delegateDid: string,
): Promise<{ addedModules: string[] }> {
  const isCurrentSession = async (): Promise<boolean> => {
    if (client.enbox !== api || api.connectedDid !== ownerDid) return false;
    const auth = await client.auth();
    return client.enbox === api && auth.session?.did === ownerDid;
  };

  if (!(await isCurrentSession())) return { addedModules: [] };

  const [remoteEntries, localEntries] = await Promise.all([
    api.agent.permissions.fetchGrants({
      author: delegateDid,
      target: ownerDid,
      grantee: delegateDid,
      grantor: ownerDid,
      remote: true,
      activeOnly: true,
      checkRevoked: true,
    }),
    api.agent.permissions
      .fetchGrants({
        author: delegateDid,
        target: delegateDid,
        grantee: delegateDid,
        grantor: ownerDid,
        checkRevoked: false,
      })
      .catch(() => [] as Awaited<ReturnType<typeof api.agent.permissions.fetchGrants>>),
  ]);

  if (!(await isCurrentSession())) return { addedModules: [] };

  const nowMs = Date.now();
  const activeRemote = remoteEntries.filter(({ grant }) => {
    const expiresAt = Date.parse(grant.dateExpires);
    return Number.isFinite(expiresAt) && expiresAt > nowMs;
  });

  const localIds = new Set(localEntries.map(({ message }) => message.recordId));
  const newEntries = activeRemote.filter(({ message }) => !localIds.has(message.recordId));

  let importedCount = 0;
  const importedGrantModules = new Set<string>();
  const newRevocations: Array<{ grantId: string; revocationGrantId: string }> = [];
  let importedMessagesRead = false;

  for (const entry of newEntries) {
    if (!(await isCurrentSession())) return { addedModules: [] };
    const encodedData = entry.message.encodedData;
    if (typeof encodedData !== 'string' || encodedData.length === 0) continue;
    const { encodedData: _discard, ...rawMessage } = entry.message;
    const bytes = Convert.base64Url(encodedData).toUint8Array();

    try {
      const phase1 = await api.agent.processDwnRequest({
        store: true,
        author: delegateDid,
        target: delegateDid,
        messageType: DwnInterface.RecordsWrite,
        signAsOwner: true,
        rawMessage: rawMessage as any,
        dataStream: new Blob([bytes as BlobPart]),
      });
      if (phase1.reply.status.code !== 202 && phase1.reply.status.code !== 409) continue;

      const phase2 = await api.agent.dwn.processRawMessage(ownerDid, rawMessage as any, {
        dataStream: DataStream.fromBytes(bytes),
      });
      if (phase2.status.code !== 202 && phase2.status.code !== 409) continue;

      importedCount++;
      const scope = entry.grant.scope as {
        interface?: string;
        method?: string;
        module?: string;
        contextId?: string;
      };
      if (
        scope.interface === 'Records' &&
        scope.method === 'Write' &&
        scope.module === PermissionsModule.uri &&
        typeof scope.contextId === 'string'
      ) {
        newRevocations.push({ grantId: scope.contextId, revocationGrantId: entry.message.recordId });
      } else if (
        typeof scope.module === 'string' &&
        scope.module.length > 0 &&
        scope.module !== PermissionsModule.uri
      ) {
        importedGrantModules.add(scope.module);
        if (scope.interface === 'Messages' && scope.method === 'Read') {
          importedMessagesRead = true;
        }
      }
    } catch {
      // Isolate per-grant import failures so remaining remote grants still adopt.
    }
  }

  if (!(await isCurrentSession())) return { addedModules: [] };
  if (newRevocations.length > 0) {
    mergeStoredSessionRevocations(newRevocations);
  }
  if (importedCount > 0) {
    await api.agent.permissions.clear().catch(() => {});
  }

  const remoteModuleAccess = new Map<string, ModuleAccess>();
  for (const { grant } of activeRemote) {
    const scope = grant.scope as { interface?: string; method?: string; module?: string };
    if (typeof scope.module !== 'string' || !scope.module || scope.module === PermissionsModule.uri) continue;
    let level: ModuleAccess = 'read';
    if (scope.interface === 'Records') {
      if (scope.method === 'Delete') level = 'delete';
      else if (scope.method === 'Write') level = 'write';
    }
    const existing = remoteModuleAccess.get(scope.module);
    if (!existing || ACCESS_RANK[level] > ACCESS_RANK[existing]) {
      remoteModuleAccess.set(scope.module, level);
    }
  }

  if (!(await isCurrentSession())) return { addedModules: [] };
  const existingSaved = await client.approvedBundles();
  if (!(await isCurrentSession())) return { addedModules: [] };
  const beforeByModule = new Map(existingSaved.map(bundle => [bundle.definition.module, bundle]));
  const nextByModule = new Map<string, ApprovedBundle>(existingSaved.map(bundle => [bundle.definition.module, bundle]));
  for (const base of baseIdentityBundles()) {
    if (!nextByModule.has(base.definition.module)) {
      nextByModule.set(base.definition.module, base);
    }
  }

  let bundlesChanged = false;
  const addedModules = new Set<string>();
  const bundlesToPrepare: ApprovedBundle[] = [];

  for (const [moduleUri, remoteAccess] of remoteModuleAccess) {
    const prevSaved = beforeByModule.get(moduleUri);
    const existing = nextByModule.get(moduleUri);
    const resolved =
      existing ?? getActiveInternalWorkspaceBundle(moduleUri) ?? findDirectoryBundle(moduleUri, existingSaved);
    if (!resolved) continue;

    const prevAccess = existing?.walletAccess;
    const mergedAccess = prevAccess && ACCESS_RANK[prevAccess] > ACCESS_RANK[remoteAccess] ? prevAccess : remoteAccess;
    const nextBundle: ApprovedBundle = { ...resolved, walletAccess: mergedAccess };

    if (
      !prevSaved ||
      !prevSaved.walletAccess ||
      ACCESS_RANK[mergedAccess] > ACCESS_RANK[prevSaved.walletAccess ?? 'read']
    ) {
      bundlesChanged = true;
    }
    if (!prevSaved || importedGrantModules.has(moduleUri)) {
      addedModules.add(moduleUri);
      bundlesToPrepare.push(nextBundle);
    }
    nextByModule.set(moduleUri, nextBundle);
  }

  if (bundlesChanged) {
    if (!(await isCurrentSession())) return { addedModules: [] };
    const auth = await client.auth();
    if (client.enbox !== api || auth.session?.did !== ownerDid) return { addedModules: [] };
    await auth.agent.secrets.put(
      await client.approvalKey(ownerDid),
      new TextEncoder().encode(JSON.stringify([...nextByModule.values()])),
    );
  }

  const allBundles = [...nextByModule.values()];
  for (const bundle of bundlesToPrepare) {
    if (!(await isCurrentSession())) return { addedModules: [] };
    try {
      const manifest = defineApplicationManifest({
        modules: [
          {
            module: browserTypedProtocol(bundle, undefined, allBundles),
            permissions: accessPermissions[bundle.walletAccess ?? 'write'],
          },
        ],
      });
      await api.modules.ensureReady({ application: manifest });
    } catch {
      // Core Assistant modules are prepared by base connection; non-standard bundles degrade cleanly.
    }
  }

  if (importedMessagesRead && (await isCurrentSession())) {
    const syncModules = [
      ...new Set(
        activeRemote.flatMap(({ grant }) => {
          const scope = grant.scope as { interface?: string; method?: string; module?: string };
          return scope.interface === 'Messages' &&
            scope.method === 'Read' &&
            typeof scope.module === 'string' &&
            scope.module.length > 0 &&
            scope.module !== PermissionsModule.uri
            ? [scope.module]
            : [];
        }),
      ),
    ];
    if (syncModules.length > 0) {
      try {
        await (api.agent as any).sync?.setIdentityOptions?.({
          did: ownerDid,
          options: { delegateDid, modules: syncModules },
        });
      } catch {}
    }
  }

  if (!(await isCurrentSession())) return { addedModules: [] };
  const resultModules = [...addedModules];
  if (importedCount > 0 || resultModules.length > 0) {
    client.clearInFlightQueries();
    client.grantsChanged(resultModules);
  }
  return { addedModules: resultModules };
}

/**
 * Exports the active delegated DWN session payload purely in memory for HPKE sealing
 * directly to a verified GCP Intel TDX worker (`sealWorkerCredentials`). Never transmit
 * the returned object unsealed across any network boundary.
 */
export async function exportDelegatedSessionPayloadForClient(
  client: BrowserDataClient,
  expectedOwner?: string,
): Promise<{
  ownerDid: string;
  providerDid: string;
  delegatePortableDid: unknown;
  delegateGrants: unknown[];
  sessionRevocations: Array<{ grantId: string; revocationGrantId: string }>;
  dwnEndpoints: string[];
  scopeProtocols: string[];
  moduleRequests: Array<{ module: Record<string, unknown>; permissions: ModuleAccess[] }>;
  createdAt: string;
}> {
  const api = await client.access(expectedOwner);
  const ownerDid = api.connectedDid;
  const delegateDid = api.delegateDid;
  if (!delegateDid || delegateDid === ownerDid) throw new BrowserDataError('Reconnect your wallet to continue.', 401);
  const entries = await api.agent.permissions.fetchGrants({
    author: delegateDid,
    target: delegateDid,
    grantee: delegateDid,
    grantor: ownerDid,
    checkRevoked: true,
  });
  const active = entries.filter(({ grant }) => Date.parse(grant.dateExpires) > Date.now());
  const allowedProtocols = [
    ...new Set(
      active.flatMap(({ grant }) =>
        'module' in grant.scope &&
        typeof grant.scope.module === 'string' &&
        grant.scope.module !== PermissionsModule.uri
          ? [grant.scope.module]
          : [],
      ),
    ),
  ];
  const bundles = await client.approvedBundles();
  for (const module of allowedProtocols) {
    const bundle = getActiveInternalWorkspaceBundle(module) ?? findDirectoryBundle(module, bundles);
    if (bundle && !bundles.some(item => item.definition.module === module)) bundles.push(bundle);
  }
  const application = buildApplicationManifest(bundles);
  const moduleRequests = application.modules
    .filter(entry => allowedProtocols.includes(entry.module.definition.module))
    .map(entry => {
      const methods = new Set<string>(
        active.flatMap(({ grant }) =>
          grant.scope.interface === 'Records' && grant.scope.module === entry.module.definition.module
            ? [grant.scope.method]
            : [],
        ),
      );
      const permissions = accessPermissions.delete.filter(permission =>
        methods.has(permission === 'read' ? 'Read' : permission === 'write' ? 'Write' : 'Delete'),
      );
      return { module: entry.module.definition as unknown as Record<string, unknown>, permissions };
    });
  const delegateGrants = active.map(({ message }) => ({
    recordId: message.recordId,
    contextId: message.contextId,
    descriptor: message.descriptor,
    authorization: { signature: message.authorization.signature },
    encodedData: message.encodedData,
  }));
  const sessionRevocations = active.flatMap(({ grant }) =>
    grant.scope.interface === 'Records' &&
    grant.scope.method === 'Write' &&
    grant.scope.module === PermissionsModule.uri &&
    grant.scope.contextId
      ? [{ grantId: grant.scope.contextId, revocationGrantId: grant.id }]
      : [],
  );
  const dwnEndpoints = await api.agent.dwn.getRemoteDwnEndpointUrls(ownerDid);
  const { portableDid: delegatePortableDid } = await ensureDelegateX25519PrivateKey(
    await api.agent.did.export({ didUri: delegateDid }),
  );
  if (client.snapshot.did !== ownerDid || client.enbox !== api)
    throw new BrowserDataError('The connected wallet changed.', 409);
  return {
    ownerDid,
    providerDid: ownerDid,
    delegatePortableDid,
    delegateGrants,
    sessionRevocations,
    dwnEndpoints,
    scopeProtocols: allowedProtocols,
    moduleRequests,
    createdAt: new Date().toISOString(),
  };
}

const grantPayloadDecoder = new TextDecoder();

function decodeGrantPayload<T extends Record<string, unknown>>(raw: string): T {
  return JSON.parse(grantPayloadDecoder.decode(Convert.base64Url(raw).toUint8Array())) as T;
}

function extractEarliestGrantExpiryMs(grants: readonly unknown[]): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const raw of grants) {
    if (!raw || typeof raw !== 'object') continue;
    const encoded = (raw as { encodedData?: unknown }).encodedData;
    if (typeof encoded !== 'string' || !encoded) continue;
    try {
      const decoded = decodeGrantPayload<{ dateExpires?: unknown }>(encoded);
      if (typeof decoded?.dateExpires === 'string') {
        const ts = Date.parse(decoded.dateExpires);
        if (Number.isFinite(ts) && ts > 0 && ts < earliest) earliest = ts;
      }
    } catch {
      /* ignore malformed entry; validated by validateKeyLockerDelegatedScope */
    }
  }
  return Number.isFinite(earliest) ? earliest : Date.now() + 90 * 24 * 3600_000;
}

/**
 * Filters and validates an exported delegated DWN session into a Key Locker bundle payload
 * (stripping `workspace-secrets/v1`, `dwn/modules/encryption`, self-revocation grants,
 * `Records.Delete`, and non-private collection writes). Fails closed (`403`) if the filtered
 * session lacks `briand-private/v1` or violates the Key Locker allowlist.
 */
export function prepareKeyLockerSessionPayload<
  T extends {
    ownerDid: string;
    providerDid: string;
    delegatePortableDid: unknown;
    delegateGrants: unknown[];
    dwnEndpoints: string[];
    scopeProtocols: string[];
    sessionRevocations?: unknown[];
    moduleRequests?: Array<{ module: Record<string, unknown>; permissions: ModuleAccess[] }>;
    createdAt: string;
  },
>(
  session: T,
): {
  delegatedDwnSession: Omit<T, 'sessionRevocations'>;
  allowedProtocols: string[];
  expiresAt: number;
} {
  const filtered = filterSessionForKeyLocker(session);
  const allowedProtocols = filtered.scopeProtocols ?? [];
  if (!allowedProtocols.includes(BRIAND_PRIVATE_PROTOCOL_URI)) {
    throw new BrowserDataError(
      'Background access requires permission for your private Briand vault. Reconnect your wallet to continue.',
      403,
    );
  }
  const check = validateKeyLockerDelegatedScope(filtered, allowedProtocols);
  if (!check.ok) {
    throw new BrowserDataError(check.reason ?? 'Delegated session is not eligible for Key Locker storage.', 403);
  }
  return {
    delegatedDwnSession: filtered,
    allowedProtocols,
    expiresAt: extractEarliestGrantExpiryMs(filtered.delegateGrants),
  };
}

/**
 * Exports the active wallet session purely in memory and filters it for seamless Key Locker
 * enrollment — zero extra wallet approval prompts.
 */
export async function exportKeyLockerSessionPayloadForClient(
  client: BrowserDataClient,
  expectedOwner?: string,
): Promise<{
  ownerDid: string;
  delegateDid: string;
  delegatedDwnSession: Record<string, unknown>;
  allowedProtocols: string[];
  expiresAt: number;
}> {
  const exported = await exportDelegatedSessionPayloadForClient(client, expectedOwner);
  const delegateDid = (exported.delegatePortableDid as { uri?: unknown } | undefined)?.uri;
  if (typeof delegateDid !== 'string' || !delegateDid.trim()) {
    throw new BrowserDataError('Reconnect your wallet to continue.', 401);
  }
  const prepared = prepareKeyLockerSessionPayload(exported);
  return {
    ownerDid: exported.ownerDid,
    delegateDid: delegateDid.trim(),
    delegatedDwnSession: prepared.delegatedDwnSession as unknown as Record<string, unknown>,
    allowedProtocols: prepared.allowedProtocols,
    expiresAt: prepared.expiresAt,
  };
}
