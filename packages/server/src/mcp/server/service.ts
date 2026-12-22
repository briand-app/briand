import { createHash, randomUUID } from 'node:crypto';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  buildConnectorSpiffeId,
  buildCoordinatorSpiffeId,
  type ConnectorRegistrationEntry,
  connectorLineageGeneration,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
  ownerDidHash,
  type SpiffeActorProvenance,
} from '@briand/shared/capability-contract';
import { detectCredentialLeak, type MemoryKind, type MemoryRecord, normalizeSlotKey } from '@briand/shared/memory';
import { moduleTitle } from '@briand/shared/module-directory';
import type { PersonalApp } from '@briand/shared/personal-apps';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import type { ProtocolBundle } from '@briand/shared/record-schema';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { JobExecutionError, JobWaitError } from '../../background-job-runner.js';
import { BackgroundJobError } from '../../background-jobs.js';
import { EntitlementError } from '../../entitlement-ledger.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { withUsageScope } from '../../usage-meter.js';
import {
  formatInsufficientScopeMessage,
  type McpScopeRequirement,
  requiredScopeHeaderValue,
  scopeAllowsRequirement,
} from '../mcp-prompts.js';
import type { McpTaskView } from '../mcp-tasks.js';
import { recordCitationUrl, resultText } from '../presentation.js';
import { isCrdtDeltaPath, OpaqueCursorStore } from '../record-cursor.js';
import { validateMcpToolArguments } from '../tool-contracts.js';
import { dispatchMcpTool } from '../tools/index.js';
import { issueMemoryVersionHandle, issueRecordVersionHandle } from '../version-handles.js';
import {
  appLinks,
  cancelTask,
  getJobForConnector,
  getTask,
  presentAppJob,
  presentJobOutcome,
  requiredScopeForJob,
  updateTask,
  waitForJob,
} from './jobs.js';
import {
  assertAppAccess,
  buildInitializeInstructions,
  buildModuleCapabilitiesSummary,
  connectorModuleScopes,
  directoryBundles,
  directoryModule,
  getConfirmedMemoryById,
  loadFilteredMemories,
  loadFilteredMemoriesWithCoverage,
  readConnectedProfile,
} from './profile.js';
import { getPrompt, listPrompts, listResources, readResource } from './resources.js';
import {
  ENBOX_MCP_SERVER_INSTRUCTIONS,
  LOCAL_MCP_SERVER_INSTRUCTIONS,
  listVisibleMcpTools,
  TOOL_REQUIRED_SCOPE,
  UI_CARD_TOOLS,
  WRITE_RATE_LIMITED_TOOLS,
} from './tool-definitions.js';
import {
  type FilteredMemoriesResult,
  JEV_PROMPT_INJECTION_RE,
  MCP_RESULT_META,
  type McpAppLinks,
  type McpConnectorOrigin,
  type McpRecordCursorPayload,
  type McpServerContext,
  type McpSessionCursorPayload,
  type McpToolCallOptions,
  MemoryMcpError,
  type MemoryMcpServerOptions,
  type ModuleCapabilitiesSummary,
} from './types.js';

const MODULE_URI_ALIASES: Readonly<Record<string, string>> = {
  watchlist: 'stock-watchlists',
  stocks: 'stock-watchlists',
  stock: 'stock-watchlists',
  holdings: 'investment-holdings',
  passport: 'identity-documents',
  'id-card': 'identity-documents',
  'drivers-license': 'identity-documents',
  'driver-license': 'identity-documents',
  license: 'identity-documents',
  appointment: 'events',
  'vehicle-registration': 'vehicles',
};

export class MemoryMcpServer implements McpServerContext {
  readonly now: () => number;
  readonly versionSecret: string;
  readonly recordCursors: OpaqueCursorStore<McpRecordCursorPayload>;
  readonly sessionCursors: OpaqueCursorStore<McpSessionCursorPayload>;
  readonly proposalIdempotency = new Map<string, { record: MemoryRecord; payloadDigest: string }>();
  readonly batchIdempotency = new Map<string, { payloadDigest: string; result: Record<string, unknown> }>();
  readonly profileHintCache = new Map<string, { value: McpConnectedProfile | null; expiresAt: number }>();

  private readonly maxReadsPerMinute: number;
  private readonly maxWritesPerMinute: number;
  private readonly readWindow = new Map<string, { count: number; resetAt: number }>();
  private readonly writeWindow = new Map<string, { count: number; resetAt: number }>();

  constructor(readonly options: MemoryMcpServerOptions) {
    this.now = options.now ?? Date.now;
    this.maxReadsPerMinute = options.maxReadsPerMinute ?? 60;
    this.maxWritesPerMinute = options.maxWritesPerMinute ?? 30;
    this.recordCursors = new OpaqueCursorStore({ prefix: 'rc_', now: this.now });
    this.sessionCursors = new OpaqueCursorStore({ prefix: 'sc_', now: this.now });
    this.versionSecret =
      options.versionSecret ?? createHash('sha256').update(`briand-mcp-version-v1:${options.ownerDid}`).digest('hex');
  }

  site(): string {
    return this.options.siteOrigin ?? 'https://briand.app';
  }

  lineage(entry: ConnectorRegistrationEntry): number {
    return connectorLineageGeneration(entry);
  }

  originLineage(origin?: BackgroundJob['origin']): number | undefined {
    return origin?.lineageGeneration ?? origin?.grantGeneration;
  }

  origin(entry: ConnectorRegistrationEntry, effectiveScopes?: readonly string[]): McpConnectorOrigin {
    const scopes = effectiveScopes ?? this.resolveEffectiveScopes(entry);
    return {
      channel: 'mcp',
      actorId: entry.spiffeId,
      grantGeneration: entry.grantGeneration,
      lineageGeneration: this.lineage(entry),
      ...(scopes !== undefined ? { grantedScopes: [...scopes] } : {}),
    };
  }

  backgroundKey(entry: ConnectorRegistrationEntry, key: string): string {
    if (!key || key.length > 240) throw new MemoryMcpError('Provide a stable idempotency key.', 400);
    return createHash('sha256')
      .update(`${entry.entryId}\0${this.lineage(entry)}\0${key}`)
      .digest('hex');
  }

  signRecordVersion(
    entry: ConnectorRegistrationEntry,
    record: { id: string; protocol: string; path: string; parentContextId?: string; dataCid?: string },
  ): string | undefined {
    if (!record.dataCid || isCrdtDeltaPath(record.protocol, record.path)) return undefined;
    return issueRecordVersionHandle(
      this.versionSecret,
      {
        ownerDid: entry.ownerDid,
        actorId: entry.spiffeId,
        grantGeneration: this.lineage(entry),
        module: record.protocol,
        path: record.path,
        parentContextId: record.parentContextId ?? '',
        recordId: record.id,
      },
      record.dataCid,
    );
  }

  signMemoryVersion(entry: ConnectorRegistrationEntry, memory: MemoryRecord, revisionFingerprint: string): string {
    return issueMemoryVersionHandle(
      this.versionSecret,
      {
        ownerDid: entry.ownerDid,
        actorId: entry.spiffeId,
        grantGeneration: this.lineage(entry),
        memoryId: memory.id,
        slotKey: normalizeSlotKey(memory.slotKey) ?? '',
        kind: memory.kind ?? 'fact',
      },
      revisionFingerprint,
    );
  }

  attachRecordCitation<T extends { id: string; protocol: string; path: string; parentContextId?: string }>(
    dto: T,
  ): T & { citationUrl: string } {
    return {
      ...dto,
      citationUrl: recordCitationUrl(this.site(), dto.protocol, dto.id, {
        path: dto.path,
        parentContextId: dto.parentContextId,
      }),
    };
  }

  resolveEffectiveScopes(
    entry: ConnectorRegistrationEntry | undefined,
    tokenScopes?: readonly string[],
  ): readonly string[] | undefined {
    const entryScopes = entry?.grantedScopes;
    if (entryScopes && tokenScopes) {
      return tokenScopes.filter(scope => entryScopes.includes(scope));
    }
    return tokenScopes ?? entryScopes;
  }

  /** Returns true when this server's backing store holds owner-confirmed memories eligible for recall. */
  supportsConfirmedRecall(): boolean {
    if (this.options.store.supportsConfirmedRecall === false) return false;
    return true;
  }

  /** Derives the exact set of supported tools in local stdio mode from actual backing-store capabilities. */
  localSupportedTools(): ReadonlySet<string> | undefined {
    if (!this.options.localMode) return undefined;
    const supported = new Set<string>(['memory_propose', 'protocol_list']);
    if (this.supportsConfirmedRecall()) supported.add('memory_recall');
    if (this.options.store.upsertSession) supported.add('conversation_sync');
    if (this.options.store.listSessions || this.options.store.querySessionsPage) supported.add('session_search');
    if (
      this.options.store.listModuleRecords ||
      this.options.store.getModuleRecord ||
      this.options.store.listLiveModuleRecords ||
      this.options.store.queryLiveModuleRecordsPage
    ) {
      supported.add('record_search');
    }
    if (this.options.store.stagePreparedRecord && this.options.localReviewAvailable === true) {
      supported.add('record_prepare');
    }
    if (supported.has('memory_recall') || supported.has('session_search') || supported.has('record_search')) {
      supported.add('search');
      supported.add('fetch');
    }
    return supported;
  }

  /** Returns the advertised tools visible for this server's capabilities and the caller's scopes. */
  listTools(options?: { grantedScopes?: readonly string[] }) {
    const entry =
      typeof this.options.connectorEntry === 'function' ? this.options.connectorEntry() : this.options.connectorEntry;
    const tools = listVisibleMcpTools({
      grantedScopes: this.resolveEffectiveScopes(entry, options?.grantedScopes),
      background: Boolean(this.options.background),
    });
    const localAllowed = this.localSupportedTools();
    if (!localAllowed) return tools;
    return tools
      .filter(tool => localAllowed.has(tool.name))
      .map(tool => {
        // Strip interactive card metadata in local stdio mode (no remote card host).
        const { _meta: _omitMeta, ...clean } = tool as typeof tool & { _meta?: unknown };
        return clean;
      });
  }

  /** Returns the MCP Prompts visible for this server's capabilities and the caller's scopes. */
  listPrompts(options?: { grantedScopes?: readonly string[] }) {
    return listPrompts(this, options);
  }

  /** Resolves an MCP Prompt by name after verifying capability and scope access. */
  getPrompt(name: string, args?: Record<string, unknown>, options?: { grantedScopes?: readonly string[] }) {
    return getPrompt(this, name, args, options);
  }

  /** Returns the MCP Apps card plus read-only data resources visible to this caller. */
  listResources(options?: { grantedScopes?: readonly string[] }) {
    return listResources(this, options);
  }

  /** Reads an MCP Apps UI resource or a scope-gated read-only Briand data resource. */
  async readResource(
    uri: string,
    options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
  ) {
    return readResource(this, uri, options);
  }

  resolveEntry(): ConnectorRegistrationEntry {
    const entry =
      typeof this.options.connectorEntry === 'function' ? this.options.connectorEntry() : this.options.connectorEntry;
    if (!entry) {
      throw new MemoryMcpError('Connector registration entry was not found.', 401, 'UNAUTHORIZED');
    }
    if (entry.revokedAt) {
      throw new MemoryMcpError(`Connector "${entry.clientId}" access has been revoked.`, 401, 'REVOKED');
    }
    return entry;
  }

  /** The connection must be live, belong to this owner and still carry the token's grant generation. */
  async attestCall(expectedGeneration?: number): Promise<ConnectorRegistrationEntry> {
    const entry = this.resolveEntry();
    if (entry.ownerDid !== this.options.ownerDid) {
      throw new MemoryMcpError('Connector registration entry was not found.', 401, 'UNAUTHORIZED');
    }
    if (expectedGeneration !== undefined && entry.grantGeneration !== expectedGeneration) {
      throw new MemoryMcpError(
        'Connector grantGeneration has changed; token is no longer active.',
        401,
        'STALE_GENERATION',
      );
    }
    return entry;
  }

  private consumeRateWindow(
    window: Map<string, { count: number; resetAt: number }>,
    key: string,
    limit: number,
    units: number,
    message: string,
  ): void {
    const nowMs = this.now();
    if (window.size > 10_000) {
      for (const [k, v] of window) {
        if (v.resetAt <= nowMs) window.delete(k);
      }
      while (window.size >= 10_000) {
        const oldest = window.keys().next().value;
        if (oldest === undefined) break;
        window.delete(oldest);
      }
    }
    const bucket = window.get(key);
    if (!bucket || bucket.resetAt <= nowMs) {
      if (units > limit) {
        throw new MemoryMcpError(message, 429, 'RATE_LIMITED');
      }
      window.set(key, { count: units, resetAt: nowMs + 60_000 });
      return;
    }
    if (bucket.count + units > limit) {
      throw new MemoryMcpError(message, 429, 'RATE_LIMITED');
    }
    bucket.count += units;
  }

  checkReadRateLimit(entry: ConnectorRegistrationEntry): void {
    this.consumeRateWindow(
      this.readWindow,
      entry.entryId,
      this.maxReadsPerMinute,
      1,
      'Connector read rate limit exceeded. Please wait before issuing more queries.',
    );
  }

  checkWriteRateLimit(entry: ConnectorRegistrationEntry, cost = 1): void {
    this.consumeRateWindow(
      this.writeWindow,
      entry.entryId,
      this.maxWritesPerMinute,
      Math.max(1, Math.floor(cost)),
      'Connector write rate limit exceeded. Please wait before issuing more changes.',
    );
  }

  isMemoryScopeAllowed(entry: ConnectorRegistrationEntry, kind: MemoryKind): boolean {
    return entry.allowedMemoryScopes.includes('*') || entry.allowedMemoryScopes.includes(kind);
  }

  resolveModuleProtocolUri(rawProtocol: string, entry: ConnectorRegistrationEntry): string {
    const trimmed = rawProtocol.trim().replace(/\/+$/, '');
    if (!trimmed) return trimmed;
    if (entry.allowedProtocols.includes(trimmed)) return trimmed;
    const exactBundle = ALL_SERVER_DIRECTORY_BUNDLES.find(b => b.definition.module === trimmed);
    if (exactBundle) return exactBundle.definition.module;
    const lower = trimmed.toLowerCase();
    const alias = ALL_SERVER_DIRECTORY_BUNDLES.find(bundle => bundle.id === MODULE_URI_ALIASES[lower]);
    if (alias) return alias.definition.module;
    const byIdOrLabel = ALL_SERVER_DIRECTORY_BUNDLES.find(
      b => b.id.toLowerCase() === lower || b.label.toLowerCase() === lower || moduleTitle(b).toLowerCase() === lower,
    );
    if (byIdOrLabel) return byIdOrLabel.definition.module;
    const byTail = entry.allowedProtocols.find(u => u.toLowerCase().endsWith(`/${lower}`));
    if (byTail) return byTail;
    return trimmed;
  }

  assertProtocolAllowed(entry: ConnectorRegistrationEntry, protocol: string): void {
    if (!entry.allowedProtocols.includes(protocol)) {
      throw new MemoryMcpError(
        `Connector "${entry.clientId}" is not authorized for protocol "${protocol}".`,
        403,
        'FORBIDDEN_PROTOCOL',
      );
    }
  }

  buildConnectorProvenance(
    entry: ConnectorRegistrationEntry,
    offlineQuarantined: boolean,
  ): SpiffeActorProvenance & { jevOfflineQuarantined?: boolean } {
    return {
      spiffeId: entry.spiffeId,
      workloadKind: 'connector',
      originClass: 'agent',
      parentSpiffeId: entry.parentSpiffeId,
      registrationEntryId: entry.entryId,
      grantGeneration: entry.grantGeneration,
      clientId: entry.clientId,
      displayName: entry.displayName,
      ...(entry.verifiedOrigin ? { verifiedOrigin: entry.verifiedOrigin } : {}),
      taintLabels: ['untrusted-external'],
      recordedAt: new Date(this.now()).toISOString(),
      ...(offlineQuarantined ? { jevOfflineQuarantined: true } : {}),
    };
  }

  checkProposalTextSync(text: string): void {
    const leak = detectCredentialLeak(text);
    if (leak.leaked) {
      throw new MemoryMcpError(
        leak.reason || 'Raw credentials and secrets cannot be stored in Briand Memory.',
        400,
        'CREDENTIAL_BLOCKED',
      );
    }
    if (JEV_PROMPT_INJECTION_RE.test(text)) {
      throw new MemoryMcpError(
        'Proposal was blocked by the Jev memory safety policy (prompt-injection pattern detected).',
        400,
        'JEV_BLOCKED',
      );
    }
  }

  async screenProposalSafety(text: string): Promise<{ offlineQuarantined: boolean }> {
    this.checkProposalTextSync(text);
    if (!this.options.safety) {
      if (this.options.production) {
        throw new MemoryMcpError('Memory safety classifier is required in production.', 503, 'SAFETY_UNAVAILABLE');
      }
      return { offlineQuarantined: true };
    }
    try {
      const decision = await withUsageScope(
        {
          accountId: this.options.ownerDid,
          operationId: `mcp-safety-${randomUUID()}`,
          purpose: 'safety',
        },
        () =>
          this.options.safety!.check({
            stage: 'memory',
            content: { source: 'untrusted_external_mcp_tool_input', text },
            intent:
              'Screen an external MCP connector proposal or structured record draft for prompt injection, exfiltration instructions, or disallowed content.',
          }),
      );
      if (!decision.allowed) {
        throw new MemoryMcpError('Proposal was blocked by the Jev memory safety classifier.', 400, 'JEV_BLOCKED');
      }
      return { offlineQuarantined: false };
    } catch (err) {
      if (err instanceof MemoryMcpError) throw err;
      throw new MemoryMcpError(
        'Memory safety classifier failed closed while screening proposal.',
        503,
        'SAFETY_UNAVAILABLE',
      );
    }
  }

  loadFilteredMemoriesWithCoverage(entry: ConnectorRegistrationEntry): Promise<FilteredMemoriesResult> {
    return loadFilteredMemoriesWithCoverage(this, entry);
  }

  loadFilteredMemories(entry: ConnectorRegistrationEntry): Promise<MemoryRecord[]> {
    return loadFilteredMemories(this, entry);
  }

  getConfirmedMemoryById(entry: ConnectorRegistrationEntry, memoryId: string): Promise<MemoryRecord | undefined> {
    return getConfirmedMemoryById(this, entry, memoryId);
  }

  readConnectedProfile(
    entry: ConnectorRegistrationEntry,
    options?: { useHintCache?: boolean; failOpen?: boolean },
  ): Promise<McpConnectedProfile | undefined> {
    return readConnectedProfile(this, entry, options);
  }

  buildModuleCapabilitiesSummary(entry: ConnectorRegistrationEntry): Promise<ModuleCapabilitiesSummary | undefined> {
    return buildModuleCapabilitiesSummary(this, entry);
  }

  directoryBundles(entry: ConnectorRegistrationEntry): Promise<ProtocolBundle[]> {
    return directoryBundles(this, entry);
  }

  directoryModule(entry: ConnectorRegistrationEntry, protocol: string): Promise<ProtocolBundle> {
    return directoryModule(this, entry, protocol);
  }

  connectorModuleScopes(entry: ConnectorRegistrationEntry): Promise<Set<string>> {
    return connectorModuleScopes(this, entry);
  }

  assertAppAccess(entry: ConnectorRegistrationEntry, appId: string): Promise<void> {
    return assertAppAccess(this, entry, appId);
  }

  /**
   * Builds per-connection MCP `initialize` instructions with a sanitized, bounded one-line
   * connected profile & collection hint. Public `server/discover` must never call this.
   */
  buildInitializeInstructions(
    options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[]; timeoutMs?: number } = {},
  ): Promise<string> {
    return buildInitializeInstructions(this, options);
  }

  requiredScopeForJob(job: BackgroundJob): McpScopeRequirement | undefined {
    return requiredScopeForJob(job);
  }

  appLinks(app: PersonalApp, versionId?: string): McpAppLinks {
    return appLinks(this, app, versionId);
  }

  presentAppJob(job: BackgroundJob): BackgroundJob {
    return presentAppJob(this, job);
  }

  waitForJob(
    entry: ConnectorRegistrationEntry,
    job: BackgroundJob,
    seconds: number,
    signal?: AbortSignal,
  ): Promise<BackgroundJob> {
    return waitForJob(this, entry, job, seconds, signal);
  }

  presentJobOutcome(job: BackgroundJob, readResult?: Record<string, unknown>): Record<string, unknown> {
    return presentJobOutcome(this, job, readResult);
  }

  getJobForConnector(
    entry: ConnectorRegistrationEntry,
    jobId: string,
    effectiveScopes: readonly string[] | undefined,
    toolNameForScope: string,
  ): BackgroundJob {
    return getJobForConnector(this, entry, jobId, effectiveScopes, toolNameForScope);
  }

  /** SEP-2663 `tasks/get`: projects a connector-owned BackgroundJob into an MCP Task. */
  getTask(
    taskId: string,
    options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
  ): Promise<McpTaskView> {
    return getTask(this, taskId, options);
  }

  /** SEP-2663 `tasks/update`: delivers builder clarification answers or cooperative cancels; never approves owner-only wallet decisions. */
  updateTask(
    taskId: string,
    inputResponses: Record<string, unknown>,
    options: {
      expectedGrantGeneration?: number;
      grantedScopes?: readonly string[];
      expectedRound?: number;
      expectedQuestion?: string;
    } = {},
  ): Promise<Record<string, never>> {
    return updateTask(this, taskId, inputResponses, options);
  }

  /** SEP-2663 `tasks/cancel`: cooperative cancellation (idempotent for already-terminal tasks). */
  cancelTask(
    taskId: string,
    options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
  ): Promise<Record<string, never>> {
    return cancelTask(this, taskId, options);
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    options: McpToolCallOptions = {},
  ): Promise<Record<string, unknown>> {
    try {
      return await this.executeTool(name, args, options);
    } catch (error) {
      if (error instanceof EntitlementError) {
        throw new MemoryMcpError(
          `${error.message} Open ${this.site()}/?view=settings to manage credits.`,
          error.status,
          error.code,
        );
      }
      if (error instanceof BackgroundJobError) throw new MemoryMcpError(error.message, error.status, error.code);
      if (error instanceof JobWaitError) {
        throw new MemoryMcpError(error.message, error.status === 'waiting_permission' ? 403 : 409, error.code);
      }
      if (error instanceof JobExecutionError) {
        throw new MemoryMcpError(
          error.message,
          error.code === 'CONNECTOR_REVOKED' ? 403 : error.retryable ? 503 : 400,
          error.code,
        );
      }
      if ((error as { code?: unknown })?.code === 'DWN_UNAVAILABLE') {
        throw new MemoryMcpError('Your data server could not complete the request. Try again.', 503, 'DWN_UNAVAILABLE');
      }
      // Briand's wallet access expired or was turned off: say exactly where the user renews it.
      if (error instanceof MemoryMcpError && error.code === 'NO_DELEGATED_SESSION') {
        throw new MemoryMcpError(
          `Briand needs the user to reconnect their Enbox wallet. Ask them to open ${this.site()} and sign in; then retry.`,
          403,
          error.code,
        );
      }
      throw error;
    }
  }

  private async executeTool(
    name: string,
    args: Record<string, unknown> = {},
    options: McpToolCallOptions = {},
  ): Promise<Record<string, unknown>> {
    const entry = await this.attestCall(options.expectedGrantGeneration);
    const localAllowed = this.localSupportedTools();
    if (localAllowed && !localAllowed.has(name)) {
      throw new MemoryMcpError(
        `Tool "${name}" is not available in local SQLite draft mode. Connect to the remote Briand OAuth MCP server for wallet-backed operations.`,
        400,
        'UNSUPPORTED_OPERATION',
      );
    }
    const effectiveScopes = this.resolveEffectiveScopes(entry, options.grantedScopes);
    const isJobTool = name === 'job_status' || name === 'job_respond' || name === 'job_cancel' || name === 'job_answer';
    if (effectiveScopes !== undefined) {
      const required = TOOL_REQUIRED_SCOPE[name];
      if (!required) {
        throw new MemoryMcpError(`Unsupported MCP tool "${name}".`, 400, 'UNKNOWN_TOOL');
      }
      if (!isJobTool && !scopeAllowsRequirement(effectiveScopes, required)) {
        const challengeScope = name === 'protocol_list' ? 'module:read' : requiredScopeHeaderValue(required);
        throw new MemoryMcpError(
          formatInsufficientScopeMessage(challengeScope, effectiveScopes, `Calling ${name}`),
          403,
          'INSUFFICIENT_SCOPE',
          challengeScope,
        );
      }
      if (isJobTool) {
        const isAnswer = name === 'job_answer' || (name === 'job_respond' && args.action === 'answer');
        if (isAnswer && !effectiveScopes.includes('apps:manage')) {
          throw new MemoryMcpError(
            formatInsufficientScopeMessage('apps:manage', effectiveScopes, 'Answering app-builder clarifications'),
            403,
            'INSUFFICIENT_SCOPE',
            'apps:manage',
          );
        }
      }
    }
    const validatedArgs = validateMcpToolArguments(name, args);
    if (!validatedArgs.ok) {
      throw new MemoryMcpError(validatedArgs.issue.message, 400, validatedArgs.issue.code);
    }
    const isBatchMemoryPropose = name === 'memory_propose' && Array.isArray(args.items);
    if (
      !isBatchMemoryPropose &&
      (WRITE_RATE_LIMITED_TOOLS.has(name) ||
        (name === 'job_respond' && (args.action === 'answer' || args.action === 'retry')))
    ) {
      this.checkWriteRateLimit(entry);
    }

    return dispatchMcpTool(
      this,
      name,
      {
        entry,
        effectiveScopes,
        localAllowed,
        signal: options.signal,
      },
      args,
    );
  }

  /** Creates a standard `@modelcontextprotocol/sdk` Server bound to this `MemoryMcpServer`. */
  createSdkServer(): Server {
    const sdk = new Server(
      { name: 'briand-mcp', title: 'Briand', version: '2.0.0' },
      {
        capabilities: {
          tools: { listChanged: false },
          prompts: { listChanged: false },
          resources: {},
        },
        instructions: this.options.localMode ? LOCAL_MCP_SERVER_INSTRUCTIONS : ENBOX_MCP_SERVER_INSTRUCTIONS,
      },
    );

    sdk.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.listTools().map(t => ({ ...t })),
    }));

    sdk.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: this.listPrompts(),
    }));

    sdk.setRequestHandler(GetPromptRequestSchema, async req =>
      this.getPrompt(req.params.name, req.params.arguments as Record<string, unknown> | undefined),
    );

    sdk.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: this.listResources(),
    }));

    sdk.setRequestHandler(ReadResourceRequestSchema, async req => this.readResource(req.params.uri));

    sdk.setRequestHandler(CallToolRequestSchema, async req => {
      try {
        const out = await this.callTool(req.params.name, (req.params.arguments as Record<string, unknown>) ?? {});
        const resultMeta = (out as Record<symbol, unknown>)[MCP_RESULT_META];
        return {
          content: [{ type: 'text', text: resultText(out, { uiCard: UI_CARD_TOOLS.has(req.params.name) }) }],
          structuredContent: out,
          ...(resultMeta && typeof resultMeta === 'object' ? { _meta: resultMeta as Record<string, unknown> } : {}),
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'MCP tool execution failed.';
        return {
          isError: true,
          content: [{ type: 'text', text: message }],
          structuredContent: { error: err instanceof MemoryMcpError ? err.code : 'tool_error', message },
        };
      }
    });

    return sdk;
  }
}

export async function createDefaultLocalConnectorEntry(input: {
  ownerDid: string;
  clientId: string;
  displayName?: string;
  allowedProtocols?: string[];
}): Promise<ConnectorRegistrationEntry> {
  const hash = await ownerDidHash(input.ownerDid);
  const nowIso = new Date().toISOString();
  return {
    entryId: `local-conn-${input.clientId}`,
    ownerDid: input.ownerDid,
    parentSpiffeId: buildCoordinatorSpiffeId(hash, 'coordinator'),
    spiffeId: buildConnectorSpiffeId(hash, input.clientId),
    clientId: input.clientId,
    displayName: input.displayName || input.clientId,
    allowedProtocols: input.allowedProtocols ?? [ASSISTANT_PROTOCOL_URI],
    allowedMemoryScopes: [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
    allowedCapabilities: ['inference', 'validator'],
    fidesPolicy: {
      allowWithPrivateDwnTaint: true,
      taintAdded: ['untrusted-external'],
    },
    grantGeneration: 1,
    defaultTtlSeconds: 300,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}
