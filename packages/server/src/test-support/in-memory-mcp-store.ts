import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  buildConnectorSpiffeId,
  connectorLineageGeneration,
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  ownerDidHash,
} from '@briand/shared/capability-contract';
import type { MemoryRecord } from '@briand/shared/memory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import type { BackgroundDwnStore } from '../background-dwn-store.js';
import { BackgroundJobRunner } from '../background-job-runner.js';
import { BackgroundJobLedger } from '../background-jobs.js';
import { BackgroundWorkspace, type ConnectorAccess, type WorkspaceCoordinator } from '../background-workspace.js';
import { MemoryMcpServer } from '../mcp/server/index.js';
import {
  computeSearchHandle,
  type McpModuleRecord,
  type McpSessionRecord,
  type McpSessionsPageResult,
  type McpSessionsPageState,
  type MemoryMcpDataStore,
  normalizeSearchHandleTarget,
  type SearchRecordHandleTarget,
} from '../mcp/server/types.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import { SAFETY_POLICY_VERSION, type SafetyChecker } from '../safety-classifier.js';
import { createWorkspaceTestEnv } from './background-workspace-harness.js';

export const DEFAULT_TEST_MASTER_KEY = 'mcp-test-harness-master-key-32-bytes-ok!';

export class InMemoryMcpStore implements MemoryMcpDataStore {
  readonly memories: MemoryRecord[] = [];
  readonly purgedDigests = new Set<string>();
  readonly sessions: McpSessionRecord[] = [];
  readonly moduleRecords: McpModuleRecord[] = [];
  profile?: McpConnectedProfile;
  private readonly batchKeys = new Map<string, { payloadDigest: string; result?: Record<string, unknown> }>();
  private readonly searchHandles = new Map<string, SearchRecordHandleTarget>();
  private readonly handleSecret = randomBytes(32);

  constructor(initial?: {
    memories?: MemoryRecord[];
    purgedDigests?: Iterable<string>;
    sessions?: McpSessionRecord[];
    moduleRecords?: McpModuleRecord[];
    profile?: McpConnectedProfile;
  }) {
    if (initial?.memories) this.memories.push(...structuredClone(initial.memories));
    if (initial?.purgedDigests) {
      for (const d of initial.purgedDigests) this.purgedDigests.add(d);
    }
    if (initial?.sessions) this.sessions.push(...structuredClone(initial.sessions));
    if (initial?.moduleRecords) this.moduleRecords.push(...structuredClone(initial.moduleRecords));
    if (initial?.profile) this.profile = structuredClone(initial.profile);
  }

  async readProfile(): Promise<McpConnectedProfile | undefined> {
    return this.profile ? structuredClone(this.profile) : undefined;
  }

  async listMemoriesWithCoverage(): Promise<{ memories: MemoryRecord[]; complete: boolean }> {
    return { memories: structuredClone(this.memories), complete: true };
  }

  checkIdempotencyBatch(input: {
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> } {
    const key = `${input.actorSpiffeId}\0${input.grantGeneration}\0${input.operation}\0${input.idempotencyKey}`;
    const existing = this.batchKeys.get(key);
    if (existing) {
      if (existing.payloadDigest !== input.payloadDigest) return { conflict: true };
      return { conflict: false, ...(existing.result ? { existingResult: structuredClone(existing.result) } : {}) };
    }
    if (input.result !== undefined) {
      this.batchKeys.set(key, { payloadDigest: input.payloadDigest, result: structuredClone(input.result) });
    }
    return { conflict: false };
  }

  async listPurgedDigestsWithCoverage(): Promise<{
    digests: ReadonlySet<string>;
    complete: boolean;
    dataAuthorized: boolean;
  }> {
    return { digests: new Set(this.purgedDigests), complete: true, dataAuthorized: true };
  }

  async querySessionsPage(
    input: {
      conversationId?: string;
      state?: McpSessionsPageState;
      maxConversations?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<McpSessionsPageResult> {
    if (input.conversationId) {
      const found = this.sessions.find(s => s.id === input.conversationId);
      return {
        sessions: found ? [structuredClone(found)] : [],
        hasMore: false,
        coverage: 'complete',
      };
    }
    const max = Math.max(1, Math.min(input.maxConversations ?? 100, 200));
    const overflow = input.state?.overflow ?? [];
    if (overflow.length > 0) {
      const taken = overflow.slice(0, max);
      const rest = overflow.slice(taken.length);
      const hasMore = rest.length > 0 || input.state?.providerCursor !== undefined;
      return {
        sessions: structuredClone(taken),
        hasMore,
        coverage: hasMore ? 'partial' : 'complete',
        ...(hasMore
          ? {
              nextState: {
                ...(input.state?.providerCursor !== undefined ? { providerCursor: input.state.providerCursor } : {}),
                overflow: structuredClone(rest),
              },
            }
          : {}),
      };
    }
    const offset = typeof input.state?.providerCursor === 'number' ? input.state.providerCursor : 0;
    const slice = this.sessions.slice(offset, offset + max);
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < this.sessions.length;
    return {
      sessions: structuredClone(slice),
      hasMore,
      coverage: hasMore ? 'partial' : 'complete',
      ...(hasMore ? { nextState: { providerCursor: nextOffset, overflow: [] } } : {}),
    };
  }

  putSearchHandle(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string {
    const normalized = normalizeSearchHandleTarget(input.target);
    if (!normalized) throw new Error('Invalid search handle target.');
    const handle = computeSearchHandle(this.handleSecret, input.ownerDid, input.connectorEntryId, normalized);
    this.searchHandles.set(`${input.ownerDid}\0${input.connectorEntryId}\0${handle}`, normalized);
    return handle;
  }

  getSearchHandle(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined {
    const hit = this.searchHandles.get(`${input.ownerDid}\0${input.connectorEntryId}\0${input.handle.trim()}`);
    return hit ? structuredClone(hit) : undefined;
  }
}

export async function createDefaultLocalConnectorEntry(input: {
  ownerDid: string;
  clientId: string;
  displayName?: string;
  allowedProtocols?: string[];
  moduleAccess?: Record<string, 'read' | 'write'>;
  allowedMemoryScopes?: ConnectorMemoryScope[];
  grantedScopes?: string[];
}): Promise<ConnectorRegistrationEntry> {
  const hash = await ownerDidHash(input.ownerDid);
  const nowIso = new Date().toISOString();
  return {
    entryId: `local-conn-${input.clientId}`,
    ownerDid: input.ownerDid,
    spiffeId: buildConnectorSpiffeId(hash, input.clientId),
    clientId: input.clientId,
    displayName: input.displayName || input.clientId,
    allowedProtocols: input.allowedProtocols ?? [BRIAND_PROTOCOL_URI],
    ...(input.moduleAccess ? { moduleAccess: input.moduleAccess } : {}),
    allowedMemoryScopes: input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
    ...(input.grantedScopes ? { grantedScopes: input.grantedScopes } : {}),
    grantGeneration: 1,
    defaultTtlSeconds: 300,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function createMockSafety(
  shouldBlock: (serialized: string, content: unknown) => boolean | Promise<boolean> = () => false,
  reason = 'blocked',
): SafetyChecker {
  return {
    async check(input) {
      const blocked = await shouldBlock(JSON.stringify(input.content), input.content);
      return {
        allowed: !blocked,
        ...(blocked ? { reason } : {}),
        categories: blocked ? ['prompt-injection'] : [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model: 'test-safety',
        version: SAFETY_POLICY_VERSION,
        durationMs: 1,
      };
    },
  };
}

/** Pure in-memory connector grant registry replacing legacy OAuthIssuer in MCP engine unit tests. */
export class InMemoryConnectorRegistry implements ConnectorAccess {
  private readonly entries = new Map<string, ConnectorRegistrationEntry>();
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? Date.now;
  }

  async upsertConnectorEntry(input: {
    ownerDid: string;
    clientId: string;
    displayName?: string;
    allowedProtocols?: string[];
    moduleAccess?: Record<string, 'read' | 'write'>;
    allowedMemoryScopes?: ConnectorMemoryScope[];
    grantedScopes?: string[];
  }): Promise<ConnectorRegistrationEntry> {
    const existing = [...this.entries.values()].find(
      e => e.ownerDid === input.ownerDid && e.clientId === input.clientId && !e.revokedAt,
    );
    const hash = await ownerDidHash(input.ownerDid);
    const nowIso = new Date(this.now()).toISOString();
    if (existing) {
      const nextGen = existing.grantGeneration + 1;
      const updated: ConnectorRegistrationEntry = {
        ...existing,
        displayName: input.displayName ?? existing.displayName,
        allowedProtocols: input.allowedProtocols ?? existing.allowedProtocols,
        ...(input.moduleAccess ? { moduleAccess: { ...input.moduleAccess } } : { moduleAccess: undefined }),
        allowedMemoryScopes: input.allowedMemoryScopes ?? existing.allowedMemoryScopes,
        ...(input.grantedScopes !== undefined ? { grantedScopes: [...input.grantedScopes] } : {}),
        grantGeneration: nextGen,
        lineageGeneration: nextGen,
        updatedAt: nowIso,
      };
      this.entries.set(updated.entryId, updated);
      return structuredClone(updated);
    }
    const entry: ConnectorRegistrationEntry = {
      entryId: `conn-${input.clientId}-${randomBytes(4).toString('hex')}`,
      ownerDid: input.ownerDid,
      spiffeId: buildConnectorSpiffeId(hash, input.clientId),
      clientId: input.clientId,
      displayName: input.displayName ?? input.clientId,
      allowedProtocols: input.allowedProtocols ?? [BRIAND_PROTOCOL_URI],
      ...(input.moduleAccess ? { moduleAccess: { ...input.moduleAccess } } : {}),
      allowedMemoryScopes: input.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
      ...(input.grantedScopes !== undefined ? { grantedScopes: [...input.grantedScopes] } : {}),
      grantGeneration: 1,
      lineageGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.entries.set(entry.entryId, entry);
    return structuredClone(entry);
  }

  getConnectorById(entryId: string): ConnectorRegistrationEntry | undefined {
    const entry = this.entries.get(entryId);
    return entry ? structuredClone(entry) : undefined;
  }

  listConnectorsForOwner(ownerDid: string): ConnectorRegistrationEntry[] {
    return [...this.entries.values()].filter(e => e.ownerDid === ownerDid).map(e => structuredClone(e));
  }

  revokeConnector(ownerDid: string, entryId: string): ConnectorRegistrationEntry | undefined {
    const entry = this.entries.get(entryId);
    if (!entry || entry.ownerDid !== ownerDid) return undefined;
    const revoked = {
      ...entry,
      revokedAt: new Date(this.now()).toISOString(),
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.entries.set(entryId, revoked);
    return structuredClone(revoked);
  }

  revokeConnectorModule(ownerDid: string, entryId: string, moduleUri: string): ConnectorRegistrationEntry | undefined {
    const entry = this.entries.get(entryId);
    if (!entry || entry.ownerDid !== ownerDid || entry.revokedAt) return undefined;
    const nextAccess = { ...(entry.moduleAccess ?? {}) };
    delete nextAccess[moduleUri];
    const updated: ConnectorRegistrationEntry = {
      ...entry,
      moduleAccess: nextAccess,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.entries.set(entryId, updated);
    return structuredClone(updated);
  }

  connectorModuleAccess(
    owner: string,
    actor: string,
    generation: number,
    module: string,
  ): { name: string; read: boolean; write: boolean; grantedScopes?: string[] } | undefined {
    const entry = [...this.entries.values()].find(
      e =>
        e.ownerDid === owner &&
        e.spiffeId === actor &&
        !e.revokedAt &&
        (connectorLineageGeneration(e) === generation || e.grantGeneration === generation),
    );
    if (!entry) return undefined;
    const level = entry.moduleAccess?.[module];
    const inAllowed = entry.allowedProtocols.includes(module);
    return {
      name: entry.displayName,
      read: Boolean(level || inAllowed),
      write: level === 'write',
      grantedScopes: entry.grantedScopes,
    };
  }

  approveConnectorModules(
    owner: string,
    actor: string,
    generation: number,
    modules: string[],
    access: 'read' | 'write',
  ): void {
    const entry = [...this.entries.values()].find(
      e =>
        e.ownerDid === owner &&
        e.spiffeId === actor &&
        !e.revokedAt &&
        (connectorLineageGeneration(e) === generation || e.grantGeneration === generation),
    );
    if (!entry) return;
    const nextAccess = { ...(entry.moduleAccess ?? {}) };
    for (const uri of modules) {
      if (access === 'write' || nextAccess[uri] !== 'write') {
        nextAccess[uri] = access;
      }
    }
    this.entries.set(entry.entryId, {
      ...entry,
      moduleAccess: nextAccess,
      updatedAt: new Date(this.now()).toISOString(),
    });
  }
}

export function createStubBackgroundWorkspace(options?: {
  secret?: string;
  now?: () => number;
  onSubmit?: (job: BackgroundJob, input: unknown, deduplicated: boolean) => void;
}): {
  workspace: BackgroundWorkspace;
  ledger: BackgroundJobLedger;
  close: () => void;
} {
  const ledger = new BackgroundJobLedger({
    path: ':memory:',
    secret: options?.secret ?? DEFAULT_TEST_MASTER_KEY,
    ...(options?.now ? { now: options.now } : {}),
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 60_000 });
  const workspace = {
    coordinator: {
      jobs: ledger,
      jobRunner: {
        tick: () => {},
        cancel: (ownerDid: string, jobId: string) => runner.cancel(ownerDid, jobId),
        close: () => runner.close(),
      },
    },
    submit(
      ownerDid: string,
      kind: BackgroundJobKind,
      input: unknown,
      requestId: string,
      origin?: BackgroundJob['origin'],
      parentId?: string,
    ): BackgroundJob {
      const idempotencyKey = `${kind}:${requestId}`;
      const existing = ledger.findByIdempotencyKey(ownerDid, idempotencyKey);
      const job = ledger.enqueue({
        ownerDid,
        kind,
        title: kind,
        input,
        idempotencyKey,
        origin,
        parentId,
      });
      options?.onSubmit?.(job, input, Boolean(existing));
      return job;
    },
  } as unknown as BackgroundWorkspace;
  return {
    workspace,
    ledger,
    close: () => {
      void runner.close();
      ledger.close();
    },
  };
}

export function createInMemoryBackgroundWorkspace(
  store: InMemoryMcpStore,
  options?: {
    entry?: ConnectorRegistrationEntry | (() => ConnectorRegistrationEntry | undefined);
    semanticIndex?: MemorySemanticIndex;
    now?: () => number;
  },
): { workspace: BackgroundWorkspace; ledger: BackgroundJobLedger; close: () => void } {
  const resolveEntry = () => (typeof options?.entry === 'function' ? options.entry() : options?.entry);
  const ledger = new BackgroundJobLedger({
    path: ':memory:',
    secret: DEFAULT_TEST_MASTER_KEY,
    ...(options?.now ? { now: options.now } : {}),
  });
  const runner = new BackgroundJobRunner(ledger, { pollMs: 60_000 });
  const toRow = (r: McpModuleRecord) => ({
    id: r.id,
    path: r.path,
    data: structuredClone(r.data),
    updatedAt: r.updatedAt,
    parentContextId: r.parentContextId,
    dataCid: r.dataCid,
  });
  const matches = (r: McpModuleRecord, req: { module: string; path?: string; parentContextId?: string }) =>
    r.protocol === req.module &&
    (!req.path || r.path === req.path) &&
    (!req.parentContextId || r.parentContextId === req.parentContextId);
  const coordinator = {
    jobs: ledger,
    jobRunner: runner,
    executeBackgroundData: async (_owner: string, req: BackgroundDataOperation) => {
      if (req.operation === 'read-record') {
        const hit = store.moduleRecords.find(r => r.id === req.recordId && matches(r, req));
        return hit ? { record: toRow(hit) } : {};
      }
      if (req.operation === 'query') {
        const rows = store.moduleRecords.filter(r => matches(r, req));
        const offset = typeof req.cursor === 'number' ? req.cursor : 0;
        const slice = rows.slice(offset, offset + Math.max(1, req.limit ?? 50));
        const nextOffset = offset + slice.length;
        return { records: slice.map(toRow), ...(nextOffset < rows.length ? { cursor: nextOffset } : {}) };
      }
      return {};
    },
    appArtifact: async () => {
      throw new Error('appArtifact unused');
    },
    purgeOwner: async () => ({ ok: true as const, forgottenCount: 0, forgottenJobIds: [] }),
  } as unknown as WorkspaceCoordinator;
  const workspace = new BackgroundWorkspace(coordinator, {
    semanticIndex: options?.semanticIndex,
    now: options?.now,
    connectorAccess: {
      approveConnectorModules: () => undefined,
      connectorModuleAccess: (_owner, _actorId, _lineage, module) => {
        const entry = resolveEntry();
        const access = entry?.moduleAccess?.[module];
        return {
          name: entry?.displayName ?? 'Test Client',
          read: Boolean(access),
          write: access === 'write',
          grantedScopes: entry?.grantedScopes,
        };
      },
    },
  });
  return {
    workspace,
    ledger,
    close: () => {
      void runner.close();
      ledger.close();
    },
  };
}

export async function createInMemoryMcpTestContext(options?: {
  ownerDid?: string;
  clientId?: string;
  displayName?: string;
  allowedProtocols?: string[];
  moduleAccess?: Record<string, 'read' | 'write'>;
  allowedMemoryScopes?: ConnectorMemoryScope[];
  grantedScopes?: string[];
  memories?: MemoryRecord[];
  purgedDigests?: Iterable<string>;
  sessions?: McpSessionRecord[];
  moduleRecords?: McpModuleRecord[];
  profile?: McpConnectedProfile;
  background?: 'none' | 'stub' | 'in-memory' | BackgroundWorkspace;
  withRegistry?: boolean;
  semanticIndex?: MemorySemanticIndex;
  safety?: SafetyChecker;
  siteOrigin?: string;
  versionSecret?: string;
  production?: boolean;
  maxWritesPerMinute?: number;
  searchBudgetMs?: number;
  now?: () => number;
  onSubmit?: (job: BackgroundJob, input: unknown, deduplicated: boolean) => void;
}) {
  const ownerDid = options?.ownerDid ?? 'did:jwk:mcp-test-owner';
  const clientId = options?.clientId ?? 'mcp-test-client';
  const store = new InMemoryMcpStore({
    memories: options?.memories,
    purgedDigests: options?.purgedDigests,
    sessions: options?.sessions,
    moduleRecords: options?.moduleRecords,
    profile: options?.profile,
  });

  let grants: InMemoryConnectorRegistry | undefined;
  let currentEntry: ConnectorRegistrationEntry;
  if (options?.withRegistry) {
    grants = new InMemoryConnectorRegistry({ now: options.now });
    currentEntry = await grants.upsertConnectorEntry({
      ownerDid,
      clientId,
      displayName: options.displayName ?? clientId,
      allowedProtocols: options.allowedProtocols ?? [BRIAND_PROTOCOL_URI],
      moduleAccess: options.moduleAccess,
      allowedMemoryScopes: options.allowedMemoryScopes ?? ['*'],
      grantedScopes: options.grantedScopes,
    });
  } else {
    currentEntry = await createDefaultLocalConnectorEntry({
      ownerDid,
      clientId,
      displayName: options?.displayName,
      allowedProtocols: options?.allowedProtocols,
      moduleAccess: options?.moduleAccess,
      allowedMemoryScopes: options?.allowedMemoryScopes,
      grantedScopes: options?.grantedScopes,
    });
  }

  const getEntry = () => (grants ? grants.getConnectorById(currentEntry.entryId) : currentEntry);
  const bgMode = options?.background ?? 'in-memory';
  const bg =
    bgMode === 'stub'
      ? createStubBackgroundWorkspace({ now: options?.now, onSubmit: options?.onSubmit })
      : bgMode === 'in-memory'
        ? createInMemoryBackgroundWorkspace(store, {
            entry: getEntry,
            semanticIndex: options?.semanticIndex,
            now: options?.now,
          })
        : undefined;
  const workspace = bg ? bg.workspace : typeof bgMode === 'object' ? bgMode : undefined;
  const mcp = new MemoryMcpServer({
    ownerDid,
    connectorEntry: getEntry,
    store,
    background: workspace,
    semanticIndex: options?.semanticIndex,
    safety: options?.safety,
    siteOrigin: options?.siteOrigin,
    versionSecret: options?.versionSecret,
    production: options?.production,
    maxWritesPerMinute: options?.maxWritesPerMinute,
    searchBudgetMs: options?.searchBudgetMs,
    now: options?.now,
  });

  return {
    ownerDid,
    store,
    entry: currentEntry,
    setEntry(next: ConnectorRegistrationEntry) {
      currentEntry = next;
    },
    grants,
    bg,
    mcp,
    close() {
      bg?.close();
    },
  };
}

export async function createMcpBackgroundHarness(options?: {
  prefix?: string;
  startWithoutStock?: boolean;
  clientId?: string;
  displayName?: string;
  allowedProtocols?: string[];
  grantedScopes?: string[];
  siteOrigin?: string;
  versionSecret?: string;
  pollMs?: number;
  now?: () => number;
  executeBackgroundDataWrapper?: (
    req: BackgroundDataOperation,
    next: () => Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>,
  ) => Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>;
  store?: MemoryMcpDataStore;
  startWorkspace?: boolean;
}) {
  const prefix = options?.prefix ?? 'mcp-bg';
  let env!: Awaited<ReturnType<typeof createWorkspaceTestEnv>>;
  env = await createWorkspaceTestEnv({
    prefix,
    startWithoutStock: options?.startWithoutStock,
    pollMs: options?.pollMs,
    now: options?.now,
    executeBackgroundData: async (account, req, opts, fallback) => {
      assert.equal(account, env.owner);
      const exec = () => fallback(req, opts) as Promise<Awaited<ReturnType<BackgroundDwnStore['execute']>>>;
      return options?.executeBackgroundDataWrapper ? options.executeBackgroundDataWrapper(req, exec) : exec();
    },
  });
  const grants = new InMemoryConnectorRegistry({ now: options?.now });
  const entry = await grants.upsertConnectorEntry({
    ownerDid: env.owner,
    clientId: options?.clientId ?? `${prefix}-client`,
    displayName: options?.displayName ?? 'MCP Test Client',
    allowedProtocols: options?.allowedProtocols ?? [],
    allowedMemoryScopes: ['*'],
    grantedScopes: options?.grantedScopes,
  });
  const workspace = new BackgroundWorkspace(env.coordinator, { connectorAccess: grants });
  if (options?.startWorkspace !== false) workspace.start();
  const versionSecret =
    options?.versionSecret ??
    createHmac('sha256', DEFAULT_TEST_MASTER_KEY).update(`briand-mcp-version-v1:${env.owner}`).digest('hex');
  const mcp = new MemoryMcpServer({
    ownerDid: env.owner,
    connectorEntry: () => grants.getConnectorById(entry.entryId),
    background: workspace,
    store: options?.store ?? new InMemoryMcpStore(),
    siteOrigin: options?.siteOrigin ?? 'https://briand.example',
    versionSecret,
    now: options?.now,
  });
  return {
    f: env.f,
    owner: env.owner,
    dwn: env.dwn,
    ledger: env.ledger,
    runner: env.runner,
    coordinator: env.coordinator,
    grants,
    workspace,
    entry,
    mcp,
    versionSecret,
    async close() {
      await env.cleanup();
    },
  };
}
