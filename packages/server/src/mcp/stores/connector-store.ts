import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import type { MemoryRecord } from '@briand/shared/memory';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import type { SealedDelegatePayload, WorkloadKeySealer } from '../../wallet-oauth/workload-sealer.js';
import {
  MemoryMcpError,
  type McpSessionRecord,
  type McpSessionsPageResult,
  type McpSessionsPageState,
  type MemoryMcpDataStore,
  type SearchRecordHandleTarget,
} from '../server/types.js';
import type { PersistentMcpStagingStore } from './staging-store.js';

export type MachineDelegatedReadOperation =
  | { operation: 'listMemories' }
  | { operation: 'listPurgedDigests' }
  | { operation: 'querySessionsPage'; conversationId?: string; state?: McpSessionsPageState; maxConversations?: number }
  | { operation: 'readProfile' };

export interface MachineDelegatedReadResult {
  memories?: MemoryRecord[];
  memoriesComplete?: boolean;
  purgedDigests?: string[];
  purgedDigestsComplete?: boolean;
  sessions?: McpSessionRecord[];
  sessionsPage?: McpSessionsPageResult;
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
  enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
}

/**
 * Enclave-only MCP data adapter for one connected tool. Every delegated read is
 * executed inside the owner's isolated Worker Machine (`enclaveReadExecutor`),
 * keeping per-connector DWN delegate keys off the Gateway.
 */
export class DelegatedConnectorMcpStore implements MemoryMcpDataStore {
  constructor(private readonly options: DelegatedConnectorMcpStoreOptions) {}

  private async resolveEnclaveDelegate(): Promise<{
    entry: ConnectorRegistrationEntry;
    unsealed: SealedDelegatePayload;
  }> {
    const entry = this.options.getConnectorEntry();
    if (!entry || entry.revokedAt) {
      throw new MemoryMcpError('Connector registration is missing or revoked.', 401, 'REVOKED');
    }
    const unsealed = await this.options.sealer.unsealDelegate(
      this.options.ownerDid,
      entry.entryId,
      entry.grantGeneration,
    );
    if (!unsealed?.enclaveDelegatedEnvelope || !this.options.enclaveReadExecutor) {
      throw new MemoryMcpError(
        'Open Briand and reconnect this tool so it can read your data.',
        403,
        'NO_DELEGATED_SESSION',
      );
    }
    return { entry, unsealed };
  }

  private async executeRead(
    live: { entry: ConnectorRegistrationEntry; unsealed: SealedDelegatePayload },
    request: MachineDelegatedReadOperation,
  ): Promise<MachineDelegatedReadResult> {
    return this.options.enclaveReadExecutor!.executeDelegatedRead({
      ownerDid: this.options.ownerDid,
      entry: live.entry,
      unsealed: live.unsealed,
      request,
    });
  }

  async listMemoriesWithCoverage(): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
    const live = await this.resolveEnclaveDelegate();
    const res = await this.executeRead(live, { operation: 'listMemories' });
    return { memories: res.memories ?? [], complete: res.memoriesComplete !== false };
  }

  async listMemories(): Promise<MemoryRecord[]> {
    return (await this.listMemoriesWithCoverage()).memories;
  }

  async readProfile(): Promise<McpConnectedProfile | undefined> {
    const live = await this.resolveEnclaveDelegate();
    if (!live.entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) return undefined;
    return (await this.executeRead(live, { operation: 'readProfile' })).profile;
  }

  async listPurgedDigestsWithCoverage(): Promise<{
    digests: ReadonlySet<string>;
    complete: boolean;
    dataAuthorized: boolean;
  }> {
    const live = await this.resolveEnclaveDelegate();
    if (!live.entry.allowedProtocols.includes(BRIAND_PROTOCOL_URI)) {
      return { digests: new Set(), complete: false, dataAuthorized: false };
    }
    const res = await this.executeRead(live, { operation: 'listPurgedDigests' });
    return {
      digests: new Set(res.purgedDigests ?? []),
      complete: res.purgedDigestsComplete !== false,
      dataAuthorized: true,
    };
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
    const live = await this.resolveEnclaveDelegate();
    const result = await this.executeRead(live, {
      operation: 'querySessionsPage',
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.state ? { state: input.state } : {}),
      ...(input.maxConversations ? { maxConversations: input.maxConversations } : {}),
    });
    return result.sessionsPage ?? { sessions: result.sessions ?? [], hasMore: false, coverage: 'complete' };
  }

  checkIdempotencyBatch(input: {
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    reserve?: boolean;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    return this.options.staging.checkIdempotencyKey({ ownerDid: this.options.ownerDid, ...input });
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
}
