import { DwnInterface, ensureDelegateX25519PrivateKey } from '@enbox/agent';
import { type AuthManager, type Enbox, defineApplicationManifest } from '@enbox/browser';
import { Convert } from '@enbox/common';
import { DataStream, PermissionsModule } from '@enbox/dwn-sdk-js';
import { BriandProtocol } from '@briand/shared/briand-protocol';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import type { ModuleAccess, ProtocolBundle } from '@briand/shared/record-schema';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import {
  ACCESS_PERMISSIONS as accessPermissions,
  browserTypedProtocol,
  findDirectoryBundle,
} from '../browser-protocols';
import { baseIdentityBundles, buildApplicationManifest, mergeStoredSessionRevocations } from './auth-helpers';
import { ACCESS_RANK, BrowserDataError, type ApprovedBundle, type BrowserSnapshot } from './types';

export interface RemoteGrantsContext {
  auth: () => Promise<AuthManager>;
  access: (expectedOwner?: string) => Promise<Enbox>;
  getEnbox: () => Enbox | undefined;
  getSnapshot: () => BrowserSnapshot;
  approvalKey: (did: string) => Promise<string>;
  approvedBundles: () => Promise<ApprovedBundle[]>;
  clearInFlightQueries: () => void;
  grantsChanged: (addedModules: string[]) => void;
}

/** Discovers active grants minted on the owner's remote DWN for this browser's
 * delegate (for example via wallet cross-device inheritance or sibling fan-out)
 * and imports them locally without opening another wallet prompt. */
export async function syncRemoteGrantsForClient(
  ctx: RemoteGrantsContext,
  api: Enbox,
  ownerDid: string,
  delegateDid: string,
): Promise<{ addedModules: string[] }> {
  const isCurrentSession = async (): Promise<boolean> => {
    if (ctx.getEnbox() !== api || api.connectedDid !== ownerDid) return false;
    const auth = await ctx.auth();
    return ctx.getEnbox() === api && auth.session?.did === ownerDid;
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
  const existingSaved = await ctx.approvedBundles();
  if (!(await isCurrentSession())) return { addedModules: [] };
  const beforeByModule = new Map(existingSaved.map(bundle => [bundle.definition.module, bundle]));
  const nextByModule = new Map<string, ApprovedBundle>(existingSaved.map(bundle => [bundle.definition.module, bundle]));
  for (const base of baseIdentityBundles()) {
    if (!nextByModule.has(base.definition.module)) {
      nextByModule.set(base.definition.module, base);
    }
  }

  let importedCatalog: ProtocolBundle[] | undefined;
  const resolveCustomBundle = async (uri: string): Promise<ProtocolBundle | undefined> => {
    if (importedCatalog === undefined) {
      try {
        const all: ProtocolBundle[] = [];
        const page = await api
          .using(BriandProtocol)
          .records.query('catalog', { from: ownerDid, pagination: { limit: 50 } });
        for await (const record of iterateRecordPage(page)) {
          const stored = (await record.value()) as { value?: ProtocolBundle };
          if (stored?.value?.definition?.module) all.push(stored.value);
        }
        importedCatalog = all;
      } catch {
        importedCatalog = [];
      }
    }
    return importedCatalog.find(item => item.definition.module === uri);
  };

  let bundlesChanged = false;
  const addedModules = new Set<string>();
  const bundlesToPrepare: ApprovedBundle[] = [];

  for (const [moduleUri, remoteAccess] of remoteModuleAccess) {
    const prevSaved = beforeByModule.get(moduleUri);
    const existing = nextByModule.get(moduleUri);
    const resolved =
      existing ??
      internalWorkspaceBundle(moduleUri) ??
      findDirectoryBundle(moduleUri, existingSaved) ??
      (await resolveCustomBundle(moduleUri));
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
    const auth = await ctx.auth();
    if (ctx.getEnbox() !== api || auth.session?.did !== ownerDid) return { addedModules: [] };
    await auth.agent.secrets.put(
      await ctx.approvalKey(ownerDid),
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
    ctx.clearInFlightQueries();
    ctx.grantsChanged(resultModules);
  }
  return { addedModules: resultModules };
}

/** Reuse the wallet approval already given to Briand. Credentials exist only
 * inside this call until sealed to the worker's verified public key. */
export async function sealWorkspaceSessionForClient(
  ctx: RemoteGrantsContext,
  machineId: string,
  machinePublicKeyJwk: JsonWebKey,
  grantGeneration: number,
) {
  const api = await ctx.access();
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
  // ModulesQuery grants are intentionally non-delegated: the same Briand
  // signer uses them in both runtimes. Keep them with the record grants.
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
  const bundles = await ctx.approvedBundles();
  for (const module of allowedProtocols) {
    const bundle = internalWorkspaceBundle(module) ?? findDirectoryBundle(module, bundles);
    if (bundle && !bundles.some(item => item.definition.module === module)) bundles.push(bundle);
  }
  const application = buildApplicationManifest(bundles);
  // Restore exactly the granted methods; the browser may have a read-only
  // domain grant, or older grants broader than its current feature needs.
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
      return { module: entry.module.definition, permissions };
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
  // did:jwk exports its signing verification method only. Include the derived
  // agreement key, as the wallet refresh path does, so the worker can unwrap
  // delivered grant keys and decrypt records after the browser closes.
  const { portableDid: delegatePortableDid } = await ensureDelegateX25519PrivateKey(
    await api.agent.did.export({ didUri: delegateDid }),
  );
  if (ctx.getSnapshot().did !== ownerDid || ctx.getEnbox() !== api)
    throw new BrowserDataError('The connected wallet changed.', 409);
  const envelope = await sealDelegatedSessionForMachine({
    ownerDid,
    contextId: BACKGROUND_CONTEXT_ID,
    machineId,
    grantGeneration,
    machinePublicKeyJwk,
    sessionPayload: {
      ownerDid,
      providerDid: ownerDid,
      delegatePortableDid,
      delegateGrants,
      sessionRevocations,
      dwnEndpoints,
      scopeProtocols: allowedProtocols,
      moduleRequests,
      createdAt: new Date().toISOString(),
    },
  });
  return { grantGeneration, allowedProtocols, envelope };
}
