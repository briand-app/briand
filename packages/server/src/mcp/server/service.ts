import { createHash, randomUUID } from 'node:crypto';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  type ActorProvenance,
  type ConnectorRegistrationEntry,
  connectorLineageGeneration,
} from '@briand/shared/capability-contract';
import { detectCredentialLeak, type MemoryKind, type MemoryRecord, normalizeSlotKey } from '@briand/shared/memory';
import { moduleTitle } from '@briand/shared/module-directory';
import type { McpConnectedProfile } from '@briand/shared/profile-identity';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError, JobWaitError } from '../../background-job-runner.js';
import { BackgroundJobError } from '../../background-jobs.js';
import { EntitlementError, FixedWindowRateLimiter } from '../../http-error.js';
import { runWithMeteringContext } from '../../inference.js';
import { ALL_SERVER_DIRECTORY_BUNDLES } from '../../protocols.js';
import { UNATTENDED_WAKE_WRITE_MESSAGE } from '../../workspace/sessions.js';
import { formatInsufficientScopeMessage, requiredScopeHeaderValue, scopeAllowsRequirement } from '../mcp-prompts.js';
import { recordCitationUrl } from '../presentation.js';
import { isCrdtDeltaPath, OpaqueCursorStore } from '../record-cursor.js';
import { validateMcpToolArguments } from '../tool-contracts.js';
import { dispatchMcpTool } from '../tools/index.js';
import { issueMemoryVersionHandle, issueRecordVersionHandle } from '../version-handles.js';
import { buildInitializeInstructions } from './profile.js';
import { getPrompt, listPrompts, listResources, readResource } from './resources.js';
import { listVisibleMcpTools, TOOL_REQUIRED_SCOPE, WRITE_RATE_LIMITED_TOOLS } from './tool-definitions.js';
import {
  JEV_PROMPT_INJECTION_RE,
  type McpConnectorOrigin,
  type McpSessionsPageState,
  type McpToolCallOptions,
  MemoryMcpError,
  type MemoryMcpServerOptions,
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

export class MemoryMcpServer {
  readonly now: () => number;
  readonly versionSecret: string;
  readonly sessionCursors: OpaqueCursorStore<McpSessionsPageState>;
  readonly batchLocks = new Map<string, Promise<unknown>>();
  readonly batchInFlightDigests = new Map<string, string>();
  readonly profileHintCache = new Map<string, { value: McpConnectedProfile | null; expiresAt: number }>();

  private readonly maxReadsPerMinute: number;
  private readonly maxWritesPerMinute: number;
  private readonly readLimiter: FixedWindowRateLimiter;
  private readonly writeLimiter: FixedWindowRateLimiter;

  constructor(readonly options: MemoryMcpServerOptions) {
    this.now = options.now ?? Date.now;
    this.maxReadsPerMinute = options.maxReadsPerMinute ?? 60;
    this.maxWritesPerMinute = options.maxWritesPerMinute ?? 30;
    this.readLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, evictOldestOnFull: true, now: this.now });
    this.writeLimiter = new FixedWindowRateLimiter({ windowMs: 60_000, evictOldestOnFull: true, now: this.now });
    this.sessionCursors = new OpaqueCursorStore({ prefix: 'sc_', now: this.now });
    this.versionSecret =
      options.versionSecret ?? createHash('sha256').update(`briand-mcp-version-v1:${options.ownerDid}`).digest('hex');
  }

  site(): string {
    return this.options.siteOrigin ?? 'https://private.briand.app';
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

  /** Shared job-idempotency replay lookup for `record_prepare` and `memory_propose`. */
  findReplayableJob(
    entry: ConnectorRegistrationEntry,
    input: {
      kind: 'capture.records' | 'memory.propose';
      idempotencyKey: string;
      digestField: string;
      digestValue: string;
      checkBareKey?: boolean;
      throwOnDigestMismatch?: () => Error;
      throwOnOwnerConflict: () => Error;
    },
  ): { job: BackgroundJob; jobInput: Record<string, unknown> } | undefined {
    const jobs = this.options.background!.coordinator.jobs;
    const bgKey = this.backgroundKey(entry, input.idempotencyKey);
    const existing =
      jobs.findByIdempotencyKey(entry.ownerDid, `${input.kind}:${bgKey}`) ??
      (input.checkBareKey ? jobs.findByIdempotencyKey(entry.ownerDid, bgKey) : undefined);
    if (!existing) return undefined;
    const sameOwner =
      existing.kind === input.kind &&
      existing.origin?.channel === 'mcp' &&
      existing.origin.actorId === entry.spiffeId &&
      (this.originLineage(existing.origin) === undefined ||
        this.originLineage(existing.origin) === this.lineage(entry));
    if (!sameOwner) throw input.throwOnOwnerConflict();
    const jobInput = jobs.input(entry.ownerDid, existing.id);
    if (!isRecord(jobInput) || jobInput[input.digestField] !== input.digestValue) {
      if (input.throwOnDigestMismatch) throw input.throwOnDigestMismatch();
      return undefined;
    }
    return { job: existing, jobInput };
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
    if (entryScopes && tokenScopes) return tokenScopes.filter(scope => entryScopes.includes(scope));
    return tokenScopes ?? entryScopes;
  }

  listTools(options?: { grantedScopes?: readonly string[] }) {
    const entry =
      typeof this.options.connectorEntry === 'function' ? this.options.connectorEntry() : this.options.connectorEntry;
    return listVisibleMcpTools({
      grantedScopes: this.resolveEffectiveScopes(entry, options?.grantedScopes),
      background: Boolean(this.options.background),
    });
  }

  listPrompts(options?: { grantedScopes?: readonly string[] }) {
    return listPrompts(this, options);
  }

  getPrompt(name: string, args?: Record<string, unknown>, options?: { grantedScopes?: readonly string[] }) {
    return getPrompt(this, name, args, options);
  }

  listResources(options?: { grantedScopes?: readonly string[] }) {
    return listResources(this, options);
  }

  async readResource(
    uri: string,
    options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[] } = {},
  ) {
    return readResource(this, uri, options);
  }

  resolveEntry(): ConnectorRegistrationEntry {
    const entry =
      typeof this.options.connectorEntry === 'function' ? this.options.connectorEntry() : this.options.connectorEntry;
    if (!entry) throw new MemoryMcpError('Connector registration entry was not found.', 401, 'UNAUTHORIZED');
    if (entry.revokedAt)
      throw new MemoryMcpError(`Connector "${entry.clientId}" access has been revoked.`, 401, 'REVOKED');
    return entry;
  }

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

  private consumeRateLimit(
    limiter: FixedWindowRateLimiter,
    key: string,
    limit: number,
    units: number,
    message: string,
  ): void {
    if (units > limit) throw new MemoryMcpError(message, 429, 'RATE_LIMITED');
    for (let i = 0; i < units; i++) {
      if (!limiter.check(key, limit).allowed) throw new MemoryMcpError(message, 429, 'RATE_LIMITED');
    }
  }

  checkReadRateLimit(entry: ConnectorRegistrationEntry): void {
    this.consumeRateLimit(
      this.readLimiter,
      entry.entryId,
      this.maxReadsPerMinute,
      1,
      'Connector read rate limit exceeded. Please wait before issuing more queries.',
    );
  }

  checkWriteRateLimit(entry: ConnectorRegistrationEntry, cost = 1): void {
    this.consumeRateLimit(
      this.writeLimiter,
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
    return byTail ?? trimmed;
  }

  buildConnectorProvenance(
    entry: ConnectorRegistrationEntry,
    offlineQuarantined: boolean,
  ): ActorProvenance & { jevOfflineQuarantined?: boolean } {
    return {
      actorId: entry.spiffeId,
      originClass: 'agent',
      registrationEntryId: entry.entryId,
      grantGeneration: entry.grantGeneration,
      clientId: entry.clientId,
      displayName: entry.displayName,
      ...(entry.verifiedOrigin ? { verifiedOrigin: entry.verifiedOrigin } : {}),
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
      const decision = await runWithMeteringContext(
        { taskId: `mcp-safety-${randomUUID()}`, category: 'safety', singleCall: true },
        () =>
          this.options.safety!.check({
            stage: 'memory',
            content: { source: 'untrusted_external_mcp_tool_input', text },
            intent:
              'Screen an external MCP connector proposal or structured record draft for prompt injection, exfiltration instructions, or disallowed content.',
            isolateCache: true,
          }),
      );
      if (!decision.allowed) {
        throw new MemoryMcpError('Proposal was blocked by the Jev memory safety classifier.', 400, 'JEV_BLOCKED');
      }
      return { offlineQuarantined: false };
    } catch (err) {
      if (err instanceof MemoryMcpError) throw err;
      if (err instanceof EntitlementError) throw err;
      throw new MemoryMcpError(
        'Memory safety classifier failed closed while screening proposal.',
        503,
        'SAFETY_UNAVAILABLE',
      );
    }
  }

  buildInitializeInstructions(
    options: { expectedGrantGeneration?: number; grantedScopes?: readonly string[]; timeoutMs?: number } = {},
  ): Promise<string> {
    return buildInitializeInstructions(this, options);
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
        const appendManagePlan =
          error.code !== 'BACKGROUND_HOLD_BUSY' &&
          error.code !== 'TOO_MANY_CONCURRENT_TASKS' &&
          error.code !== 'OPERATOR_CAPACITY_LIMIT' &&
          error.code !== 'SESSION_SPEND_CAP_EXCEEDED' &&
          error.code !== 'DAILY_SPEND_CAP_EXCEEDED';
        throw new MemoryMcpError(
          appendManagePlan ? `${error.message} Open ${this.site()}/?view=settings to manage your plan.` : error.message,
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
    const effectiveScopes = this.resolveEffectiveScopes(entry, options.grantedScopes);
    const isJobTool = name === 'job_status' || name === 'job_respond';
    if (effectiveScopes !== undefined) {
      const required = TOOL_REQUIRED_SCOPE[name];
      if (!required) throw new MemoryMcpError(`Unsupported MCP tool "${name}".`, 400, 'UNKNOWN_TOOL');
      if (!isJobTool && !scopeAllowsRequirement(effectiveScopes, required)) {
        const challengeScope = name === 'protocol_list' ? 'module:read' : requiredScopeHeaderValue(required);
        throw new MemoryMcpError(
          formatInsufficientScopeMessage(challengeScope, effectiveScopes, `Calling ${name}`),
          403,
          'INSUFFICIENT_SCOPE',
          challengeScope,
        );
      }
      if (isJobTool && name === 'job_respond' && args.action === 'answer' && !effectiveScopes.includes('apps:manage')) {
        throw new MemoryMcpError(
          formatInsufficientScopeMessage('apps:manage', effectiveScopes, 'Answering app-builder clarifications'),
          403,
          'INSUFFICIENT_SCOPE',
          'apps:manage',
        );
      }
    }
    const validatedArgs = validateMcpToolArguments(name, args);
    if (!validatedArgs.ok) throw new MemoryMcpError(validatedArgs.issue.message, 400, validatedArgs.issue.code);
    if (this.options.isUnattendedWake?.() && (name === 'conversation_sync' || name === 'app_build')) {
      throw new MemoryMcpError(UNATTENDED_WAKE_WRITE_MESSAGE, 403, 'UNATTENDED_WAKE_READ_ONLY');
    }
    const isBatchMemoryPropose = name === 'memory_propose' && Array.isArray(args.items);
    if (
      !isBatchMemoryPropose &&
      (WRITE_RATE_LIMITED_TOOLS.has(name) ||
        (name === 'job_respond' && (args.action === 'answer' || args.action === 'retry')))
    ) {
      this.checkWriteRateLimit(entry);
    }

    return dispatchMcpTool(this, name, { entry, effectiveScopes, signal: options.signal }, args);
  }
}
