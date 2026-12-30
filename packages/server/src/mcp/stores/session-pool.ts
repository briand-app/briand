import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Enbox } from '@enbox/api';
import { EnboxUserAgent, ensureDelegateX25519PrivateKey, HdIdentityVault, InMemorySecretStore } from '@enbox/agent';
import { AuthManager, MemoryStorage, type ConnectHandler, type ModulePermissionRequest } from '@enbox/auth';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import {
  DidDht,
  DidJwk,
  UniversalResolver,
  createDidDhtMethod,
  type DidDhtNetworkConfig,
  type PortableDid,
} from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import type { DataEncodedRecordsWriteMessage } from '@enbox/dwn-sdk-js';
import { ProfileModule } from '@enbox/modules';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import {
  BriandPrivateProtocol,
  BRIAND_PRIVATE_PROTOCOL_URI,
  privateInternalWorkspaceBundle,
} from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI, BriandProtocol } from '@briand/shared/briand-protocol';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { normalizeDwnEndpoints, resolveOwnerDwnEndpoints } from '../../dwn-endpoints.js';
import { PublicDwnRpcClient } from '../../dwn-rpc-client.js';
import { ALL_SERVER_DIRECTORY_BUNDLES, typedProtocol } from '../../protocols.js';
import { MemoryMcpError } from '../server/types.js';

export type EnboxConnectGrant = DataEncodedRecordsWriteMessage;

export interface SessionRevocationEntry {
  grantId: string;
  revocationGrantId: string;
}

export interface SealedDelegatedSessionPayload {
  ownerDid: string;
  providerDid?: string;
  delegatePortableDid?: PortableDid;
  delegateGrants?: EnboxConnectGrant[];
  sessionRevocations?: SessionRevocationEntry[];
  dwnEndpoints: string[];
  scopeProtocols: string[];
  /** Authored definitions used by the browser's grant request, sealed to the worker. */
  moduleRequests?: ModulePermissionRequest[];
  createdAt: string;
}

export interface DirectDelegatedSessionInput {
  ownerDid: string;
  contextId: string;
  grantGeneration: number;
  allowedProtocols?: readonly string[];
  session: SealedDelegatedSessionPayload;
  backgroundWrites?: boolean;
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

interface PoolSlot {
  promise: Promise<CachedDelegateHandle>;
  handle?: CachedDelegateHandle;
  verified: boolean;
  expiresAt: number;
  inUse: number;
  evicted: boolean;
  revoked: boolean;
  destroyed: boolean;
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
  /** Optional parent directory for ephemeral agent temp dirs (RAM-only tmpfs inside TDX guests). */
  tempRootDir?: string;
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
      /* best-effort */
    }
  }
  if (auth) {
    try {
      await auth.shutdown({ timeout: 500 });
    } catch {
      /* best-effort */
    }
  }
  if (agent) {
    try {
      await agent.shutdown({ syncStopTimeoutMs: 500 });
    } catch {
      /* best-effort */
    }
  }
  if (tempDir) {
    try {
      await rm(tempDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Hydrates isolated `@enbox/api` `Enbox` sessions from sealed delegated wallet grants
 * inside `WorkerMachineRuntime`, with grant revocation checks and bounded TTL eviction.
 */
export class DelegatedDwnSessionPool {
  private readonly slots = new Map<string, PoolSlot>();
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
    if (candidates?.length) return normalizeDwnEndpoints(candidates, !this.production);
    const resolver =
      this.options.didResolver ??
      new UniversalResolver({
        didResolvers: [this.options.didDhtNetwork ? createDidDhtMethod(this.options.didDhtNetwork) : DidDht, DidJwk],
      });
    return resolveOwnerDwnEndpoints(ownerDid, resolver, {
      fallback: this.options.defaultDwnEndpoints,
      allowLoopback: !this.production,
    });
  }

  private destroyHandle(handle: CachedDelegateHandle): Promise<void> {
    if (handle.destroyed) return Promise.resolve();
    handle.destroyed = true;
    const p = cleanupHandleResources(handle.tempDir, handle.auth, handle.agent, handle.enbox);
    this.pendingDestructions.add(p);
    void p.finally(() => this.pendingDestructions.delete(p));
    return p;
  }

  private evictSlot(key: string, { revoked = false }: { revoked?: boolean } = {}): Promise<void> | undefined {
    const slot = this.slots.get(key);
    if (!slot) return undefined;
    this.slots.delete(key);
    slot.evicted = true;
    if (revoked) slot.revoked = true;
    if (slot.handle) {
      slot.handle.evicted = true;
      if (revoked) slot.handle.revoked = true;
      return slot.handle.inUse === 0 ? this.destroyHandle(slot.handle) : undefined;
    }
    return slot.promise
      .then(h => {
        h.evicted = true;
        if (revoked) h.revoked = true;
        if (h.inUse === 0) return this.destroyHandle(h);
      })
      .catch(() => {});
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
    for (const key of [...this.slots.keys()]) {
      if (key.startsWith(prefix)) {
        const teardown = this.evictSlot(key, { revoked: true });
        if (teardown) toDestroy.push(teardown);
      }
    }
    await Promise.allSettled(toDestroy);
  }

  private async pruneCacheIfNeeded(excludeKey?: string): Promise<void> {
    const nowMs = this.now();
    for (const [key, slot] of [...this.slots.entries()]) {
      if (key !== excludeKey && slot.handle && slot.expiresAt <= nowMs) {
        const teardown = this.evictSlot(key);
        if (teardown) await teardown;
      }
    }
    const maxAllowed = excludeKey && !this.slots.has(excludeKey) ? Math.max(0, this.maxEntries - 1) : this.maxEntries;
    while (this.slots.size > maxAllowed) {
      let oldestKey: string | undefined;
      for (const candidate of this.slots.keys()) {
        if (candidate !== excludeKey) {
          oldestKey = candidate;
          break;
        }
      }
      if (oldestKey === undefined) break;
      const teardown = this.evictSlot(oldestKey);
      if (teardown) await teardown;
    }
  }

  private buildModulePermissionRequests(
    input: DirectDelegatedSessionInput,
    backgroundWrites: boolean,
  ): ModulePermissionRequest[] {
    const scopeInput = [...(input.session.scopeProtocols ?? []), ...(input.allowedProtocols ?? [])];
    const hasPrivate = scopeInput.includes(BRIAND_PRIVATE_PROTOCOL_URI);
    const hasStandard = scopeInput.includes(BRIAND_PROTOCOL_URI);
    const includeStandard = !hasPrivate || hasStandard;
    const scopeUris = new Set<string>([...(includeStandard ? [BRIAND_PROTOCOL_URI] : []), ...scopeInput]);
    const permissions = backgroundWrites ? (['read', 'write'] as const) : (['read'] as const);
    const internalUris = new Set<string>([BRIAND_PROTOCOL_URI, BRIAND_PRIVATE_PROTOCOL_URI, PROFILE_PROTOCOL_URI]);
    const catalogModules = [...scopeUris]
      .filter(uri => !internalUris.has(uri))
      .flatMap(uri => {
        const known =
          privateInternalWorkspaceBundle(uri) ??
          internalWorkspaceBundle(uri) ??
          ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.definition.module === uri);
        return known ? [known] : [];
      })
      .map(b => ({
        module: typedProtocol(b),
        permissions: backgroundWrites ? (['read', 'write', 'delete'] as const) : permissions,
      }));

    const defaultsByUri = new Map<string, ModulePermissionRequest>();
    const corePermissions = backgroundWrites ? (['read', 'write', 'delete'] as const) : permissions;
    for (const req of [
      ...(scopeUris.has(BRIAND_PROTOCOL_URI) ? [{ module: BriandProtocol, permissions: corePermissions }] : []),
      ...(scopeUris.has(BRIAND_PRIVATE_PROTOCOL_URI)
        ? [{ module: BriandPrivateProtocol, permissions: corePermissions }]
        : []),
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

    const modules = input.session.moduleRequests ?? [...defaultsByUri.values()];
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
    const agent = await EnboxUserAgent.create({
      dataPath: join(tempDir, 'agent'),
      agentVault: new HdIdentityVault({ keyDerivationWorkFactor: 1 }),
      secretsApi: new InMemorySecretStore(),
      localDwnStrategy: backgroundWrites ? 'prefer' : 'off',
      didDhtNetwork: this.options.didDhtNetwork,
      rpcClient: this.options.rpcClient ?? new PublicDwnRpcClient({ allowLoopback: !this.production }),
    });
    agent.did.publish = async ({ did }) => ({
      didDocument: did.document,
      didDocumentMetadata: { published: true },
      didRegistrationMetadata: {},
    });
    if (this.options.didResolver) {
      for (const didUri of new Set<string>([ownerDid, ...(providerDid ? [providerDid] : [])])) {
        const resolved = await this.options.didResolver.resolve(didUri);
        if (resolved.didDocument) await agent.did.pinResolution(didUri, resolved);
      }
    }
    return agent;
  }

  private async createHandle(params: {
    cacheKey: string;
    input: DirectDelegatedSessionInput;
    backgroundWrites: boolean;
    verify: boolean;
    slot: PoolSlot;
    staleDestroy?: Promise<void>;
  }): Promise<CachedDelegateHandle> {
    const { cacheKey, input, backgroundWrites, verify, slot, staleDestroy } = params;
    const { session } = input;
    const delegatePortableDid = session.delegatePortableDid!;
    const delegateGrants = session.delegateGrants!;

    let tempDir: string | undefined;
    let agent: EnboxUserAgent | undefined;
    let auth: AuthManager | undefined;
    try {
      if (staleDestroy) await staleDestroy;
      await this.pruneCacheIfNeeded(cacheKey);
      const dwnEndpoints = await this.selectedDwnEndpoints(input.ownerDid, session.dwnEndpoints);
      const tempRoot = this.options.tempRootDir ?? tmpdir();
      await mkdir(tempRoot, { recursive: true, mode: 0o700 });
      tempDir = await mkdtemp(join(tempRoot, 'enbox-mcp-delegate-'));
      agent = await this.createEphemeralAgent(tempDir, input.ownerDid, session.providerDid, backgroundWrites);
      const modules = this.buildModulePermissionRequests(input, backgroundWrites);

      auth = await AuthManager.create({
        agent,
        storage: new MemoryStorage(),
        password: randomBytes(32).toString('base64url'),
        localDwnStrategy: backgroundWrites ? 'prefer' : 'off',
        sync: 'off',
        dwnEndpoints,
      });

      const portable = delegatePortableDid.uri.startsWith('did:jwk:')
        ? (await ensureDelegateX25519PrivateKey(delegatePortableDid)).portableDid
        : delegatePortableDid;
      const connectHandler: ConnectHandler = {
        requestAccess: async () => ({
          connectedDid: input.ownerDid,
          providerDid: session.providerDid ?? input.ownerDid,
          delegateDid: delegatePortableDid.uri,
          delegatePortableDid: portable,
          delegateGrants,
          sessionRevocations: session.sessionRevocations ?? [],
        }),
      };

      const connected = await auth.connect({ modules, connectHandler, sync: 'off' });
      const status = await auth.getConnectionStatus({ checkRevoked: verify });
      if (!['active', 'expiring-soon'].includes(status.state)) {
        throw new MemoryMcpError('Delegated wallet session is revoked or expired on the owner DWN.', 401, 'REVOKED');
      }

      const expiresAt = this.now() + this.ttlMs;
      const handle: CachedDelegateHandle = {
        cacheKey,
        ownerDid: input.ownerDid,
        entryId: input.contextId,
        grantGeneration: input.grantGeneration,
        expiresAt,
        tempDir,
        agent,
        auth,
        enbox: Enbox.fromSession(connected),
        inUse: slot.inUse,
        evicted: slot.evicted,
        revoked: slot.revoked,
        destroyed: false,
      };
      slot.handle = handle;
      slot.expiresAt = expiresAt;
      if (slot.evicted && handle.inUse === 0) void this.destroyHandle(handle);
      return handle;
    } catch (err) {
      if (this.slots.get(cacheKey) === slot) this.slots.delete(cacheKey);
      await cleanupHandleResources(tempDir, auth, agent);
      throw err;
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
        if (handle.revoked) {
          throw new MemoryMcpError('Delegated wallet session was revoked or evicted.', 401, 'REVOKED');
        }
        return undefined;
      }
      keep = retain;
      return handle;
    } finally {
      if (!keep) this.releaseHandle(handle);
    }
  }

  /**
   * `verify: false` skips asking the owner's DWN whether the session was revoked.
   * Pass `retain: true` to keep the synchronous refcount hold acquired before any `await`.
   */
  async acquireHandle(
    input: DirectDelegatedSessionInput,
    options: { verify?: boolean; retain?: boolean } = {},
  ): Promise<CachedDelegateHandle> {
    const { verify = true, retain = false } = options;
    const { delegatePortableDid, delegateGrants } = input.session;
    if (!delegatePortableDid || !delegateGrants?.length) {
      throw new MemoryMcpError('Connector does not hold an active delegated DWN session.', 401, 'NO_DELEGATED_SESSION');
    }

    const backgroundWrites = input.backgroundWrites ?? Boolean(this.options.backgroundWrites);
    const delegateUri = delegatePortableDid.uri ?? '';
    const grantsFingerprint = createHash('sha256')
      .update(
        JSON.stringify(
          delegateGrants
            .map(grant => {
              const g = grant as { recordId?: unknown; descriptor?: unknown };
              return {
                recordId: typeof g?.recordId === 'string' ? g.recordId : '',
                descriptor: g?.descriptor ?? null,
              };
            })
            .sort((a, b) => a.recordId.localeCompare(b.recordId)),
        ),
      )
      .digest('hex');
    const cacheKey = `${input.ownerDid}\0${input.contextId}\0${input.grantGeneration}\0${backgroundWrites ? 'rw' : 'ro'}\0${delegateUri}\0${grantsFingerprint}`;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const existing = this.slots.get(cacheKey);
      let staleDestroy: Promise<void> | undefined;

      if (existing?.handle) {
        if (!existing.handle.evicted && existing.expiresAt > this.now()) {
          const verified = await this.verifyActiveHandle(existing.handle, input.ownerDid, input.contextId, {
            verify,
            retain,
            alreadyRetained: false,
          });
          if (!verified) continue;
          return verified;
        }
        staleDestroy = this.evictSlot(cacheKey);
      } else if (existing) {
        if (retain) existing.inUse += 1;
        let handle: CachedDelegateHandle;
        try {
          handle = await existing.promise;
        } catch (err) {
          if (retain) existing.inUse = Math.max(0, existing.inUse - 1);
          throw err;
        }
        if (handle.evicted) {
          const wasRevoked = handle.revoked;
          if (retain) this.releaseHandle(handle);
          if (wasRevoked) throw new MemoryMcpError('Delegated wallet session was revoked or evicted.', 401, 'REVOKED');
          continue;
        }
        if (verify && !existing.verified) {
          const verified = await this.verifyActiveHandle(handle, input.ownerDid, input.contextId, {
            verify: true,
            retain,
            alreadyRetained: retain,
          });
          if (!verified) continue;
          return verified;
        }
        return handle;
      }

      const slot: PoolSlot = {
        promise: undefined as unknown as Promise<CachedDelegateHandle>,
        verified: verify,
        expiresAt: 0,
        inUse: retain ? 1 : 0,
        evicted: false,
        revoked: false,
        destroyed: false,
      };
      slot.promise = this.createHandle({ cacheKey, input, backgroundWrites, verify, slot, staleDestroy });
      this.slots.set(cacheKey, slot);

      const handle = await slot.promise;
      if (handle.evicted) {
        const wasRevoked = handle.revoked;
        if (retain) this.releaseHandle(handle);
        if (wasRevoked) throw new MemoryMcpError('Delegated wallet session was revoked or evicted.', 401, 'REVOKED');
        continue;
      }
      return handle;
    }

    throw new MemoryMcpError('Delegated wallet session was evicted during acquisition.', 401, 'REVOKED');
  }

  async close(): Promise<void> {
    const keys = [...this.slots.keys()];
    const tasks: Promise<void>[] = [...this.pendingDestructions];
    for (const key of keys) {
      const teardown = this.evictSlot(key, { revoked: true });
      if (teardown) tasks.push(teardown);
    }
    await Promise.allSettled(tasks);
  }
}
