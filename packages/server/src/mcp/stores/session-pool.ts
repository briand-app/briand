import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Enbox } from '@enbox/api';
import { EnboxUserAgent, HdIdentityVault, InMemorySecretStore, ensureDelegateX25519PrivateKey } from '@enbox/agent';
import { AuthManager, MemoryStorage, type ConnectHandler, type ModulePermissionRequest } from '@enbox/auth';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import { DidDht, DidJwk, UniversalResolver, createDidDhtMethod, type DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import { ProfileModule } from '@enbox/modules';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { ASSISTANT_PROTOCOL_URI, AssistantProtocol } from '@briand/shared/protocol';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from '../../dwn-endpoints.js';
import { PublicDwnRpcClient } from '../../dwn-rpc-client.js';
import { ALL_SERVER_DIRECTORY_BUNDLES, typedProtocol } from '../../protocols.js';
import type { SealedDelegatePayload, WorkloadKeySealer } from '../../wallet-oauth/workload-sealer.js';
import { MemoryMcpError } from '../server/types.js';

export interface CachedDelegateHandle {
  cacheKey: string;
  ownerDid: string;
  entryId: string;
  grantGeneration: number;
  expiresAt: number;
  tempDir: string;
  agent: EnboxUserAgent;
  auth: AuthManager;
  enbox: Enbox;
  inUse: number;
  evicted: boolean;
}

const DEFAULT_CACHE_MAX_ENTRIES = 32;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

export interface DelegatedDwnSessionPoolOptions {
  sealer?: WorkloadKeySealer;
  defaultDwnEndpoints?: readonly string[];
  production?: boolean;
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  rpcClient?: EnboxRpc;
  maxCacheEntries?: number;
  cacheTtlMs?: number;
  now?: () => number;
  /** Only the isolated background service opts into writes. MCP pools stay read-only. */
  backgroundWrites?: boolean;
  additionalModules?: readonly ModulePermissionRequest[];
}

async function cleanupHandleResources(
  tempDir: string | undefined,
  auth?: AuthManager,
  agent?: EnboxUserAgent,
  enbox?: Enbox,
): Promise<void> {
  if (enbox) {
    try {
      enbox.close();
    } catch {
      // Best-effort close
    }
  }
  if (auth) {
    try {
      await auth.shutdown({ timeout: 500 });
    } catch {
      // Best-effort auth shutdown
    }
  }
  if (agent) {
    try {
      await agent.shutdown({ syncStopTimeoutMs: 500 });
    } catch {
      // Best-effort shutdown
    }
  }
  if (tempDir) {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}

/**
 * Hydrates isolated read-only `@enbox/api` `Enbox` sessions from `WorkloadKeySealer`
 * delegated session grants, using wallet-selected DWNs with safe cloud transport, grant revocation checks,
 * and bounded TTL eviction (`<= 32` entries).
 */
export class DelegatedDwnSessionPool {
  private readonly cache = new Map<string, Promise<CachedDelegateHandle>>();
  private readonly resolvedHandles = new Map<string, CachedDelegateHandle>();
  private readonly pendingDestructions = new Set<Promise<void>>();
  private readonly production: boolean;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(private readonly options: DelegatedDwnSessionPoolOptions) {
    this.production = options.production ?? process.env.NODE_ENV === 'production';
    this.maxEntries = options.maxCacheEntries ?? DEFAULT_CACHE_MAX_ENTRIES;
    this.ttlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private async selectedDwnEndpoints(ownerDid: string, candidates: readonly string[] | undefined): Promise<string[]> {
    const options = { fallback: this.options.defaultDwnEndpoints, allowLoopback: !this.production };
    if (candidates?.length) return normalizeDwnEndpoints(candidates, !this.production);
    const resolver =
      this.options.didResolver ??
      new UniversalResolver({
        didResolvers: [this.options.didDhtNetwork ? createDidDhtMethod(this.options.didDhtNetwork) : DidDht, DidJwk],
      });
    return resolveOwnerDwnEndpoints(ownerDid, resolver, options);
  }

  private destroyHandle(handle: CachedDelegateHandle): Promise<void> {
    const p = cleanupHandleResources(handle.tempDir, handle.auth, handle.agent, handle.enbox);
    this.pendingDestructions.add(p);
    void p.finally(() => {
      this.pendingDestructions.delete(p);
    });
    return p;
  }

  private evictKey(key: string): Promise<void> | undefined {
    const pending = this.cache.get(key);
    const resolved = this.resolvedHandles.get(key);
    this.cache.delete(key);
    this.resolvedHandles.delete(key);
    if (resolved) {
      resolved.evicted = true;
      return resolved.inUse === 0 ? this.destroyHandle(resolved) : undefined;
    }
    if (pending) {
      return pending
        .then(h => {
          h.evicted = true;
          if (h.inUse === 0) return this.destroyHandle(h);
        })
        .catch(() => {});
    }
    return undefined;
  }

  retainHandle(handle: CachedDelegateHandle): void {
    handle.inUse += 1;
  }

  releaseHandle(handle: CachedDelegateHandle): void {
    handle.inUse = Math.max(0, handle.inUse - 1);
    if (handle.evicted && handle.inUse === 0) {
      void this.destroyHandle(handle);
    }
  }

  async evictForConnector(ownerDid: string, entryId: string): Promise<void> {
    const prefix = `${ownerDid}\0${entryId}\0`;
    const toDestroy: Promise<void>[] = [];
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) {
        const teardown = this.evictKey(key);
        if (teardown) toDestroy.push(teardown);
      }
    }
    await Promise.allSettled(toDestroy);
  }

  private async pruneCacheIfNeeded(excludeKey?: string): Promise<void> {
    const nowMs = this.now();
    for (const [key, handle] of [...this.resolvedHandles.entries()]) {
      if (key !== excludeKey && handle.expiresAt <= nowMs) {
        const teardown = this.evictKey(key);
        if (teardown) await teardown;
      }
    }
    while (this.cache.size > this.maxEntries) {
      let oldestKey: string | undefined;
      for (const candidate of this.cache.keys()) {
        if (candidate !== excludeKey) {
          oldestKey = candidate;
          break;
        }
      }
      if (oldestKey === undefined) break;
      const teardown = this.evictKey(oldestKey);
      if (teardown) await teardown;
    }
  }

  private buildModulePermissionRequests(
    entry: ConnectorRegistrationEntry,
    unsealed: SealedDelegatePayload,
  ): ModulePermissionRequest[] {
    const scopeUris = new Set<string>([
      ASSISTANT_PROTOCOL_URI,
      ...(unsealed.scopeProtocols ?? []),
      ...entry.allowedProtocols,
    ]);
    const permissions = this.options.backgroundWrites ? (['read', 'write'] as const) : (['read'] as const);
    const internalUris = new Set<string>([ASSISTANT_PROTOCOL_URI, PROFILE_PROTOCOL_URI]);
    const catalogModules = [...scopeUris]
      .filter(uri => !internalUris.has(uri))
      .flatMap(uri => {
        const known =
          internalWorkspaceBundle(uri) ??
          ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri) ??
          legacyReadBundle(uri);
        return known ? [known] : [];
      })
      .map(b => ({
        module: typedProtocol(b),
        permissions: this.options.backgroundWrites ? (['read', 'write', 'delete'] as const) : permissions,
      }));

    const defaultsByUri = new Map<string, ModulePermissionRequest>();
    for (const req of [
      { module: AssistantProtocol, permissions },
      // Profile is strictly read-only for delegated MCP connections, even if backgroundWrites is enabled.
      ...(scopeUris.has(PROFILE_PROTOCOL_URI) ? [{ module: ProfileModule, permissions: ['read'] as const }] : []),
      ...catalogModules,
      ...(this.options.additionalModules ?? []),
    ]) {
      const def = ('module' in req ? req.module : req) as { definition?: { module: string }; module?: string };
      const uri = String(def.definition?.module ?? def.module ?? '');
      const prev = defaultsByUri.get(uri);
      if (!prev) defaultsByUri.set(uri, { ...req, permissions: [...req.permissions] });
      else defaultsByUri.set(uri, { ...prev, permissions: [...new Set([...prev.permissions, ...req.permissions])] });
    }

    const modules = unsealed.delegatedSession?.moduleRequests ?? [...defaultsByUri.values()];
    if (
      modules.some(request => {
        const definition = 'module' in request ? request.module : request.definition;
        const uri = 'definition' in definition ? definition.definition.module : definition.module;
        return typeof uri !== 'string' || !scopeUris.has(uri);
      })
    ) {
      throw new MemoryMcpError('Background definitions exceed the approved module scope.', 403, 'FORBIDDEN_SCOPE');
    }
    return modules;
  }

  private async createEphemeralAgent(
    tempDir: string,
    ownerDid: string,
    providerDid: string | undefined,
  ): Promise<EnboxUserAgent> {
    const agentVault = new HdIdentityVault({ keyDerivationWorkFactor: 1 });
    const agent = await EnboxUserAgent.create({
      dataPath: join(tempDir, 'agent'),
      agentVault,
      secretsApi: new InMemorySecretStore(),
      localDwnStrategy: this.options.backgroundWrites ? 'prefer' : 'off',
      didDhtNetwork: this.options.didDhtNetwork,
      rpcClient: this.options.rpcClient ?? new PublicDwnRpcClient({ allowLoopback: !this.production }),
    });
    // Ephemeral server-side delegate vault DID is strictly local and disposable;
    // never publish it to the public Pkarr DHT.
    agent.did.publish = async ({ did }) => ({
      didDocument: did.document,
      didDocumentMetadata: { published: true },
      didRegistrationMetadata: {},
    });

    if (this.options.didResolver) {
      const didsToPin = new Set<string>([ownerDid]);
      if (providerDid) {
        didsToPin.add(providerDid);
      }
      for (const didUri of didsToPin) {
        const resolved = await this.options.didResolver.resolve(didUri);
        if (resolved.didDocument) {
          await agent.did.pinResolution(didUri, resolved);
        }
      }
    }
    return agent;
  }

  private async createHandle(input: {
    cacheKey: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    delegatePortableDid: NonNullable<SealedDelegatePayload['delegatePortableDid']>;
    delegateGrants: NonNullable<SealedDelegatePayload['delegateGrants']>;
    sessionRevocations: NonNullable<SealedDelegatePayload['sessionRevocations']>;
    rawEndpoints: readonly string[] | undefined;
    verify: boolean;
    staleDestroy?: Promise<void>;
  }): Promise<CachedDelegateHandle> {
    const {
      cacheKey,
      entry,
      unsealed,
      delegatePortableDid,
      delegateGrants,
      sessionRevocations,
      rawEndpoints,
      verify,
      staleDestroy,
    } = input;

    let tempDir: string | undefined;
    let agent: EnboxUserAgent | undefined;
    let auth: AuthManager | undefined;
    try {
      if (staleDestroy) {
        await staleDestroy;
      }
      await this.pruneCacheIfNeeded(cacheKey);
      const dwnEndpoints = await this.selectedDwnEndpoints(entry.ownerDid, rawEndpoints);
      tempDir = await mkdtemp(join(tmpdir(), 'enbox-mcp-delegate-'));
      const vaultPassword = randomBytes(32).toString('base64url');

      agent = await this.createEphemeralAgent(tempDir, entry.ownerDid, unsealed.providerDid);
      const modules = this.buildModulePermissionRequests(entry, unsealed);

      auth = await AuthManager.create({
        agent,
        storage: new MemoryStorage(),
        password: vaultPassword,
        localDwnStrategy: this.options.backgroundWrites ? 'prefer' : 'off',
        sync: 'off',
        dwnEndpoints,
      });

      // Earlier exported did:jwk sessions retained only the signing key.
      // Derive its existing agreement key inside the worker to recover those
      // approvals without another wallet ceremony or any additional authority.
      const portable = delegatePortableDid.uri.startsWith('did:jwk:')
        ? (await ensureDelegateX25519PrivateKey(delegatePortableDid)).portableDid
        : delegatePortableDid;
      const connectHandler: ConnectHandler = {
        requestAccess: async () => ({
          connectedDid: entry.ownerDid,
          providerDid: unsealed.providerDid ?? entry.ownerDid,
          delegateDid: delegatePortableDid.uri,
          delegatePortableDid: portable,
          delegateGrants,
          sessionRevocations,
        }),
      };

      const session = await auth.connect({
        modules,
        connectHandler,
        sync: 'off',
      });

      const status = await auth.getConnectionStatus({ checkRevoked: verify });
      if (!['active', 'expiring-soon'].includes(status.state)) {
        throw new MemoryMcpError('Delegated wallet session is revoked or expired on the owner DWN.', 401, 'REVOKED');
      }

      const enbox = Enbox.fromSession(session);
      const handle: CachedDelegateHandle = {
        cacheKey,
        ownerDid: entry.ownerDid,
        entryId: entry.entryId,
        grantGeneration: unsealed.grantGeneration,
        expiresAt: this.now() + this.ttlMs,
        tempDir,
        agent,
        auth,
        enbox,
        inUse: 0,
        evicted: false,
      };
      this.resolvedHandles.set(cacheKey, handle);
      return handle;
    } catch (err) {
      this.cache.delete(cacheKey);
      this.resolvedHandles.delete(cacheKey);
      await cleanupHandleResources(tempDir, auth, agent);
      throw err;
    }
  }

  /**
   * `verify: false` skips asking the owner's DWN whether the session was revoked. The DWN refuses a revoked or
   * expired permission on the request itself, so a caller that reads that refusal need not ask first.
   */
  async acquireHandle(
    entry: ConnectorRegistrationEntry,
    unsealed: SealedDelegatePayload,
    { verify = true }: { verify?: boolean } = {},
  ): Promise<CachedDelegateHandle> {
    const delegatePortableDid = unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid;
    const delegateGrants = unsealed.delegateGrants ?? unsealed.delegatedSession?.delegateGrants;
    const sessionRevocations = unsealed.sessionRevocations ?? unsealed.delegatedSession?.sessionRevocations ?? [];
    const rawEndpoints = unsealed.dwnEndpoints ?? unsealed.delegatedSession?.dwnEndpoints;

    if (!delegatePortableDid || !delegateGrants || delegateGrants.length === 0) {
      throw new MemoryMcpError('Connector does not hold an active delegated DWN session.', 401, 'NO_DELEGATED_SESSION');
    }

    const cacheKey = `${entry.ownerDid}\0${entry.entryId}\0${unsealed.grantGeneration}`;
    const existingResolved = this.resolvedHandles.get(cacheKey);
    let staleDestroy: Promise<void> | undefined;
    if (existingResolved) {
      if (existingResolved.expiresAt > this.now()) {
        const status = await existingResolved.auth.getConnectionStatus({ checkRevoked: verify });
        if (!['active', 'expiring-soon'].includes(status.state)) {
          await this.evictForConnector(entry.ownerDid, entry.entryId);
          throw new MemoryMcpError('Delegated wallet session was revoked or expired on the owner DWN.', 401, 'REVOKED');
        }
        return existingResolved;
      }
      this.cache.delete(cacheKey);
      this.resolvedHandles.delete(cacheKey);
      existingResolved.evicted = true;
      staleDestroy = existingResolved.inUse === 0 ? this.destroyHandle(existingResolved) : undefined;
    }

    const inflight = this.cache.get(cacheKey);
    if (inflight) {
      return inflight;
    }

    // Register `createPromise` synchronously before any `await` so concurrent
    // MCP reads (e.g. `Promise.all([listMemories(), listPurgedDigests()])`)
    // coalesce onto one single `EnboxUserAgent` + LevelDB handle.
    const createPromise = this.createHandle({
      cacheKey,
      entry,
      unsealed,
      delegatePortableDid,
      delegateGrants,
      sessionRevocations,
      rawEndpoints,
      verify,
      staleDestroy,
    });
    this.cache.set(cacheKey, createPromise);
    return createPromise;
  }

  async close(): Promise<void> {
    const inflightEntries = [...this.cache.entries()];
    const resolvedSnapshot = new Map(this.resolvedHandles);
    this.cache.clear();
    this.resolvedHandles.clear();
    const tasks: Promise<void>[] = [...this.pendingDestructions];
    for (const [key, pending] of inflightEntries) {
      const resolved = resolvedSnapshot.get(key);
      if (resolved) {
        tasks.push(this.destroyHandle(resolved));
      } else {
        tasks.push(pending.then(h => this.destroyHandle(h)).catch(() => {}));
      }
    }
    await Promise.allSettled(tasks);
  }
}
