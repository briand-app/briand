import { AuthManager, BrowserStorage, type Enbox } from '@enbox/browser';
import {
  BRIAND_PROTOCOL_URI,
  type JsonData,
  type PurgeTombstoneRecord,
  type RecordType,
} from '@briand/shared/briand-protocol';
import { sha256Hex, type ActorOriginClass, type ActorProvenance } from '@briand/shared/capability-contract';
import { DwnPacers } from '@briand/shared/dwn-pacing';
import type { ModuleAccess, ModuleAccessRequest, ProtocolBundle } from '@briand/shared/record-schema';
import { SESSION_PROTOCOL_URI } from '@briand/shared/session-protocol';
import type { AnyTraceRecord, FeedbackRecord } from '@briand/shared/traces';
import type { Conversation, Memory, Message, Run } from '../api';
import { withBrowserLock } from '../browser-lock';
import type { ConversationCrdtStore } from '../conversation-crdt';
import { BROWSER_DWN_PACE, paceBrowserRpcClient } from '../dwn-client-pacing';
import { browserPassword, computeCoreAccessStatus, walletConnectHandler } from './auth-helpers';
import { connectWallet, initializeSession } from './connect';
import {
  deleteConversationMessages,
  deleteConversationRecord,
  listAllProjectedMessages,
  listAllTraces,
  listConversationFeedbacks,
  listConversationMessages,
  listConversationRuns,
  listConversations,
  renameConversationRecord,
  saveConversationFeedback,
} from './conversations';
import {
  buildBrowserProvenanceRecord,
  confirmMemoryRecord,
  hideMemoryRecord,
  listResolvedMemories,
  readPurgedTargetDigests,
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
import { sealWorkspaceSessionForClient, syncRemoteGrantsForClient } from './remote-grants';
import {
  checkIsAuthorized,
  checkProtocolAuthorized,
  countPendingRecords,
  createDurableRecord,
  disconnectSession,
  ensureAccess,
  ensureLocalAccess,
  forgetPendingAttachmentRecord,
  isAttachmentPendingRecord,
  isCoreRecordPendingRecord,
  readLocalSecretsState,
  rememberPendingAttachmentRecord,
  rememberPendingSessionBatch,
  updateDurableRecord,
  writeLocalSecretsState,
} from './session';
import {
  BrowserDataError,
  REMOTE_GRANT_SYNC_COOLDOWN_MS,
  type ApprovedBundle,
  type BrowserRecordEvent,
  type BrowserSnapshot,
  type CoreAccessStatus,
  type EnboxRpcLike,
  type PendingRecord,
} from './types';

let defaultBrowserData: BrowserDataClient | undefined;
export function registerDefaultBrowserData(client: BrowserDataClient): void {
  defaultBrowserData = client;
}

/** One Briand delegate serves browser access and authorized background execution.
 * Only a sealed copy goes directly to the account worker; owner keys never leave
 * the wallet and plaintext delegate credentials never pass through the gateway. */
export class BrowserDataClient {
  private manager?: Promise<AuthManager>;
  private enbox?: Enbox;
  private initialized?: Promise<BrowserSnapshot>;
  private connecting?: Promise<BrowserSnapshot>;
  private listeners = new Set<() => void>();
  private grantListeners = new Set<(addedModules: string[]) => void>();
  private recordListeners = new Set<(event: BrowserRecordEvent) => void>();
  private readStatus = new Map<string, boolean>();
  private flushing = new Map<string, Promise<{ remaining: number }>>();
  private remoteGrantSyncInFlight?: {
    api: Enbox;
    ownerDid: string;
    promise: Promise<{ addedModules: string[] }>;
  };
  private lastRemoteGrantSyncAt = 0;
  private conversationCrdt?: ConversationCrdtStore;
  private dirtySessions = new Map<string, Set<string>>();
  private readonly rpcPacers = new DwnPacers(BROWSER_DWN_PACE);
  private readonly decodedCache = new DecodedRecordCache();
  private listInFlight = new Map<string, Promise<unknown>>();
  private briandPathInFlight = new Map<string, Promise<unknown>>();
  private snapshot: BrowserSnapshot = { phase: 'initializing' };
  private approvalKeys = new Map<string, Promise<string>>();

  private readonly host = {
    auth: () => this.auth(),
    initialize: () => this.initialize(),
    access: (expectedOwner?: string) => this.access(expectedOwner),
    localAccess: (expectedOwner?: string) => this.localAccess(expectedOwner),
    getEnbox: () => this.enbox,
    setEnbox: (next: Enbox | undefined) => {
      this.enbox = next;
    },
    getSnapshot: () => this.snapshot,
    publish: (next: BrowserSnapshot) => this.publish(next),
    attachPacer: (rpc?: EnboxRpcLike) => this.attachPacer(rpc),
    approvalKey: (did: string) => this.approvalKey(did),
    approvedBundles: () => this.approvedBundles(),
    coreAccessStatus: (api: Enbox, bundles: ApprovedBundle[]) => this.coreAccessStatus(api, bundles),
    syncRemoteGrants: (options?: { api?: Enbox; force?: boolean }) => this.syncRemoteGrants(options),
    flushPending: (owner?: string) => this.flushPending(owner),
    readPendingRecordsCount: (owner: string, secrets?: { get(key: string): Promise<Uint8Array | undefined> }) =>
      countPendingRecords(did => this.approvalKey(did), owner, secrets),
    clearReadCaches: () => this.clearReadCaches(),
    clearInFlightQueries: () => this.clearInFlightQueries(),
    resetRemoteGrantSyncCooldown: () => {
      this.lastRemoteGrantSyncAt = 0;
      this.remoteGrantSyncInFlight = undefined;
    },
    grantsChanged: (addedModules: string[]) => this.grantsChanged(addedModules),
    changed: (event: BrowserRecordEvent) => this.changed(event),
    readLocalState: <T>(owner: string, key: string) => this.readLocalState<T>(owner, key),
    writeLocalState: (owner: string, key: string, value: unknown) => this.writeLocalState(owner, key, value),
    changePending: (owner: string, change: (items: PendingRecord[]) => PendingRecord[]) =>
      this.changePending(owner, change),
    setReadComplete: (owner: string, type: RecordType, complete: boolean) => {
      this.readStatus.set(owner + ':' + type, complete);
    },
    readCompleteness: (type: RecordType, owner: string) => this.readCompleteness(type, owner),
    ensureDefaultConversationCrdt: async () => {
      if (this === defaultBrowserData && !this.conversationCrdt) await import('../conversation-crdt');
    },
    getConversationCrdt: () => this.conversationCrdt,
    decodedCache: this.decodedCache,
    listInFlight: this.listInFlight,
    briandPathInFlight: this.briandPathInFlight,
    list: <T extends JsonData = JsonData>(type: RecordType, expectedOwner?: string) =>
      this.list<T>(type, expectedOwner),
    update: <T>(type: RecordType, id: string, changes: JsonData, expectedOwner?: string) =>
      this.update<T>(type, id, changes, expectedOwner),
    remove: (type: RecordType, id: string, expectedOwner?: string) => this.remove(type, id, expectedOwner),
    removeWithApi: (api: Enbox, owner: string, type: RecordType, id: string) =>
      removeCoreRecordWithApi(this.host, api, owner, type, id),
    createDurable: <T>(type: RecordType, data: JsonData, owner: string) => this.createDurable<T>(type, data, owner),
    updateDurable: <T>(type: RecordType, id: string, changes: JsonData, owner: string) =>
      this.updateDurable<T>(type, id, changes, owner),
    isAuthorized: (protocolUri: string, access?: ModuleAccess) => this.isAuthorized(protocolUri, access),
    sessionsAuthorized: (owner: string) => this.sessionsAuthorized(owner),
    removeAttachment: async (
      owner: string,
      recordId: string,
      options: { verifiedApi: Enbox; preloadedMessages: Array<{ id: string } & JsonData> },
    ) => {
      const { BrowserAttachmentStore } = await import('../attachment-store');
      await new BrowserAttachmentStore(this).remove(owner, recordId, options);
    },
    getDirtySessionCount: (owner: string) => this.dirtySessions.get(owner)?.size ?? 0,
    clearDirtySessions: (owner: string) => {
      this.dirtySessions.delete(owner);
    },
  };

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

  private changed(event: BrowserRecordEvent) {
    for (const listener of this.recordListeners) listener(event);
  }
  private grantsChanged(addedModules: string[]) {
    for (const listener of this.grantListeners) listener(addedModules);
  }
  private publish(next: BrowserSnapshot) {
    this.snapshot = next;
    for (const listener of this.listeners) listener();
    return next;
  }
  private clearReadCaches() {
    this.decodedCache.clear();
    this.clearInFlightQueries();
  }
  private clearInFlightQueries() {
    this.listInFlight.clear();
    this.briandPathInFlight.clear();
  }
  private attachPacer(rpc?: EnboxRpcLike) {
    paceBrowserRpcClient(rpc, this.rpcPacers);
  }
  private approvalKey(did: string): Promise<string> {
    let cached = this.approvalKeys.get(did);
    if (!cached) {
      cached = sha256Hex(did).then(hash => 'enbox:browser-approved:' + hash);
      this.approvalKeys.set(did, cached);
    }
    return cached;
  }
  private auth(): Promise<AuthManager> {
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
  private coreAccessStatus(api: Enbox, bundles: ApprovedBundle[]): Promise<CoreAccessStatus> {
    return computeCoreAccessStatus(api, bundles);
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

  async approvedBundles(): Promise<ApprovedBundle[]> {
    const auth = await this.auth();
    const did = auth.session?.did;
    if (!did) return [];
    const data = await auth.agent.secrets.get(await this.approvalKey(did));
    return data ? (JSON.parse(new TextDecoder().decode(data)) as ApprovedBundle[]) : [];
  }
  initialize(): Promise<BrowserSnapshot> {
    return (this.initialized ??= initializeSession(this.host));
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
    const task = connectWallet(this.host, additions, forceRenew, access);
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
    const task = syncRemoteGrantsForClient(this.host, api, ownerDid, delegateDid).finally(() => {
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
    return sealWorkspaceSessionForClient(this.host, machineId, machinePublicKeyJwk, grantGeneration);
  }
  async authorizeProtocol(bundle: ProtocolBundle, access: ModuleAccess = 'write') {
    await this.connect([bundle], false, access);
  }
  isAuthorized(protocolUri: string, access: ModuleAccess = 'read') {
    return checkIsAuthorized(this.host, protocolUri, access);
  }
  access(expectedOwner?: string): Promise<Enbox> {
    return ensureAccess(this.host, expectedOwner);
  }
  localAccess(expectedOwner?: string): Promise<Enbox> {
    return ensureLocalAccess(this.host, expectedOwner);
  }
  attachmentsAuthorized(owner: string): Promise<boolean> {
    return checkProtocolAuthorized(this.host, owner, BRIAND_PROTOCOL_URI, true);
  }
  sessionsAuthorized(owner: string): Promise<boolean> {
    return checkProtocolAuthorized(this.host, owner, SESSION_PROTOCOL_URI, true);
  }
  rememberPendingAttachment(owner: string, record: { id: string; timestamp: string; dataCid?: string }) {
    return rememberPendingAttachmentRecord(this.host, owner, record);
  }
  attachmentIsPending(owner: string, id: string) {
    return isAttachmentPendingRecord(this.host, owner, id);
  }
  forgetPendingAttachment(owner: string, id: string) {
    return forgetPendingAttachmentRecord(this.host, owner, id);
  }
  coreRecordIsPending(owner: string, type: RecordType, id: string) {
    return isCoreRecordPendingRecord(this.host, owner, type, id);
  }
  rememberPendingSession(
    owner: string,
    type: 'session' | 'session/delta',
    record: { id: string; timestamp: string; dataCid?: string },
  ) {
    return rememberPendingSessionBatch(this.host, owner, [
      { type, id: record.id, timestamp: record.timestamp, dataCid: record.dataCid },
    ]);
  }
  rememberPendingSessionRecords(
    owner: string,
    records: readonly { type: 'session' | 'session/delta'; id: string; timestamp: string; dataCid?: string }[],
  ) {
    return rememberPendingSessionBatch(this.host, owner, records);
  }
  readLocalState<T>(owner: string, key: string): Promise<T | undefined> {
    return readLocalSecretsState<T>(this.host, owner, key);
  }
  writeLocalState(owner: string, key: string, value: unknown): Promise<void> {
    return writeLocalSecretsState(this.host, owner, key, value);
  }
  createDurable<T>(type: RecordType, data: JsonData, owner: string): Promise<T> {
    return createDurableRecord<T>(this.host, type, data, owner);
  }
  updateDurable<T>(type: RecordType, id: string, changes: JsonData, owner: string): Promise<T> {
    return updateDurableRecord<T>(this.host, type, id, changes, owner);
  }
  async flushPending(owner = this.snapshot.did): Promise<{ remaining: number }> {
    if (!owner) return { remaining: 0 };
    const existing = this.flushing.get(owner);
    if (existing) return existing;
    const task = flushPendingRecords(this.host, owner);
    this.flushing.set(owner, task);
    try {
      return await task;
    } finally {
      if (this.flushing.get(owner) === task) this.flushing.delete(owner);
    }
  }
  disconnect(options?: { force?: boolean }) {
    return disconnectSession(this.host, options);
  }
  list<T extends JsonData = JsonData>(type: RecordType, expectedOwner?: string): Promise<({ id: string } & T)[]> {
    return listCoreRecords<T>(this.host, type, expectedOwner);
  }
  update<T>(type: RecordType, id: string, changes: JsonData, expectedOwner?: string): Promise<T> {
    return updateCoreRecord<T>(this.host, type, id, changes, expectedOwner);
  }
  async remove(type: RecordType, id: string, expectedOwner?: string) {
    const api = await this.access(expectedOwner);
    return removeCoreRecordWithApi(this.host, api, api.connectedDid, type, id);
  }
  conversations(owner?: string): Promise<Conversation[]> {
    return listConversations(this.host, owner);
  }
  renameConversation(id: string, title: string, expectedOwner?: string) {
    return renameConversationRecord(this.host, id, title, expectedOwner);
  }
  deleteConversation(id: string, expectedOwner?: string) {
    return deleteConversationRecord(this.host, id, expectedOwner);
  }
  messages(conversationId: string, owner?: string): Promise<Message[]> {
    return listConversationMessages(this.host, conversationId, owner);
  }
  listAllProjectedMessages(conversations: ReadonlyArray<Pick<Conversation, 'id'>>, owner?: string): Promise<Message[]> {
    return listAllProjectedMessages(this.host, conversations, owner);
  }
  deleteMessages(conversationId: string, items: Array<{ id: string; logicalId?: string }>, owner?: string) {
    return deleteConversationMessages(this.host, conversationId, items, owner);
  }
  runs(conversationId: string, owner?: string): Promise<Run[]> {
    return listConversationRuns(this.host, conversationId, owner);
  }
  allTraces(owner?: string): Promise<AnyTraceRecord[]> {
    return listAllTraces(this.host, owner);
  }
  feedbacks(conversationId: string, owner?: string): Promise<(FeedbackRecord & { id: string })[]> {
    return listConversationFeedbacks(this.host, conversationId, owner);
  }
  saveFeedback(data: FeedbackRecord, owner?: string): Promise<FeedbackRecord & { id: string }> {
    return saveConversationFeedback(this.host, data, owner);
  }
  listBriandPath<T extends Record<string, unknown> = Record<string, unknown>>(
    path: 'review' | 'receipt' | 'app' | 'appVersion' | 'policy' | 'trace' | 'feedback',
    owner?: string,
  ): Promise<Array<{ id: string; contextId?: string; createdAt: string; updatedAt: string; data: T }>> {
    return listBriandPathRecords<T>(this.host, path, owner);
  }
  buildBrowserProvenance(
    owner: string,
    originClass: ActorOriginClass = 'user',
    coordinatorId = 'browser-workspace',
  ): Promise<ActorProvenance> {
    return buildBrowserProvenanceRecord(owner, originClass, coordinatorId);
  }
  purgedTargetDigests(expectedOwner?: string): Promise<Set<string>> {
    return readPurgedTargetDigests(this.host, expectedOwner);
  }
  recordPurgeTombstone(input: {
    targetType: 'memory' | 'conversation';
    targetId: string;
    cascadedMemoryIds?: string[];
    cascadedMessageIds?: string[];
    expectedOwner?: string;
  }): Promise<PurgeTombstoneRecord> {
    return writePurgeTombstone(this.host, input);
  }
  memories(owner?: string): Promise<Memory[]> {
    return listResolvedMemories(this.host, owner);
  }
  supersedeMemory(
    predecessorId: string,
    nextData: JsonData,
    expectedOwner?: string,
  ): Promise<{ created: Memory; superseded?: Memory }> {
    return supersedeMemoryRecord(this.host, predecessorId, nextData, expectedOwner);
  }
  confirmMemory(id: string, expectedOwner?: string): Promise<Memory> {
    return confirmMemoryRecord(this.host, id, expectedOwner);
  }
  hideMemory(id: string, expectedOwner?: string): Promise<Memory> {
    return hideMemoryRecord(this.host, id, expectedOwner);
  }
  forgetMemory(id: string, expectedOwner?: string) {
    return this.remove('memory', id, expectedOwner);
  }
}
