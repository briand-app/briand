import type { BackgroundDataDateSort, BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { normalizeMemoryRecord, type MemoryRecord } from '@briand/shared/memory';
import { PROFILE_PROTOCOL_URI } from '@briand/shared/module-directory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { Enbox } from '@enbox/api';
import type { ConfidentialDwnBackend } from '../confidential-worker-runtime.js';
import {
  MemoryMcpError,
  type McpSessionsPageResult,
  type McpSessionsPageState,
  type MemoryMcpDataStore,
} from '../mcp/server/types.js';
import {
  isPermissionError,
  queryProfileFromEnbox,
  querySessionsPageFromEnbox,
} from '../mcp/stores/enbox-assistant-queries.js';
import { suppressedDigestsFromPurgeRows } from '../memory.js';
import type { ConfidentialMcpRamStaging } from './connector-store.js';

function wrapDwnRecord(rec: BackgroundDataRecord) {
  return {
    id: rec.id,
    contextId: rec.contextId,
    timestamp: rec.updatedAt,
    dateCreated: rec.createdAt,
    rawMessage: { descriptor: { method: 'Write' } },
    data: { json: async () => rec.data },
  };
}

/**
 * Adapts `ConfidentialDwnBackend.execute()` to the read-only `Enbox` surface used by
 * `queryProfileFromEnbox` and `querySessionsPageFromEnbox`.
 */
function createDwnEnboxReadShim(ownerDid: string, dwnBackend: Pick<ConfidentialDwnBackend, 'execute'>): Enbox {
  return {
    connectedDid: ownerDid,
    dwn: {
      records: {
        read: async (q: { filter: { recordId: string; module: string; modulePath?: string } }) => {
          const res = await dwnBackend.execute(
            {
              operation: 'read-record',
              module: q.filter.module,
              path: q.filter.modulePath,
              recordId: q.filter.recordId,
            },
            () => {},
          );
          return res.record ? { status: { code: 200 }, record: wrapDwnRecord(res.record) } : { status: { code: 404 } };
        },
        query: async (q: {
          filter: { module: string; modulePath: string; contextId?: string; recordId?: string };
          dateSort?: BackgroundDataDateSort;
          pagination?: { limit?: number; cursor?: unknown };
        }) => {
          const res = await dwnBackend.execute(
            {
              operation: 'query',
              module: q.filter.module,
              path: q.filter.modulePath,
              limit: q.pagination?.limit,
              ...(q.dateSort ? { dateSort: q.dateSort } : {}),
              ...(q.filter.contextId ? { parentContextId: q.filter.contextId } : {}),
              ...(q.filter.recordId ? { recordId: q.filter.recordId } : {}),
              ...(q.pagination?.cursor !== undefined ? { cursor: q.pagination.cursor } : {}),
            },
            () => {},
          );
          return { status: { code: 200 }, records: (res.records ?? []).map(wrapDwnRecord), cursor: res.cursor };
        },
      },
    },
  } as unknown as Enbox;
}

/** Confidential `MemoryMcpDataStore` reading live through `ConfidentialDwnBackend` (`briand-private/v1`). */
export class ConfidentialMcpDataStore implements MemoryMcpDataStore {
  private readonly enboxShim: Enbox;

  constructor(
    private readonly options: {
      ownerDid: string;
      getConnectorEntry: () => ConnectorRegistrationEntry | undefined;
      dwnBackend: Pick<ConfidentialDwnBackend, 'execute'>;
      staging: ConfidentialMcpRamStaging;
    },
  ) {
    this.enboxShim = createDwnEnboxReadShim(options.ownerDid, options.dwnBackend);
  }

  private requireActiveEntry(): ConnectorRegistrationEntry {
    const entry = this.options.getConnectorEntry();
    if (!entry || entry.ownerDid !== this.options.ownerDid || entry.revokedAt) {
      throw new MemoryMcpError('Connector registration is missing or revoked.', 401, 'REVOKED');
    }
    return entry;
  }

  private hasVaultProtocol(entry: ConnectorRegistrationEntry): boolean {
    return (
      entry.allowedProtocols.includes(BRIAND_PRIVATE_PROTOCOL_URI) ||
      entry.allowedProtocols.includes(BRIAND_PROTOCOL_URI)
    );
  }

  private async queryPrivatePath(
    path: 'memory' | 'purge',
    maxRecords: number,
  ): Promise<{ records: BackgroundDataRecord[]; complete: boolean }> {
    const collected: BackgroundDataRecord[] = [];
    const seenCursors = new Set<string>();
    let cursor: unknown;
    do {
      const res = await this.options.dwnBackend.execute(
        {
          operation: 'query',
          module: BRIAND_PRIVATE_PROTOCOL_URI,
          path,
          dateSort: 'createdDescending',
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        },
        () => {},
      );
      for (const rec of res.records ?? []) {
        if (collected.length >= maxRecords) return { records: collected, complete: false };
        collected.push(rec);
      }
      const nextCursor = res.cursor;
      if (nextCursor !== undefined) {
        const cursorKey = canonicalJson(nextCursor);
        if (seenCursors.has(cursorKey)) {
          return { records: collected, complete: false };
        }
        seenCursors.add(cursorKey);
      }
      cursor = nextCursor;
    } while (cursor !== undefined);
    return { records: collected, complete: true };
  }

  async listMemoriesWithCoverage(): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
    const entry = this.requireActiveEntry();
    if (!this.hasVaultProtocol(entry) || entry.allowedMemoryScopes.length === 0) {
      return { memories: [], complete: true };
    }
    const { records, complete } = await this.queryPrivatePath('memory', 1000);
    return {
      memories: records.map(rec =>
        normalizeMemoryRecord({ ...(rec.data as unknown as Omit<MemoryRecord, 'id'>), id: rec.id }),
      ),
      complete,
    };
  }

  async listPurgedDigestsWithCoverage(): Promise<{
    digests: ReadonlySet<string>;
    complete: boolean;
    dataAuthorized: boolean;
  }> {
    const entry = this.requireActiveEntry();
    if (!this.hasVaultProtocol(entry)) return { digests: new Set(), complete: false, dataAuthorized: false };
    const { records, complete } = await this.queryPrivatePath('purge', 5000);
    const rows = records.flatMap(rec => (isRecord(rec.data) ? [{ data: rec.data }] : []));
    return { digests: suppressedDigestsFromPurgeRows(rows), complete, dataAuthorized: true };
  }

  async querySessionsPage(
    input: {
      conversationId?: string;
      state?: McpSessionsPageState;
      maxConversations?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<McpSessionsPageResult> {
    const entry = this.requireActiveEntry();
    if (
      !this.hasVaultProtocol(entry) ||
      (!entry.allowedMemoryScopes.includes('*') && !entry.allowedMemoryScopes.includes('session'))
    ) {
      return { sessions: [], hasMore: false, coverage: 'complete' };
    }
    return querySessionsPageFromEnbox(this.enboxShim, { ...input, protocolUri: BRIAND_PRIVATE_PROTOCOL_URI });
  }

  async readProfile(): Promise<McpConnectedProfile | undefined> {
    const entry = this.requireActiveEntry();
    if (!entry.allowedProtocols.includes(PROFILE_PROTOCOL_URI)) return undefined;
    try {
      return await queryProfileFromEnbox(this.enboxShim);
    } catch (err) {
      if (isPermissionError(err)) return undefined;
      throw err;
    }
  }

  checkIdempotencyBatch = (input: Parameters<NonNullable<MemoryMcpDataStore['checkIdempotencyBatch']>>[0]) =>
    this.options.staging.checkIdempotencyBatch(this.options.ownerDid, input);
  putSearchHandle = (input: Parameters<NonNullable<MemoryMcpDataStore['putSearchHandle']>>[0]) =>
    this.options.staging.putSearchHandle(input);
  getSearchHandle = (input: Parameters<NonNullable<MemoryMcpDataStore['getSearchHandle']>>[0]) =>
    this.options.staging.getSearchHandle(input);
}
