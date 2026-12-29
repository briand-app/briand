import { AuthManager, BrowserStorage, type Enbox } from '@enbox/browser';
import type { JsonData, PurgeTombstoneRecord, RecordType } from '@briand/shared/briand-protocol';
import { sha256Hex, type ActorOriginClass, type ActorProvenance } from '@briand/shared/capability-contract';
import { DwnPacers } from '@briand/shared/dwn-pacing';
import type { ModuleAccess, ModuleAccessRequest, ProtocolBundle } from '@briand/shared/record-schema';
import type { AnyTraceRecord, FeedbackRecord } from '@briand/shared/traces';
import type { Conversation, Memory, Message, Run } from '../api';
import { withBrowserLock } from '../browser-lock';
import { clearCachedWorkspaceUserKey, getActiveBriandProtocolUri } from '../confidential/vault';
import { BROWSER_DWN_PACE, paceBrowserRpcClient } from '../dwn-client-pacing';
import { browserPassword, computeCoreAccessStatus, walletConnectHandler } from './auth-helpers';
import { connectWallet, initializeSession } from './connect';
import { deleteConversationRecord } from './conversations';
import {
  buildBrowserProvenanceRecord,
  confirmMemoryRecord,
  hideMemoryRecord,
  listResolvedMemories,
  supersedeMemoryRecord,
  writePurgeTombstone,
} from './memories';
import {
  DecodedRecordCache,
  flushPendingRecords,
  listBriandPathRecords,
  listCoreRecords,
  removeCoreRecordWithApi,
  updateCoreRecord,
} from './records';
import {
  exportDelegatedSessionPayloadForClient,
  mintDedicatedKeyLockerSessionForClient,
  sealWorkspaceSessionForClient,
  syncRemoteGrantsForClient,
} from './remote-grants';
import {
  checkIsAuthorized,
  checkProtocolAuthorized,
  createDurableRecord,
  disconnectSession,
  ensureAccess,
  hasPendingRecord,
  setPendingRecord,
  updateDurableRecord,
} from './session';
import {
  BrowserDataError,
  nowIso,
  pendingVersion,
  REMOTE_GRANT_SYNC_COOLDOWN_MS,
  type ApprovedBundle,
  type BrowserRecordEvent,
  type BrowserSnapshot,
  type CoreAccessStatus,
  type EnboxRpcLike,
  type PendingRecord,
} from './types';

const byMessageOrder = (a: Message, b: Message) =>
  String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id);
const byTraceOrder = (a: Record<string, unknown>, b: Record<string, unknown>) =>
  String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
  String(a.id ?? a.traceId ?? '').localeCompare(String(b.id ?? b.traceId ?? ''));

/** One Briand delegate serves browser access and authorized background execution.
 * Only a sealed copy goes directly to the account worker; owner keys never leave
 * the wallet and plaintext delegate credentials never pass through the gateway. */
export class BrowserDataClient {
  /** @internal */
  manager?: Promise<AuthManager>;
  /** @internal */
  enbox?: Enbox;
  /** @internal */
  initialized?: Promise<BrowserSnapshot>;
  /** @internal */
  snapshot: BrowserSnapshot = { phase: 'initializing' };
  /** @internal */
  remoteGrantSyncInFlight?: {
    api: Enbox;
    ownerDid: string;
    promise: Promise<{ addedModules: string[] }>;
  };
  /** @internal */
  readonly readStatus = new Map<string, boolean>();
  /** @internal */
  readonly decodedCache = new DecodedRecordCache();
  /** @internal */
  readonly listInFlight = new Map<string, Promise<unknown>>();
  /** @internal */
  readonly briandPathInFlight = new Map<string, Promise<unknown>>();

  private connecting?: Promise<BrowserSnapshot>;
  private listeners = new Set<() => void>();
  private grantListeners = new Set<(addedModules: string[]) => void>();
  private recordListeners = new Set<(event: BrowserRecordEvent) => void>();
  private flushing = new Map<string, Promise<{ remaining: number }>>();
  private lastRemoteGrantSyncAt = 0;
  private readonly rpcPacers = new DwnPacers(BROWSER_DWN_PACE);
  private approvalKeys = new Map<string, Promise<string>>();

  constructor(private readonly options?: { createAuth?: () => Promise<AuthManager> }) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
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
  readCompleteness(type: RecordType, owner: string) {
    return this.readStatus.get(owner + ':' + type) === true;
  }

  /** @internal */
  changed(event: BrowserRecordEvent) {
    for (const listener of this.recordListeners) listener(event);
  }
  /** @internal */
  grantsChanged(addedModules: string[]) {
    for (const listener of this.grantListeners) listener(addedModules);
  }
  /** @internal */
  publish(next: BrowserSnapshot) {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
    return next;
  }
  /** @internal */
  clearReadCaches() {
    this.decodedCache.clear();
    this.clearInFlightQueries();
  }
  /** @internal */
  clearInFlightQueries() {
    this.listInFlight.clear();
    this.briandPathInFlight.clear();
  }
  /** @internal */
  resetRemoteGrantSyncCooldown() {
    this.lastRemoteGrantSyncAt = 0;
    this.remoteGrantSyncInFlight = undefined;
  }
  /** @internal */
  attachPacer(rpc?: EnboxRpcLike) {
    paceBrowserRpcClient(rpc, this.rpcPacers);
  }
  /** @internal */
  approvalKey(did: string): Promise<string> {
    let cached = this.approvalKeys.get(did);
    if (!cached) {
      cached = sha256Hex(did).then(hash => 'enbox:browser-approved:' + hash);
      this.approvalKeys.set(did, cached);
    }
    return cached;
  }
  /** @internal */
  auth(): Promise<AuthManager> {
    const attach = (pending: Promise<AuthManager>) =>
      pending.then(manager => {
        this.attachPacer((manager as unknown as { agent?: { rpc?: EnboxRpcLike } })?.agent?.rpc);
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
  /** @internal */
  coreAccessStatus(api: Enbox, bundles: ApprovedBundle[]): Promise<CoreAccessStatus> {
    return computeCoreAccessStatus(api, bundles);
  }
  /** @internal */
  changePending(owner: string, change: (items: PendingRecord[]) => PendingRecord[]) {
    return withBrowserLock('enbox-pending:' + owner, async () => {
      const current = (await this.readLocalState<PendingRecord[]>(owner, 'pending-records')) || [];
      const next = change(current);
      const unchanged = next.length === current.length && next.every((item, idx) => item === current[idx]);
      if (!unchanged) await this.writeLocalState(owner, 'pending-records', next);
      if (this.snapshot.did === owner && this.snapshot.pendingSync !== next.length) {
        this.publish({ ...this.snapshot, pendingSync: next.length });
      }
    });
  }

  async approvedBundles(): Promise<ApprovedBundle[]> {
    const auth = await this.auth();
    const did = auth.session?.did;
    if (!did) return [];
    const data = await auth.agent.secrets.get(await this.approvalKey(did));
    return data ? (JSON.parse(new TextDecoder().decode(data)) as ApprovedBundle[]) : [];
  }
  initialize(): Promise<BrowserSnapshot> {
    return (this.initialized ??= initializeSession(this));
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
    const task = connectWallet(this, additions, forceRenew, access);
    this.connecting = task;
    try {
      return await task;
    } finally {
      this.connecting = undefined;
    }
  }
  renew() {
    return this.connect([], true);
  }
  async syncRemoteGrants(options: { api?: Enbox; force?: boolean } = {}): Promise<{ addedModules: string[] }> {
    const api = options.api ?? this.enbox;
    const ownerDid = api?.connectedDid;
    const delegateDid = api?.delegateDid;
    if (!api || !ownerDid || !delegateDid || delegateDid === ownerDid) return { addedModules: [] };
    if (
      this.remoteGrantSyncInFlight &&
      this.remoteGrantSyncInFlight.api === api &&
      this.remoteGrantSyncInFlight.ownerDid === ownerDid
    ) {
      return this.remoteGrantSyncInFlight.promise;
    }
    if (
      !options.force &&
      this.lastRemoteGrantSyncAt > 0 &&
      Date.now() - this.lastRemoteGrantSyncAt < REMOTE_GRANT_SYNC_COOLDOWN_MS
    ) {
      return { addedModules: [] };
    }
    const task = syncRemoteGrantsForClient(this, api, ownerDid, delegateDid).finally(() => {
      if (this.enbox === api && this.remoteGrantSyncInFlight?.promise === task) {
        this.lastRemoteGrantSyncAt = Date.now();
      }
    });
    const inFlight = { api, ownerDid, promise: task };
    this.remoteGrantSyncInFlight = inFlight;
    try {
      return await task;
    } finally {
      if (this.remoteGrantSyncInFlight === inFlight) this.remoteGrantSyncInFlight = undefined;
    }
  }
  sealWorkspaceSession(machineId: string, machinePublicKeyJwk: JsonWebKey, grantGeneration: number) {
    return sealWorkspaceSessionForClient(this, machineId, machinePublicKeyJwk, grantGeneration);
  }
  exportDelegatedSessionPayload(expectedOwner?: string) {
    return exportDelegatedSessionPayloadForClient(this, expectedOwner);
  }
  mintDedicatedKeyLockerSession(expectedOwner?: string) {
    return mintDedicatedKeyLockerSessionForClient(this, expectedOwner);
  }
  isAuthorized(protocolUri: string, access: ModuleAccess = 'read') {
    return checkIsAuthorized(this, protocolUri, access);
  }
  access(expectedOwner?: string): Promise<Enbox> {
    return ensureAccess(this, 'remote', expectedOwner);
  }
  localAccess(expectedOwner?: string): Promise<Enbox> {
    return ensureAccess(this, 'local', expectedOwner);
  }
  attachmentsAuthorized(owner: string): Promise<boolean> {
    return checkProtocolAuthorized(this, owner, getActiveBriandProtocolUri(), true);
  }
  rememberPendingAttachment(owner: string, record: { id: string; timestamp: string; dataCid?: string }) {
    return setPendingRecord(
      this,
      owner,
      { protocol: 'attachments', id: record.id },
      { protocol: 'attachments', type: 'attachment', id: record.id, version: pendingVersion(record) },
    );
  }
  attachmentIsPending(owner: string, id: string) {
    return hasPendingRecord(this, owner, { protocol: 'attachments', id });
  }
  forgetPendingAttachment(owner: string, id: string) {
    return setPendingRecord(this, owner, { protocol: 'attachments', id });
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
  createDurable<T>(type: RecordType, data: JsonData, owner: string): Promise<T> {
    return createDurableRecord<T>(this, type, data, owner);
  }
  updateDurable<T>(type: RecordType, id: string, changes: JsonData, owner: string): Promise<T> {
    return updateDurableRecord<T>(this, type, id, changes, owner);
  }
  async flushPending(owner = this.snapshot.did): Promise<{ remaining: number }> {
    if (!owner) return { remaining: 0 };
    const existing = this.flushing.get(owner);
    if (existing) return existing;
    const task = flushPendingRecords(this, owner);
    this.flushing.set(owner, task);
    try {
      return await task;
    } finally {
      if (this.flushing.get(owner) === task) this.flushing.delete(owner);
    }
  }
  disconnect(options?: { force?: boolean }) {
    clearCachedWorkspaceUserKey(this.snapshot.did);
    return disconnectSession(this, options);
  }
  list<T extends JsonData = JsonData>(type: RecordType, expectedOwner?: string): Promise<({ id: string } & T)[]> {
    return listCoreRecords<T>(this, type, expectedOwner);
  }
  update<T>(type: RecordType, id: string, changes: JsonData, expectedOwner?: string): Promise<T> {
    return updateCoreRecord<T>(this, type, id, changes, expectedOwner);
  }
  async remove(type: RecordType, id: string, expectedOwner?: string) {
    const api = await this.access(expectedOwner);
    return removeCoreRecordWithApi(this, api, api.connectedDid, type, id);
  }
  async conversations(owner?: string): Promise<Conversation[]> {
    const expected = (await this.localAccess(owner)).connectedDid;
    const rows = (await this.list('conversation', expected)).map(item => item as unknown as Conversation);
    await this.localAccess(expected);
    return rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || a.id.localeCompare(b.id));
  }
  renameConversation(id: string, title: string, expectedOwner?: string): Promise<Conversation> {
    return this.update<Conversation>('conversation', id, { title, updatedAt: nowIso() }, expectedOwner);
  }
  deleteConversation(id: string, expectedOwner?: string) {
    return deleteConversationRecord(this, id, expectedOwner);
  }
  async messages(conversationId: string, owner?: string): Promise<Message[]> {
    const expected = (await this.localAccess(owner)).connectedDid;
    return (await this.list('message', expected))
      .filter(item => item.conversationId === conversationId)
      .map(item => item as unknown as Message)
      .sort(byMessageOrder);
  }
  async listAllProjectedMessages(
    conversations: ReadonlyArray<Pick<Conversation, 'id'>>,
    owner?: string,
  ): Promise<Message[]> {
    const expected = (await this.localAccess(owner)).connectedDid;
    const active = new Set(conversations.map(c => c.id));
    if (!active.size) return [];
    return (await this.list('message', expected))
      .filter(item => typeof item.conversationId === 'string' && active.has(item.conversationId))
      .map(item => item as unknown as Message)
      .sort(byMessageOrder);
  }
  async deleteMessages(
    _conversationId: string,
    items: Array<{ id: string; logicalId?: string }>,
    owner?: string,
  ): Promise<void> {
    if (!items.length) return;
    const expected = (await this.localAccess(owner)).connectedDid;
    for (const item of items) {
      await this.remove('message', item.id, expected);
    }
  }
  async runs(conversationId: string, owner?: string): Promise<Run[]> {
    return (await this.list('trace', owner))
      .filter(item => item.conversationId === conversationId)
      .sort(byTraceOrder) as unknown as Run[];
  }
  async allTraces(owner?: string): Promise<AnyTraceRecord[]> {
    return (await this.list('trace', owner)).sort(byTraceOrder) as unknown as AnyTraceRecord[];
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
  listBriandPath<T extends Record<string, unknown> = Record<string, unknown>>(
    path: 'review' | 'receipt' | 'app' | 'appVersion' | 'policy' | 'trace' | 'feedback',
    owner?: string,
  ): Promise<Array<{ id: string; contextId?: string; createdAt: string; updatedAt: string; data: T }>> {
    return listBriandPathRecords<T>(this, path, owner);
  }
  buildBrowserProvenance(
    owner: string,
    originClass: ActorOriginClass = 'user',
    coordinatorId = 'browser-workspace',
  ): Promise<ActorProvenance> {
    return buildBrowserProvenanceRecord(owner, originClass, coordinatorId);
  }
  recordPurgeTombstone(input: {
    targetType: 'memory' | 'conversation';
    targetId: string;
    cascadedMemoryIds?: string[];
    cascadedMessageIds?: string[];
    expectedOwner?: string;
  }): Promise<PurgeTombstoneRecord> {
    return writePurgeTombstone(this, input);
  }
  memories(owner?: string): Promise<Memory[]> {
    return listResolvedMemories(this, owner);
  }
  supersedeMemory(
    predecessorId: string,
    nextData: JsonData,
    expectedOwner?: string,
  ): Promise<{ created: Memory; superseded?: Memory }> {
    return supersedeMemoryRecord(this, predecessorId, nextData, expectedOwner);
  }
  confirmMemory(id: string, expectedOwner?: string): Promise<Memory> {
    return confirmMemoryRecord(this, id, expectedOwner);
  }
  hideMemory(id: string, expectedOwner?: string): Promise<Memory> {
    return hideMemoryRecord(this, id, expectedOwner);
  }
  forgetMemory(id: string, expectedOwner?: string) {
    return this.remove('memory', id, expectedOwner);
  }
}
