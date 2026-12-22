import { describeNextApproval, secondaryApprovals } from './wallet-approval';
import { DEFAULT_WALLET_URL } from './wallet-config';
import { isConnectCancelledError } from './error-text';
import {
  AuthManager,
  BrowserConnectHandler,
  BrowserStorage,
  DEFAULT_WALLETS,
  Enbox,
  defineApplicationManifest,
  getApplicationModuleRequests,
  getPendingRedirectConnectType,
} from '@enbox/browser';
import { Convert } from '@enbox/common';
import { authoredModuleDefinitionsEqual, DataStream, PermissionsModule } from '@enbox/dwn-sdk-js';
import {
  AssistantApplication,
  AssistantProtocol,
  BRIAND_PROTOCOL_URI,
  BriandProtocol,
  type JsonData,
  type RecordType,
} from '@briand/shared/protocol';
import { reassembleTraceChunks, type AnyTraceRecord, type FeedbackRecord } from '@briand/shared/traces';
import { updateRemoteRecord } from '@briand/shared/remote-records';
import { DataProtocol, type PurgeTombstoneRecord } from '@briand/shared/data-protocol';
import {
  requestedAccess,
  type ModuleAccess,
  type ModuleAccessRequest,
  type ProtocolBundle,
} from '@briand/shared/record-schema';
import { filterPurgedMemories, purgeTargetDigest } from '@briand/shared/purge-plan';
import type { Conversation, Memory, Message, Run } from './api';
import { BrowserProtocolService, browserTypedProtocol, findDirectoryBundle } from './browser-protocols';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import { DwnInterface, ensureDelegateX25519PrivateKey } from '@enbox/agent';
import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
import { attachmentRecordIds } from '@briand/shared/attachments';
import { SESSION_PROTOCOL_URI } from '@briand/shared/session-protocol';
import { WORKER_FLEET_PROTOCOL_URI } from '@briand/shared/worker-fleet-protocol';
import { BACKGROUND_CONTEXT_ID, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import { sealDelegatedSessionForMachine } from '@briand/shared/capability-contract';
import {
  buildCoordinatorSpiffeId,
  ownerDidHash,
  sha256Hex,
  type ActorOriginClass,
  type SpiffeActorProvenance,
} from '@briand/shared/capability-contract';
import {
  computeMemoryRevisionFingerprint,
  confirmMemoryStatus,
  normalizeMemoryRecord,
  resolveMemorySet,
} from '@briand/shared/memory';
import type { ConversationCrdtStore } from './conversation-crdt';
import { setApiOwnerProvider } from './api';
import { WORKFLOW_TTL_MS } from './record-workflow';
import { DwnPacers } from '@briand/shared/dwn-pacing';
import { iterateRecordPage } from '@briand/shared/typed-module';
import { withBrowserLock } from './browser-lock';
import { BROWSER_DWN_PACE, mapWithConcurrency, paceBrowserRpcClient } from './dwn-client-pacing';

export interface BrowserSnapshot {
  phase: 'initializing' | 'disconnected' | 'connecting' | 'connected' | 'error';
  did?: string;
  delegateDid?: string;
  connection?: 'active' | 'expiring-soon' | 'definition-outdated' | 'expired' | 'revoked' | 'tenant-inactive' | 'none';
  expiresAt?: string;
  error?: string;
  pendingSync?: number;
}
export type CoreDefinitionStatus = 'match' | 'outdated' | 'tenant-inactive' | 'unauthorized';
export type CoreAccessStatus = 'ok' | 'expired' | 'definition-outdated' | 'tenant-inactive';

export function isTenantInactiveStatusDetail(detail: unknown): boolean {
  return typeof detail === 'string' && /\b(?:not an active tenant|tenant\b[^.\n]*\bsuspended)\b/i.test(detail);
}
export { DEFAULT_WALLET_URL };

function browserRedirectUri(): string | undefined {
  if (typeof location === 'undefined') return undefined;
  if (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    return `${location.origin}/`;
  }
  return undefined;
}

/** The first connect uses the SDK's standard modal; every later wallet request uses Briand's approval dialog. */
function walletConnectHandler() {
  const wallet = {
    appName: 'Briand',
    appIcon: new URL('/favicon.svg', location.origin).href,
    walletUrl: DEFAULT_WALLET_URL,
    relayWalletPath: '/connect/app',
  };
  const wallets = [
    { name: 'Enbox', url: DEFAULT_WALLET_URL, description: 'Manage your digital identity and Enbox Node' },
    ...DEFAULT_WALLETS.filter(entry => entry.name !== 'Enbox' && entry.url !== DEFAULT_WALLET_URL),
  ];
  const redirectUri = browserRedirectUri();
  return secondaryApprovals(
    BrowserConnectHandler({
      ...wallet,
      wallets,
      ...(redirectUri ? { redirectUri } : {}),
      // @enbox/browser's built-in QR encoder caps at 213 bytes; wallet.enbox.id fits natively,
      // while longer custom VITE_WALLET_URL overrides fall back to browser popup.
      ...(DEFAULT_WALLET_URL.length > 35 ? { preferredMethod: 'browser' as const } : {}),
      theme: { accent: '#2f4bf0', accentContrast: '#ffffff' },
    }),
    wallet,
  );
}

export class BrowserDataError extends Error {
  constructor(
    message: string,
    public status = 500,
  ) {
    super(message);
    this.name = 'BrowserDataError';
  }
}
const flatten = <T>(record: { id: string; data: JsonData }) => ({ ...record.data, id: record.id }) as T;
const now = () => new Date().toISOString();
type ApprovedBundle = ProtocolBundle & { walletAccess?: ModuleAccess };
const accessPermissions: Record<ModuleAccess, readonly ModuleAccess[]> = {
  read: ['read'],
  write: ['read', 'write'],
  delete: ['read', 'write', 'delete'],
};
const accessRank: Record<ModuleAccess, number> = { read: 1, write: 2, delete: 3 };
const REMOTE_GRANT_SYNC_COOLDOWN_MS = 15_000;
const recordMethods: Record<ModuleAccess, DwnInterface[]> = {
  read: [DwnInterface.RecordsRead, DwnInterface.RecordsQuery],
  write: [DwnInterface.RecordsWrite],
  delete: [DwnInterface.RecordsDelete],
};
function browserPassword() {
  const key = 'enbox:browser-vault-password:v1';
  let value = localStorage.getItem(key);
  if (!value) {
    value = Array.from(crypto.getRandomValues(new Uint8Array(48)), byte => byte.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(key, value);
  }
  return value;
}

/** One Briand delegate serves browser access and authorized background execution.
 * Only a sealed copy goes directly to the account worker; owner keys never leave
 * the wallet and plaintext delegate credentials never pass through the gateway. */
interface PendingRecord {
  protocol?: 'core' | 'attachments' | 'sessions';
  type: RecordType | 'attachment' | 'session' | 'session/delta';
  id: string;
  version?: string;
}
const corePending = (item: PendingRecord) => item.protocol === undefined || item.protocol === 'core';
const pendingVersion = (record: { timestamp: string; dataCid?: string }) =>
  record.timestamp + ':' + (record.dataCid || '');
export interface BrowserRecordEvent {
  owner: string;
  type: RecordType;
  id: string;
  record?: JsonData & { id: string };
  deleted?: boolean;
}
export class BrowserDataClient {
  private manager?: Promise<AuthManager>;
  private enbox?: Enbox;
  private initialized?: Promise<BrowserSnapshot>;
  private connecting?: Promise<BrowserSnapshot>;
  private listeners = new Set<() => void>();
  private grantListeners = new Set<(addedModules: string[]) => void>();
  private recordListeners = new Set<(event: BrowserRecordEvent) => void>();
  constructor(private readonly options?: { createAuth?: () => Promise<AuthManager> }) {}
  subscribeGrants = (listener: (addedModules: string[]) => void) => {
    this.grantListeners.add(listener);
    return () => {
      this.grantListeners.delete(listener);
    };
  };
  subscribeRecords = (listener: (event: BrowserRecordEvent) => void) => {
    this.recordListeners.add(listener);
    return () => {
      this.recordListeners.delete(listener);
    };
  };
  private changed(event: BrowserRecordEvent) {
    for (const listener of this.recordListeners) listener(event);
  }
  private grantsChanged(addedModules: string[]) {
    for (const listener of this.grantListeners) listener(addedModules);
  }
  private readStatus = new Map<string, boolean>();
  readCompleteness(type: RecordType, owner: string) {
    return this.readStatus.get(owner + ':' + type) === true;
  }
  private flushing = new Map<string, Promise<{ remaining: number }>>();
  private remoteGrantSyncInFlight?: Promise<{ addedModules: string[] }>;
  private lastRemoteGrantSyncAt = 0;
  private conversationCrdt?: ConversationCrdtStore;
  private dirtySessions = new Map<string, Set<string>>();
  private readonly rpcPacers = new DwnPacers(BROWSER_DWN_PACE);
  private decodedCache = new Map<string, unknown>();
  private listInFlight = new Map<string, Promise<unknown>>();
  private briandPathInFlight = new Map<string, Promise<unknown>>();
  private snapshot: BrowserSnapshot = { phase: 'initializing' };
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(next: BrowserSnapshot) {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
    return next;
  }
  private clearReadCaches() {
    this.decodedCache.clear();
    this.listInFlight.clear();
    this.briandPathInFlight.clear();
  }
  private getDecoded<T>(key: string): { hit: true; value: T } | { hit: false } {
    if (!this.decodedCache.has(key)) return { hit: false };
    const value = this.decodedCache.get(key) as T;
    this.decodedCache.delete(key);
    this.decodedCache.set(key, value);
    return { hit: true, value };
  }
  private rememberDecoded(key: string, value: unknown) {
    if (this.decodedCache.has(key)) this.decodedCache.delete(key);
    this.decodedCache.set(key, value);
    while (this.decodedCache.size > 2000) {
      const oldest = this.decodedCache.keys().next().value;
      if (oldest === undefined) break;
      this.decodedCache.delete(oldest);
    }
  }
  private async decodeRecordValue<T>(
    api: Enbox,
    protocol: typeof AssistantProtocol | typeof BriandProtocol,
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
      const cached = this.getDecoded<T>(key);
      if (cached.hit) return cached.value;
      // Inline payloads (<= 30_000 bytes) are already embedded in RecordsQuery replies
      // and decode directly from memory without an extra IndexedDB read or HTTP RecordsRead.
      const needsRemoteData = record.dataSize === undefined || record.dataSize > 30_000;
      if (remote && needsRemoteData) {
        try {
          const local = await (api.using(protocol as any) as any).records.read(path, record.id);
          if (local && local.timestamp === record.timestamp && local.dataCid === record.dataCid) {
            const value = (await local.value()) as T;
            this.rememberDecoded(key, value);
            return value;
          }
        } catch {
          // Local synced record unavailable or mocked environment without local read; fall back to remote record.value().
        }
      }
    }
    const value = (await record.value()) as T;
    if (key) this.rememberDecoded(key, value);
    return value;
  }
  registerConversationCrdt(store: ConversationCrdtStore) {
    this.conversationCrdt = store;
  }
  setConversationPending(owner: string, key: string, pending: boolean) {
    const dirty = this.dirtySessions.get(owner) ?? new Set<string>();
    const before = dirty.size;
    if (pending) dirty.add(key);
    else dirty.delete(key);
    this.dirtySessions.set(owner, dirty);
    if (this.snapshot.did === owner && before !== dirty.size)
      this.publish({
        ...this.snapshot,
        pendingSync: Math.max(0, (this.snapshot.pendingSync ?? 0) + dirty.size - before),
      });
  }
  private auth() {
    const attach = (pending: Promise<AuthManager>) =>
      pending.then(manager => {
        paceBrowserRpcClient(
          (manager as unknown as { agent?: { rpc?: { sendDwnRequest?: (req: any) => Promise<any> } } })?.agent?.rpc,
          this.rpcPacers,
        );
        return manager;
      });
    if (this.options?.createAuth) return (this.manager ??= attach(this.options.createAuth()));
    return (this.manager ??= attach(
      AuthManager.create({
        dataPath: 'enbox-browser-v1',
        storage: new BrowserStorage('enbox:browser-auth:v1:'),
        password: browserPassword(),
        localDwnStrategy: 'off',
        sync: 'live',
        connectHandler: walletConnectHandler(),
      }),
    ));
  }
  private baseIdentityBundles(): ProtocolBundle[] {
    const profile = findDirectoryBundle(PROFILE_PROTOCOL_URI);
    return profile ? [profile] : [];
  }
  private manifest(bundles: ApprovedBundle[]) {
    const merged = new Map<string, ApprovedBundle>();
    for (const bundle of [...this.baseIdentityBundles(), ...bundles]) merged.set(bundle.definition.module, bundle);
    const core = [...AssistantApplication.modules];
    const coreUris = new Set<string>(core.map(entry => entry.module.definition.module));
    const allBundles = [...merged.values()];
    const personal = allBundles
      .filter(bundle => !coreUris.has(bundle.definition.module))
      .map(bundle => {
        return {
          module: browserTypedProtocol(bundle, undefined, allBundles),
          permissions: accessPermissions[bundle.walletAccess ?? 'write'],
        };
      });
    return defineApplicationManifest({ modules: [...core, ...personal] });
  }
  private async hasPermission(
    api: Enbox,
    module: string,
    permission: ModuleAccess,
    checkRevoked: boolean,
  ): Promise<boolean> {
    if (!api.delegateDid) return true;
    try {
      const checked = new Set<string>();
      for (const messageType of recordMethods[permission]) {
        const { grant } = await api.agent.permissions.getPermissionForRequest({
          connectedDid: api.connectedDid,
          delegateDid: api.delegateDid,
          delegate: true,
          messageType,
          module,
        });
        if (checkRevoked && !checked.has(grant.id)) {
          if (
            await api.agent.permissions.isGrantRevoked({
              author: api.delegateDid,
              target: api.connectedDid,
              grantRecordId: grant.id,
              remote: true,
            })
          )
            return false;
          checked.add(grant.id);
        }
      }
      return true;
    } catch (error) {
      if (checkRevoked && !(error instanceof Error && error.name === 'PermissionGrantNotFoundError'))
        throw new BrowserDataError('Couldn’t check your wallet permissions right now. Please try again.', 503);
      return false;
    }
  }
  private async inspectDefinition(
    api: Enbox,
    expectedDefinition: Record<string, unknown>,
    checkHosted = false,
  ): Promise<CoreDefinitionStatus> {
    const uri = String(expectedDefinition.module || '');
    let localStatus: 'match' | 'outdated' | 'missing' = 'missing';
    try {
      const localFound = await api.dwn.modules.query({ filter: { module: uri } });
      if (localFound.status.code === 200 && localFound.modules?.length) {
        localStatus = authoredModuleDefinitionsEqual(expectedDefinition as any, localFound.modules[0].definition as any)
          ? 'match'
          : 'outdated';
      }
    } catch {
      // Fall through to hosted DWN inspection.
    }
    try {
      const hostedFound = await api.dwn.modules.query({ from: api.connectedDid, filter: { module: uri } });
      if (hostedFound.status.code === 401 || hostedFound.status.code === 403) {
        return isTenantInactiveStatusDetail(hostedFound.status.detail) ? 'tenant-inactive' : 'unauthorized';
      }
      if (hostedFound.status.code === 200) {
        if (localStatus === 'outdated' || !hostedFound.modules?.length) return 'outdated';
        return authoredModuleDefinitionsEqual(expectedDefinition as any, hostedFound.modules[0].definition as any)
          ? 'match'
          : 'outdated';
      }
    } catch {
      if (checkHosted) throw new BrowserDataError('Couldn’t reach your Enbox Node right now. Please retry.', 503);
      return localStatus === 'match' ? 'match' : 'outdated';
    }
    if (checkHosted) throw new BrowserDataError('Couldn’t reach your Enbox Node right now. Please retry.', 503);
    return localStatus === 'match' ? 'match' : 'outdated';
  }
  private async coreAccessStatus(api: Enbox, bundles: ApprovedBundle[]): Promise<CoreAccessStatus> {
    // An optional module can expire independently. A missing optional grant
    // should surface when that module is used, without blocking ordinary chat.
    const application = this.manifest(bundles);
    const required = new Set([BRIAND_PROTOCOL_URI]);
    const checks = await Promise.all(
      application.modules
        .filter(entry => required.has(entry.module.definition.module))
        .map(async entry => {
          const defStatus = await this.inspectDefinition(api, entry.module.definition);
          if (defStatus === 'tenant-inactive') return 'tenant-inactive' as const;
          for (const permission of entry.permissions) {
            if (!(await this.hasPermission(api, entry.module.definition.module, permission, false)))
              return 'expired' as const;
          }
          if (defStatus === 'unauthorized') return 'expired' as const;
          return defStatus === 'match' ? ('ok' as const) : ('definition-outdated' as const);
        }),
    );
    if (checks.includes('tenant-inactive')) return 'tenant-inactive';
    if (checks.includes('expired')) return 'expired';
    if (checks.includes('definition-outdated')) return 'definition-outdated';
    return 'ok';
  }
  private approvalKeys = new Map<string, Promise<string>>();
  private approvalKey(did: string): Promise<string> {
    let cached = this.approvalKeys.get(did);
    if (!cached) {
      cached = sha256Hex(did).then(hash => 'enbox:browser-approved:' + hash);
      this.approvalKeys.set(did, cached);
    }
    return cached;
  }
  async approvedBundles(): Promise<ApprovedBundle[]> {
    const auth = await this.auth();
    const did = auth.session?.did;
    if (!did) return [];
    const data = await auth.agent.secrets.get(await this.approvalKey(did));
    return data ? (JSON.parse(new TextDecoder().decode(data)) as ApprovedBundle[]) : [];
  }
  async initialize(): Promise<BrowserSnapshot> {
    return (this.initialized ??= (async () => {
      try {
        const auth = await this.auth();
        let session = await auth.restoreSession();
        const pendingRedirect = getPendingRedirectConnectType();
        let ensuredApp: ReturnType<typeof defineApplicationManifest> | undefined;
        let saveBundles: ApprovedBundle[] | undefined;
        if (!session && pendingRedirect === 'connect') {
          try {
            const bundles = this.baseIdentityBundles();
            const fullApplication = this.manifest(bundles);
            const connected = await auth.connect({
              modules: getApplicationModuleRequests(fullApplication),
              sync: 'live',
            });
            if (!connected.delegateDid)
              throw new BrowserDataError('Briand needs a scoped Enbox wallet connection.', 403);
            session = connected;
            ensuredApp = fullApplication;
            saveBundles = bundles;
          } catch (error) {
            return this.publish({
              phase: 'disconnected',
              ...(isConnectCancelledError(error)
                ? {}
                : { error: error instanceof Error ? error.message : 'Wallet connection did not finish.' }),
            });
          }
        }
        if (!session) return this.publish({ phase: 'disconnected' });
        if (pendingRedirect === 'refresh' && session.delegateDid) {
          try {
            const bundles = await this.approvedBundles();
            const fullApplication = this.manifest(bundles);
            const refreshed = await auth.refresh({ modules: getApplicationModuleRequests(fullApplication) });
            if (refreshed.delegateDid) {
              session = refreshed;
              ensuredApp = fullApplication;
            }
          } catch (error) {
            if (!isConnectCancelledError(error)) {
              console.warn('[briand] Pending redirect refresh did not finish:', error);
            }
          }
        }
        this.enbox = Enbox.fromSession(session);
        paceBrowserRpcClient(
          (this.enbox.agent as unknown as { rpc?: { sendDwnRequest?: (req: any) => Promise<any> } })?.rpc,
          this.rpcPacers,
        );
        if (ensuredApp) {
          await this.enbox.modules.ensureReady({ application: ensuredApp });
        }
        if (saveBundles) {
          await auth.agent.secrets.put(
            await this.approvalKey(session.did),
            new TextEncoder().encode(JSON.stringify(saveBundles)),
          );
        }
        const status = await auth.getConnectionStatus({ checkRevoked: true });
        let connection: BrowserSnapshot['connection'] = status.state;
        if (['active', 'expiring-soon'].includes(status.state)) {
          await this.syncRemoteGrants({ api: this.enbox, force: true }).catch(() => {});
          const bundles = await this.approvedBundles();
          const coreStatus = await this.coreAccessStatus(this.enbox, bundles);
          if (coreStatus === 'tenant-inactive') {
            connection = 'tenant-inactive';
          } else if (coreStatus === 'expired') {
            connection = 'expired';
          } else if (coreStatus === 'definition-outdated') {
            connection = 'definition-outdated';
          }
        }
        const storedPending = await auth.agent.secrets.get(
          'enbox:local-assistant:' + (await this.approvalKey(session.did)) + ':pending-records',
        );
        const pendingSync = storedPending
          ? (JSON.parse(new TextDecoder().decode(storedPending)) as unknown[]).length
          : 0;
        // Scrub any expired (>30m) pending record workflow on session restore
        await this.readWorkflowState(session.did).catch(() => {});
        return this.publish({
          phase: 'connected',
          did: session.did,
          delegateDid: session.delegateDid,
          connection,
          expiresAt: status.expiresAt,
          pendingSync,
        });
      } catch (error) {
        return this.publish({
          phase: 'error',
          error: error instanceof Error ? error.message : 'Couldn’t restore your wallet session.',
        });
      }
    })());
  }
  async connect(
    additions: ProtocolBundle[] = [],
    forceRenew = false,
    access: ModuleAccessRequest = 'write',
  ): Promise<BrowserSnapshot> {
    if (this.connecting) {
      const owner = this.snapshot.did;
      const joined = await this.connecting;
      if (owner && owner !== joined.did) throw new BrowserDataError('The connected wallet changed.', 409);
      if (!additions.length && !forceRenew) return joined;
      return this.connect(additions, forceRenew, access);
    }
    const task = (async () => {
      await this.initialize();
      const auth = await this.auth();
      if (
        !forceRenew &&
        !additions.length &&
        this.enbox &&
        ['active', 'expiring-soon'].includes(this.snapshot.connection || '')
      )
        return this.snapshot;
      if (auth.session && this.enbox) {
        const before = await auth.getConnectionStatus({ checkRevoked: false });
        if (['active', 'expiring-soon'].includes(before.state)) {
          try {
            const pending = await this.flushPending(auth.session.did);
            if (pending.remaining)
              throw new BrowserDataError('Finish syncing recent changes before updating wallet access.', 409);
          } catch (error) {
            const current = await auth.getConnectionStatus({ checkRevoked: false });
            if (['active', 'expiring-soon'].includes(current.state))
              throw error; /* Expired access must renew before retained work can drain. */
          }
        }
      }
      const previous = this.snapshot;
      this.publish({ ...previous, phase: 'connecting', error: undefined });
      try {
        const union = new Map((await this.approvedBundles()).map(bundle => [bundle.definition.module, bundle]));
        for (const baseBundle of this.baseIdentityBundles()) {
          if (!union.has(baseBundle.definition.module)) union.set(baseBundle.definition.module, baseBundle);
        }
        const requestedUris = new Set(additions.map(bundle => bundle.definition.module));
        const approvedBefore = new Set(union.keys());
        for (const bundle of additions) {
          const uri = bundle.definition.module;
          const old = union.get(uri);
          if (old && !authoredModuleDefinitionsEqual(old.definition, bundle.definition))
            throw new BrowserDataError('A different definition is already approved for this protocol.', 409);
          const previousAccess = old?.walletAccess ?? 'write';
          const requested = requestedAccess(access, uri);
          const walletAccess =
            old && accessPermissions[previousAccess].includes(requested) ? previousAccess : requested;
          union.set(uri, { ...bundle, walletAccess });
        }
        const bundles = [...union.values()];
        const fullApplication = this.manifest(bundles);
        let targetApplication: ReturnType<typeof defineApplicationManifest> = fullApplication;
        const canIncrementalRefresh = Boolean(
          !forceRenew &&
            auth.session?.delegateDid &&
            this.enbox &&
            ['active', 'expiring-soon', 'definition-outdated'].includes(previous.connection || ''),
        );
        if (canIncrementalRefresh && this.enbox && auth.session) {
          const includeCore =
            !additions.length ||
            previous.connection === 'expiring-soon' ||
            previous.connection === 'definition-outdated';
          const candidateEntries = additions.length
            ? fullApplication.modules.filter(
                entry =>
                  requestedUris.has(entry.module.definition.module) ||
                  (includeCore && entry.module.definition.module === BRIAND_PROTOCOL_URI),
              )
            : fullApplication.modules.filter(entry => entry.module.definition.module === BRIAND_PROTOCOL_URI);
          const api = this.enbox;
          const missingEntries = (
            await Promise.all(
              candidateEntries.map(async entry => {
                const moduleUri = entry.module.definition.module;
                const permissions = requestedUris.has(moduleUri)
                  ? accessPermissions[requestedAccess(access, moduleUri)]
                  : entry.permissions;
                // Proactively refresh core Briand permissions alongside a newly requested collection when expiring soon.
                if (moduleUri === BRIAND_PROTOCOL_URI && previous.connection === 'expiring-soon') {
                  return { module: entry.module, permissions };
                }
                const missing = (
                  await Promise.all(
                    permissions.map(async permission =>
                      (await this.hasPermission(api, moduleUri, permission, true)) ? undefined : permission,
                    ),
                  )
                ).filter((value): value is ModuleAccess => value !== undefined);
                if (missing.length) return { module: entry.module, permissions: missing };
                const defStatus = await this.inspectDefinition(api, entry.module.definition, true);
                if (defStatus === 'tenant-inactive') {
                  throw new BrowserDataError(
                    'Your Enbox Node for this identity is not active. Activate storage in Enbox Wallet or sign in with an active identity.',
                    403,
                  );
                }
                if (defStatus !== 'match') return { module: entry.module, permissions };
                return undefined;
              }),
            )
          ).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
          if (missingEntries.length === 0) {
            await auth.agent.secrets.put(
              await this.approvalKey(auth.session.did),
              new TextEncoder().encode(JSON.stringify(bundles)),
            );
            return this.publish({ ...previous, phase: 'connected', error: undefined });
          }
          targetApplication = defineApplicationManifest({ modules: missingEntries });
        }
        let priorRevocations: unknown[] = [];
        if (canIncrementalRefresh && typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
          try {
            const raw = window.localStorage.getItem('enbox:browser-auth:v1:session');
            const parsed = raw ? (JSON.parse(raw) as { revocations?: unknown[] }) : undefined;
            if (Array.isArray(parsed?.revocations)) priorRevocations = parsed.revocations;
          } catch {}
        }
        if (auth.session?.delegateDid) {
          // Tell Briand's approval dialog what is new, and whether this renews access too.
          const asked = new Set(targetApplication.modules.map(entry => entry.module.definition.module));
          describeNextApproval({
            renewing: !canIncrementalRefresh || !additions.length || asked.has(BRIAND_PROTOCOL_URI),
            added: [...requestedUris].filter(
              uri => asked.has(uri) && (canIncrementalRefresh || !approvedBefore.has(uri)),
            ),
          });
        }
        const session = auth.session?.delegateDid
          ? await auth.refresh({ modules: getApplicationModuleRequests(targetApplication) })
          : await auth.connect({ modules: getApplicationModuleRequests(fullApplication), sync: 'live' });
        if (priorRevocations.length > 0) {
          this.mergeStoredSessionRevocations(priorRevocations as Array<{ grantId?: string }>);
        }
        if (canIncrementalRefresh && session.delegateDid) {
          try {
            const allModuleUris = [
              ...new Set(fullApplication.modules.map(m => m.module.definition.module).filter(Boolean)),
            ];
            await (session.agent as any).sync?.setIdentityOptions?.({
              did: session.did,
              options: { delegateDid: session.delegateDid, modules: allModuleUris },
            });
          } catch {}
        }
        if (!session.delegateDid) throw new BrowserDataError('Briand needs a scoped Enbox wallet connection.', 403);
        const next = Enbox.fromSession(session);
        await next.modules.ensureReady({ application: targetApplication });
        const status = await auth.getConnectionStatus({ checkRevoked: true });
        if (!['active', 'expiring-soon'].includes(status.state))
          throw new BrowserDataError('Your wallet access isn’t active. Reconnect your Enbox wallet.', 401);
        await auth.agent.secrets.put(
          await this.approvalKey(session.did),
          new TextEncoder().encode(JSON.stringify(bundles)),
        );
        const ownerChanged =
          (this.enbox?.connectedDid && this.enbox.connectedDid !== next.connectedDid) ||
          (previous.did && previous.did !== session.did);
        this.enbox?.close();
        this.enbox = next;
        paceBrowserRpcClient(
          (next.agent as unknown as { rpc?: { sendDwnRequest?: (req: any) => Promise<any> } })?.rpc,
          this.rpcPacers,
        );
        if (ownerChanged) {
          this.clearReadCaches();
          this.lastRemoteGrantSyncAt = 0;
        } else {
          this.listInFlight.clear();
          this.briandPathInFlight.clear();
        }
        await this.syncRemoteGrants({ api: next, force: true }).catch(() => {});
        const storedPending = await auth.agent.secrets.get(
          'enbox:local-assistant:' + (await this.approvalKey(session.did)) + ':pending-records',
        );
        const pendingSync = storedPending
          ? (JSON.parse(new TextDecoder().decode(storedPending)) as unknown[]).length
          : 0;
        return this.publish({
          phase: 'connected',
          did: session.did,
          delegateDid: session.delegateDid,
          connection: status.state,
          expiresAt: status.expiresAt,
          pendingSync,
        });
      } catch (error) {
        this.publish({
          ...previous,
          error: isConnectCancelledError(error)
            ? undefined
            : error instanceof Error
              ? error.message
              : 'Wallet connection did not finish.',
        });
        throw error;
      }
    })();
    this.connecting = task;
    try {
      return await task;
    } finally {
      this.connecting = undefined;
    }
  }
  async renew() {
    return this.connect([], true);
  }
  private mergeStoredSessionRevocations(revocations: ReadonlyArray<{ grantId?: string; [key: string]: unknown }>) {
    if (!revocations.length || typeof window === 'undefined' || typeof window.localStorage === 'undefined') return;
    try {
      const raw = window.localStorage.getItem('enbox:browser-auth:v1:session');
      const parsed = raw ? (JSON.parse(raw) as { revocations?: Array<{ grantId?: string }> }) : undefined;
      if (parsed && typeof parsed === 'object') {
        const byGrant = new Map<string, unknown>();
        for (const r of [...(Array.isArray(parsed.revocations) ? parsed.revocations : []), ...revocations]) {
          const gid = r && typeof r === 'object' && (r as { grantId?: string }).grantId;
          byGrant.set(typeof gid === 'string' && gid ? gid : JSON.stringify(r), r);
        }
        parsed.revocations = [...byGrant.values()] as Array<{ grantId?: string }>;
        window.localStorage.setItem('enbox:browser-auth:v1:session', JSON.stringify(parsed));
      }
    } catch {}
  }
  /** Discovers active grants minted on the owner's remote DWN for this browser's
   * delegate (for example via wallet cross-device inheritance or sibling fan-out)
   * and imports them locally without opening another wallet prompt. */
  async syncRemoteGrants(options: { api?: Enbox; force?: boolean } = {}): Promise<{ addedModules: string[] }> {
    const api = options.api ?? this.enbox;
    const ownerDid = api?.connectedDid;
    const delegateDid = api?.delegateDid;
    if (!api || !ownerDid || !delegateDid || delegateDid === ownerDid) {
      return { addedModules: [] };
    }
    if (this.remoteGrantSyncInFlight) {
      return this.remoteGrantSyncInFlight;
    }
    if (
      !options.force &&
      this.lastRemoteGrantSyncAt > 0 &&
      Date.now() - this.lastRemoteGrantSyncAt < REMOTE_GRANT_SYNC_COOLDOWN_MS
    ) {
      return { addedModules: [] };
    }

    const task = (async (): Promise<{ addedModules: string[] }> => {
      try {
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

        if (newRevocations.length > 0) {
          this.mergeStoredSessionRevocations(newRevocations);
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
          if (!existing || accessRank[level] > accessRank[existing]) {
            remoteModuleAccess.set(scope.module, level);
          }
        }

        const existingSaved = await this.approvedBundles();
        const beforeByModule = new Map(existingSaved.map(bundle => [bundle.definition.module, bundle]));
        const nextByModule = new Map<string, ApprovedBundle>(
          existingSaved.map(bundle => [bundle.definition.module, bundle]),
        );
        for (const base of this.baseIdentityBundles()) {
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
                .using(DataProtocol)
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
          const mergedAccess =
            prevAccess && accessRank[prevAccess] > accessRank[remoteAccess] ? prevAccess : remoteAccess;
          const nextBundle: ApprovedBundle = { ...resolved, walletAccess: mergedAccess };

          if (
            !prevSaved ||
            !prevSaved.walletAccess ||
            accessRank[mergedAccess] > accessRank[prevSaved.walletAccess ?? 'read']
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
          const auth = await this.auth();
          const secretOwner = auth.session?.did || ownerDid;
          await auth.agent.secrets.put(
            await this.approvalKey(secretOwner),
            new TextEncoder().encode(JSON.stringify([...nextByModule.values()])),
          );
        }

        const allBundles = [...nextByModule.values()];
        for (const bundle of bundlesToPrepare) {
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

        if (importedMessagesRead) {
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

        const resultModules = [...addedModules];
        if (importedCount > 0 || resultModules.length > 0) {
          this.listInFlight.clear();
          this.briandPathInFlight.clear();
          this.grantsChanged(resultModules);
        }
        return { addedModules: resultModules };
      } finally {
        this.lastRemoteGrantSyncAt = Date.now();
      }
    })();

    this.remoteGrantSyncInFlight = task;
    try {
      return await task;
    } finally {
      if (this.remoteGrantSyncInFlight === task) {
        this.remoteGrantSyncInFlight = undefined;
      }
    }
  }
  /** Reuse the wallet approval already given to Briand. Credentials exist only
   * inside this call until sealed to the worker's verified public key. */
  async sealWorkspaceSession(machineId: string, machinePublicKeyJwk: JsonWebKey, grantGeneration: number) {
    const api = await this.access();
    const ownerDid = api.connectedDid,
      delegateDid = api.delegateDid;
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
    const bundles = await this.approvedBundles();
    for (const module of allowedProtocols) {
      const bundle = internalWorkspaceBundle(module) ?? findDirectoryBundle(module, bundles);
      if (bundle && !bundles.some(item => item.definition.module === module)) bundles.push(bundle);
    }
    const application = this.manifest(bundles);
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
    if (this.snapshot.did !== ownerDid || this.enbox !== api)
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
  async authorizeProtocol(bundle: ProtocolBundle, access: ModuleAccess = 'write') {
    await this.connect([bundle], false, access);
  }
  async isAuthorized(protocolUri: string, access: ModuleAccess = 'read') {
    if (
      this.snapshot.phase !== 'connected' ||
      !this.enbox ||
      !['active', 'expiring-soon', 'definition-outdated'].includes(this.snapshot.connection || '')
    )
      return false;
    const api = this.enbox;
    for (const permission of accessPermissions[access]) {
      if (!(await this.hasPermission(api, protocolUri, permission, true))) return false;
    }
    return this.enbox === api;
  }
  async access(expectedOwner?: string): Promise<Enbox> {
    await this.initialize();
    const api = this.enbox;
    if (!api || this.snapshot.phase !== 'connected')
      throw new BrowserDataError('Connect this browser to your Enbox Wallet to access your data.', 401);
    if (expectedOwner && api.connectedDid !== expectedOwner)
      throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
    const auth = await this.auth();
    const status = await auth.getConnectionStatus({ checkRevoked: true });
    if (this.enbox !== api || (expectedOwner && api.connectedDid !== expectedOwner))
      throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
    if (!['active', 'expiring-soon'].includes(status.state)) {
      this.publish({ ...this.snapshot, connection: status.state, expiresAt: status.expiresAt });
      throw new BrowserDataError('Renew this browser’s wallet access to read or save records.', 401);
    }
    return api;
  }
  /** Local persistence uses the already-approved browser session and its own
   * encrypted DWN. A network outage must not discard a completed model reply. */
  async localAccess(expectedOwner?: string): Promise<Enbox> {
    await this.initialize();
    const api = this.enbox;
    const auth = await this.auth();
    if (!api || !auth.session || (expectedOwner && api.connectedDid !== expectedOwner))
      throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
    const status = await auth.getConnectionStatus({ checkRevoked: false });
    if (this.enbox !== api || auth.session?.did !== api.connectedDid)
      throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
    if (!['active', 'expiring-soon'].includes(status.state)) {
      this.publish({ ...this.snapshot, connection: status.state, expiresAt: status.expiresAt });
      throw new BrowserDataError('Renew the browser wallet before continuing.', 401);
    }
    return api;
  }
  /** A restored browser session may predate attachment grants. Capability is
   * checked against its actual delegated permissions, never a saved UI flag. */
  async attachmentsAuthorized(owner: string): Promise<boolean> {
    return this.protocolAuthorized(owner, ATTACHMENT_PROTOCOL_URI, true);
  }
  async sessionsAuthorized(owner: string): Promise<boolean> {
    return this.protocolAuthorized(owner, SESSION_PROTOCOL_URI, true);
  }
  async fleetAuthorized(owner: string): Promise<boolean> {
    return this.protocolAuthorized(owner, WORKER_FLEET_PROTOCOL_URI, true);
  }
  private async protocolAuthorized(owner: string, protocol: string, requireDelete = false): Promise<boolean> {
    try {
      const api = await this.localAccess(owner);
      if (!api.delegateDid) return true;
      const checks = [
        DwnInterface.RecordsRead,
        DwnInterface.RecordsQuery,
        DwnInterface.RecordsWrite,
        ...(requireDelete ? [DwnInterface.RecordsDelete] : []),
      ];
      for (const messageType of checks) {
        await api.agent.permissions.getPermissionForRequest({
          connectedDid: owner,
          delegateDid: api.delegateDid,
          messageType,
          module: protocol,
        });
      }
      await this.localAccess(owner);
      return true;
    } catch {
      return false;
    }
  }
  async rememberPendingAttachment(owner: string, record: { id: string; timestamp: string; dataCid?: string }) {
    await this.changePending(owner, items => [
      ...items.filter(item => item.protocol !== 'attachments' || item.id !== record.id),
      { protocol: 'attachments', type: 'attachment', id: record.id, version: pendingVersion(record) },
    ]);
  }
  async attachmentIsPending(owner: string, id: string) {
    return ((await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) ?? []).some(
      item => item.protocol === 'attachments' && item.id === id,
    );
  }
  async forgetPendingAttachment(owner: string, id: string) {
    await this.changePending(owner, items => items.filter(item => item.protocol !== 'attachments' || item.id !== id));
  }
  async coreRecordIsPending(owner: string, type: RecordType, id: string) {
    return ((await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) ?? []).some(
      item => corePending(item) && item.type === type && item.id === id,
    );
  }
  async rememberPendingSession(
    owner: string,
    type: 'session' | 'session/delta',
    record: { id: string; timestamp: string; dataCid?: string },
  ) {
    await this.rememberPendingSessionRecords(owner, [
      { type, id: record.id, timestamp: record.timestamp, dataCid: record.dataCid },
    ]);
  }
  async rememberPendingSessionRecords(
    owner: string,
    records: readonly { type: 'session' | 'session/delta'; id: string; timestamp: string; dataCid?: string }[],
  ) {
    if (!records.length) return;
    const added = new Map(
      records.map(record => [
        record.id,
        { protocol: 'sessions' as const, type: record.type, id: record.id, version: pendingVersion(record) },
      ]),
    );
    await this.changePending(owner, items => [
      ...items.filter(item => item.protocol !== 'sessions' || !added.has(item.id)),
      ...added.values(),
    ]);
  }
  async readLocalState<T>(owner: string, key: string): Promise<T | undefined> {
    const api = await this.localAccess(owner);
    const data = await api.agent.secrets.get('enbox:local-assistant:' + (await this.approvalKey(owner)) + ':' + key);
    return data ? (JSON.parse(new TextDecoder().decode(data)) as T) : undefined;
  }
  async writeLocalState(owner: string, key: string, value: unknown): Promise<void> {
    const api = await this.localAccess(owner);
    await api.agent.secrets.put(
      'enbox:local-assistant:' + (await this.approvalKey(owner)) + ':' + key,
      new TextEncoder().encode(JSON.stringify(value)),
    );
  }
  private async workflowSecretKey(owner: string, key = 'pending-record-workflow'): Promise<string> {
    return 'enbox:workflow:' + (await this.approvalKey(owner)) + ':' + key;
  }
  /** Session-DID-scoped workflow secret reader that works even when a wallet
   * grant is expired and awaiting renewal (never calls `localAccess()`). */
  async readWorkflowState<T>(expectedOwner?: string, key = 'pending-record-workflow'): Promise<T | undefined> {
    const auth = await this.auth();
    const did = auth.session?.did || this.snapshot.did;
    if (!did || (expectedOwner && did !== expectedOwner)) return undefined;
    const secretKey = await this.workflowSecretKey(did, key);
    const data = await auth.agent.secrets.get(secretKey);
    if (!data) return undefined;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(data)) as { ownerDid?: string; expiresAt?: string };
      if (
        (parsed.ownerDid && parsed.ownerDid !== did) ||
        (parsed.expiresAt && Date.parse(parsed.expiresAt) <= Date.now())
      ) {
        await auth.agent.secrets.delete(secretKey);
        return undefined;
      }
      return parsed as T;
    } catch {
      await auth.agent.secrets.delete(secretKey);
      return undefined;
    }
  }
  async writeWorkflowState(
    owner: string,
    value: { expiresAt?: string; [key: string]: unknown },
    key = 'pending-record-workflow',
  ): Promise<void> {
    const auth = await this.auth();
    const did = auth.session?.did || this.snapshot.did;
    if (!did || did !== owner)
      throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
    const expiresAt = value.expiresAt || new Date(Date.now() + WORKFLOW_TTL_MS).toISOString();
    const secretKey = await this.workflowSecretKey(did, key);
    await auth.agent.secrets.put(
      secretKey,
      new TextEncoder().encode(JSON.stringify({ ...value, ownerDid: did, expiresAt })),
      { expiresAt },
    );
  }
  async deleteWorkflowState(owner?: string, key = 'pending-record-workflow'): Promise<void> {
    const auth = await this.auth();
    const did = owner || auth.session?.did || this.snapshot.did;
    if (!did) return;
    await auth.agent.secrets.delete(await this.workflowSecretKey(did, key));
  }
  private changePending(owner: string, change: (items: PendingRecord[]) => PendingRecord[]) {
    return withBrowserLock('enbox-pending:' + owner, async () => {
      const current = (await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) || [];
      const next = change(current);
      const unchanged = next.length === current.length && next.every((item, idx) => item === current[idx]);
      if (!unchanged) await this.writeLocalState(owner, 'pending-records', next);
      if (this.snapshot.did === owner) {
        const nextPendingSync = next.length + (this.dirtySessions.get(owner)?.size ?? 0);
        if (this.snapshot.pendingSync !== nextPendingSync)
          this.publish({ ...this.snapshot, pendingSync: nextPendingSync });
      }
    });
  }
  async createDurable<T>(type: RecordType, data: JsonData, owner: string): Promise<T> {
    const api = await this.localAccess(owner);
    const record = await api.using(AssistantProtocol).records.create(type, { data });
    await this.changePending(owner, items => [
      ...items.filter(item => !corePending(item) || item.type !== type || item.id !== record.id),
      { type, id: record.id, version: pendingVersion(record) },
    ]);
    const result = { ...(await record.value()), id: record.id, pendingSync: true };
    this.changed({ owner, type, id: record.id, record: result });
    return result as T;
  }
  async updateDurable<T>(type: RecordType, id: string, changes: JsonData, owner: string): Promise<T> {
    const api = await this.localAccess(owner);
    const record = await api.using(AssistantProtocol).records.read(type, id);
    if (!record) throw new BrowserDataError('The local operation record is unavailable.', 404);
    await record.update({ data: { ...(await record.value()), ...changes } });
    await this.changePending(owner, items => [
      ...items.filter(item => !corePending(item) || item.type !== type || item.id !== id),
      { type, id, version: pendingVersion(record) },
    ]);
    const result = { ...(await record.value()), id, pendingSync: true };
    this.changed({ owner, type, id, record: result });
    return result as T;
  }
  async flushPending(owner = this.snapshot.did): Promise<{ remaining: number }> {
    if (!owner) return { remaining: 0 };
    const existing = this.flushing.get(owner);
    if (existing) return existing;
    const task = (async () => {
      if (this === browserData && !this.conversationCrdt) await import('./conversation-crdt');
      await this.conversationCrdt?.drainOwner(owner);
      const api = await this.localAccess(owner);
      const pending = (await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) || [];
      if (!pending.length) return { remaining: 0 };
      await api.agent.sync.sync('push', { did: owner });
      const typed = api.using(BriandProtocol);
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
          (remote.timestamp > local.timestamp ||
            (remote.timestamp === local.timestamp && remote.dataCid === local.dataCid))
        )
          confirmed.set(item.id, item.version);
      }
      await this.changePending(owner, items =>
        items.filter(item => !confirmed.has(item.id) || confirmed.get(item.id) !== item.version),
      );
      return { remaining: ((await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) || []).length };
    })();
    this.flushing.set(owner, task);
    try {
      return await task;
    } finally {
      if (this.flushing.get(owner) === task) this.flushing.delete(owner);
    }
  }
  async disconnect(options?: { force?: boolean }) {
    const owner = this.snapshot.did;
    if (owner && !options?.force) {
      const auth = await this.auth();
      const secrets = auth.agent?.secrets ?? this.enbox?.agent?.secrets;
      const pendingKey = 'enbox:local-assistant:' + (await this.approvalKey(owner)) + ':pending-records';
      const rawPending = secrets ? await secrets.get(pendingKey) : undefined;
      const pending = rawPending ? (JSON.parse(new TextDecoder().decode(rawPending)) as unknown[]) : [];
      const hasDirtySessions = (this.dirtySessions.get(owner)?.size ?? 0) > 0;
      if (pending.length || hasDirtySessions) {
        await this.flushPending(owner);
        const remainingRaw = secrets ? await secrets.get(pendingKey) : undefined;
        const remaining = remainingRaw ? (JSON.parse(new TextDecoder().decode(remainingRaw)) as unknown[]) : [];
        if (remaining.length || (this.dirtySessions.get(owner)?.size ?? 0) > 0)
          throw new BrowserDataError(
            'Some changes are saved only on this device. Sync them before disconnecting.',
            409,
          );
      }
    }
    if (owner)
      await this.conversationCrdt?.closeOwner(owner, { clearPersistence: true }).catch(err => {
        if (!options?.force) throw err;
      });
    if (owner) {
      await this.deleteWorkflowState(owner).catch(() => {});
      this.dirtySessions.delete(owner);
    }
    if (owner) {
      const { clearBrowserIndex } = await import('./index-data');
      await clearBrowserIndex(owner).catch(() => {});
    }
    const auth = await this.auth();
    await auth.disconnect({ clearStorage: true });
    this.clearReadCaches();
    this.lastRemoteGrantSyncAt = 0;
    this.enbox?.close();
    this.enbox = undefined;
    this.publish({ phase: 'disconnected' });
  }
  async list<T extends JsonData = JsonData>(type: RecordType, expectedOwner?: string): Promise<({ id: string } & T)[]> {
    const dedupOwner = expectedOwner ?? this.snapshot.did;
    const inflightKey = dedupOwner ? `${dedupOwner}\0${type}` : undefined;
    if (inflightKey) {
      const existing = this.listInFlight.get(inflightKey);
      if (existing) return existing as Promise<({ id: string } & T)[]>;
    }
    const runList = async () => {
      const api = await this.localAccess(expectedOwner);
      const owner = api.connectedDid;
      const records = new Map<string, { id: string } & T>();
      const versions = new Map<string, { timestamp: string; dataCid: string | undefined }>();
      const pending = ((await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) || []).filter(
        item => corePending(item) && item.type === type,
      );
      let remoteError: unknown;
      let localQuerySucceeded = false;
      try {
        let page = await api.using(AssistantProtocol).records.query(type, { from: owner, pagination: { limit: 100 } });
        while (page) {
          const decoded = await mapWithConcurrency(page.records, 8, async record => ({
            id: record.id,
            timestamp: record.timestamp,
            dataCid: record.dataCid,
            value: await this.decodeRecordValue<T>(api, AssistantProtocol, type, record, owner, true),
          }));
          for (const item of decoded) {
            records.set(item.id, { ...item.value, id: item.id });
            versions.set(item.id, { timestamp: item.timestamp, dataCid: item.dataCid });
          }
          const next = await page.next();
          if (!next) break;
          page = next;
        }
      } catch (error) {
        remoteError = error;
        try {
          let localPage = await api.using(AssistantProtocol).records.query(type, { pagination: { limit: 100 } });
          while (localPage) {
            const decoded = await mapWithConcurrency(localPage.records, 8, async record => ({
              id: record.id,
              timestamp: record.timestamp,
              dataCid: record.dataCid,
              value: await this.decodeRecordValue<T>(api, AssistantProtocol, type, record, owner, false),
            }));
            for (const item of decoded) {
              records.set(item.id, { ...item.value, id: item.id });
            }
            const next = await localPage.next();
            if (!next) break;
            localPage = next;
          }
          localQuerySucceeded = true;
        } catch {
          /* Local synced query unavailable; pending items still merge below. */
        }
      }
      const confirmed = new Map<string, string | undefined>();
      for (const item of pending) {
        const local = await api.using(AssistantProtocol).records.read(type, item.id);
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
        await this.changePending(owner, items =>
          items.filter(item => !confirmed.has(item.id) || confirmed.get(item.id) !== item.version),
        );
      this.readStatus.set(owner + ':' + type, !remoteError);
      if (remoteError && !records.size && !localQuerySucceeded) throw remoteError;
      if (this.enbox !== api) throw new BrowserDataError('The connected wallet changed while loading data.', 409);
      return [...records.values()];
    };
    const task = runList();
    if (inflightKey) this.listInFlight.set(inflightKey, task);
    try {
      return await task;
    } finally {
      if (inflightKey && this.listInFlight.get(inflightKey) === task) this.listInFlight.delete(inflightKey);
    }
  }
  async update<T>(type: RecordType, id: string, changes: JsonData, expectedOwner?: string): Promise<T> {
    const api = await this.access(expectedOwner);
    const record = await api
      .using(AssistantProtocol)
      .records.read(type, { from: api.connectedDid, filter: { recordId: id } });
    if (!record) throw new BrowserDataError('Record not found in your data store.', 404);
    await updateRemoteRecord(
      api,
      record,
      new Blob([JSON.stringify({ ...(await record.value()), ...changes })], { type: 'application/json' }),
    );
    const confirmed = await api
      .using(AssistantProtocol)
      .records.read(type, { from: api.connectedDid, filter: { recordId: id } });
    if (!confirmed) throw new BrowserDataError('The remote update is not confirmed yet. Reload before retrying.');
    const result = flatten<JsonData & { id: string }>({ id: confirmed.id, data: await confirmed.value() });
    this.changed({ owner: api.connectedDid, type, id: confirmed.id, record: result });
    return result as T;
  }
  private async removeWithApi(api: Enbox, owner: string, type: RecordType, id: string) {
    const guard = async () => {
      await this.localAccess(owner);
      if (this.enbox !== api)
        throw new BrowserDataError('The connected wallet changed. This operation was stopped.', 409);
    };
    const erase = async () => {
      await guard();
      await api.using(AssistantProtocol).records.delete(type, { from: owner, recordId: id });
      const remaining = await api
        .using(AssistantProtocol)
        .records.read(type, { from: owner, filter: { recordId: id } });
      if (remaining)
        throw new BrowserDataError('The remote deletion is not confirmed yet. Reload before retrying.', 503);
      // A pending local write must not reappear in list() after its remote
      // deletion, or remain forever in the synchronization journal.
      await guard();
      const local = await api.using(AssistantProtocol).records.read(type, id);
      if (local) await api.using(AssistantProtocol).records.delete(type, { recordId: id });
      await this.changePending(owner, items =>
        items.filter(item => !corePending(item) || item.type !== type || item.id !== id),
      );
      await guard();
      this.changed({ owner, type, id, deleted: true });
    };
    return type === 'memory' ? withBrowserLock('enbox-memory:' + owner + ':' + id, erase) : erase();
  }
  async remove(type: RecordType, id: string, expectedOwner?: string) {
    const api = await this.access(expectedOwner);
    return this.removeWithApi(api, api.connectedDid, type, id);
  }
  async conversations(owner?: string): Promise<Conversation[]> {
    const expected = (await this.localAccess(owner)).connectedDid;
    const rows = (await this.list('conversation', expected)).map(item => item as unknown as Conversation);
    const result: Conversation[] = [];
    for (let offset = 0; offset < rows.length; offset += 4) {
      await this.localAccess(expected);
      const projected = await Promise.all(
        rows.slice(offset, offset + 4).map(async row => {
          if (!this.conversationCrdt) return row;
          const view = await this.conversationCrdt.project(expected, row, []);
          return view.deleted ? undefined : view.conversation;
        }),
      );
      await this.localAccess(expected);
      for (const row of projected) if (row) result.push(row);
    }
    await this.localAccess(expected);
    return result.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.id.localeCompare(b.id));
  }
  async renameConversation(id: string, title: string, expectedOwner?: string) {
    const owner = (await this.localAccess(expectedOwner)).connectedDid;
    const existing = (await this.list('conversation', owner)).find(item => item.id === id);
    if (!existing) throw new BrowserDataError('Conversation not found in your data store.', 404);
    if (this.conversationCrdt && (await this.sessionsAuthorized(owner)))
      await this.conversationCrdt.rename(owner, existing as unknown as Conversation, title);
    return this.update<Conversation>('conversation', id, { title, updatedAt: now() }, owner);
  }
  async deleteConversation(id: string, expectedOwner?: string) {
    const api = await this.access(expectedOwner);
    const owner = api.connectedDid;
    const cleanupKey = 'attachment-cleanup:' + id;
    const [messages, traces, feedbacks] = await Promise.all([
      this.list('message', owner),
      this.list('trace', owner),
      this.list('feedback', owner),
    ]);
    if (!this.readCompleteness('message', owner))
      throw new BrowserDataError(
        'All message references must load before deleting a conversation with attachments. Retry when connected.',
        503,
      );
    if (!this.readCompleteness('trace', owner))
      throw new BrowserDataError(
        'All session trace records must load before deleting this conversation. Retry when connected.',
        503,
      );
    const retained = new Set(
      messages
        .filter(record => record.conversationId !== id)
        .flatMap(record => attachmentRecordIds(record.attachments)),
    );
    const previous = (await this.readLocalState<string[]>(owner, cleanupKey)) ?? [];
    const attachments = [
      ...new Set([
        ...previous,
        ...messages
          .filter(record => record.conversationId === id)
          .flatMap(record => attachmentRecordIds(record.attachments)),
      ]),
    ].filter(recordId => !retained.has(recordId));
    // Persist the deletion work before removing the message references that
    // identify its files; an interrupted cleanup can retry the same IDs.
    await this.writeLocalState(owner, cleanupKey, attachments);
    const targetMessages = messages.filter(record => record.conversationId === id);
    const targetTraces = traces.filter(record => record.conversationId === id);
    const targetFeedbacks = feedbacks.filter(record => record.conversationId === id);
    await mapWithConcurrency(targetMessages, 4, record => this.removeWithApi(api, owner, 'message', record.id));
    await mapWithConcurrency(targetTraces, 4, record => this.removeWithApi(api, owner, 'trace', record.id));
    await mapWithConcurrency(targetFeedbacks, 4, record =>
      this.removeWithApi(api, owner, 'feedback', record.id).catch(() => {}),
    );
    if (attachments.length) {
      const { BrowserAttachmentStore } = await import('./attachment-store');
      const store = new BrowserAttachmentStore(this);
      const remainingMessages = await this.list('message', owner);
      if (!this.readCompleteness('message', owner))
        throw new BrowserDataError(
          'The browser could not verify all attachment references. Retry deletion when connected.',
          503,
        );
      for (let i = 0; i < attachments.length; i++) {
        await store.remove(owner, attachments[i], { verifiedApi: api, preloadedMessages: remainingMessages });
        await this.writeLocalState(owner, cleanupKey, attachments.slice(i + 1));
      }
    }
    if (this.conversationCrdt && (await this.sessionsAuthorized(owner))) {
      try {
        await this.conversationCrdt.removeConversation(owner, id);
      } catch (error) {
        if (!(error instanceof BrowserDataError && error.status === 404)) throw error;
      }
      // The logical deletion is already durable locally. Search must honor it
      // even if the following remote compatibility-record cleanup fails.
      this.changed({ owner, type: 'conversation', id, deleted: true });
    }
    await this.removeWithApi(api, owner, 'conversation', id);
    await this.writeLocalState(owner, cleanupKey, []);
  }
  async messages(conversationId: string, owner?: string): Promise<Message[]> {
    const expected = (await this.localAccess(owner)).connectedDid;
    const rows = (await this.list('message', expected))
      .filter(item => item.conversationId === conversationId)
      .map(item => item as unknown as Message)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id));
    if (!this.conversationCrdt) return rows;
    const view = await this.conversationCrdt.project(expected, { id: conversationId, title: '' }, rows);
    await this.localAccess(expected);
    return view.messages;
  }
  async deleteMessages(
    conversationId: string,
    items: Array<{ id: string; logicalId?: string }>,
    owner?: string,
  ): Promise<void> {
    if (!items.length) return;
    const expected = (await this.localAccess(owner)).connectedDid;
    const crdt = this.conversationCrdt && (await this.sessionsAuthorized(expected));
    for (const item of items) {
      if (crdt) {
        await this.conversationCrdt!.removeMessage(expected, conversationId, item.logicalId ?? item.id);
      }
      await this.remove('message', item.id, expected).catch(() => {});
      this.changed({ owner: expected, type: 'message', id: item.id, deleted: true });
    }
  }
  async runs(conversationId: string, owner?: string): Promise<Run[]> {
    const rows = (await this.list('trace', owner)).filter(item => item.conversationId === conversationId);
    return reassembleTraceChunks(rows) as unknown as Run[];
  }
  async allTraces(owner?: string): Promise<AnyTraceRecord[]> {
    return reassembleTraceChunks(await this.list('trace', owner));
  }
  async feedbacks(conversationId: string, owner?: string): Promise<(FeedbackRecord & { id: string })[]> {
    return (await this.list('feedback', owner))
      .filter(item => item.conversationId === conversationId)
      .map(item => item as unknown as FeedbackRecord & { id: string })
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  }
  async saveFeedback(data: FeedbackRecord, owner?: string): Promise<FeedbackRecord & { id: string }> {
    const expected = owner ?? (await this.localAccess()).connectedDid;
    return this.createDurable<FeedbackRecord & { id: string }>('feedback', data as unknown as JsonData, expected);
  }
  async listBriandPath<T extends Record<string, unknown> = Record<string, unknown>>(
    path: 'review' | 'receipt' | 'app' | 'appVersion' | 'appSuggestion' | 'policy' | 'trace' | 'feedback',
    owner?: string,
  ): Promise<Array<{ id: string; contextId?: string; createdAt: string; updatedAt: string; data: T }>> {
    const dedupOwner = owner ?? this.snapshot.did;
    const inflightKey = dedupOwner ? `${dedupOwner}\0${path}` : undefined;
    if (inflightKey) {
      const existing = this.briandPathInFlight.get(inflightKey);
      if (existing)
        return existing as Promise<
          Array<{ id: string; contextId?: string; createdAt: string; updatedAt: string; data: T }>
        >;
    }
    const run = async () => {
      const api = await this.localAccess(owner);
      const target = api.connectedDid;
      const rows: Array<{ id: string; contextId?: string; createdAt: string; updatedAt: string; data: T }> = [];
      const collect = async (remote: boolean) => {
        let page = await api
          .using(BriandProtocol)
          .records.query(path, { ...(remote ? { from: target } : {}), pagination: { limit: 100 } });
        while (page) {
          const items = await mapWithConcurrency(page.records, 8, async record => ({
            id: record.id,
            contextId: record.contextId,
            createdAt: record.dateCreated,
            updatedAt: record.timestamp,
            data: await this.decodeRecordValue<T>(api, BriandProtocol, path, record, target, remote),
          }));
          rows.push(...items);
          const next = await page.next();
          if (!next) break;
          page = next;
        }
      };
      try {
        await collect(true);
      } catch {
        rows.length = 0;
        await collect(false).catch(() => {});
      }
      return rows;
    };
    const task = run();
    if (inflightKey) this.briandPathInFlight.set(inflightKey, task);
    try {
      return await task;
    } finally {
      if (inflightKey && this.briandPathInFlight.get(inflightKey) === task) this.briandPathInFlight.delete(inflightKey);
    }
  }
  async buildBrowserProvenance(
    owner: string,
    originClass: ActorOriginClass = 'user',
    coordinatorId = 'browser-workspace',
  ): Promise<SpiffeActorProvenance> {
    const hash = await ownerDidHash(owner);
    return {
      spiffeId: buildCoordinatorSpiffeId(hash, coordinatorId),
      workloadKind: 'coordinator',
      originClass,
      recordedAt: now(),
    };
  }
  private async patchMemoryRecord(id: string, changes: JsonData, owner: string): Promise<Memory> {
    const api = await this.localAccess(owner);
    const local = await api.using(AssistantProtocol).records.read('memory', id);
    if (local) return this.updateDurable<Memory>('memory', id, changes, owner);
    return this.update<Memory>('memory', id, changes, owner);
  }
  async purgedTargetDigests(expectedOwner?: string): Promise<Set<string>> {
    const api = await this.localAccess(expectedOwner);
    const owner = api.connectedDid;
    const digests = new Set<string>();
    const localList = (await this.readLocalState<string[]>(owner, 'purge-tombstones')) || [];
    for (const item of localList) if (typeof item === 'string' && item) digests.add(item);
    try {
      const page = await api.using(DataProtocol).records.query('purge', { from: owner, pagination: { limit: 100 } });
      for await (const rec of iterateRecordPage<any>(page)) {
        const val = typeof rec.value === 'function' ? await rec.value() : rec;
        if (typeof val?.targetDigest === 'string' && val.targetDigest) digests.add(val.targetDigest);
        if (Array.isArray(val?.cascadedDigests))
          for (const d of val.cascadedDigests) if (typeof d === 'string' && d) digests.add(d);
      }
    } catch {
      /* Retain local tombstone set when remote DataProtocol.purge is offline or pre-refresh. */
    }
    return digests;
  }
  async recordPurgeTombstone(input: {
    targetType: 'memory' | 'conversation';
    targetId: string;
    cascadedMemoryIds?: string[];
    cascadedMessageIds?: string[];
    expectedOwner?: string;
  }): Promise<PurgeTombstoneRecord> {
    const api = await this.localAccess(input.expectedOwner);
    const owner = api.connectedDid;
    const targetDigest = await purgeTargetDigest(input.targetType, input.targetId);
    const cascadedDigests = await Promise.all([
      ...(input.cascadedMemoryIds ?? [])
        .filter(memId => memId !== input.targetId)
        .map(memId => purgeTargetDigest('memory', memId)),
      ...(input.cascadedMessageIds ?? []).map(msgId => purgeTargetDigest('message', msgId)),
    ]);
    const prov = await this.buildBrowserProvenance(owner, 'user', 'browser-workspace');
    const tombstone: PurgeTombstoneRecord = {
      schemaVersion: 1,
      purgeId: crypto.randomUUID(),
      targetType: input.targetType,
      targetDigest,
      cascadedDigests: [...new Set(cascadedDigests)],
      createdAt: now(),
      actorSpiffeId: prov.spiffeId,
    };
    await withBrowserLock(`enbox-purge-tombstones:${owner}`, async () => {
      const existingLocal = (await this.readLocalState<string[]>(owner, 'purge-tombstones')) || [];
      const merged = [...new Set([...existingLocal, targetDigest, ...tombstone.cascadedDigests])];
      await this.writeLocalState(owner, 'purge-tombstones', merged);
    });
    try {
      if (await this.isAuthorized(DataProtocol.definition.module)) {
        await api
          .using(DataProtocol)
          .records.create('purge', { from: owner, tags: { key: targetDigest }, data: tombstone });
      }
    } catch {
      /* Local tombstone state already protects offline sessions; DWN sync will catch up. */
    }
    return tombstone;
  }
  async memories(owner?: string): Promise<Memory[]> {
    const api = await this.localAccess(owner);
    const expected = api.connectedDid;
    const [raw, suppressed] = await Promise.all([this.list('memory', expected), this.purgedTargetDigests(expected)]);
    const filtered = await filterPurgedMemories(raw as unknown as Memory[], suppressed);
    return resolveMemorySet(filtered);
  }
  async supersedeMemory(
    predecessorId: string,
    nextData: JsonData,
    expectedOwner?: string,
  ): Promise<{ created: Memory; superseded?: Memory }> {
    const api = await this.localAccess(expectedOwner);
    const owner = api.connectedDid;
    return withBrowserLock('enbox-memory:' + owner + ':' + predecessorId, async () => {
      const all = await this.memories(owner);
      const predecessor = all.find(item => item.id === predecessorId);
      const timestamp = now();
      const provenance = nextData.provenance ?? (await this.buildBrowserProvenance(owner, 'user'));
      const created = await this.createDurable<Memory>(
        'memory',
        {
          ...(predecessor
            ? {
                category: predecessor.category,
                kind: predecessor.kind,
                slotKey: predecessor.slotKey,
                sourceConversationId: predecessor.sourceConversationId,
                sourceMessageId: predecessor.sourceMessageId,
                evidence: predecessor.evidence,
              }
            : {}),
          ...nextData,
          status: (nextData.status as string | undefined) ?? 'confirmed',
          originClass: (nextData.originClass as string | undefined) ?? 'user',
          supersedesId: predecessorId,
          validFrom: (nextData.validFrom as string | undefined) ?? timestamp,
          provenance,
          createdAt: (nextData.createdAt as string | undefined) ?? timestamp,
          updatedAt: timestamp,
        },
        owner,
      );
      let superseded: Memory | undefined;
      if (predecessor) {
        try {
          superseded = await this.patchMemoryRecord(
            predecessorId,
            { status: 'superseded', supersededById: created.id, effectiveUntil: timestamp, updatedAt: timestamp },
            owner,
          );
        } catch {
          // Offline remote-only predecessors still resolve as superseded via created.supersedesId.
          superseded = {
            ...predecessor,
            status: 'superseded',
            supersededById: created.id,
            effectiveUntil: timestamp,
            updatedAt: timestamp,
          };
          this.changed({
            owner,
            type: 'memory',
            id: predecessorId,
            record: superseded as unknown as JsonData & { id: string },
          });
        }
      }
      return {
        created: normalizeMemoryRecord(created),
        superseded: superseded ? normalizeMemoryRecord(superseded) : undefined,
      };
    });
  }
  async confirmMemory(id: string, expectedOwner?: string): Promise<Memory> {
    const api = await this.localAccess(expectedOwner);
    const owner = api.connectedDid;
    return withBrowserLock('enbox-memory:' + owner + ':' + id, async () => {
      const all = await this.memories(owner);
      const existing = all.find(item => item.id === id);
      if (!existing) throw new BrowserDataError('Memory not found in your data store.', 404);
      const predecessorId =
        typeof existing.supersedesId === 'string' && existing.supersedesId !== id ? existing.supersedesId : undefined;
      const predecessor = predecessorId ? all.find(item => item.id === predecessorId) : undefined;
      if (predecessorId) {
        if (!predecessor || predecessor.status !== 'confirmed') {
          throw new BrowserDataError(
            'The memory this correction updates has changed, been superseded, or is no longer active. Review the current memory before confirming.',
            409,
          );
        }
        if (existing.reviewedPredecessorVersion) {
          const computed = await computeMemoryRevisionFingerprint(predecessor.id, all);
          if (!computed || !computed.bounded || computed.fingerprint !== existing.reviewedPredecessorVersion) {
            throw new BrowserDataError(
              'The memory this correction updates changed since it was proposed (for example after a merge, edit, or restore). Review the current memory before confirming.',
              409,
            );
          }
        }
      }
      const timestamp = now();
      const confirmed = confirmMemoryStatus(existing, timestamp);
      const updated = normalizeMemoryRecord(
        await this.patchMemoryRecord(
          id,
          { status: 'confirmed', originClass: confirmed.originClass, updatedAt: confirmed.updatedAt },
          owner,
        ),
      );
      if (predecessor && predecessor.status !== 'hidden') {
        try {
          await this.patchMemoryRecord(
            predecessor.id,
            { status: 'superseded', supersededById: id, effectiveUntil: timestamp, updatedAt: timestamp },
            owner,
          );
        } catch {
          // Offline remote-only predecessors still resolve as superseded via confirmed.supersedesId.
          this.changed({
            owner,
            type: 'memory',
            id: predecessor.id,
            record: {
              ...predecessor,
              status: 'superseded',
              supersededById: id,
              effectiveUntil: timestamp,
              updatedAt: timestamp,
            } as unknown as JsonData & { id: string },
          });
        }
      }
      return updated;
    });
  }
  async hideMemory(id: string, expectedOwner?: string): Promise<Memory> {
    const api = await this.localAccess(expectedOwner);
    const owner = api.connectedDid;
    return withBrowserLock('enbox-memory:' + owner + ':' + id, async () => {
      const all = await this.memories(owner);
      const existing = all.find(item => item.id === id);
      if (!existing) throw new BrowserDataError('Memory not found in your data store.', 404);
      const normalized = normalizeMemoryRecord(existing);
      return normalizeMemoryRecord(
        await this.patchMemoryRecord(
          id,
          { status: 'hidden', originClass: normalized.originClass, updatedAt: now() },
          owner,
        ),
      );
    });
  }
  forgetMemory(id: string) {
    return this.remove('memory', id);
  }
}
export const browserData = new BrowserDataClient();
setApiOwnerProvider(() => browserData.getSnapshot().did);
export const browserProtocols = new BrowserProtocolService({
  getEnbox: () => browserData.access(),
  getLocalEnbox: () => browserData.localAccess(),
  approvedProtocols: async () => (await browserData.approvedBundles()).map(bundle => bundle.definition.module),
  authorizeProtocol: (bundle, access) => browserData.authorizeProtocol(bundle, access),
  isAuthorized: (protocol, access) => browserData.isAuthorized(protocol, access),
  onRecordChanged: async ({ owner, protocol, record }) => {
    const { indexBrowserRecord } = await import('./index-data');
    await indexBrowserRecord(owner, protocol, record);
  },
});
