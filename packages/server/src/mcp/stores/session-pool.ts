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
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from '../../dwn-endpoints.js';
import { PublicDwnRpcClient } from '../../dwn-rpc-client.js';
import { ALL_SERVER_DIRECTORY_BUNDLES, typedProtocol } from '../../protocols.js';
import type { SealedDelegatePayload, SealedDelegatedSessionPayload } from '../../wallet-oauth/workload-sealer.js';
import { MemoryMcpError } from '../server/types.js';

export interface DirectDelegatedSessionInput {
  ownerDid: string;
  contextId: string;
  grantGeneration: number;
  allowedProtocols?: readonly string[];
  session: SealedDelegatedSessionPayload;
  backgroundWrites?: boolean;
}

interface NormalizedDelegateTarget {
  ownerDid: string;
  entryId: string;
  grantGeneration: number;
  allowedProtocols: readonly string[];
  providerDid?: string;
  delegatePortableDid?: SealedDelegatedSessionPayload['delegatePortableDid'];
  delegateGrants?: SealedDelegatedSessionPayload['delegateGrants'];
  sessionRevocations: NonNullable<SealedDelegatedSessionPayload['sessionRevocations']>;
  rawEndpoints?: readonly string[];
  scopeProtocols?: readonly string[];
  moduleRequests?: SealedDelegatedSessionPayload['moduleRequests'];
  backgroundWrites: boolean;
}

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
  revoked: boolean;
  destroyed: boolean;
}

interface InflightDelegateEntry {
  promise: Promise<CachedDelegateHandle>;
  verified: boolean;
  evicted: boolean;
  revoked: boolean;
  retainedWaiters: number;
}

const DEFAULT_CACHE_MAX_ENTRIES = 32;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

export interface DelegatedDwnSessionPoolOptions {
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
  private readonly inflight = new Map<string, InflightDelegateEntry>();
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
    if (handle.destroyed) return Promise.resolve();
    handle.destroyed = true;
    const p = cleanupHandleResources(handle.tempDir, handle.auth, handle.agent, handle.enbox);
    this.pendingDestructions.add(p);
    void p.finally(() => {
      this.pendingDestructions.delete(p);
    });
    return p;
  }

  private evictKey(key: string, { revoked = false }: { revoked?: boolean } = {}): Promise<void> | undefined {
    const inflight = this.inflight.get(key);
    const pending = this.cache.get(key);
    const resolved = this.resolvedHandles.get(key);
    this.inflight.delete(key);
    this.cache.delete(key);
    this.resolvedHandles.delete(key);
    if (inflight) {
      inflight.evicted = true;
      if (revoked) inflight.revoked = true;
    }
    if (resolved) {
      resolved.evicted = true;
      if (revoked) resolved.revoked = true;
      return resolved.inUse === 0 ? this.destroyHandle(resolved) : undefined;
    }
    if (pending) {
      return pending
        .then(h => {
          h.evicted = true;
          if (revoked) h.revoked = true;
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
        const teardown = this.evictKey(key, { revoked: true });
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
    const maxAllowed = excludeKey && !this.cache.has(excludeKey) ? Math.max(0, this.maxEntries - 1) : this.maxEntries;
    while (this.cache.size > maxAllowed) {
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

  private buildModulePermissionRequests(target: NormalizedDelegateTarget): ModulePermissionRequest[] {
    const scopeUris = new Set<string>([
      BRIAND_PROTOCOL_URI,
      ...(target.scopeProtocols ?? []),
      ...target.allowedProtocols,
    ]);
    const backgroundWrites = target.backgroundWrites;
    const permissions = backgroundWrites ? (['read', 'write'] as const) : (['read'] as const);
    const internalUris = new Set<string>([BRIAND_PROTOCOL_URI, PROFILE_PROTOCOL_URI]);
    const catalogModules = [...scopeUris]
      .filter(uri => !internalUris.has(uri))
      .flatMap(uri => {
        const known =
          internalWorkspaceBundle(uri) ?? ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri);
        return known ? [known] : [];
      })
      .map(b => ({
        module: typedProtocol(b),
        permissions: backgroundWrites ? (['read', 'write', 'delete'] as const) : permissions,
      }));

    const defaultsByUri = new Map<string, ModulePermissionRequest>();
    for (const req of [
      { module: BriandProtocol, permissions: backgroundWrites ? (['read', 'write', 'delete'] as const) : permissions },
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

    const modules = target.moduleRequests ?? [...defaultsByUri.values()];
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
    backgroundWrites: boolean,
  ): Promise<EnboxUserAgent> {
    const agentVault = new HdIdentityVault({ keyDerivationWorkFactor: 1 });
    const agent = await EnboxUserAgent.create({
      dataPath: join(tempDir, 'agent'),
      agentVault,
      secretsApi: new InMemorySecretStore(),
      localDwnStrategy: backgroundWrites ? 'prefer' : 'off',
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
    target: NormalizedDelegateTarget;
    delegatePortableDid: NonNullable<SealedDelegatePayload['delegatePortableDid']>;
    delegateGrants: NonNullable<SealedDelegatePayload['delegateGrants']>;
    verify: boolean;
    inflight: InflightDelegateEntry;
    staleDestroy?: Promise<void>;
  }): Promise<CachedDelegateHandle> {
    const { cacheKey, target, delegatePortableDid, delegateGrants, verify, inflight, staleDestroy } = input;

    let tempDir: string | undefined;
    let agent: EnboxUserAgent | undefined;
    let auth: AuthManager | undefined;
    try {
      if (staleDestroy) {
        await staleDestroy;
      }
      await this.pruneCacheIfNeeded(cacheKey);
      const dwnEndpoints = await this.selectedDwnEndpoints(target.ownerDid, target.rawEndpoints);
      tempDir = await mkdtemp(join(tmpdir(), 'enbox-mcp-delegate-'));
      const vaultPassword = randomBytes(32).toString('base64url');

      agent = await this.createEphemeralAgent(tempDir, target.ownerDid, target.providerDid, target.backgroundWrites);
      const modules = this.buildModulePermissionRequests(target);

      auth = await AuthManager.create({
        agent,
        storage: new MemoryStorage(),
        password: vaultPassword,
        localDwnStrategy: target.backgroundWrites ? 'prefer' : 'off',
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
          connectedDid: target.ownerDid,
          providerDid: target.providerDid ?? target.ownerDid,
          delegateDid: delegatePortableDid.uri,
          delegatePortableDid: portable,
          delegateGrants,
          sessionRevocations: target.sessionRevocations,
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
        ownerDid: target.ownerDid,
        entryId: target.entryId,
        grantGeneration: target.grantGeneration,
        expiresAt: this.now() + this.ttlMs,
        tempDir,
        agent,
        auth,
        enbox,
        inUse: inflight.retainedWaiters,
        evicted: inflight.evicted,
        revoked: inflight.revoked,
        destroyed: false,
      };
      if (this.inflight.get(cacheKey) === inflight) {
        this.inflight.delete(cacheKey);
      }
      if (inflight.evicted) {
        if (handle.inUse === 0) {
          void this.destroyHandle(handle);
        }
      } else {
        this.resolvedHandles.set(cacheKey, handle);
      }
      return handle;
    } catch (err) {
      if (this.inflight.get(cacheKey) === inflight) {
        this.inflight.delete(cacheKey);
      }
      if (this.cache.get(cacheKey) === inflight.promise) {
        this.cache.delete(cacheKey);
      }
      this.resolvedHandles.delete(cacheKey);
      await cleanupHandleResources(tempDir, auth, agent);
      throw err;
    }
  }

  /**
   * Acquires a handle with an atomic refcount hold (`retain: true`), runs `fn`, and
   * always releases in `finally` so concurrent eviction cannot destroy the handle in use.
   */
  async withHandle<T>(
    entry: ConnectorRegistrationEntry,
    unsealed: SealedDelegatePayload,
    fn: (handle: CachedDelegateHandle) => Promise<T>,
    options: { verify?: boolean } = {},
  ): Promise<T> {
    const handle = await this.acquireHandle(entry, unsealed, { ...options, retain: true });
    try {
      return await fn(handle);
    } finally {
      this.releaseHandle(handle);
    }
  }

  private async verifyActiveHandle(
    handle: CachedDelegateHandle,
    ownerDid: string,
    entryId: string,
    { verify, retain, alreadyRetained }: { verify: boolean; retain: boolean; alreadyRetained: boolean },
  ): Promise<CachedDelegateHandle | undefined> {
    if (!alreadyRetained) handle.inUse += 1;
    let keep = false;
    try {
      const status = await handle.auth.getConnectionStatus({ checkRevoked: verify });
      if (!['active', 'expiring-soon'].includes(status.state)) {
        this.releaseHandle(handle);
        keep = true;
        await this.evictForConnector(ownerDid, entryId);
        throw new MemoryMcpError('Delegated wallet session was revoked or expired on the owner DWN.', 401, 'REVOKED');
      }
      if (handle.evicted) {
        if (handle.revoked)
          throw new MemoryMcpError('Delegated wallet session was revoked or evicted.', 401, 'REVOKED');
        return undefined;
      }
      keep = retain;
      return handle;
    } finally {
      if (!keep) this.releaseHandle(handle);
    }
  }

  /**
   * `verify: false` skips asking the owner's DWN whether the session was revoked. The DWN refuses a revoked or
   * expired permission on the request itself, so a caller that reads that refusal need not ask first.
   * Pass `retain: true` (or use `withHandle`) to keep the synchronous refcount hold acquired before any `await`.
   */
  async acquireHandle(
    input: DirectDelegatedSessionInput,
    options?: { verify?: boolean; retain?: boolean },
  ): Promise<CachedDelegateHandle>;
  async acquireHandle(
    entry: ConnectorRegistrationEntry,
    unsealed: SealedDelegatePayload,
    options?: { verify?: boolean; retain?: boolean },
  ): Promise<CachedDelegateHandle>;
  async acquireHandle(
    entryOrInput: ConnectorRegistrationEntry | DirectDelegatedSessionInput,
    unsealedOrOptions?: SealedDelegatePayload | { verify?: boolean; retain?: boolean },
    maybeOptions?: { verify?: boolean; retain?: boolean },
  ): Promise<CachedDelegateHandle> {
    let target: NormalizedDelegateTarget;
    let opts: { verify?: boolean; retain?: boolean };
    if ('session' in entryOrInput) {
      const s = entryOrInput.session;
      target = {
        ownerDid: entryOrInput.ownerDid,
        entryId: entryOrInput.contextId,
        grantGeneration: entryOrInput.grantGeneration,
        allowedProtocols: entryOrInput.allowedProtocols ?? s.scopeProtocols ?? [],
        providerDid: s.providerDid,
        delegatePortableDid: s.delegatePortableDid,
        delegateGrants: s.delegateGrants,
        sessionRevocations: s.sessionRevocations ?? [],
        rawEndpoints: s.dwnEndpoints,
        scopeProtocols: s.scopeProtocols,
        moduleRequests: s.moduleRequests,
        backgroundWrites: entryOrInput.backgroundWrites ?? Boolean(this.options.backgroundWrites),
      };
      opts = (unsealedOrOptions as { verify?: boolean; retain?: boolean } | undefined) ?? {};
    } else {
      const unsealed = unsealedOrOptions as SealedDelegatePayload;
      target = {
        ownerDid: entryOrInput.ownerDid,
        entryId: entryOrInput.entryId,
        grantGeneration: unsealed.grantGeneration,
        allowedProtocols: entryOrInput.allowedProtocols,
        providerDid: unsealed.providerDid,
        delegatePortableDid: unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid,
        delegateGrants: unsealed.delegateGrants ?? unsealed.delegatedSession?.delegateGrants,
        sessionRevocations: unsealed.sessionRevocations ?? unsealed.delegatedSession?.sessionRevocations ?? [],
        rawEndpoints: unsealed.dwnEndpoints ?? unsealed.delegatedSession?.dwnEndpoints,
        scopeProtocols: unsealed.scopeProtocols,
        moduleRequests: unsealed.delegatedSession?.moduleRequests,
        backgroundWrites: Boolean(this.options.backgroundWrites),
      };
      opts = maybeOptions ?? {};
    }
    const { verify = true, retain = false } = opts;
    const { delegatePortableDid, delegateGrants } = target;

    if (!delegatePortableDid || !delegateGrants || delegateGrants.length === 0) {
      throw new MemoryMcpError('Connector does not hold an active delegated DWN session.', 401, 'NO_DELEGATED_SESSION');
    }

    const cacheKey = `${target.ownerDid}\0${target.entryId}\0${target.grantGeneration}\0${target.backgroundWrites ? 'rw' : 'ro'}`;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existingResolved = this.resolvedHandles.get(cacheKey);
      let staleDestroy: Promise<void> | undefined;
      if (existingResolved) {
        if (!existingResolved.evicted && existingResolved.expiresAt > this.now()) {
          // Retain synchronously BEFORE awaiting `getConnectionStatus` so concurrent
          // `evictForConnector` / `pruneCacheIfNeeded` cannot destroy this handle mid-flight.
          const verified = await this.verifyActiveHandle(existingResolved, target.ownerDid, target.entryId, {
            verify,
            retain,
            alreadyRetained: false,
          });
          if (!verified) continue;
          return verified;
        }
        this.cache.delete(cacheKey);
        this.resolvedHandles.delete(cacheKey);
        existingResolved.evicted = true;
        staleDestroy = existingResolved.inUse === 0 ? this.destroyHandle(existingResolved) : undefined;
      }

      const existingInflight = this.inflight.get(cacheKey);
      if (existingInflight) {
        if (retain) existingInflight.retainedWaiters += 1;
        let handle: CachedDelegateHandle;
        try {
          handle = await existingInflight.promise;
        } catch (err) {
          if (retain) {
            existingInflight.retainedWaiters = Math.max(0, existingInflight.retainedWaiters - 1);
          }
          throw err;
        }
        if (handle.evicted) {
          const wasRevoked = handle.revoked;
          if (retain) this.releaseHandle(handle);
          if (wasRevoked) {
            throw new MemoryMcpError('Delegated wallet session was revoked or evicted.', 401, 'REVOKED');
          }
          continue;
        }
        if (verify && !existingInflight.verified) {
          const verified = await this.verifyActiveHandle(handle, target.ownerDid, target.entryId, {
            verify: true,
            retain,
            alreadyRetained: retain,
          });
          if (!verified) continue;
          return verified;
        }
        return handle;
      }

      // Register `inflight` + `createPromise` synchronously before any `await` so concurrent
      // MCP reads coalesce onto one single `EnboxUserAgent` + LevelDB handle, and `retainedWaiters`
      // is already accounted for in `handle.inUse` before `createPromise` resolves.
      const inflightEntry: InflightDelegateEntry = {
        promise: undefined as unknown as Promise<CachedDelegateHandle>,
        verified: verify,
        evicted: false,
        revoked: false,
        retainedWaiters: retain ? 1 : 0,
      };
      const createPromise = this.createHandle({
        cacheKey,
        target,
        delegatePortableDid,
        delegateGrants,
        verify,
        inflight: inflightEntry,
        staleDestroy,
      });
      inflightEntry.promise = createPromise;
      this.inflight.set(cacheKey, inflightEntry);
      this.cache.set(cacheKey, createPromise);

      const handle = await createPromise;
      if (handle.evicted) {
        const wasRevoked = handle.revoked;
        if (retain) this.releaseHandle(handle);
        if (wasRevoked) {
          throw new MemoryMcpError('Delegated wallet session was revoked or evicted.', 401, 'REVOKED');
        }
        continue;
      }
      return handle;
    }

    throw new MemoryMcpError('Delegated wallet session was evicted during acquisition.', 401, 'REVOKED');
  }

  async close(): Promise<void> {
    for (const inflight of this.inflight.values()) {
      inflight.evicted = true;
      inflight.revoked = true;
    }
    const inflightEntries = [...this.cache.entries()];
    const resolvedSnapshot = new Map(this.resolvedHandles);
    this.inflight.clear();
    this.cache.clear();
    this.resolvedHandles.clear();
    const tasks: Promise<void>[] = [...this.pendingDestructions];
    for (const [key, pending] of inflightEntries) {
      const resolved = resolvedSnapshot.get(key);
      if (resolved) {
        resolved.evicted = true;
        resolved.revoked = true;
        tasks.push(this.destroyHandle(resolved));
      } else {
        tasks.push(
          pending
            .then(h => {
              h.evicted = true;
              h.revoked = true;
              return this.destroyHandle(h);
            })
            .catch(() => {}),
        );
      }
    }
    await Promise.allSettled(tasks);
  }
}
