import type { ConnectPermissionRequest } from '@enbox/connect';
import { DwnInterface, ensureDelegateX25519PrivateKey } from '@enbox/agent';
import { type Enbox, defineApplicationManifest } from '@enbox/browser';
import { Convert } from '@enbox/common';
import { BearerDid } from '@enbox/dids';
import { DataStream, PermissionsModule, RecordsQuery } from '@enbox/dwn-sdk-js';
import {
  BRIAND_PRIVATE_PROTOCOL_URI,
  BriandPrivateProtocol,
  normalizeModuleUri,
} from '@briand/shared/briand-private-protocol';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import {
  assertDedicatedKeyLockerDelegateSession,
  buildKeyLockerPermissionScopes,
  isGrantScopeAllowedForKeyLocker,
  isWalletSelfRevocationGrant,
  stripWalletSelfRevocationGrants,
  type KeyLockerPermissionScope,
} from '@briand/shared/key-locker-scope';
import { stripModuleAgentGuidance } from '@briand/shared/module-directory';
import type { ModuleAccess } from '@briand/shared/record-schema';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import {
  ACCESS_PERMISSIONS as accessPermissions,
  browserTypedProtocol,
  findDirectoryBundle,
} from '../browser-protocols';
import { isConfidentialMode } from '../confidential/config';
import { detectStandardSharedCollections, getActiveInternalWorkspaceBundle } from '../confidential/vault';
import { DEFAULT_WALLET_URL } from '../wallet-config';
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
  if (isConfidentialMode()) {
    void detectStandardSharedCollections(api, ownerDid, [...remoteModuleAccess.keys()]).catch(() => {});
  }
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

/**
 * Validates and compacts a dedicated Key Locker delegate session for storage in Key Locker.
 * Strips ONLY wallet-minted per-grant self-revocation grants paired in `sessionRevocations`
 * together with `sessionRevocations` (preserving `moduleRequests` so custom collections work on wake),
 * and fails closed (`403`) if `interactiveDelegateDid` is missing, reused, or any grant exceeds
 * the strict Key Locker least-privilege allowlist.
 */
export function prepareDedicatedKeyLockerSessionPayload<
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
>(session: T, interactiveDelegateDid: string): Omit<T, 'sessionRevocations'> {
  if (!interactiveDelegateDid?.trim()) {
    throw new BrowserDataError('Interactive delegate DID is required to validate Key Locker separation.', 403);
  }
  const compact = stripWalletSelfRevocationGrants(session);
  const check = assertDedicatedKeyLockerDelegateSession(compact, compact.scopeProtocols, interactiveDelegateDid);
  if (!check.ok) {
    throw new BrowserDataError(check.reason ?? 'Delegated session is not eligible for Key Locker storage.', 403);
  }
  return compact;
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
      /* ignore malformed entry; validated by prepareDedicatedKeyLockerSessionPayload */
    }
  }
  return Number.isFinite(earliest) ? earliest : Date.now() + 90 * 24 * 3600_000;
}

/**
 * Defense-in-depth remote DWN audit after wallet approval for a dedicated Key Locker delegate.
 * Queries the owner's remote DWNs as `delegatePortableDid` for all active permission grants issued
 * to it and fails closed if any non-self-revocation grant exceeds the strict Key Locker allowlist
 * (catching unpatched wallets whose cross-device grant inheritance silently grants broad scopes).
 */
export async function verifyRemoteKeyLockerDelegateGrants(params: {
  ownerDid: string;
  delegatePortableDid: Parameters<typeof BearerDid.import>[0]['portableDid'];
  dwnEndpoints: readonly string[];
  sendDwnRequest: (req: { dwnUrl: string; targetDid: string; message: Record<string, unknown> }) => Promise<{
    status: { code: number };
    entries?: Array<{ recordId?: string; encodedData?: string }>;
    cursor?: unknown;
  }>;
  nowMs?: number;
}): Promise<void> {
  if (params.dwnEndpoints.length === 0) {
    throw new BrowserDataError(
      'Could not resolve your remote storage endpoints to verify the new background delegate permissions.',
      503,
    );
  }
  const did = await BearerDid.import({ portableDid: params.delegatePortableDid });
  const bearerSigner = await did.getSigner();
  const signer = {
    keyId: bearerSigner.keyId,
    algorithm: bearerSigner.algorithm,
    sign: (data: Uint8Array) => bearerSigner.sign({ data }),
  };
  const nowMs = params.nowMs ?? Date.now();
  const MAX_PAGES = 16;
  let verifiedAnyEndpoint = false;
  for (const dwnUrl of params.dwnEndpoints) {
    let cursor: unknown;
    let endpointOk = true;
    let endpointActiveGrants = 0;
    let pageCount = 0;
    while (true) {
      if (pageCount >= MAX_PAGES) {
        throw new BrowserDataError(
          'Too many remote grant pages returned while verifying background delegate permissions.',
          503,
        );
      }
      pageCount += 1;
      const query = await RecordsQuery.create({
        filter: {
          module: PermissionsModule.uri,
          modulePath: PermissionsModule.grantPath,
          recipient: did.uri,
        },
        ...(cursor !== undefined ? { pagination: { cursor: cursor as never } } : {}),
        signer,
      });
      let reply: {
        status: { code: number };
        entries?: Array<{ recordId?: string; encodedData?: string }>;
        cursor?: unknown;
      };
      try {
        reply = await params.sendDwnRequest({
          dwnUrl,
          targetDid: params.ownerDid,
          message: query.message as unknown as Record<string, unknown>,
        });
      } catch {
        endpointOk = false;
        break;
      }
      if (reply.status?.code !== 200) {
        endpointOk = false;
        break;
      }
      for (const entry of reply.entries ?? []) {
        if (!entry || typeof entry.encodedData !== 'string' || !entry.encodedData) {
          throw new BrowserDataError(
            'Remote storage returned a delegate grant without inline payload; refusing unverified background permission.',
            503,
          );
        }
        if (isWalletSelfRevocationGrant(entry)) continue;
        let decoded: { dateExpires?: unknown; scope?: Record<string, unknown> } | undefined;
        try {
          decoded = decodeGrantPayload<{ dateExpires?: unknown; scope?: Record<string, unknown> }>(entry.encodedData);
        } catch {
          throw new BrowserDataError(
            'Remote storage returned an unreadable delegate grant; refusing unverified background permission.',
            503,
          );
        }
        if (typeof decoded?.dateExpires === 'string') {
          const exp = Date.parse(decoded.dateExpires);
          if (Number.isFinite(exp) && exp <= nowMs) continue;
        }
        endpointActiveGrants += 1;
        const check = isGrantScopeAllowedForKeyLocker(decoded?.scope ?? {});
        if (!check.allowed) {
          throw new BrowserDataError(
            `Your Enbox Wallet granted broader permissions to the background delegate than allowed (${check.reason}). Update Enbox Wallet or disable cross-device access inheritance and retry.`,
            403,
          );
        }
      }
      if (reply.cursor == null) break;
      cursor = reply.cursor;
    }
    if (endpointOk && endpointActiveGrants > 0) verifiedAnyEndpoint = true;
  }
  if (!verifiedAnyEndpoint) {
    throw new BrowserDataError(
      'Could not verify the new background delegate permissions on your remote storage. Retry once connected.',
      503,
    );
  }
}

/**
 * Opens the Enbox wallet approval dialog to mint a brand-new, dedicated narrow `delegateDid`
 * exclusively for 24/7 Key Locker unattended wakes. Never modifies the active interactive
 * browser `AuthManager` session, and validates delegate separation + strict allowlist scopes.
 */
export async function mintDedicatedKeyLockerSessionForClient(
  client: BrowserDataClient,
  expectedOwner?: string,
): Promise<{
  ownerDid: string;
  interactiveDelegateDid: string;
  delegatedDwnSession: Record<string, unknown>;
  allowedProtocols: string[];
  expiresAt: number;
}> {
  const api = await client.access(expectedOwner);
  const ownerDid = api.connectedDid;
  const interactiveDelegateDid = api.delegateDid;
  if (!interactiveDelegateDid || interactiveDelegateDid === ownerDid) {
    throw new BrowserDataError('Reconnect your wallet before enabling background wakes.', 401);
  }
  const bundles = await client.approvedBundles();
  const byModuleUri = new Map<string, Record<string, unknown>>();
  byModuleUri.set(
    BRIAND_PRIVATE_PROTOCOL_URI,
    stripModuleAgentGuidance(BriandPrivateProtocol.definition as unknown as Record<string, unknown>),
  );
  for (const bundle of bundles) {
    const normalized = bundle.definition.module ? normalizeModuleUri(bundle.definition.module) : undefined;
    if (normalized && !byModuleUri.has(normalized)) {
      byModuleUri.set(normalized, stripModuleAgentGuidance(bundle.definition as unknown as Record<string, unknown>));
    }
  }
  const narrowScopes = buildKeyLockerPermissionScopes([...byModuleUri.keys()]);
  const scopesByModule = new Map<string, KeyLockerPermissionScope[]>();
  for (const scope of narrowScopes) {
    const list = scopesByModule.get(scope.module) ?? [];
    list.push(scope);
    scopesByModule.set(scope.module, list);
  }
  const permissionRequests: ConnectPermissionRequest[] = [];
  for (const [uri, scopes] of scopesByModule) {
    const definition = byModuleUri.get(uri);
    if (!definition) continue;
    permissionRequests.push({
      moduleDefinition: definition as unknown as ConnectPermissionRequest['moduleDefinition'],
      permissionScopes: scopes as unknown as ConnectPermissionRequest['permissionScopes'],
    });
  }

  const { requestWalletApproval } = await import('../wallet/WalletApprovalDialog');
  const result = await requestWalletApproval({
    appName: 'Private Briand (Background Wakes)',
    appIcon: new URL('/favicon.svg', location.origin).href,
    // Isolate from the interactive browser session's `location.origin` applicationId so wallets
    // never inherit broad interactive grants into or fan out future writes onto the Key Locker delegate.
    applicationId: `${location.origin}#key-locker`,
    walletUrl: DEFAULT_WALLET_URL,
    relayWalletPath: '/connect/app',
    permissionRequests,
    expectedProviderDid: ownerDid,
    renewing: false,
    added: [...scopesByModule.keys()],
    reason: {
      purpose:
        'Issue a dedicated background permission (read-only access to your collections and limited writes to Briand’s private vault) so Private Briand can run scheduled routines, Memory Dream, and push alerts while your browser is closed.',
    },
  });
  if (!result || !result.delegatePortableDid || !result.delegateGrants?.length) {
    throw new BrowserDataError('Wallet approval was cancelled before background wakes could be enabled.', 400);
  }
  if (result.connectedDid !== ownerDid || client.snapshot.did !== ownerDid || client.enbox !== api) {
    throw new BrowserDataError('Approved wallet identity does not match your connected session.', 409);
  }
  // Derive actually-granted protocols from the signed delegate grants (in case the user unchecked a collection).
  const grantedSet = new Set<string>();
  for (const raw of result.delegateGrants) {
    if (!raw || typeof raw !== 'object') continue;
    const encoded = (raw as { encodedData?: unknown }).encodedData;
    if (typeof encoded !== 'string' || !encoded) continue;
    try {
      const decoded = decodeGrantPayload<{ scope?: { module?: unknown; protocol?: unknown } }>(encoded);
      const rawUri =
        typeof decoded?.scope?.module === 'string'
          ? decoded.scope.module
          : typeof decoded?.scope?.protocol === 'string'
            ? decoded.scope.protocol
            : undefined;
      const uri = rawUri ? normalizeModuleUri(rawUri) : undefined;
      if (uri) grantedSet.add(uri);
    } catch {
      /* validated below by prepareDedicatedKeyLockerSessionPayload */
    }
  }
  const scopeProtocols = [...scopesByModule.keys()].filter(uri => grantedSet.has(uri));
  if (!scopeProtocols.includes(BRIAND_PRIVATE_PROTOCOL_URI)) {
    throw new BrowserDataError(
      'Background wakes require permission for your private Briand vault. Re-approve and keep Private Briand enabled.',
      403,
    );
  }
  const grantedModuleRequests: Array<{ module: Record<string, unknown>; permissions: ModuleAccess[] }> =
    scopeProtocols.flatMap(uri => {
      const definition = byModuleUri.get(uri);
      return definition
        ? [{ module: definition, permissions: uri === BRIAND_PRIVATE_PROTOCOL_URI ? ['read', 'write'] : ['read'] }]
        : [];
    });
  const { portableDid } = await ensureDelegateX25519PrivateKey(result.delegatePortableDid);
  const dwnEndpoints = await api.agent.dwn.getRemoteDwnEndpointUrls(ownerDid);
  const rawSession = {
    ownerDid,
    providerDid: ownerDid,
    delegatePortableDid: portableDid,
    delegateGrants: result.delegateGrants,
    sessionRevocations: result.sessionRevocations ?? [],
    dwnEndpoints,
    scopeProtocols,
    moduleRequests: grantedModuleRequests,
    createdAt: new Date().toISOString(),
  };
  const compact = prepareDedicatedKeyLockerSessionPayload(rawSession, interactiveDelegateDid);
  const rpc = (api.agent as { rpc?: { sendDwnRequest?: unknown } }).rpc;
  if (typeof rpc?.sendDwnRequest !== 'function') {
    throw new BrowserDataError(
      'Remote storage RPC is unavailable; refusing to enroll unverified background delegate permissions.',
      503,
    );
  }
  await verifyRemoteKeyLockerDelegateGrants({
    ownerDid,
    delegatePortableDid: portableDid,
    dwnEndpoints,
    sendDwnRequest: rpc.sendDwnRequest.bind(rpc) as Parameters<
      typeof verifyRemoteKeyLockerDelegateGrants
    >[0]['sendDwnRequest'],
  });
  return {
    ownerDid,
    interactiveDelegateDid,
    delegatedDwnSession: compact as unknown as Record<string, unknown>,
    allowedProtocols: scopeProtocols,
    expiresAt: extractEarliestGrantExpiryMs(compact.delegateGrants),
  };
}

/** Reuse the wallet approval already given to Briand. Credentials exist only
 * inside this call until sealed to the worker's verified public key. */
export async function sealWorkspaceSessionForClient(
  client: BrowserDataClient,
  machineId: string,
  machinePublicKeyJwk: JsonWebKey,
  grantGeneration: number,
) {
  if (isConfidentialMode()) {
    throw new BrowserDataError(
      'Legacy plaintext-gateway session sealing is disabled in confidential mode. Use the verified TDX channel.',
      410,
    );
  }
  const sessionPayload = await exportDelegatedSessionPayloadForClient(client);
  const ownerDid = sessionPayload.ownerDid;
  const allowedProtocols = sessionPayload.scopeProtocols;
  const envelope = await sealDelegatedSessionForMachine({
    ownerDid,
    contextId: BACKGROUND_CONTEXT_ID,
    machineId,
    grantGeneration,
    machinePublicKeyJwk,
    sessionPayload,
  });
  return { grantGeneration, allowedProtocols, envelope };
}
