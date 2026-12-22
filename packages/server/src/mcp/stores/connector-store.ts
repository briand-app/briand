import { randomUUID } from 'node:crypto';
import type { Enbox } from '@enbox/api';
import type {
  BackgroundDataOperation,
  BackgroundDataRecord,
  BackgroundDataResult,
} from '@briand/shared/background-data';
import { connectorLineageGeneration, type ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import type { RecordSortOrder } from '@briand/shared/record-temporal';
import type { SessionSnapshot } from '@briand/shared/session-crdt';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/starter-protocols';
import type { SealedDelegatePayload, WorkloadKeySealer } from '../../wallet-oauth/workload-sealer.js';
import {
  MemoryMcpError,
  type McpModuleRecord,
  type McpModuleRecordPageResult,
  type McpModuleRecordPageState,
  type McpSessionRecord,
  type McpSessionsPageResult,
  type McpSessionsPageState,
  type MemoryMcpDataStore,
  type SearchRecordHandleTarget,
} from '../server/types.js';
import { isPermissionError } from '../session-reader.js';
import {
  DEFAULT_CONVERSATIONS_PER_PAGE,
  appendNativeSessionMessage,
  collectPaginatedConversations,
  collectPaginatedSessionMessages,
  drainSessionOverflow,
  projectConnectedProfile,
  projectSessionsFromRows,
  queryMemoriesWithCoverageFromEnbox,
  queryProfileFromEnbox,
  queryPurgedDigestsWithCoverageFromEnbox,
  querySessionsPageFromEnbox,
  toRawConversationRow,
  type NativeSessionMessage,
  type RawConversationRow,
} from './enbox-assistant-queries.js';
import {
  queryModuleRecordByIdFromEnbox,
  queryModuleRecordsFromEnbox,
  queryModuleRecordsPageFromEnbox,
} from './enbox-module-queries.js';
import type { DelegatedDwnSessionPool } from './session-pool.js';
import type { PersistentMcpStagingStore } from './staging-store.js';

export type MachineDelegatedReadOperation =
  | { operation: 'listMemories' }
  | { operation: 'listPurgedDigests' }
  | { operation: 'listSessions' }
  | { operation: 'querySessionsPage'; conversationId?: string; state?: McpSessionsPageState; maxConversations?: number }
  | { operation: 'listModuleRecords'; protocol: string; path: string; parentContextId?: string }
  | {
      operation: 'queryModuleRecordsPage';
      protocol: string;
      path: string;
      parentContextId?: string;
      query?: string;
      since?: string;
      until?: string;
      sort?: RecordSortOrder;
      limit: number;
      state?: McpModuleRecordPageState;
      maxScanRows?: number;
    }
  | { operation: 'getModuleRecord'; protocol: string; path: string; recordId: string; parentContextId?: string }
  | { operation: 'readProfile' };

export interface MachineDelegatedReadResult {
  memories?: MemoryRecord[];
  memoriesComplete?: boolean;
  purgedDigests?: string[];
  purgedDigestsComplete?: boolean;
  sessions?: McpSessionRecord[];
  sessionsPage?: McpSessionsPageResult;
  moduleRecords?: McpModuleRecord[];
  moduleRecordsPage?: McpModuleRecordPageResult;
  moduleRecord?: McpModuleRecord;
  profile?: McpConnectedProfile;
}

export interface EnclaveDelegatedReadExecutor {
  executeDelegatedRead(input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
    request: MachineDelegatedReadOperation;
  }): Promise<MachineDelegatedReadResult>;
}

export interface DelegatedConnectorMcpStoreOptions {
  ownerDid: string;
  getConnectorEntry: () => ConnectorRegistrationEntry | undefined;
  sealer: WorkloadKeySealer;
  staging: PersistentMcpStagingStore;
  sessionPool: DelegatedDwnSessionPool;
  enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  /**
   * Reads the owner's DWN through Briand's own background session on the worker.
   * Used for tools connected without a wallet delegate of their own (quick connect);
   * the MCP server still applies the connector's memory and session scopes.
   */
  readOwnerRecords?: (module: string, path: string) => Promise<BackgroundDataRecord[]>;
  executeOwnerData?: (op: BackgroundDataOperation) => Promise<BackgroundDataResult>;
}

type LiveDelegate =
  | { mode: 'enclave'; entry: ConnectorRegistrationEntry; unsealed: SealedDelegatePayload }
  | { mode: 'local-pool'; entry: ConnectorRegistrationEntry; unsealed: SealedDelegatePayload };

function mapOwnerSessionError(error: unknown): never {
  if (
    ['NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED', 'REVOKED'].includes(
      (error as { code?: string }).code ?? '',
    )
  ) {
    throw new MemoryMcpError(
      'Open Briand and allow background access so connected tools can read your data.',
      403,
      'NO_DELEGATED_SESSION',
    );
  }
  throw error;
}

function liveDelegateScopes(live: LiveDelegate): readonly string[] {
  return live.unsealed.scopeProtocols ?? live.unsealed.delegatedSession?.scopeProtocols ?? [];
}

/**
 * The MCP data source for one connected tool. Every read goes to the owner's DWN:
 * through the tool's own sealed wallet delegate when it has one (OAuth), otherwise
 * through Briand's background session. The Gateway keeps no copy of the data;
 * proposed memories and prepared records wait in `PersistentMcpStagingStore`
 * until the owner reviews them.
 */
export class DelegatedConnectorMcpStore implements MemoryMcpDataStore {
  constructor(private readonly options: DelegatedConnectorMcpStoreOptions) {}

  private async resolveLiveDelegate(): Promise<LiveDelegate | undefined> {
    const entry = this.options.getConnectorEntry();
    if (!entry || entry.revokedAt) return undefined;
    const unsealed = await this.options.sealer.unsealDelegate(
      this.options.ownerDid,
      entry.entryId,
      entry.grantGeneration,
    );
    if (!unsealed) return undefined;
    if (unsealed.enclaveDelegatedEnvelope && this.options.enclaveReadExecutor) {
      return { mode: 'enclave', entry, unsealed };
    }
    const delegateDid = unsealed.delegatePortableDid ?? unsealed.delegatedSession?.delegatePortableDid;
    const grants = unsealed.delegateGrants ?? unsealed.delegatedSession?.delegateGrants;
    if (!delegateDid || !grants || grants.length === 0) {
      return undefined;
    }
    return { mode: 'local-pool', entry, unsealed };
  }

  private async resolveLiveModuleAccess(
    protocol: string,
  ): Promise<{ live: LiveDelegate; scopes: readonly string[] } | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) return undefined;
    const scopes = liveDelegateScopes(live);
    if (!live.entry.allowedProtocols.includes(protocol) || !scopes.includes(protocol)) return undefined;
    return { live, scopes };
  }

  /** Reads through Briand's background session, explaining the one fix the owner can make. */
  private async ownerRecords(module: string, path: string): Promise<BackgroundDataRecord[]> {
    if (!this.options.readOwnerRecords) return [];
    try {
      return await this.options.readOwnerRecords(module, path);
    } catch (error) {
      mapOwnerSessionError(error);
    }
  }

  private executeEnclaveRead(
    live: LiveDelegate,
    request: MachineDelegatedReadOperation,
  ): Promise<MachineDelegatedReadResult> {
    return this.options.enclaveReadExecutor!.executeDelegatedRead({
      ownerDid: this.options.ownerDid,
      entry: live.entry,
      unsealed: live.unsealed,
      request,
    });
  }

  private async withRemoteEnbox<T>(
    live: { entry: ConnectorRegistrationEntry; unsealed: SealedDelegatePayload },
    fn: (enbox: Enbox) => Promise<T>,
  ): Promise<T> {
    const handle = await this.options.sessionPool.acquireHandle(live.entry, live.unsealed);
    this.options.sessionPool.retainHandle(handle);
    try {
      return await fn(handle.enbox);
    } catch (err) {
      const code = (err as { status?: { code?: number } })?.status?.code;
      const msg = err instanceof Error ? err.message : String(err);
      if (code === 401 || code === 403 || /unauthorized|forbidden|revoked|grant/i.test(msg)) {
        await this.options.sessionPool.evictForConnector(live.entry.ownerDid, live.entry.entryId);
        throw new MemoryMcpError('Remote DWN rejected delegated read grant (revoked or unauthorized).', 401, 'REVOKED');
      }
      throw err;
    } finally {
      this.options.sessionPool.releaseHandle(handle);
    }
  }

  async listMemoriesWithCoverage(): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
    const live = await this.resolveLiveDelegate();
    let stored: MemoryRecord[];
    let complete = true;
    if (!live) {
      const records = await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'memory');
      stored = records.map(record =>
        normalizeMemoryRecord({ ...record.data, id: record.id } as unknown as MemoryRecord),
      );
    } else if (live.mode === 'enclave') {
      const res = await this.executeEnclaveRead(live, { operation: 'listMemories' });
      stored = res.memories ?? [];
      complete = res.memoriesComplete !== false;
    } else {
      const res = await this.withRemoteEnbox(live, enbox => queryMemoriesWithCoverageFromEnbox(enbox));
      stored = res.memories;
      complete = res.complete;
    }
    // Memories this owner's tools proposed are visible to them while awaiting review.
    const byId = new Map(stored.map(memory => [memory.id, memory]));
    for (const proposal of this.options.staging.listProposalsForOwner(this.options.ownerDid)) {
      if (!byId.has(proposal.memory.id)) byId.set(proposal.memory.id, structuredClone(proposal.memory));
    }
    return { memories: [...byId.values()], complete };
  }

  async listMemories(): Promise<MemoryRecord[]> {
    return (await this.listMemoriesWithCoverage()).memories;
  }

  private async readOwnerProfile(): Promise<McpConnectedProfile | undefined> {
    const entry = this.options.getConnectorEntry();
    if (!entry || entry.revokedAt || !entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) {
      return undefined;
    }
    if (!this.options.readOwnerRecords) return undefined;
    try {
      const profiles = await this.ownerRecords(PROFILE_PROTOCOL_URI, 'profile');
      const root = profiles[0];
      if (!root) {
        return { ownerDid: this.options.ownerDid, exists: false, isPlaceholderDisplayName: true };
      }
      let linkRows: Array<{ data: unknown; contextId?: string }> = [];
      try {
        const rawLinks = await this.ownerRecords(PROFILE_PROTOCOL_URI, 'profile/link');
        linkRows = rawLinks.slice(0, 20).map(r => ({
          data: r.data,
          ...(r.contextId ? { contextId: r.contextId } : {}),
        }));
      } catch {
        // Links are optional.
      }
      return projectConnectedProfile(this.options.ownerDid, root.data, linkRows, {
        rootContextId: root.contextId,
        updatedAt: root.updatedAt || root.createdAt || undefined,
      });
    } catch (error) {
      if (error instanceof MemoryMcpError && (error.code === 'NO_DELEGATED_SESSION' || error.code === 'REVOKED')) {
        throw error;
      }
      return undefined;
    }
  }

  async readProfile(): Promise<McpConnectedProfile | undefined> {
    const live = await this.resolveLiveDelegate();
    if (!live) return this.readOwnerProfile();
    const scopes = liveDelegateScopes(live);
    if (!live.entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI) || !scopes.includes(PROFILE_PROTOCOL_URI)) {
      return undefined;
    }
    if (live.mode === 'enclave') {
      const res = await this.executeEnclaveRead(live, { operation: 'readProfile' });
      return res.profile;
    }
    return this.withRemoteEnbox(live, enbox => queryProfileFromEnbox(enbox));
  }

  async listPurgedDigestsWithCoverage(): Promise<{
    digests: ReadonlySet<string>;
    complete: boolean;
    dataAuthorized: boolean;
  }> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      const tombstones = await this.ownerRecords(DATA_PROTOCOL_URI, 'purge');
      const set = new Set(
        tombstones
          .flatMap(record => [
            record.data.targetDigest,
            ...(Array.isArray(record.data.cascadedDigests) ? record.data.cascadedDigests : []),
          ])
          .filter((digest): digest is string => typeof digest === 'string' && digest.length > 0),
      );
      return { digests: set, complete: true, dataAuthorized: true };
    }
    const scopes = new Set([...(live.unsealed.scopeProtocols ?? []), ...live.entry.allowedProtocols]);
    if (!scopes.has(DATA_PROTOCOL_URI)) {
      return { digests: new Set(), complete: false, dataAuthorized: false };
    }
    if (live.mode === 'enclave') {
      const res = await this.executeEnclaveRead(live, { operation: 'listPurgedDigests' });
      return {
        digests: new Set(res.purgedDigests ?? []),
        complete: res.purgedDigestsComplete !== false,
        dataAuthorized: true,
      };
    }
    const res = await this.withRemoteEnbox(live, enbox => queryPurgedDigestsWithCoverageFromEnbox(enbox));
    return { digests: new Set(res.digests), complete: res.complete, dataAuthorized: true };
  }

  async listPurgedDigests(): Promise<ReadonlySet<string>> {
    return (await this.listPurgedDigestsWithCoverage()).digests;
  }

  async querySessionsPage(
    input: {
      conversationId?: string;
      state?: McpSessionsPageState;
      maxConversations?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<McpSessionsPageResult> {
    const live = await this.resolveLiveDelegate();
    if (!live) {
      return this.queryOwnerSessionsPage(input);
    }
    if (live.mode === 'enclave') {
      const result = await this.executeEnclaveRead(live, {
        operation: 'querySessionsPage',
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        ...(input.state ? { state: input.state } : {}),
        ...(input.maxConversations ? { maxConversations: input.maxConversations } : {}),
      });
      return result.sessionsPage ?? { sessions: result.sessions ?? [], hasMore: false, coverage: 'complete' };
    }
    return this.withRemoteEnbox(live, enbox => querySessionsPageFromEnbox(enbox, input));
  }

  private async fetchOwnerConversationsPage(
    input: { conversationId?: string; state?: McpSessionsPageState; signal?: AbortSignal },
    maxConversations: number,
    seenCursors: Set<string>,
  ): Promise<{ rawConvs: RawConversationRow[]; hasMoreConversations: boolean; nextProviderCursor: unknown }> {
    const executeData = this.options.executeOwnerData;
    if (!executeData) {
      const allConvs = await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'conversation');
      const filtered = input.conversationId ? allConvs.filter(c => c.id === input.conversationId) : allConvs;
      return {
        rawConvs: filtered.map(r => toRawConversationRow(r.id, r.data, r.updatedAt)),
        hasMoreConversations: false,
        nextProviderCursor: undefined,
      };
    }

    try {
      if (input.conversationId) {
        const read = await executeData({
          operation: 'read-record',
          module: ASSISTANT_PROTOCOL_URI,
          path: 'conversation',
          recordId: input.conversationId,
        });
        return {
          rawConvs: read.record ? [toRawConversationRow(read.record.id, read.record.data, read.record.updatedAt)] : [],
          hasMoreConversations: false,
          nextProviderCursor: undefined,
        };
      }
      return await collectPaginatedConversations(
        input.state?.providerCursor,
        maxConversations,
        seenCursors,
        async (limit, cursor) => {
          const page = await executeData({
            operation: 'query',
            module: ASSISTANT_PROTOCOL_URI,
            path: 'conversation',
            limit,
            ...(cursor ? { cursor } : {}),
          });
          return {
            rows: (page.records ?? []).map(r => toRawConversationRow(r.id, r.data, r.updatedAt)),
            cursor: page.cursor,
          };
        },
        input.signal,
      );
    } catch (error) {
      mapOwnerSessionError(error);
    }
  }

  private async fetchOwnerMessagesForConversations(
    targetIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<{ byConv: Map<string, NativeSessionMessage[]>; metadataOnly: boolean; messagesTruncated: boolean }> {
    const executeData = this.options.executeOwnerData;
    if (executeData) {
      return collectPaginatedSessionMessages(
        targetIds,
        async msgCursor => {
          const page = await executeData({
            operation: 'query',
            module: ASSISTANT_PROTOCOL_URI,
            path: 'message',
            limit: 100,
            ...(msgCursor ? { cursor: msgCursor } : {}),
          });
          return {
            records: (page.records ?? []).map(msg => ({
              id: msg.id,
              data: msg.data,
              fallbackCreatedAt: msg.createdAt || msg.updatedAt,
            })),
            cursor: page.cursor,
          };
        },
        signal,
      );
    }

    const byConv = new Map<string, NativeSessionMessage[]>();
    let metadataOnly = false;
    try {
      const messages = await this.ownerRecords(ASSISTANT_PROTOCOL_URI, 'message');
      for (const msg of messages) {
        appendNativeSessionMessage(byConv, targetIds, msg.id, msg.data, msg.createdAt || msg.updatedAt);
      }
    } catch (error) {
      if (isPermissionError(error)) {
        metadataOnly = true;
      } else {
        throw new MemoryMcpError('The DWN could not confirm this message read.', 503, 'DWN_UNAVAILABLE');
      }
    }
    return { byConv, metadataOnly, messagesTruncated: false };
  }

  private async queryOwnerSessionsPage(input: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  }): Promise<McpSessionsPageResult> {
    const maxConversations = Math.max(1, Math.min(input.maxConversations ?? DEFAULT_CONVERSATIONS_PER_PAGE, 200));
    const seenCursors = new Set<string>(input.state?.seenProviderCursors ?? []);

    const drained = drainSessionOverflow(input.state, maxConversations, seenCursors);
    if (drained) return drained;

    const { rawConvs, hasMoreConversations, nextProviderCursor } = await this.fetchOwnerConversationsPage(
      input,
      maxConversations,
      seenCursors,
    );

    if (!rawConvs.length) {
      return {
        sessions: [],
        hasMore: hasMoreConversations,
        coverage: hasMoreConversations ? 'partial' : 'complete',
        ...(hasMoreConversations
          ? { nextState: { providerCursor: nextProviderCursor, overflow: [], seenProviderCursors: [...seenCursors] } }
          : {}),
      };
    }

    const targetIds = new Set(rawConvs.map(c => c.id));
    const { byConv, metadataOnly, messagesTruncated } = await this.fetchOwnerMessagesForConversations(
      targetIds,
      input.signal,
    );

    let snapshots: Record<string, SessionSnapshot> = {};
    if (!metadataOnly && this.options.executeOwnerData) {
      try {
        const res = await this.options.executeOwnerData({
          operation: 'session-snapshots',
          conversationIds: [...targetIds],
        });
        snapshots = res.sessionSnapshots ?? {};
      } catch (error) {
        if (!isPermissionError(error)) {
          throw new MemoryMcpError('The DWN could not confirm session history.', 503, 'DWN_UNAVAILABLE');
        }
      }
    }

    return projectSessionsFromRows({
      conversations: rawConvs,
      messagesByConv: byConv,
      snapshots,
      metadataOnly,
      messagesTruncated,
      hasMoreConversations,
      nextProviderCursor,
      seenCursors,
    });
  }

  async listSessions(): Promise<McpSessionRecord[]> {
    const all: McpSessionRecord[] = [];
    let state: McpSessionsPageState | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await this.querySessionsPage({ state, maxConversations: 100 });
      all.push(...page.sessions);
      if (!page.hasMore || !page.nextState) break;
      state = page.nextState;
    }
    return all;
  }

  /** The background `conversation.sync` job writes the session to the owner's DWN; the Gateway keeps no copy. */
  async upsertSession(session: McpSessionRecord): Promise<McpSessionRecord> {
    return structuredClone(session);
  }

  async liveModuleScopes(): Promise<string[]> {
    const live = await this.resolveLiveDelegate();
    if (!live) return [];
    const scopes = liveDelegateScopes(live);
    return live.entry.allowedProtocols.filter(uri => scopes.includes(uri));
  }

  async queryLiveModuleRecordsPage(input: {
    protocol: string;
    path: string;
    parentContextId?: string;
    query?: string;
    since?: string;
    until?: string;
    sort?: RecordSortOrder;
    limit: number;
    state?: McpModuleRecordPageState;
    maxScanRows?: number;
    signal?: AbortSignal;
  }): Promise<McpModuleRecordPageResult | undefined> {
    const access = await this.resolveLiveModuleAccess(input.protocol);
    if (!access) return undefined;
    const { live, scopes } = access;
    if (live.mode === 'enclave') {
      const result = await this.executeEnclaveRead(live, {
        operation: 'queryModuleRecordsPage',
        protocol: input.protocol,
        path: input.path,
        ...(input.parentContextId ? { parentContextId: input.parentContextId } : {}),
        ...(input.query ? { query: input.query } : {}),
        ...(input.since ? { since: input.since } : {}),
        ...(input.until ? { until: input.until } : {}),
        ...(input.sort ? { sort: input.sort } : {}),
        limit: input.limit,
        ...(input.state ? { state: input.state } : {}),
        ...(input.maxScanRows ? { maxScanRows: input.maxScanRows } : {}),
      });
      return (
        result.moduleRecordsPage ?? {
          records: result.moduleRecords ?? [],
          hasMore: false,
          coverage: 'complete',
          scannedCount: result.moduleRecords?.length ?? 0,
        }
      );
    }
    return this.withRemoteEnbox(live, enbox =>
      queryModuleRecordsPageFromEnbox(enbox, {
        protocol: input.protocol,
        path: input.path,
        allowDataCatalog: scopes.includes(DATA_PROTOCOL_URI),
        parentContextId: input.parentContextId,
        query: input.query,
        since: input.since,
        until: input.until,
        sort: input.sort,
        limit: input.limit,
        state: input.state,
        maxScanRows: input.maxScanRows,
        signal: input.signal,
      }),
    );
  }

  async getLiveModuleRecord(
    protocol: string,
    path: string,
    recordId: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord | undefined> {
    const access = await this.resolveLiveModuleAccess(protocol);
    if (!access) return undefined;
    const { live, scopes } = access;
    if (live.mode === 'enclave') {
      const result = await this.executeEnclaveRead(live, {
        operation: 'getModuleRecord',
        protocol,
        path,
        recordId,
        ...(parentContextId ? { parentContextId } : {}),
      });
      return result.moduleRecord;
    }
    return this.withRemoteEnbox(live, enbox =>
      queryModuleRecordByIdFromEnbox(
        enbox,
        protocol,
        path,
        recordId,
        scopes.includes(DATA_PROTOCOL_URI),
        parentContextId,
      ),
    );
  }

  async listLiveModuleRecords(
    protocol: string,
    path: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord[] | undefined> {
    const access = await this.resolveLiveModuleAccess(protocol);
    if (!access) return undefined;
    const { live, scopes } = access;
    if (live.mode === 'enclave') {
      const result = await this.executeEnclaveRead(live, {
        operation: 'listModuleRecords',
        protocol,
        path,
        ...(parentContextId ? { parentContextId } : {}),
      });
      return result.moduleRecords ?? [];
    }
    return this.withRemoteEnbox(live, enbox =>
      queryModuleRecordsFromEnbox(enbox, protocol, path, scopes.includes(DATA_PROTOCOL_URI), 500, parentContextId),
    );
  }

  async listModuleRecords(protocol: string, path: string): Promise<McpModuleRecord[]> {
    return (await this.listLiveModuleRecords(protocol, path)) ?? [];
  }

  async getModuleRecord(protocol: string, path: string, recordId: string): Promise<McpModuleRecord | undefined> {
    const direct = await this.getLiveModuleRecord(protocol, path, recordId);
    if (direct !== undefined) return direct;
    const live = await this.resolveLiveDelegate();
    if (live) return undefined;
    const all = await this.listModuleRecords(protocol, path);
    return all.find(r => r.id === recordId);
  }

  async createMemory(
    record: Omit<MemoryRecord, 'id'> & { id?: string },
    context?: { idempotencyKey?: string; actorSpiffeId?: string; grantGeneration?: number; payloadDigest?: string },
  ): Promise<MemoryRecord> {
    const entry = this.options.getConnectorEntry();
    const entryId = entry?.entryId ?? 'unknown-connector';
    const actorSpiffeId =
      context?.actorSpiffeId ?? record.provenance?.spiffeId ?? entry?.spiffeId ?? 'spiffe://enbox.id/unknown';
    const idempotencyKey = context?.idempotencyKey ?? record.id ?? randomUUID();

    const { proposal } = this.options.staging.stageMemoryProposal({
      ownerDid: this.options.ownerDid,
      entryId,
      actorSpiffeId,
      idempotencyKey,
      grantGeneration: context?.grantGeneration ?? (entry ? connectorLineageGeneration(entry) : undefined),
      payloadDigest: context?.payloadDigest,
      record,
    });
    return structuredClone(proposal.memory);
  }

  findStagedMemoryByIdempotency(
    actorSpiffeId: string,
    idempotencyKey: string,
    expected?: { payloadDigest?: string; grantGeneration?: number },
  ): MemoryRecord | undefined {
    return this.options.staging.findProposalByIdempotency(
      this.options.ownerDid,
      actorSpiffeId,
      idempotencyKey,
      expected,
    )?.memory;
  }

  checkIdempotencyBatch(input: {
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    return this.options.staging.checkIdempotencyKey({
      ownerDid: this.options.ownerDid,
      ...input,
    });
  }

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    return this.options.staging.putSearchHandle(input);
  }

  getSearchHandle(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined {
    return this.options.staging.getSearchHandle(input);
  }

  async stagePreparedRecord(input: {
    protocol: string;
    path: string;
    data: Record<string, unknown>;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
  }): Promise<{ draftId: string }> {
    const entry = this.options.getConnectorEntry();
    const { draft } = this.options.staging.stagePreparedDraft({
      ownerDid: this.options.ownerDid,
      entryId: entry?.entryId ?? 'unknown-connector',
      actorSpiffeId: input.actorSpiffeId,
      idempotencyKey: input.idempotencyKey,
      grantGeneration: input.grantGeneration ?? (entry ? connectorLineageGeneration(entry) : undefined),
      payloadDigest: input.payloadDigest,
      protocol: input.protocol,
      path: input.path,
      data: input.data,
    });
    return { draftId: draft.draftId };
  }
}
