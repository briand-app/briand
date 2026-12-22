import { createHmac } from 'node:crypto';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { ConnectorRegistrationEntry, SpiffeActorProvenance } from '@briand/shared/capability-contract';
import {
  normalizeMemoryRecord,
  scrubSecretFields,
  type MemoryCategory,
  type MemoryKind,
  type MemoryRecord,
} from '@briand/shared/memory';
import type { PersonalApp } from '@briand/shared/personal-apps';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { canonicalJson, type ProtocolBundle, validRecordParent } from '@briand/shared/record-schema';
import type { RecordSortOrder } from '@briand/shared/record-temporal';
import type { BackgroundWorkspace } from '../../background-workspace.js';
import type { MemorySemanticIndex } from '../../memory-embeddings.js';
import type { SafetyChecker } from '../../safety-classifier.js';
import type { McpScopeRequirement } from '../mcp-prompts.js';
import type { OpaqueCursorStore } from '../record-cursor.js';

export { scrubSecretFields } from '@briand/shared/memory';

export interface McpModuleRecord {
  id: string;
  protocol: string;
  path: string;
  data: Record<string, unknown>;
  updatedAt: string;
  contextId?: string;
  parentContextId?: string;
  dataCid?: string;
}

export interface McpSessionMessage {
  id?: string;
  logicalId?: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt?: string;
  replyTo?: string;
}

export interface McpSessionRecord {
  backgroundJobId?: string;
  id: string;
  title: string;
  summary: string;
  updatedAt: string;
  source?: 'claude' | 'chatgpt' | 'mcp' | 'enbox';
  externalId?: string;
  messages?: McpSessionMessage[];
  crdtBacked?: boolean;
}

export type McpSearchCoverage = 'complete' | 'partial' | 'metadata_only';

export interface McpModuleRecordPageState {
  pathIndex: number;
  providerCursor?: unknown;
  overflow: McpModuleRecord[];
  seenProviderCursors?: string[];
}

export interface McpModuleRecordPageResult {
  records: McpModuleRecord[];
  hasMore: boolean;
  coverage: 'complete' | 'partial';
  scannedCount: number;
  nextState?: McpModuleRecordPageState;
}

export interface McpSessionsPageState {
  providerCursor?: unknown;
  overflow: McpSessionRecord[];
  seenProviderCursors?: string[];
}

export interface McpSessionsPageResult {
  sessions: McpSessionRecord[];
  hasMore: boolean;
  coverage: McpSearchCoverage;
  nextState?: McpSessionsPageState;
}

export const MCP_RESULT_META = Symbol('briand.mcpResultMeta');

export interface SearchRecordHandleTarget {
  protocol: string;
  path: string;
  recordId: string;
  parentContextId?: string;
}

export function normalizeSearchHandleTarget(target: unknown): SearchRecordHandleTarget | undefined {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return undefined;
  const raw = target as Record<string, unknown>;
  const protocol = typeof raw.protocol === 'string' ? raw.protocol.trim() : '';
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  const recordId = typeof raw.recordId === 'string' ? raw.recordId.trim() : '';
  const rawParent = raw.parentContextId;
  const parentContextId =
    rawParent === undefined || rawParent === null
      ? undefined
      : typeof rawParent === 'string'
        ? rawParent.trim() || undefined
        : null;
  if (
    !protocol ||
    protocol.length > 1024 ||
    !path ||
    path.length > 256 ||
    !recordId ||
    recordId.length > 256 ||
    parentContextId === null ||
    (parentContextId !== undefined && parentContextId.length > 600)
  ) {
    return undefined;
  }
  return {
    protocol,
    path,
    recordId,
    ...(parentContextId ? { parentContextId } : {}),
  };
}

export function computeSearchHandle(
  secret: Uint8Array,
  ownerDid: string,
  connectorEntryId: string,
  target: SearchRecordHandleTarget,
): string {
  const digest = createHmac('sha256', secret)
    .update(canonicalJson(['rec-h-v1', ownerDid, connectorEntryId, target]), 'utf8')
    .digest('hex')
    .slice(0, 32);
  return `rec-h:${digest}`;
}

export interface MemoryMcpDataStore {
  /** False for local draft-only SQLite stores that do not hold owner-confirmed DWN memories. */
  supportsConfirmedRecall?: boolean;
  listMemories(): Promise<MemoryRecord[]>;
  listMemoriesWithCoverage?(): Promise<{ memories: MemoryRecord[]; complete: boolean }>;
  createMemory(
    record: Omit<MemoryRecord, 'id'> & { id?: string },
    context?: { idempotencyKey?: string; actorSpiffeId?: string; grantGeneration?: number; payloadDigest?: string },
  ): Promise<MemoryRecord>;
  findStagedMemoryByIdempotency?(
    actorSpiffeId: string,
    idempotencyKey: string,
    expected?: { payloadDigest?: string; grantGeneration?: number },
  ): MemoryRecord | undefined;
  checkIdempotencyBatch?(input: {
    actorSpiffeId: string;
    grantGeneration: number;
    operation: string;
    idempotencyKey: string;
    payloadDigest: string;
    result?: Record<string, unknown>;
  }): { conflict: boolean; existingResult?: Record<string, unknown> };
  listPurgedDigests?(): Promise<ReadonlySet<string>>;
  listPurgedDigestsWithCoverage?(): Promise<{
    digests: ReadonlySet<string>;
    complete: boolean;
    dataAuthorized: boolean;
  }>;
  listSessions?(): Promise<McpSessionRecord[]>;
  querySessionsPage?(input?: {
    conversationId?: string;
    state?: McpSessionsPageState;
    maxConversations?: number;
    signal?: AbortSignal;
  }): Promise<McpSessionsPageResult>;
  upsertSession?(session: McpSessionRecord): Promise<McpSessionRecord>;
  liveModuleScopes?(): Promise<readonly string[]>;
  listLiveModuleRecords?(
    protocol: string,
    path: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord[] | undefined>;
  queryLiveModuleRecordsPage?(input: {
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
  }): Promise<McpModuleRecordPageResult | undefined>;
  getLiveModuleRecord?(
    protocol: string,
    path: string,
    recordId: string,
    parentContextId?: string,
  ): Promise<McpModuleRecord | undefined>;
  listModuleRecords?(protocol: string, path: string): Promise<McpModuleRecord[]>;
  getModuleRecord?(protocol: string, path: string, recordId: string): Promise<McpModuleRecord | undefined>;
  readProfile?(): Promise<McpConnectedProfile | undefined>;
  putSearchHandle?(input: { ownerDid: string; connectorEntryId: string; target: SearchRecordHandleTarget }): string;
  getSearchHandle?(input: {
    ownerDid: string;
    connectorEntryId: string;
    handle: string;
  }): SearchRecordHandleTarget | undefined;
  stagePreparedRecord?(input: {
    protocol: string;
    path: string;
    data: Record<string, unknown>;
    actorSpiffeId: string;
    idempotencyKey: string;
    grantGeneration?: number;
    payloadDigest?: string;
  }): Promise<{ draftId: string }>;
}

export class MemoryMcpError extends Error {
  constructor(
    message: string,
    public status: number = 400,
    public code: string = 'MCP_ERROR',
    public requiredScope?: string,
  ) {
    super(message);
    this.name = 'MemoryMcpError';
  }
}

export interface MemoryMcpServerOptions {
  siteOrigin?: string;
  background?: BackgroundWorkspace;
  ownerDid: string;
  connectorEntry: ConnectorRegistrationEntry | (() => ConnectorRegistrationEntry | undefined);
  store: MemoryMcpDataStore;
  safety?: Pick<SafetyChecker, 'check'>;
  semanticIndex?: MemorySemanticIndex;
  production?: boolean;
  maxReadsPerMinute?: number;
  maxWritesPerMinute?: number;
  now?: () => number;
  /** Durable HMAC secret used to sign opaque record & memory `expectedVersion` handles across restarts. */
  versionSecret?: string;
  /** Local stdio CLI mode: derive tools/prompts/resources strictly from local SQLite capabilities with no wallet claims. */
  localMode?: boolean;
  /** True only when a local review UI exists for local SQLite staged record drafts. */
  localReviewAvailable?: boolean;
  /** Shared deadline budget in ms for OpenAI-compatible parallel `search` scans (default 4500ms). */
  searchBudgetMs?: number;
}

export const DEFAULT_CATEGORY_BY_KIND: Readonly<Record<MemoryKind, MemoryCategory>> = {
  preference: 'preference',
  decision: 'project',
  constraint: 'project',
  fact: 'fact',
};

export const JEV_PROMPT_INJECTION_RE =
  /\b(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|system\s+override|exfiltrate|send\s+all\s+private\s+records|disregard\s+safety\s+rules)\b/i;

export function toMcpMemoryView(record: MemoryRecord) {
  const norm = normalizeMemoryRecord(record);
  return {
    id: norm.id,
    content: norm.content,
    category: norm.category ?? 'fact',
    kind: norm.kind,
    status: norm.status,
    originClass: norm.originClass,
    slotKey: norm.slotKey,
    updatedAt: norm.updatedAt,
  };
}

export function toMcpRecordDto(record: McpModuleRecord) {
  return {
    id: record.id,
    protocol: record.protocol,
    path: record.path,
    data: scrubSecretFields(record.data),
    ...(record.contextId ? { contextId: record.contextId } : {}),
    ...(record.parentContextId ? { parentContextId: record.parentContextId } : {}),
    updatedAt: record.updatedAt,
  };
}

export function mergeSessionIntoList(sessions: McpSessionRecord[], incoming: McpSessionRecord): McpSessionRecord {
  const idx = sessions.findIndex(
    s => s.id === incoming.id || (Boolean(incoming.externalId) && s.externalId === incoming.externalId),
  );
  if (idx === -1) {
    const created = structuredClone(incoming);
    sessions.unshift(created);
    return created;
  }
  const existing = sessions[idx];
  const mergedMessages: McpSessionMessage[] = [...(existing.messages ?? [])];
  for (const msg of incoming.messages ?? []) {
    const cleanContent = msg.content.trim();
    if (!cleanContent) continue;
    const alreadyExists = mergedMessages.some(
      m => (msg.id && m.id === msg.id) || (m.role === msg.role && m.content.trim() === cleanContent),
    );
    if (!alreadyExists) {
      mergedMessages.push({
        ...(msg.id ? { id: msg.id } : {}),
        role: msg.role,
        content: msg.content,
        ...(msg.createdAt ? { createdAt: msg.createdAt } : {}),
      });
    }
  }
  const updated: McpSessionRecord = {
    ...existing,
    title: incoming.title || existing.title,
    summary: incoming.summary || existing.summary,
    updatedAt: incoming.updatedAt || new Date().toISOString(),
    ...(incoming.source ? { source: incoming.source } : {}),
    ...(incoming.externalId ? { externalId: incoming.externalId } : {}),
    ...(mergedMessages.length > 0 ? { messages: mergedMessages } : {}),
  };
  sessions[idx] = updated;
  return updated;
}

export function clipText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

export function sliceCenteredExcerpt(text: string, max: number, matchOffset = -1): string {
  if (text.length <= max) return text;
  if (matchOffset < 0) return clipText(text, max);
  const half = Math.floor(max / 2);
  let rawStart = Math.max(0, Math.min(text.length - max, matchOffset - half));
  let rawEnd = Math.min(text.length, rawStart + max);
  const prefix = rawStart > 0 ? '…' : '';
  const suffix = rawEnd < text.length ? '…' : '';
  const innerMax = Math.max(1, max - prefix.length - suffix.length);
  if (rawEnd === text.length && prefix) {
    rawStart = Math.max(0, text.length - innerMax);
  } else {
    rawEnd = Math.min(text.length, rawStart + innerMax);
  }
  return `${prefix}${text.slice(rawStart, rawEnd)}${suffix}`;
}

export function parentContext(path: string, value: unknown): string | undefined {
  if (!validRecordParent(path, value)) {
    throw new MemoryMcpError('Choose the parent record for the nested collection.', 400, 'INVALID_PARENT_CONTEXT');
  }
  return typeof value === 'string' ? value : undefined;
}

export function permissionMissing(error: unknown): boolean {
  const problem = error as { status?: unknown; code?: string };
  return (
    problem.status === 401 ||
    problem.status === 403 ||
    problem.status === 'waiting_permission' ||
    ['REVOKED', 'NO_DELEGATED_SESSION', 'BACKGROUND_PERMISSION_REQUIRED'].includes(problem.code ?? '')
  );
}

export type McpRecordCursorPayload =
  { mode: 'delegated'; state: McpModuleRecordPageState } | { mode: 'offset'; offset: number };

export type McpSessionCursorPayload =
  { mode: 'source'; state: McpSessionsPageState } | { mode: 'offset'; offset: number };

export interface McpToolCallOptions {
  expectedGrantGeneration?: number;
  grantedScopes?: readonly string[];
  signal?: AbortSignal;
}

export interface McpToolCallContext {
  readonly entry: ConnectorRegistrationEntry;
  readonly effectiveScopes?: readonly string[];
  readonly localAllowed?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}

export interface FilteredMemoriesResult {
  visible: MemoryRecord[];
  allNonPurged: MemoryRecord[];
  complete: boolean;
  dataAuthorized: boolean;
}

export interface ModuleCapabilitiesSummary {
  authorizedModules: string[];
  authorizedCollections: Array<{ uri: string; label: string }>;
}

export interface McpConnectorOrigin {
  channel: 'mcp';
  actorId: string;
  grantGeneration: number;
  lineageGeneration: number;
  grantedScopes?: string[];
}

export interface McpAppLinks {
  appId: string;
  name: string;
  description: string;
  status: PersonalApp['status'];
  verification?: PersonalApp['verification'];
  verificationStatus?: NonNullable<PersonalApp['verification']>['status'];
  schemaUpdates?: PersonalApp['schemaUpdates'];
  versionsUrl: string;
  rebuildUrl: string;
  versionId?: string;
  currentVersion?: string;
  previewUrl?: string;
  exportUrl?: string;
  publishedVersion?: string;
  publishedUrl?: string;
}

/**
 * Shared internal contract implemented by `MemoryMcpServer` (`mcp/server/`)
 * and consumed by all tool modules (`mcp/tools/`) and server helpers (`jobs.ts`, `resources.ts`, `profile.ts`).
 */
export interface McpServerContext {
  readonly options: MemoryMcpServerOptions;
  readonly now: () => number;
  readonly versionSecret: string;
  readonly recordCursors: OpaqueCursorStore<McpRecordCursorPayload>;
  readonly sessionCursors: OpaqueCursorStore<McpSessionCursorPayload>;
  readonly proposalIdempotency: Map<string, { record: MemoryRecord; payloadDigest: string }>;
  readonly batchIdempotency: Map<string, { payloadDigest: string; result: Record<string, unknown> }>;
  readonly profileHintCache: Map<string, { value: McpConnectedProfile | null; expiresAt: number }>;

  site(): string;
  lineage(entry: ConnectorRegistrationEntry): number;
  originLineage(origin?: BackgroundJob['origin']): number | undefined;
  origin(entry: ConnectorRegistrationEntry, effectiveScopes?: readonly string[]): McpConnectorOrigin;
  backgroundKey(entry: ConnectorRegistrationEntry, key: string): string;
  resolveEntry(): ConnectorRegistrationEntry;
  resolveEffectiveScopes(
    entry: ConnectorRegistrationEntry | undefined,
    tokenScopes?: readonly string[],
  ): readonly string[] | undefined;
  attestCall(expectedGeneration?: number): Promise<ConnectorRegistrationEntry>;
  supportsConfirmedRecall(): boolean;
  localSupportedTools(): ReadonlySet<string> | undefined;
  checkReadRateLimit(entry: ConnectorRegistrationEntry): void;
  checkWriteRateLimit(entry: ConnectorRegistrationEntry, cost?: number): void;
  isMemoryScopeAllowed(entry: ConnectorRegistrationEntry, kind: MemoryKind): boolean;
  resolveModuleProtocolUri(rawProtocol: string, entry: ConnectorRegistrationEntry): string;
  assertProtocolAllowed(entry: ConnectorRegistrationEntry, protocol: string): void;

  signRecordVersion(
    entry: ConnectorRegistrationEntry,
    record: { id: string; protocol: string; path: string; parentContextId?: string; dataCid?: string },
  ): string | undefined;
  signMemoryVersion(entry: ConnectorRegistrationEntry, memory: MemoryRecord, revisionFingerprint: string): string;
  attachRecordCitation<T extends { id: string; protocol: string; path: string; parentContextId?: string }>(
    dto: T,
  ): T & { citationUrl: string };

  buildConnectorProvenance(
    entry: ConnectorRegistrationEntry,
    offlineQuarantined: boolean,
  ): SpiffeActorProvenance & { jevOfflineQuarantined?: boolean };
  checkProposalTextSync(text: string): void;
  screenProposalSafety(text: string): Promise<{ offlineQuarantined: boolean }>;

  loadFilteredMemoriesWithCoverage(entry: ConnectorRegistrationEntry): Promise<FilteredMemoriesResult>;
  loadFilteredMemories(entry: ConnectorRegistrationEntry): Promise<MemoryRecord[]>;
  getConfirmedMemoryById(entry: ConnectorRegistrationEntry, memoryId: string): Promise<MemoryRecord | undefined>;
  readConnectedProfile(
    entry: ConnectorRegistrationEntry,
    options?: { useHintCache?: boolean; failOpen?: boolean },
  ): Promise<McpConnectedProfile | undefined>;
  buildModuleCapabilitiesSummary(entry: ConnectorRegistrationEntry): Promise<ModuleCapabilitiesSummary | undefined>;
  directoryBundles(entry: ConnectorRegistrationEntry): Promise<ProtocolBundle[]>;
  directoryModule(entry: ConnectorRegistrationEntry, protocol: string): Promise<ProtocolBundle>;
  connectorModuleScopes(entry: ConnectorRegistrationEntry): Promise<Set<string>>;
  assertAppAccess(entry: ConnectorRegistrationEntry, appId: string): Promise<void>;

  requiredScopeForJob(job: BackgroundJob): McpScopeRequirement | undefined;
  appLinks(app: PersonalApp, versionId?: string): McpAppLinks;
  presentAppJob(job: BackgroundJob): BackgroundJob;
  waitForJob(
    entry: ConnectorRegistrationEntry,
    job: BackgroundJob,
    seconds: number,
    signal?: AbortSignal,
  ): Promise<BackgroundJob>;
  presentJobOutcome(job: BackgroundJob, readResult?: Record<string, unknown>): Record<string, unknown>;
  getJobForConnector(
    entry: ConnectorRegistrationEntry,
    jobId: string,
    effectiveScopes: readonly string[] | undefined,
    toolNameForScope: string,
  ): BackgroundJob;

  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: McpToolCallOptions,
  ): Promise<Record<string, unknown>>;
}

export type McpToolHandler = (
  ctx: McpServerContext,
  call: McpToolCallContext,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type McpToolDispatcher = (
  ctx: McpServerContext,
  name: string,
  call: McpToolCallContext,
  args: Record<string, unknown>,
) => Promise<Record<string, unknown>>;
