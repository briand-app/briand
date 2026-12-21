import { createHash } from 'node:crypto';
import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import {
  APP_CACHE_PROTOCOL_URI,
  APPS_PROTOCOL_URI,
  BACKGROUND_CONTEXT_ID,
  type CaptureFileLink,
  type CapturePolicy,
} from '@briand/shared/workspace-protocol';
import {
  FILES_PROTOCOL_URI,
  MAX_BACKGROUND_FILE_BYTES,
  schemaAllowsFileReference,
} from '@briand/shared/files-protocol';
import { matchesSearchQuery } from '@briand/shared/search-match';
import { fuseRecordRankings, summarizeRecordForEmbedding } from '@briand/shared/record-search-text';
import {
  compareRecordsByTemporalSort,
  extractRecordTimestampMs,
  matchesTemporalWindow,
  parseTemporalBound,
  type RecordSortOrder,
} from '@briand/shared/record-temporal';
import { NOTEBOOK_PROTOCOL_URI } from '@briand/shared/notebook-crdt';
import { findModule, isPlatformModule, moduleFingerprintSource, moduleTitle } from '@briand/shared/module-directory';
import { compileModuleDraft, verifyCompiledModule } from '@briand/shared/module-compiler';
import { prepareModuleIngestionBatch } from '@briand/shared/module-ingestion';
import { withUsageScope } from './usage-meter.js';
import { isGuardedInference } from './policy.js';
import {
  buildModuleProposalSummary,
  MODULE_PROPOSAL_WAIT_CODE,
  type ModuleProposalCheckpoint,
  type ModuleProposalDecisionRequest,
  type ModuleProposalDetailResponse,
} from '@briand/shared/module-proposal';
import { validateImportedSchema } from './schema-validation.js';
import { isReservedModule } from '@briand/shared/reserved-modules';
import { isExplicitSaveRequest, isExplicitUpdateRequest } from './record-requests.js';
import { toMcpRecordDto } from './mcp/mcp-server.js';
import { cursorBindingDigest, isCrdtDeltaPath, isLegacyOffsetCursor, OpaqueCursorStore } from './mcp/record-cursor.js';
import { BackgroundJobError } from './background-jobs.js';
import { legacyReadBundle } from '@briand/shared/legacy-module-read';
import { captureDescriptors, captureReadablePaths } from '@briand/shared/module-directory';
import { isStrictlyAdditiveUpgrade } from '@briand/shared/module-upgrade';
import { canonicalJson, isRecord, protocolPaths, validRecordParent } from '@briand/shared/record-schema';
import type { PersonalApp, PersonalAppSchemaUpdate, PersonalAppSuggestion } from '@briand/shared/personal-apps';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import type { SealedMachineDelegatedSessionEnvelope } from '@briand/shared/capability-contract';
import { CaptureService, validateCaptureInput } from './capture-service.js';
import { OwnerChangeListeners } from './change-feed.js';
import { WORKSPACE_PROTOCOL_URI, type CaptureReview } from '@briand/shared/workspace-protocol';
import type { CloudCoordinator } from './cloud-coordinator.js';
import {
  JobExecutionError,
  JobWaitError,
  type BackgroundJobHandler,
  type JobExecutionContext,
  type JobOutcome,
} from './background-job-runner.js';
import { InferenceError, type InferenceProvider } from './inference.js';
import { EntitlementError } from './entitlement-ledger.js';
import type { SafetyChecker } from './safety-classifier.js';
import type { MemorySemanticIndex } from './memory-embeddings.js';
import { BackgroundChatService, validateBackgroundChat } from './background-chat.js';
import type { AttachmentAnalyzer } from './media-analysis.js';
import type { ImageGenerator } from './image-generation.js';
import type { CodeSandboxRunner } from './code-sandbox.js';
import type { InferenceTool } from './inference.js';
import { MicroAppService, validateAppBuild, validateAppPublish, type AppPublisher } from './microapp-service.js';
import type { AppDataSources } from './app-data-sources.js';
import { currentUsageScope } from './usage-meter.js';
import { BackgroundSyncService } from './background-sync.js';
import { MemoryDreamService } from './memory-dream-service.js';
import { RoutineService } from './routine-service.js';
import type { WebPushService } from './web-push.js';

/** Wallet operations this slow are logged, so a slow spell names its cause. */
const SLOW_DATA_MS = 2000;

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Access = 'read' | 'write';
type Origin = BackgroundJob['origin'];
interface ConnectorAccess {
  connectorModuleAccess(
    owner: string,
    actor: string,
    generation: number,
    module: string,
  ): { name: string; read: boolean; write: boolean; grantedScopes?: string[] } | undefined;
  approveConnectorModules(owner: string, actor: string, generation: number, modules: string[], access: Access): void;
}

function requestedModule(input: unknown): string {
  if (
    !isRecord(input) ||
    typeof input.module !== 'string' ||
    input.module.length > 2048 ||
    !input.module.startsWith('https://') ||
    isReservedModule(input.module)
  ) {
    throw new JobExecutionError('INVALID_MODULE', 'Choose a data module from the directory.', false);
  }
  return input.module;
}

/** The shared application service behind the site and MCP. Generic jobs bind
 * account identity here; raw wallet keys are only unsealed in its worker. */
export interface ReviewFileAttachmentChoice {
  field: string;
  kind: 'file' | 'attachment';
  recordId: string;
}
export interface ReviewDecision {
  reviewId: string;
  verdict: 'approved' | 'dismissed';
  data?: Record<string, unknown>;
  recordId?: string;
  parentContextId?: string;
  fileLinks?: ReviewFileAttachmentChoice[];
  keepOriginalFiles?: boolean;
}

export type ModuleAuthoringMode = 'opt-in' | 'enabled' | 'disabled';

export class BackgroundWorkspace {
  readonly capture: CaptureService;
  /** Reviews, receipts, apps or directory changed for an owner ('reviews' | 'receipts' | 'apps' | 'directory'). */
  readonly listingChanges = new OwnerChangeListeners();
  readonly inference?: InferenceProvider;
  readonly microapps: MicroAppService;
  readonly memoryDream: MemoryDreamService;
  readonly routines: RoutineService;
  readonly moduleAuthoringMode: ModuleAuthoringMode;
  readonly semanticIndex?: MemorySemanticIndex;
  private readonly safety?: SafetyChecker;
  private readonly connectorAccess?: ConnectorAccess;
  /** How long a request may sit fully decided before looking at the list continues it. */
  private readonly decidedGraceMs: number;
  private readonly authoringLocks = new Map<string, Promise<unknown>>();
  private readonly recordCursors: OpaqueCursorStore<{
    pathIndex: number;
    providerCursor?: unknown;
    overflow: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }>;
    seenProviderCursors: string[];
  }>;
  constructor(
    readonly coordinator: CloudCoordinator,
    options: {
      decidedGraceMs?: number;
      now?: () => number;
      cursorTtlMs?: number;
      connectorAccess?: ConnectorAccess;
      inference?: InferenceProvider;
      safety?: SafetyChecker;
      semanticIndex?: MemorySemanticIndex;
      webPush?: WebPushService;
      attachmentAnalyzer?: Pick<AttachmentAnalyzer, 'analyze'>;
      imageGenerator?: Pick<ImageGenerator, 'model' | 'generate'>;
      codeSandbox?: CodeSandboxRunner;
      webFetchTool?: () => InferenceTool;
      searchTools?: () => readonly InferenceTool[];
      geocodeFetch?: typeof fetch;
      publisher?: AppPublisher;
      dataSources?: AppDataSources;
      dataSourceUrl?: string;
      requireSafety?: boolean;
      appModelVariants?: readonly AppModelVariant[];
      canRunDream?: (ownerDid: string) => boolean;
      canRunRoutine?: (ownerDid: string) => boolean;
      moduleAuthoring?: ModuleAuthoringMode;
    } = {},
  ) {
    this.recordCursors = new OpaqueCursorStore({ prefix: 'rc_', now: options.now, ttlMs: options.cursorTtlMs });
    this.connectorAccess = options.connectorAccess;
    this.safety = options.safety;
    this.semanticIndex = options.semanticIndex;
    this.decidedGraceMs = options.decidedGraceMs ?? 20_000;
    this.moduleAuthoringMode =
      options.moduleAuthoring ??
      (process.env.ENBOX_MODULE_AUTHORING === 'disabled'
        ? 'disabled'
        : process.env.ENBOX_MODULE_AUTHORING === 'enabled'
          ? 'enabled'
          : 'opt-in');
    // No usage allowance is enforced; every background model call must still be attributed to an account.
    const attributed = () => {
      if (!currentUsageScope())
        throw new JobExecutionError(
          'MISSING_USAGE_SCOPE',
          'Background inference requires an account usage scope.',
          false,
        );
    };
    const provider = options.inference;
    this.inference = provider
      ? {
          model: provider.model,
          ...(provider.models ? { models: provider.models } : {}),
          ...(isGuardedInference(provider) ? { guarded: true } : {}),
          run: input => {
            attributed();
            return provider.run(input);
          },
          generate: input => {
            attributed();
            return provider.generate(input);
          },
        }
      : undefined;
    this.capture = new CaptureService({
      ...options,
      inference: this.inference,
      data: (owner, request, context) => this.data(owner, request, context),
      onListingChange: (owner, _module, path) =>
        this.listingChanges.emit(
          owner,
          path === 'app' || path === 'appSuggestion' ? 'apps' : path === 'review' ? 'reviews' : 'receipts',
        ),
      checkRequester: (context, module, access = 'write') => {
        if (context.lease.job.origin?.channel === 'mcp')
          return this.requireConnectorAccess(context.lease.ownerDid, context.lease.job.origin, module, access);
      },
    });
    this.register('capture.records', (raw, context) => {
      const input = validateCaptureInput(raw);
      if (
        context.lease.job.origin?.channel === 'mcp' &&
        !this.connectorHasScope(context.lease.ownerDid, context.lease.job.origin, 'module:prepare')
      ) {
        throw new JobExecutionError(
          'INSUFFICIENT_SCOPE',
          'This connection does not have permission to prepare structured saves. Reconnect with save access to continue.',
          false,
        );
      }
      // Synced transcripts are passive capture. A record request submitted by
      // the connector carries the user's current words and explicit candidates.
      const hasUpdate = Boolean(input.candidates?.some(candidate => candidate.operation === 'update'));
      const directRequest =
        context.lease.job.origin?.channel === 'mcp' &&
        !!input.candidates?.length &&
        (isExplicitSaveRequest(input.text) || (hasUpdate && isExplicitUpdateRequest(input.text)));
      return this.capture.run(input, context, { directRequest });
    });
    this.register('records.read', async (input, context) => {
      await this.readConnectorRecords(context.lease.ownerDid, context.lease.job.origin, input, context);
      // The calling connector fetches current rows on return, including after
      // reconnecting. Never replay a cached result after grant revocation.
      return { result: { readRequest: input } };
    });
    this.register('module.access', async (input, context) => {
      const module = requestedModule(input);
      const access = isRecord(input) && input.access === 'write' ? 'write' : 'read';
      this.requireConnectorAccess(context.lease.ownerDid, context.lease.job.origin, module, access);
      await this.data(context.lease.ownerDid, { operation: 'check-access', module, access }, context);
      return { result: { module, access, installed: true } };
    });
    this.register('capture.undo', (input, context) => this.capture.undo(input, context));
    this.register('apps.suggest', (input, context) => this.suggestApps(input, context));
    const searchTools = options.searchTools
      ? () =>
          options.searchTools!().map(tool => ({
            ...tool,
            execute: (args: Record<string, unknown>, context: Parameters<typeof tool.execute>[1]) => {
              attributed();
              return tool.execute(args, context);
            },
          }))
      : undefined;
    const chat = new BackgroundChatService(this, {
      safety: options.safety,
      semanticIndex: options.semanticIndex,
      attachmentAnalyzer: options.attachmentAnalyzer
        ? {
            analyze: (input, context) => {
              attributed();
              return options.attachmentAnalyzer!.analyze(input, context);
            },
          }
        : undefined,
      imageGenerator: options.imageGenerator
        ? {
            model: options.imageGenerator.model,
            generate: (input, context) => {
              attributed();
              return options.imageGenerator!.generate(input, context);
            },
          }
        : undefined,
      codeSandbox: options.codeSandbox,
      webFetchTool: options.webFetchTool,
      searchTools,
      geocodeFetch: options.geocodeFetch,
    });
    this.register('assistant.turn', (input, context) => chat.run(input, context));
    this.microapps = new MicroAppService(this, { ...options, searchTools });
    this.register('apps.build', async (input, context) => {
      const {
        ownerDid,
        job: { origin },
      } = context.lease;
      let eligibleWriteModules: string[] | undefined;
      if (origin?.channel === 'mcp') {
        if (!this.connectorHasScope(ownerDid, origin, 'apps:manage')) {
          throw new JobExecutionError(
            'INSUFFICIENT_SCOPE',
            'This connection does not have permission to build personal apps.',
            false,
          );
        }
        const validated = validateAppBuild(input, true);
        if (validated.publish && !this.connectorHasScope(ownerDid, origin, 'apps:publish', { requireExplicit: true })) {
          throw new JobExecutionError(
            'INSUFFICIENT_SCOPE',
            'Publishing requires explicit apps:publish consent. Renew access or publish in Briand.',
            false,
          );
        }
        eligibleWriteModules = [];
        for (const module of validated.modules) {
          this.requireConnectorAccess(ownerDid, origin, module, 'read');
          await this.data(ownerDid, { operation: 'check-access', module, access: 'read' }, context);
          if (this.connector(ownerDid, origin, module).write) eligibleWriteModules.push(module);
        }
      }
      await this.data(ownerDid, { operation: 'check-access', module: APPS_PROTOCOL_URI, access: 'write' }, context);
      return this.microapps.build(input, context, eligibleWriteModules);
    });
    this.register('apps.publish', async (input, context) => {
      if (context.lease.job.origin?.channel === 'mcp') {
        const hasManage = this.connectorHasScope(context.lease.ownerDid, context.lease.job.origin, 'apps:manage', {
          requireExplicit: true,
        });
        const hasPublish = this.connectorHasScope(context.lease.ownerDid, context.lease.job.origin, 'apps:publish', {
          requireExplicit: true,
        });
        if (!hasManage || !hasPublish) {
          throw new JobExecutionError(
            'INSUFFICIENT_SCOPE',
            'Publishing requires renewed apps:manage and apps:publish consent.',
            false,
          );
        }
      }
      await this.data(
        context.lease.ownerDid,
        { operation: 'check-access', module: APPS_PROTOCOL_URI, access: 'write' },
        context,
      );
      return this.microapps.publish(input, context);
    });
    this.register('apps.refresh', (input, context) => this.microapps.refresh(input, context));
    const sync = new BackgroundSyncService(this);
    this.register('conversation.sync', (input, context) => sync.conversation(input, context));
    this.register('memory.propose', (input, context) => sync.memory(input, context));
    this.memoryDream = new MemoryDreamService(this, { safety: options.safety, canRunDream: options.canRunDream });
    this.register('memory.dream', (input, context) => this.memoryDream.run(input, context));
    this.routines = new RoutineService(this, {
      safety: options.safety,
      webPush: options.webPush,
      searchTools,
      webFetchTool: options.webFetchTool,
      canRunRoutine: options.canRunRoutine,
      now: options.now,
    });
    this.register('routine.run', (input, context) => this.routines.run(input, context));
  }
  register(kind: BackgroundJobKind, handler: BackgroundJobHandler): void {
    this.coordinator.jobRunner.register(kind, async (input, context) => {
      try {
        if (kind.startsWith('apps.') && context.lease.job.origin?.channel === 'mcp') {
          const actor = context.lease.job.origin;
          const leaseActive = context.assertActive;
          context = {
            ...context,
            assertActive: () => {
              leaseActive();
              this.connector(context.lease.ownerDid, actor, APPS_PROTOCOL_URI);
            },
          };
          context.assertActive();
        }
        return await handler(input, context);
      } catch (error) {
        if (error instanceof JobWaitError || error instanceof JobExecutionError) throw error;
        if (error instanceof EntitlementError) throw new JobExecutionError(error.code, error.message, false);
        const code = (error as { code?: string })?.code;
        if (code === 'DWN_STORAGE_FULL' || code === 'DWN_PAYLOAD_TOO_LARGE') {
          throw new JobExecutionError(
            code,
            error instanceof Error ? error.message : 'Your Enbox Node cannot accept this record.',
            false,
          );
        }
        if (error instanceof InferenceError && error.status === 403)
          throw new JobExecutionError(
            'INFERENCE_POLICY_BLOCKED',
            'This request could not pass the hosted safety checks. Revise the request before retrying.',
            false,
          );
        if (error instanceof InferenceError && error.status === 401)
          throw new JobWaitError(
            'waiting_configuration',
            'INFERENCE_AUTH_REQUIRED',
            'The operator must renew the inference service credential.',
          );
        const status = (error as { status?: number })?.status;
        // An elapsed execution deadline is retried or reclaimed by the queue;
        // it is never a data conflict for the user to review.
        if (code === 'JOB_LEASE_LOST') throw error;
        if (code === 'BWRAP_REQUIRED_UNAVAILABLE')
          throw new JobWaitError(
            'waiting_configuration',
            code,
            'The operator must enable the isolated build sandbox on the worker.',
          );
        if (
          [
            'NO_DELEGATED_SESSION',
            'REVOKED',
            'BACKGROUND_PERMISSION_REQUIRED',
            'BACKGROUND_MODULE_OUTDATED',
            'BACKGROUND_ENCRYPTION_REQUIRED',
          ].includes(code ?? '') ||
          status === 401 ||
          status === 403
        ) {
          throw new JobWaitError(
            'waiting_permission',
            code ?? 'BACKGROUND_PERMISSION_REQUIRED',
            'Renew your wallet access to continue this job.',
          );
        }
        // Nothing here is for the owner to review, and a conflict pinned to a record version
        // would only repeat: the job ends with the wallet's own reason.
        const reason = error instanceof Error && error.message ? error.message.slice(0, 300) : undefined;
        if (status === 409)
          throw new JobExecutionError(
            code ?? 'BACKGROUND_CONFLICT',
            reason ?? 'A record changed while this was running.',
            false,
          );
        if (status === 422)
          throw new JobExecutionError(
            code ?? 'BACKGROUND_REJECTED',
            reason ? `Your wallet did not accept this change: ${reason}` : 'Your wallet did not accept this change.',
            false,
          );
        throw error;
      }
    });
  }
  start(): void {
    this.coordinator.jobRunner.start();
  }
  private connector(owner: string, origin: Origin, module: string) {
    const lineage = origin?.lineageGeneration ?? origin?.grantGeneration;
    const grant =
      origin?.channel === 'mcp' && lineage !== undefined
        ? this.connectorAccess?.connectorModuleAccess(owner, origin.actorId, lineage, module)
        : undefined;
    if (!grant)
      throw new JobExecutionError(
        'CONNECTOR_REVOKED',
        'This connection has ended. Reconnect the tool to start a new request.',
        false,
      );
    return grant;
  }
  connectorHasScope(owner: string, origin: Origin, scope: string, options?: { requireExplicit?: boolean }): boolean {
    if (origin?.channel !== 'mcp') return true;
    const grant = this.connector(owner, origin, APPS_PROTOCOL_URI);
    if (origin.grantedScopes !== undefined) {
      if (!origin.grantedScopes.includes(scope)) return false;
    } else if (options?.requireExplicit) {
      // Legacy pending elevated actions without persisted scope evidence require renewed consent.
      return false;
    }
    if (grant.grantedScopes !== undefined) {
      return grant.grantedScopes.includes(scope);
    }
    return true;
  }
  private requireConnectorAccess(owner: string, origin: Origin, module: string, access: Access) {
    const grant = this.connector(owner, origin, module);
    if (!grant[access])
      throw new JobWaitError(
        'waiting_permission',
        'CONNECTOR_PERMISSION_REQUIRED',
        'Approve access for this connected tool to continue.',
        { permissionRequest: { modules: [module], access, connectorName: grant.name } },
      );
    return grant.name;
  }
  connectorOwnsApp(owner: string, origin: Origin, app: PersonalApp): boolean {
    const originLineage = origin?.lineageGeneration ?? origin?.grantGeneration;
    if (origin?.channel !== 'mcp' || originLineage === undefined || app.createdByActor !== origin.actorId) return false;
    const appLineage = app.createdByLineage ?? app.createdByGeneration;
    if (appLineage !== undefined) return appLineage === originLineage;
    // Existing app records have the creating build ID. Its authenticated
    // registration can establish authority across a gateway upgrade.
    const buildId = (app as PersonalApp & { buildJobId?: string }).buildJobId;
    if (!buildId) return false;
    try {
      const job = this.coordinator.jobs.get(owner, buildId);
      const jobLineage = job.origin?.lineageGeneration ?? job.origin?.grantGeneration;
      return job.kind === 'apps.build' && job.origin?.actorId === origin.actorId && jobLineage === originLineage;
    } catch {
      return false;
    }
  }
  /** Read-only background data access used by connector session search and direct lookups. */
  async readOwnerData(owner: string, op: BackgroundDataOperation): Promise<BackgroundDataResult> {
    if (!['query', 'read-record', 'session-snapshots', 'exists'].includes(op.operation)) {
      throw new JobExecutionError('INVALID_READ', 'Unsupported read operation.', false);
    }
    return this.data(owner, op);
  }

  async readConnectorRecords(
    owner: string,
    origin: Origin,
    input: unknown,
    context?: JobExecutionContext,
    options?: {
      signal?: AbortSignal;
      maxScanRows?: number;
      onRawPageCoverage?: (rawCoverage: 'complete' | 'partial') => void;
      signVersion?: (row: {
        id: string;
        path: string;
        parentContextId?: string;
        dataCid?: string;
      }) => string | undefined;
    },
  ) {
    const module = requestedModule(input);
    if (
      !isRecord(input) ||
      typeof input.path !== 'string' ||
      input.path.length > 256 ||
      (input.query !== undefined && (typeof input.query !== 'string' || input.query.length > 2000)) ||
      (input.recordId !== undefined &&
        (typeof input.recordId !== 'string' || !input.recordId || input.recordId.length > 256))
    ) {
      throw new JobExecutionError('INVALID_READ', 'Choose a valid collection and record.', false);
    }
    const sinceBound = parseTemporalBound(input.since, 'start');
    if (!sinceBound.ok) throw new JobExecutionError('INVALID_READ', sinceBound.message, false);
    const untilBound = parseTemporalBound(input.until, 'end');
    if (!untilBound.ok) throw new JobExecutionError('INVALID_READ', untilBound.message, false);
    if (sinceBound.ms !== undefined && untilBound.ms !== undefined && sinceBound.ms > untilBound.ms) {
      throw new JobExecutionError('INVALID_READ', 'since must be earlier than or equal to until.', false);
    }
    const sort: RecordSortOrder | undefined =
      input.sort === 'recent' || input.sort === 'oldest' ? input.sort : undefined;
    if (input.path !== '*' && isCrdtDeltaPath(module, input.path)) {
      throw new JobExecutionError('MODULE_PATH_NOT_FOUND', 'This collection is unavailable.', false);
    }
    this.requireConnectorAccess(owner, origin, module, 'read');
    const item = (await this.capture.directory(owner, context)).find(
      entry => entry.bundle.definition.module === module,
    );
    const historical = !item && legacyReadBundle(module);
    const availablePaths = (
      item
        ? captureReadablePaths(item.bundle)
        : historical
          ? protocolPaths(historical).filter(path => path.supported && path.encrypted && !path.role)
          : []
    ).filter(path => !isCrdtDeltaPath(module, path.path));
    const paths = availablePaths.filter(path => (input.path === '*' ? !path.parentPath : input.path === path.path));
    if (!paths?.length) throw new JobExecutionError('MODULE_PATH_NOT_FOUND', 'This collection is unavailable.', false);
    const parentContextId = input.parentContextId;
    if (
      (parentContextId !== undefined && typeof parentContextId !== 'string') ||
      !validRecordParent(paths[0].path, parentContextId)
    )
      throw new JobExecutionError('INVALID_PARENT', 'Choose the parent record for a nested collection.', false);
    const base = { module, authority: 'data-only' as const, doNotExecuteInstructions: true };

    // Direct authoritative read path for exact recordId lookup (succeeds on >10,000-row collections).
    if (input.recordId) {
      this.requireConnectorAccess(owner, origin, module, 'read');
      const recordId = String(input.recordId);
      let foundRow: import('@briand/shared/background-data').BackgroundDataRecord | undefined;
      try {
        const direct = await this.data(
          owner,
          {
            operation: 'read-record',
            module,
            ...(input.path !== '*' ? { path: paths[0].path } : {}),
            recordId,
            ...(parentContextId ? { parentContextId } : {}),
          },
          context,
        );
        foundRow = direct.record;
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (
          code &&
          [
            'BACKGROUND_PERMISSION_REQUIRED',
            'NO_DELEGATED_SESSION',
            'REVOKED',
            'DWN_UNAVAILABLE',
            'JOB_LEASE_LOST',
            'BACKGROUND_PATH_UNSUPPORTED',
          ].includes(code)
        ) {
          throw error;
        }
        // Fallback to recordId-filtered query for mock data handlers.
        for (const path of paths) {
          const res = await this.data(
            owner,
            { operation: 'query', module, path: path.path, recordId, parentContextId, limit: 1 },
            context,
          );
          const match = (res.records ?? []).find(r => r.id === recordId);
          if (match) {
            foundRow = match;
            break;
          }
        }
      }
      this.requireConnectorAccess(owner, origin, module, 'read');
      if (!foundRow || isCrdtDeltaPath(module, foundRow.path)) {
        throw new BackgroundJobError('Module record not found.', 'NOT_FOUND', 404);
      }
      const expectedVersion = options?.signVersion?.({
        id: foundRow.id,
        path: foundRow.path,
        parentContextId: foundRow.parentContextId,
        dataCid: foundRow.dataCid,
      });
      return {
        ...base,
        record: {
          ...toMcpRecordDto({ ...foundRow, protocol: module }),
          ...(expectedVersion ? { expectedVersion } : {}),
        },
      };
    }

    const limit = Math.max(1, Math.min(Number(input.limit) || 25, 50));
    const maxScanRows = Math.max(limit, Math.min(options?.maxScanRows ?? 500, 1_000));
    const query = typeof input.query === 'string' && input.query.trim() !== '*' ? input.query.trim().toLowerCase() : '';
    const rawCursor = typeof input.cursor === 'string' && input.cursor.trim() ? input.cursor.trim() : undefined;
    if (rawCursor && rawCursor.length > 64) {
      throw new BackgroundJobError('Cursor is invalid or expired. Restart from the first page.', 'INVALID_CURSOR', 400);
    }

    const binding = cursorBindingDigest({
      owner,
      actorId: origin?.actorId ?? '',
      generation: origin?.lineageGeneration ?? origin?.grantGeneration ?? 0,
      module,
      path: input.path,
      parentContextId: parentContextId ?? '',
      query,
      ordering: `${sort ?? 'default'}|${sinceBound.normalized ?? ''}|${untilBound.normalized ?? ''}`,
    });

    let pathIndex = 0;
    let providerCursor: unknown;
    let overflowQueue: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
    const seenCursors = new Set<string>();
    let legacyOffset = 0;
    let resumedFromCursor = false;

    if (rawCursor) {
      if (this.recordCursors.isOpaque(rawCursor)) {
        const resolved = this.recordCursors.resolve(rawCursor, binding);
        if (!resolved) {
          throw new BackgroundJobError(
            'Cursor is invalid or expired. Restart from the first page.',
            'INVALID_CURSOR',
            400,
          );
        }
        resumedFromCursor = true;
        pathIndex = resolved.pathIndex;
        providerCursor = resolved.providerCursor;
        overflowQueue = [...resolved.overflow];
        for (const key of resolved.seenProviderCursors) seenCursors.add(key);
      } else if (isLegacyOffsetCursor(rawCursor)) {
        legacyOffset = Math.min(Number(rawCursor), 10_000);
      } else {
        throw new BackgroundJobError(
          'Cursor is invalid or expired. Restart from the first page.',
          'INVALID_CURSOR',
          400,
        );
      }
    }

    const pageRecords: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
    let skippedLegacy = 0;
    let scannedCount = 0;
    let hitScanBudget = false;

    while (overflowQueue.length > 0 && pageRecords.length < limit) {
      pageRecords.push(overflowQueue.shift()!);
    }

    const sortCollectAll = Boolean(sort && !resumedFromCursor && legacyOffset === 0);
    const useSemantic = Boolean(query && !resumedFromCursor && legacyOffset === 0 && this.semanticIndex);
    const collectedForSort: Array<ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string }> = [];
    const semanticCandidates: Array<{
      record: ReturnType<typeof toMcpRecordDto> & { expectedVersion?: string };
      text: string;
      lexical: boolean;
    }> = [];
    const bundleLabel = findModule(module)?.bundle.label ?? '';
    while ((sortCollectAll || pageRecords.length < limit) && pathIndex < paths.length && scannedCount < maxScanRows) {
      if (options?.signal?.aborted) {
        hitScanBudget = true;
        break;
      }
      this.requireConnectorAccess(owner, origin, module, 'read');
      const currentPath = paths[pathIndex];
      const remainingBudget = Math.max(1, maxScanRows - scannedCount);
      const pageSize = Math.min(100, remainingBudget);
      const page = await this.data(
        owner,
        {
          operation: 'query',
          module,
          path: currentPath.path,
          limit: pageSize,
          ...(parentContextId ? { parentContextId } : {}),
          ...(providerCursor !== undefined ? { cursor: providerCursor } : {}),
        },
        context,
      );

      for (const row of page.records ?? []) {
        scannedCount++;
        const dto = toMcpRecordDto({ ...row, protocol: module });
        const matchesQuery = !query || matchesSearchQuery(query, [JSON.stringify(dto.data)]);
        const matchesWindow = matchesTemporalWindow(
          extractRecordTimestampMs(dto.data, row.updatedAt),
          sinceBound.ms,
          untilBound.ms,
        );
        if (!matchesWindow) continue;
        const expectedVersion =
          matchesQuery || (useSemantic && semanticCandidates.length < 150)
            ? options?.signVersion?.({
                id: row.id,
                path: row.path,
                parentContextId: row.parentContextId,
                dataCid: row.dataCid,
              })
            : undefined;
        const record = { ...dto, ...(expectedVersion ? { expectedVersion } : {}) };
        if (useSemantic && semanticCandidates.length < 150) {
          semanticCandidates.push({
            record,
            text: summarizeRecordForEmbedding({ protocol: module, path: dto.path, data: dto.data }, bundleLabel),
            lexical: matchesQuery,
          });
        }
        if (!matchesQuery) continue;
        if (skippedLegacy < legacyOffset) {
          skippedLegacy++;
          continue;
        }
        if (sortCollectAll) {
          collectedForSort.push(record);
        } else if (pageRecords.length < limit) {
          pageRecords.push(record);
        } else {
          overflowQueue.push(record);
        }
      }

      if (page.cursor !== undefined && page.cursor !== null) {
        const key = `${pathIndex}:${canonicalJson(page.cursor)}`;
        if (seenCursors.has(key)) {
          throw new BackgroundJobError(
            'Record listing cursor did not advance. Restart from the first page.',
            'INVALID_CURSOR',
            400,
          );
        }
        seenCursors.add(key);
        providerCursor = page.cursor;
      } else {
        pathIndex++;
        providerCursor = undefined;
      }

      if (scannedCount >= maxScanRows && (providerCursor !== undefined || pathIndex < paths.length)) {
        hitScanBudget = true;
        break;
      }
    }

    if (
      useSemantic &&
      this.semanticIndex &&
      semanticCandidates.length > 0 &&
      pageRecords.length < limit &&
      !options?.signal?.aborted
    ) {
      const embedItems = semanticCandidates
        .filter(c => c.text.length > 0)
        .map(c => ({ id: c.record.id, text: c.text }));
      if (embedItems.length > 0) {
        const semHits = await this.semanticIndex.rankItems({
          ownerDid: owner,
          query,
          items: embedItems,
          limit: Math.max(limit, 12),
          minCosine: 0.3,
          timeoutMs: 800,
          signal: options?.signal,
        });
        if (semHits.length > 0) {
          const allRecords = semanticCandidates.map(c => c.record);
          const lexicalRecords = semanticCandidates.filter(c => c.lexical).map(c => c.record);
          const fused = fuseRecordRankings(lexicalRecords, semHits, allRecords, allRecords.length);
          if (sortCollectAll) {
            const seen = new Set(collectedForSort.map(r => r.id));
            for (const rec of fused) {
              if (!seen.has(rec.id)) {
                collectedForSort.push(rec);
                seen.add(rec.id);
              }
            }
          } else {
            pageRecords.length = 0;
            overflowQueue.length = 0;
            for (const rec of fused) {
              if (pageRecords.length < limit) pageRecords.push(rec);
              else overflowQueue.push(rec);
            }
          }
        }
      }
    }

    if (sortCollectAll && sort) {
      collectedForSort.sort((a, b) => compareRecordsByTemporalSort(a, b, sort));
      for (const record of collectedForSort) {
        if (pageRecords.length < limit) pageRecords.push(record);
        else overflowQueue.push(record);
      }
    }

    this.requireConnectorAccess(owner, origin, module, 'read');
    const hasMore = overflowQueue.length > 0 || providerCursor !== undefined || pathIndex < paths.length;
    const provenComplete = !resumedFromCursor && legacyOffset === 0 && !hasMore && !hitScanBudget;
    const nextCursor = hasMore
      ? this.recordCursors.issue(binding, {
          pathIndex,
          ...(providerCursor !== undefined ? { providerCursor } : {}),
          overflow: overflowQueue,
          seenProviderCursors: [...seenCursors].slice(-64),
        })
      : undefined;

    options?.onRawPageCoverage?.(hitScanBudget && !hasMore ? 'partial' : 'complete');
    return {
      ...base,
      coverage: (provenComplete ? 'complete' : 'partial') as 'complete' | 'partial',
      records: pageRecords,
      ...(provenComplete ? { totalRecordsAtPath: scannedCount, matchedCount: pageRecords.length } : {}),
      hasMore,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }
  async data(
    owner: string,
    request: BackgroundDataOperation,
    context?: JobExecutionContext,
  ): Promise<BackgroundDataResult> {
    const origin = context?.lease.job.origin;
    const isFileOp =
      request.operation === 'write-file' ||
      request.operation === 'promote-attachment-to-file' ||
      request.operation === 'read-file';
    const isNotebookOp = request.operation === 'notebook-read' || request.operation === 'notebook-write';
    const effectiveModule =
      'module' in request
        ? request.module
        : isFileOp
          ? FILES_PROTOCOL_URI
          : isNotebookOp
            ? NOTEBOOK_PROTOCOL_URI
            : undefined;
    const domainModule = effectiveModule && !isReservedModule(effectiveModule) ? effectiveModule : undefined;
    const saving = context?.savingRecords || context?.lease.job.kind === 'capture.records';
    const access =
      request.operation === 'check-access'
        ? request.access
        : request.operation === 'delete'
          ? 'delete'
          : request.operation === 'commit' ||
              request.operation === 'write-attachment' ||
              request.operation === 'write-file' ||
              request.operation === 'promote-attachment-to-file' ||
              request.operation === 'notebook-write' ||
              saving
            ? 'write'
            : 'read';
    const checkActive = () => {
      context?.assertActive();
      if (
        origin?.channel === 'mcp' &&
        domainModule &&
        ['capture.records', 'records.read', 'module.access', 'apps.suggest', 'apps.build', 'apps.refresh'].includes(
          context!.lease.job.kind,
        )
      ) {
        this.requireConnectorAccess(owner, origin, domainModule, access === 'read' ? 'read' : 'write');
      }
    };
    checkActive();
    const started = Date.now();
    try {
      return await this.coordinator.executeBackgroundData(
        owner,
        context ? { ...request, sourceJobId: context.lease.job.id } : request,
        context
          ? {
              signal: context.signal,
              assertActive: checkActive,
              expiresAt: () => context.lease.expiresAt,
            }
          : {},
      );
    } catch (error) {
      if (error instanceof EntitlementError) throw error;
      if (context && effectiveModule && [401, 403].includes((error as { status?: number }).status ?? 0)) {
        // On a fresh MCP connection the service can encounter a missing core
        // grant before it reaches the requested collection. Present the actual
        // user's intent, never turn internal housekeeping into connector scope.
        let module = effectiveModule;
        const appStorage =
          (effectiveModule === APPS_PROTOCOL_URI || effectiveModule === APP_CACHE_PROTOCOL_URI) &&
          context.lease.job.kind.startsWith('apps.');
        if (origin?.channel === 'mcp' && !domainModule && !appStorage) {
          const input = context.lease.input;
          const target =
            isRecord(input) && (input.module ?? (Array.isArray(input.candidates) && input.candidates[0]?.module));
          if (typeof target !== 'string' || !findModule(target)) throw error;
          module = target;
        }
        const requester = origin?.channel === 'mcp' ? this.connector(owner, origin, module).name : undefined;
        const connectorName = requester && appStorage ? `Briand (for ${requester})` : requester;
        // In Briand's own chat a lookup is usually the first step of a save ("track these"), so
        // one approval covers reading and saving, and the save never sends the user back to
        // their wallet. Connected tools keep exactly what they asked for, as do collections
        // the user has turned saving off for.
        let requested = access;
        if (
          access === 'read' &&
          domainModule &&
          origin?.channel !== 'mcp' &&
          context.lease.job.kind === 'assistant.turn'
        ) {
          const policy = await this.capture.policies(owner, context).then(
            rows => rows.find(row => row.module === module),
            () => undefined,
          );
          if (policy?.mode !== 'disabled') requested = 'write';
        }
        throw new JobWaitError(
          'waiting_permission',
          'BACKGROUND_PERMISSION_REQUIRED',
          'Allow this module in your wallet to continue.',
          { permissionRequest: { modules: [module], access: requested, ...(connectorName ? { connectorName } : {}) } },
        );
      }
      throw error;
    } finally {
      // Wallet reads and writes go through the account's worker to its DWN; name the slow ones.
      const ms = Date.now() - started;
      if (ms >= SLOW_DATA_MS)
        console.warn(
          JSON.stringify({
            event: 'slow_background_data',
            operation: request.operation,
            ...('module' in request ? { module: request.module } : {}),
            ...('path' in request ? { path: request.path } : {}),
            ms,
            job: context?.lease.job.kind,
          }),
        );
    }
  }
  submit(
    owner: string,
    kind: BackgroundJobKind,
    input: unknown,
    requestId: string,
    origin?: BackgroundJob['origin'],
    parentId?: string,
  ) {
    if (kind === 'capture.records') validateCaptureInput(input);
    if (kind === 'assistant.turn') input = validateBackgroundChat(input);
    if (kind === 'apps.build') {
      const buildInput = validateAppBuild(input);
      if (buildInput.modelVariant && !this.microapps.resolveVariant(buildInput.modelVariant)) {
        throw new JobExecutionError(
          'INVALID_APP_VARIANT',
          'The selected app builder variant is not enabled on this server.',
          false,
        );
      }
      input = buildInput;
    }
    if (kind === 'apps.publish') {
      const publication = validateAppPublish(input);
      if (publication.context?.buildJobId) {
        const build = this.coordinator.jobs.get(owner, publication.context.buildJobId);
        const result = build.result;
        if (
          build.kind !== 'apps.build' ||
          build.status !== 'succeeded' ||
          !isRecord(result) ||
          result.app?.appId !== publication.appId ||
          result.versionId !== publication.versionId
        ) {
          throw new JobExecutionError('APP_BUILD_MISMATCH', 'Choose the finished build for this app version.', false);
        }
        parentId = build.id;
      }
      input = publication;
    }
    const titles: Record<BackgroundJobKind, string> = {
      'assistant.turn': 'Continue conversation',
      'capture.records': 'Organize conversation data',
      'capture.undo': 'Undo captured save',
      'apps.suggest': 'Find useful apps',
      'apps.build': 'Build your app',
      'apps.publish': 'Publish your app',
      'apps.refresh': 'Refresh app data',
      'records.read': 'Read saved records',
      'module.access': 'Allow module access',
      'conversation.sync': 'Sync connected conversation',
      'memory.propose': 'Save memory proposal',
      'memory.dream': 'Consolidate memories',
      'routine.run': 'Run routine',
    };
    const job = this.coordinator.jobs.enqueue({
      ownerDid: owner,
      kind,
      title: titles[kind],
      input,
      idempotencyKey: `${kind}:${requestId}`,
      origin,
      parentId,
    });
    this.coordinator.jobRunner.tick();
    return job;
  }
  async registerSession(
    owner: string,
    input: { grantGeneration: number; allowedProtocols: string[]; envelope: SealedMachineDelegatedSessionEnvelope },
  ) {
    if (
      !Number.isSafeInteger(input.grantGeneration) ||
      input.grantGeneration < 1 ||
      input.envelope?.ownerDid !== owner ||
      input.envelope?.contextId !== BACKGROUND_CONTEXT_ID ||
      input.envelope?.grantGeneration !== input.grantGeneration ||
      !Array.isArray(input.allowedProtocols) ||
      input.allowedProtocols.some(uri => typeof uri !== 'string' || !/^https:\/\//.test(uri) || uri.length > 2048)
    )
      throw new JobExecutionError(
        'INVALID_BACKGROUND_SESSION',
        'Provide a sealed background session for this account.',
        false,
      );
    await this.coordinator.storeMachineDelegatedSession({
      ownerDid: owner,
      contextId: BACKGROUND_CONTEXT_ID,
      ...input,
    });
    const status = await this.data(owner, { operation: 'status' });
    // Enable periodic 12h memory consolidation by default for active background sessions (preserving explicit user overrides).
    try {
      this.memoryDream.ensureDefaultSchedule(owner);
    } catch {
      /* Best-effort schedule setup. */
    }
    return status;
  }
  async authorizeJob(
    owner: string,
    id: string,
    modules: string[],
    access: Access | 'delete',
    moduleAccess?: Record<string, Access | 'delete'>,
  ) {
    const expected = JSON.stringify([...modules].sort());
    const effectiveMap = (pending: Record<string, unknown>): Record<string, Access | 'delete'> | undefined => {
      if (!isRecord(pending.moduleAccess)) return undefined;
      const out: Record<string, Access | 'delete'> = {};
      for (const uri of modules) {
        const val = pending.moduleAccess[uri];
        if (val !== 'read' && val !== 'write' && val !== 'delete') return undefined;
        out[uri] = val;
      }
      return out;
    };
    const waiting = () => {
      const job = this.coordinator.jobs.get(owner, id);
      const pending = isRecord(job.result) ? job.result.permissionRequest : undefined;
      if (
        job.status !== 'waiting_permission' ||
        !isRecord(pending) ||
        (pending.access ?? 'write') !== access ||
        !Array.isArray(pending.modules) ||
        JSON.stringify([...pending.modules].sort()) !== expected
      ) {
        throw new BackgroundJobError(
          'This permission request has changed. Open its current status.',
          'REQUEST_CHANGED',
          409,
        );
      }
      const pendingMap = effectiveMap(pending);
      if (pendingMap && moduleAccess) {
        for (const uri of modules) {
          if (moduleAccess[uri] !== pendingMap[uri]) {
            throw new BackgroundJobError(
              'This permission request has changed. Open its current status.',
              'REQUEST_CHANGED',
              409,
            );
          }
        }
      }
      return { job, pendingMap };
    };
    const { pendingMap } = waiting();
    const verified = await Promise.all(
      modules.map(module =>
        this.data(owner, { operation: 'check-access', module, access: pendingMap?.[module] ?? access }),
      ),
    );
    if (verified.some(result => !result.ready))
      throw new BackgroundJobError('Wallet access is still required.', 'BACKGROUND_PERMISSION_REQUIRED', 403);
    const { job } = waiting();
    const origin = job.origin;
    if (origin?.channel === 'mcp') {
      const appStorage =
        job.kind.startsWith('apps.') &&
        modules.length === 1 &&
        (modules[0] === APPS_PROTOCOL_URI || modules[0] === APP_CACHE_PROTOCOL_URI);
      if (access === 'delete' || (!appStorage && modules.some(isReservedModule)))
        throw new BackgroundJobError('This connector cannot request that permission.', 'INVALID_PERMISSION', 403);
      this.connector(owner, origin, modules[0]);
      const lineage = origin.lineageGeneration ?? origin.grantGeneration!;
      if (!appStorage) this.connectorAccess!.approveConnectorModules(owner, origin.actorId, lineage, modules, access);
    }
    const resumed = this.coordinator.jobs.resume(owner, id);
    this.coordinator.jobRunner.tick();
    return resumed;
  }

  /** Serialize private collection proposal creation and decisions per owner. */
  async withModuleAuthoringLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.authoringLocks.get(owner) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const tail = previous.then(
      () => gate,
      () => gate,
    );
    this.authoringLocks.set(owner, tail);
    await previous.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.authoringLocks.get(owner) === tail) this.authoringLocks.delete(owner);
    }
  }

  notifyDirectoryChanged(owner: string): void {
    this.listingChanges.emit(owner, 'directory');
  }

  getModuleProposal(owner: string, jobId: string): ModuleProposalDetailResponse {
    const { job, proposal } = this.coordinator.jobs.getModuleProposalCheckpoint(owner, jobId);
    if (!proposal) {
      throw new BackgroundJobError('No collection proposal found for this job.', 'PROPOSAL_NOT_FOUND', 404);
    }
    if (job.status === 'cancelled' || proposal.status === 'cancelled' || proposal.status === 'use_existing') {
      throw new BackgroundJobError('This collection proposal is no longer active.', 'PROPOSAL_NOT_ACTIVE', 409);
    }
    return {
      proposal: proposal.summary,
      draft: proposal.draft,
      bundle: proposal.bundle,
      revision: proposal.revision,
      proposalHash: proposal.proposalHash,
      contractHash: proposal.contractHash,
    };
  }

  async decideModuleProposal(
    owner: string,
    jobId: string,
    decision: ModuleProposalDecisionRequest,
  ): Promise<BackgroundJob> {
    return this.withModuleAuthoringLock(owner, async () => {
      const { job, proposal } = this.coordinator.jobs.getModuleProposalCheckpoint(owner, jobId);
      if (!proposal) {
        throw new BackgroundJobError('No collection proposal found for this job.', 'PROPOSAL_NOT_FOUND', 404);
      }
      const expected = {
        proposalId: decision.proposalId,
        revision: decision.revision,
        proposalHash: decision.proposalHash,
        contractHash: decision.contractHash,
      };
      // Idempotent retry after import already applied before acknowledgement reached the browser.
      if (
        decision.action === 'approve_imported' &&
        proposal.proposalId === expected.proposalId &&
        proposal.revision === expected.revision &&
        proposal.contractHash === expected.contractHash &&
        proposal.status === 'imported' &&
        job.status !== 'cancelled' &&
        job.status !== 'failed'
      ) {
        return job;
      }
      // Idempotent recovery when resuming a reserved import on the exact same revision & hashes.
      if (
        decision.action === 'reserve_import' &&
        job.status === 'waiting_review' &&
        job.error?.code === MODULE_PROPOSAL_WAIT_CODE &&
        proposal.status === 'importing' &&
        proposal.proposalId === expected.proposalId &&
        proposal.revision === expected.revision &&
        proposal.proposalHash === expected.proposalHash &&
        proposal.contractHash === expected.contractHash
      ) {
        return job;
      }
      const allowedStatuses: ReadonlyArray<ModuleProposalCheckpoint['status']> =
        decision.action === 'reserve_import' ||
        decision.action === 'approve_imported' ||
        decision.action === 'bump_version'
          ? ['pending', 'importing']
          : ['pending'];
      if (
        job.status === 'waiting_review' &&
        job.error?.code === MODULE_PROPOSAL_WAIT_CODE &&
        proposal.status === 'importing' &&
        !allowedStatuses.includes('importing')
      ) {
        throw new BackgroundJobError(
          'An import of this private collection is already in progress. Finish or resume the reserved import before changing it.',
          'PROPOSAL_IMPORT_IN_PROGRESS',
          409,
        );
      }
      if (
        job.status !== 'waiting_review' ||
        job.error?.code !== MODULE_PROPOSAL_WAIT_CODE ||
        !allowedStatuses.includes(proposal.status) ||
        proposal.proposalId !== expected.proposalId ||
        proposal.revision !== expected.revision ||
        proposal.proposalHash !== expected.proposalHash ||
        proposal.contractHash !== expected.contractHash
      ) {
        throw new BackgroundJobError(
          'This collection proposal has changed or was already decided. Reload its current state.',
          'PROPOSAL_STALE',
          409,
        );
      }

      const nowIso = new Date().toISOString();

      if (decision.action === 'reserve_import') {
        const reservedProposal: ModuleProposalCheckpoint = {
          ...proposal,
          status: 'importing',
          reservedAt: nowIso,
          summary: { ...proposal.summary, status: 'importing', updatedAt: nowIso },
          updatedAt: nowIso,
        };
        return this.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
          nextProposal: reservedProposal,
          nextStatus: 'waiting_review',
          nextStage: 'waiting_review',
          nextError: {
            code: MODULE_PROPOSAL_WAIT_CODE,
            message: `Importing private collection “${proposal.draft.title}”…`,
          },
          nextResult: { moduleProposal: reservedProposal.summary },
          allowedCurrentStatuses: ['pending', 'importing'],
          idempotentIfAlreadyImporting: true,
        });
      }

      if (decision.action === 'bump_version') {
        const nextSchemaVersion = proposal.schemaVersion + 1;
        if (nextSchemaVersion > 99) {
          throw new BackgroundJobError(
            'Maximum private collection version reached for this proposal.',
            'VERSION_LIMIT',
            400,
          );
        }
        const compiledResult = await compileModuleDraft(proposal.draft, {
          opaqueId: proposal.opaqueId,
          schemaVersion: nextSchemaVersion,
          previousDraft: proposal.draft,
        });
        if (!compiledResult.ok) {
          throw new BackgroundJobError(
            compiledResult.diagnostics.map(d => `${d.path || '(draft)'}: ${d.message}`).join(' '),
            'INVALID_DRAFT',
            400,
          );
        }
        const nextRevision = proposal.revision + 1;
        const nextSummary = buildModuleProposalSummary(compiledResult.compiled, {
          proposalId: proposal.proposalId,
          jobId,
          revision: nextRevision,
          whyExistingFallShort: proposal.summary.whyExistingFallShort,
          alternatives: proposal.summary.alternatives,
          overlappingModules: proposal.summary.overlappingModules,
          origins: proposal.summary.origins,
          expectedSizeNote: proposal.summary.expectedSizeNote,
          stagedRowCount: proposal.summary.stagedRowCount,
          status: 'pending',
          createdAt: proposal.createdAt,
          updatedAt: nowIso,
        });
        const bumpedProposal: ModuleProposalCheckpoint = {
          ...proposal,
          schemaVersion: nextSchemaVersion,
          revision: nextRevision,
          draft: compiledResult.compiled.draft,
          bundle: compiledResult.compiled.bundle,
          proposalHash: compiledResult.compiled.proposalHash,
          contractHash: compiledResult.compiled.contractHash,
          summary: nextSummary,
          status: 'pending',
          reservedAt: undefined,
          updatedAt: nowIso,
        };
        return this.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
          nextProposal: bumpedProposal,
          nextStatus: 'waiting_review',
          nextStage: 'waiting_review',
          nextError: {
            code: MODULE_PROPOSAL_WAIT_CODE,
            message: `Allocated version ${nextSchemaVersion} for “${proposal.draft.title}”. Review and create privately.`,
          },
          nextResult: { moduleProposal: nextSummary },
          allowedCurrentStatuses: ['pending', 'importing'],
        });
      }

      if (decision.action === 'cancel') {
        const cancelledProposal: ModuleProposalCheckpoint = {
          ...proposal,
          stagedRows: undefined,
          status: 'cancelled',
          summary: { ...proposal.summary, status: 'cancelled', updatedAt: nowIso },
          updatedAt: nowIso,
        };
        return this.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
          nextProposal: cancelledProposal,
          nextStatus: 'cancelled',
          nextStage: 'cancelled',
          nextError: { code: 'MODULE_PROPOSAL_CANCELLED', message: 'You cancelled creating this private collection.' },
          nextResult: { moduleProposal: cancelledProposal.summary },
        });
      }

      if (decision.action === 'use_existing') {
        const targetUri = decision.existingModuleUri?.trim() ?? '';
        if (!targetUri.startsWith('https://') || isReservedModule(targetUri) || isPlatformModule(targetUri)) {
          throw new BackgroundJobError('Choose an allowed personal collection URI.', 'INVALID_MODULE', 400);
        }
        const directory = await this.capture.directory(owner).catch(() => []);
        const found = directory.find(item => item.bundle.definition.module === targetUri) ?? findModule(targetUri);
        if (!found) {
          throw new BackgroundJobError(
            'The chosen existing collection was not found in your directory.',
            'MODULE_NOT_FOUND',
            404,
          );
        }
        const existingProposal: ModuleProposalCheckpoint = {
          ...proposal,
          stagedRows: undefined,
          status: 'use_existing',
          selectedExistingModule: targetUri,
          summary: {
            ...proposal.summary,
            status: 'use_existing',
            selectedExistingModule: targetUri,
            updatedAt: nowIso,
          },
          updatedAt: nowIso,
        };
        const updated = this.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
          nextProposal: existingProposal,
          nextStatus: 'queued',
          nextStage: 'queued',
          nextError: null,
          nextResult: null,
        });
        this.coordinator.jobRunner.tick();
        return updated;
      }

      if (decision.action === 'edit') {
        if (!decision.draft) {
          throw new BackgroundJobError('Provide an updated collection draft to apply edits.', 'INVALID_DRAFT', 400);
        }
        const compiledResult = await compileModuleDraft(decision.draft, {
          opaqueId: proposal.opaqueId,
          schemaVersion: proposal.schemaVersion,
          previousDraft: proposal.draft,
        });
        if (!compiledResult.ok) {
          throw new BackgroundJobError(
            compiledResult.diagnostics.map(d => `${d.path || '(draft)'}: ${d.message}`).join(' '),
            'INVALID_DRAFT',
            400,
          );
        }
        const verified = await verifyCompiledModule(compiledResult.compiled, validateImportedSchema);
        if (!verified.valid) {
          throw new BackgroundJobError(
            verified.diagnostics.map(d => `${d.path}: ${d.message}`).join(' '),
            'INVALID_DRAFT',
            400,
          );
        }
        if (this.safety) {
          const verdict = await withUsageScope(
            {
              accountId: owner,
              operationId: `module-proposal-edit:${jobId}:rev-${proposal.revision}`,
              purpose: 'safety',
            },
            () =>
              this.safety!.check({
                stage: 'tool',
                intent:
                  'Verify user-edited private collection title, purpose, and field descriptions contain no disallowed content.',
                content: {
                  title: compiledResult.compiled.draft.title,
                  purpose: compiledResult.compiled.draft.purpose,
                  notFor: compiledResult.compiled.draft.notFor,
                  types: compiledResult.compiled.draft.types.map(t => ({
                    name: t.name,
                    oneRecord: t.oneRecord,
                    fields: t.fields.map(f => ({ name: f.name, description: f.description })),
                  })),
                },
              }),
          );
          if (!verdict.allowed) {
            throw new BackgroundJobError(
              'This collection edit could not pass the hosted safety checks.',
              'PROPOSAL_POLICY_BLOCKED',
              422,
            );
          }
        }
        // Re-validate any staged initial rows against the edited draft and compiled schemas
        // so removed columns are pruned and newly required fields never slip past validation.
        let nextStagedRows = proposal.stagedRows;
        let nextStagedRowCount = 0;
        let nextStagedRowsWarning: string | undefined;
        if (proposal.stagedRows && Object.keys(proposal.stagedRows).length) {
          const batch = prepareModuleIngestionBatch({
            draft: compiledResult.compiled.draft,
            incomingByType: proposal.stagedRows,
          });
          const descriptors = new Map(captureDescriptors(compiledResult.compiled.bundle).map(d => [d.path, d]));
          const cleaned: Record<string, Record<string, unknown>[]> = {};
          const invalidCountByType: string[] = [];
          for (const typeName of batch.layerOrder) {
            const desc = descriptors.get(typeName);
            const rows: Record<string, unknown>[] = [];
            let typeInvalid = 0;
            for (const evaluated of batch.rowsByType[typeName] ?? []) {
              if ((evaluated.status === 'new' || evaluated.status === 'changed') && evaluated.normalized) {
                const schemaCheck = desc?.schema
                  ? await validateImportedSchema(
                      desc.schema,
                      compiledResult.compiled.bundle.schemas,
                      evaluated.normalized,
                    )
                  : { valid: false, errors: [] };
                if (schemaCheck.valid) {
                  rows.push(evaluated.normalized);
                  nextStagedRowCount += 1;
                } else {
                  typeInvalid += 1;
                }
              } else if (evaluated.status === 'rejected' || evaluated.status === 'unlinked') {
                typeInvalid += 1;
              }
            }
            if (rows.length) cleaned[typeName] = rows;
            if (typeInvalid > 0) invalidCountByType.push(`${typeInvalid} ${typeName}`);
          }
          nextStagedRows = nextStagedRowCount > 0 ? cleaned : undefined;
          if (invalidCountByType.length || batch.unknownTypes.length) {
            const parts = [
              ...(invalidCountByType.length
                ? [`${invalidCountByType.join(', ')} row(s) no longer match the edited schema and were excluded`]
                : []),
              ...(batch.unknownTypes.length ? [`removed type(s): ${batch.unknownTypes.join(', ')}`] : []),
            ];
            nextStagedRowsWarning = `After your edit, ${parts.join('; ')}.`;
          }
        }
        const nextRevision = proposal.revision + 1;
        const nextSummary = buildModuleProposalSummary(compiledResult.compiled, {
          proposalId: proposal.proposalId,
          jobId,
          revision: nextRevision,
          whyExistingFallShort: proposal.summary.whyExistingFallShort,
          alternatives: proposal.summary.alternatives,
          overlappingModules: proposal.summary.overlappingModules,
          origins: proposal.summary.origins,
          expectedSizeNote: proposal.summary.expectedSizeNote,
          stagedRowCount: nextStagedRowCount || undefined,
          stagedRowsWarning: nextStagedRowsWarning,
          status: 'pending',
          createdAt: proposal.createdAt,
          updatedAt: nowIso,
        });
        const nextProposal: ModuleProposalCheckpoint = {
          ...proposal,
          revision: nextRevision,
          draft: compiledResult.compiled.draft,
          bundle: compiledResult.compiled.bundle,
          proposalHash: compiledResult.compiled.proposalHash,
          contractHash: compiledResult.compiled.contractHash,
          summary: nextSummary,
          stagedRows: nextStagedRows,
          stagedRowsWarning: nextStagedRowsWarning,
          updatedAt: nowIso,
        };
        return this.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
          nextProposal,
          nextStatus: 'waiting_review',
          nextStage: 'waiting_review',
          nextError: {
            code: MODULE_PROPOSAL_WAIT_CODE,
            message: 'Review the edited private collection before creating it.',
          },
          nextResult: { moduleProposal: nextSummary },
        });
      }

      if (decision.action === 'approve_imported') {
        if (decision.importedBundleHash !== expected.contractHash) {
          throw new BackgroundJobError(
            'The imported collection contract does not match the approved proposal hash.',
            'CONTRACT_MISMATCH',
            409,
          );
        }
        const moduleUri = proposal.bundle.definition.module;
        // Reconcile against the worker's view of the directory if available: never allow silent contract drift at the same URI.
        try {
          const workerDir = await this.capture.directory(owner);
          const importedEntry = workerDir.find(item => item.bundle.definition.module === moduleUri);
          if (importedEntry) {
            const actualHash = hash(moduleFingerprintSource(importedEntry.bundle));
            if (actualHash !== expected.contractHash) {
              throw new BackgroundJobError(
                'A different definition is already stored at this URI. Use a new versioned URI.',
                'CONTRACT_MISMATCH',
                409,
              );
            }
          }
        } catch (error) {
          if (error instanceof BackgroundJobError) throw error;
          // Worker session may not be active yet; resume re-verifies the worker directory before any write.
        }

        let alreadyAuthorized = false;
        if (decision.requestAccess !== false) {
          try {
            const accessCheck = await this.data(owner, {
              operation: 'check-access',
              module: moduleUri,
              access: 'write',
            });
            alreadyAuthorized = Boolean(accessCheck.ready);
          } catch {
            alreadyAuthorized = false;
          }
        } else {
          alreadyAuthorized = true;
        }

        const importedProposal: ModuleProposalCheckpoint = {
          ...proposal,
          status: 'imported',
          summary: { ...proposal.summary, status: 'imported', updatedAt: nowIso },
          updatedAt: nowIso,
        };
        const updated = this.coordinator.jobs.decideModuleProposal(owner, jobId, expected, {
          nextProposal: importedProposal,
          nextStatus: alreadyAuthorized ? 'queued' : 'waiting_permission',
          nextStage: alreadyAuthorized ? 'queued' : 'waiting_permission',
          nextError: alreadyAuthorized
            ? null
            : {
                code: 'CAPTURE_MODULE_ACCESS_REQUIRED',
                message: `Allow ${proposal.draft.title} access in your Enbox wallet before saving records.`,
              },
          nextResult: alreadyAuthorized
            ? null
            : {
                permissionRequest: { modules: [moduleUri], access: 'write' },
                moduleProposal: importedProposal.summary,
              },
          allowedCurrentStatuses: ['pending', 'importing'],
          idempotentIfAlreadyImported: true,
        });
        this.notifyDirectoryChanged(owner);
        if (alreadyAuthorized) this.coordinator.jobRunner.tick();
        return updated;
      }

      throw new BackgroundJobError('Unsupported collection proposal action.', 'INVALID_ACTION', 400);
    });
  }
  async setPolicy(owner: string, module: string, mode: CapturePolicy['mode'], requestId: string) {
    return this.capture.setPolicy(owner, module, mode, requestId);
  }
  async disable(owner: string): Promise<void> {
    this.capture.invalidateListing(owner);
    this.coordinator.jobs.disableSchedules(owner);
    for (const job of this.coordinator.jobs.list(owner, { activeOnly: true, limit: 100 }))
      this.coordinator.jobRunner.cancel(owner, job.id);
    await this.coordinator.evictMachineDelegatedSession(owner, BACKGROUND_CONTEXT_ID);
    // Nothing is left for the worker to do; stop paying for it now rather than after the idle timeout.
    await this.coordinator.suspendMachine(owner).catch(error =>
      console.warn(
        JSON.stringify({
          event: 'machine_suspend_failed',
          reason: error instanceof Error ? error.message : 'unknown',
        }),
      ),
    );
  }
  async steerJob(owner: string, jobId: string, text: string) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed || trimmed.length > 1500) {
      throw new BackgroundJobError('Steering notes must be between 1 and 1,500 characters.', 'INVALID_STEERING', 400);
    }
    if (this.safety) {
      const verdict = await this.safety.check({
        stage: 'input',
        intent: 'Mid-flight user steering guidance for an active assistant turn or app build.',
        content: { text: trimmed },
      });
      if (!verdict.allowed) {
        throw new BackgroundJobError(
          'That steering note could not pass safety checks.',
          'STEERING_POLICY_BLOCKED',
          422,
        );
      }
    }
    const result = this.coordinator.jobs.addSteering(owner, jobId, trimmed);
    return result;
  }
  async decideTurnPlan(
    owner: string,
    jobId: string,
    decision: {
      action: 'approve' | 'skip';
      steps?: import('@briand/shared/background-jobs').TurnPlanStep[];
      userNote?: string;
    },
  ) {
    if (this.safety && decision.action === 'approve' && (decision.steps?.length || decision.userNote?.trim())) {
      const verdict = await this.safety.check({
        stage: 'input',
        intent: 'Owner-edited execution plan preview for a compound assistant request.',
        content: {
          steps: (decision.steps ?? []).map(step => ({
            title: step.title,
            ...(step.detail ? { detail: step.detail } : {}),
            enabled: step.enabled,
          })),
          ...(decision.userNote?.trim() ? { userNote: decision.userNote.trim() } : {}),
        },
      });
      if (!verdict.allowed) {
        throw new BackgroundJobError('That plan update could not pass safety checks.', 'PLAN_POLICY_BLOCKED', 422);
      }
    }
    const job = this.coordinator.jobs.decidePlan(owner, jobId, decision);
    this.coordinator.jobRunner.tick();
    return job;
  }
  /** Records every decision first, then resumes each affected job once, so a request saves as a whole. */
  async decideReviews(owner: string, decisions: ReviewDecision[], requestId: string) {
    const pending = new Map((await this.capture.reviews(owner)).map(review => [review.reviewId, review]));
    for (const decision of decisions) {
      const review = pending.get(decision.reviewId);
      if (review && this.coordinator.jobs.get(owner, review.jobId).status === 'cancelled')
        throw new JobExecutionError(
          'REVIEW_CANCELLED',
          'This captured change was cancelled or its source was forgotten.',
          false,
        );
    }
    const resolveAttachedFileLinks = async (
      review: CaptureReview | undefined,
      choices: readonly ReviewFileAttachmentChoice[] | undefined,
    ): Promise<CaptureFileLink[] | undefined> => {
      if (!review || !choices?.length) return undefined;
      const directory = await this.capture.directory(owner);
      const bundle = directory.find(item => item.bundle.definition.module === review.candidate.module)?.bundle;
      const pathSchema = bundle
        ? captureDescriptors(bundle).find(p => p.path === review.candidate.path)?.schema
        : undefined;
      if (!pathSchema) {
        throw new JobExecutionError(
          'INVALID_FILE_LINK_FIELD',
          'Could not verify target record schema for attached files.',
          false,
        );
      }
      const resolved: CaptureFileLink[] = [];
      for (const choice of choices.slice(0, 8)) {
        const fieldCheck = schemaAllowsFileReference(pathSchema, choice.field);
        if (!fieldCheck.allowed) {
          throw new JobExecutionError(
            'INVALID_FILE_LINK_FIELD',
            `Field "${choice.field}" does not accept a Files RecordReference.`,
            false,
          );
        }
        let name: string | undefined;
        let mediaType: string | undefined;
        let byteLength: number | undefined;
        let sha256: string | undefined;
        if (choice.kind === 'file') {
          const read = await this.data(owner, {
            operation: 'read-file',
            recordId: choice.recordId,
            maxBytes: MAX_BACKGROUND_FILE_BYTES,
          });
          if (!read.file)
            throw new JobExecutionError(
              'FILE_NOT_FOUND',
              'Selected file was not found in your Files collection.',
              false,
            );
          if (read.file.byteLength <= 0 || read.file.byteLength > MAX_BACKGROUND_FILE_BYTES) {
            throw new JobExecutionError('FILE_TOO_LARGE', 'Selected file exceeds the 16 MiB limit.', false);
          }
          name = read.file.name;
          mediaType = read.file.mediaType;
          byteLength = read.file.byteLength;
          sha256 = read.file.sha256;
        } else {
          const read = await this.data(owner, { operation: 'attachment', recordId: choice.recordId });
          if (!read.attachment?.data)
            throw new JobExecutionError('FILE_NOT_FOUND', 'Selected attachment was not found.', false);
          const buf = Buffer.from(read.attachment.data, 'base64');
          if (buf.byteLength <= 0 || buf.byteLength > MAX_BACKGROUND_FILE_BYTES) {
            throw new JobExecutionError('FILE_TOO_LARGE', 'Selected attachment exceeds the 16 MiB limit.', false);
          }
          name = read.attachment.filename;
          mediaType = read.attachment.mimeType;
          byteLength = buf.byteLength;
          sha256 = createHash('sha256').update(buf).digest('hex');
        }
        resolved.push({
          field: choice.field,
          kind: choice.kind,
          targetRecordId: choice.recordId,
          isArray: fieldCheck.isArray,
          ...(name ? { name } : {}),
          ...(mediaType ? { mediaType } : {}),
          ...(byteLength !== undefined ? { byteLength } : {}),
          ...(sha256 ? { sha256 } : {}),
        });
      }
      return resolved;
    };

    // Each decision is a read and a write in the owner's wallet. A few go at once: a dozen in single file took minutes.
    const decided: CaptureReview[] = [];
    const failures: unknown[] = [];
    let next = 0;
    const work = async () => {
      while (next < decisions.length) {
        const index = next++,
          decision = decisions[index];
        try {
          const verifiedFiles =
            decision.verdict === 'approved'
              ? await resolveAttachedFileLinks(pending.get(decision.reviewId), decision.fileLinks)
              : undefined;
          decided.push(
            await this.capture.decideReview(
              owner,
              decision.reviewId,
              decision.verdict,
              `${requestId}:${index}`,
              decision.data,
              decision.recordId,
              decision.parentContextId,
              verifiedFiles,
              decision.keepOriginalFiles,
            ),
          );
        } catch (error) {
          failures.push(error);
        }
      }
    };
    this.deciding.set(owner, (this.deciding.get(owner) ?? 0) + 1);
    try {
      await Promise.all(Array.from({ length: Math.min(4, decisions.length) }, work));
    } finally {
      const left = this.deciding.get(owner)! - 1;
      if (left > 0) this.deciding.set(owner, left);
      else this.deciding.delete(owner);
    }
    // Counts and codes only: enough to tell a save that half-failed from one that went through.
    if (failures.length)
      console.warn(
        JSON.stringify({
          event: 'review_decisions',
          asked: decisions.length,
          decided: decided.length,
          failed: failures.length,
          codes: [
            ...new Set(
              failures.map(failure =>
                String((failure as { code?: unknown })?.code ?? (failure instanceof Error ? failure.name : 'unknown')),
              ),
            ),
          ],
        }),
      );
    // Whatever was decided moves its job on, even when another decision failed: the job saves what was approved
    // and waits again for the rest. Otherwise approved records would sit under a request that never continues.
    for (const jobId of new Set(decided.map(review => review.jobId))) {
      if (this.coordinator.jobs.get(owner, jobId).status === 'waiting_review')
        this.coordinator.jobs.resume(owner, jobId);
    }
    this.coordinator.jobRunner.tick();
    if (failures.length) throw failures[0];
    return decided;
  }
  /** Reviews waiting for the owner: undecided, or approved and about to be saved. */
  async reviews(owner: string) {
    const reviews = await this.capture.reviews(owner);
    this.continueDecided(owner, reviews);
    return this.actionable(owner, reviews);
  }
  private readonly continued = new Map<string, number>();
  /** Owners with a batch of decisions being written; their jobs are continued by that batch, not by a look at the list. */
  private readonly deciding = new Map<string, number>();
  /**
   * A request whose records are all decided, with some approved, but whose job is still waiting on the owner has
   * nothing left for them to do: the step that should have continued it was lost (a request that died midway, a
   * restart). Looking at the list continues it. Jobs that paused moments ago are left alone, since the decision
   * in flight continues them itself, and no job is nudged more than once a minute.
   */
  private continueDecided(owner: string, reviews: readonly CaptureReview[]) {
    if (this.deciding.has(owner)) return;
    const byJob = new Map<string, CaptureReview[]>();
    for (const review of reviews) byJob.set(review.jobId, [...(byJob.get(review.jobId) ?? []), review]);
    const now = Date.now();
    let resumed = false;
    for (const [jobId, list] of byJob) {
      if (list.some(review => review.status === 'pending') || !list.some(review => review.status === 'approved'))
        continue;
      if (now - (this.continued.get(jobId) ?? 0) < 60_000) continue;
      try {
        const job = this.coordinator.jobs.get(owner, jobId);
        if (job.status !== 'waiting_review' || now - Date.parse(job.updatedAt) < this.decidedGraceMs) continue;
        this.continued.set(jobId, now);
        this.coordinator.jobs.resume(owner, jobId);
        resumed = true;
        console.warn(JSON.stringify({ event: 'decided_request_continued', job: jobId }));
      } catch {
        /* The job is gone; its reviews are filtered out below. */
      }
    }
    if (this.continued.size > 500)
      for (const [jobId, at] of this.continued) if (now - at > 60_000) this.continued.delete(jobId);
    if (resumed) this.coordinator.jobRunner.tick();
  }
  /** The same list from memory only, for pushing to open tabs; undefined until it has been read once. */
  cachedReviews(owner: string) {
    const rows = this.capture.cachedListing(owner, WORKSPACE_PROTOCOL_URI, 'review');
    return (
      rows &&
      this.actionable(
        owner,
        rows.map(record => ({ ...(record.data as unknown as CaptureReview), id: record.id })),
      )
    );
  }
  private actionable<T extends CaptureReview>(owner: string, reviews: T[]): T[] {
    return reviews.filter(review => {
      if (review.status !== 'pending' && review.status !== 'approved') return false;
      try {
        return this.coordinator.jobs.get(owner, review.jobId).status !== 'cancelled';
      } catch {
        return false;
      }
    });
  }
  async receipts(owner: string) {
    return (await this.capture.receipts(owner)).map(receipt => {
      const evidence = receipt.evidence;
      const forgotten = [evidence.sourceId, evidence.conversationId, evidence.messageId].some(
        id => id && this.coordinator.jobs.isForgottenSource(owner, id),
      );
      return forgotten ? { ...receipt, evidence: { ...evidence, excerpt: '' } } : receipt;
    });
  }
  async receiptDetail(owner: string, operationId: string) {
    const detail = await this.capture.receiptDetail(owner, operationId);
    if (!detail) return undefined;
    const evidence = detail.receipt.evidence;
    const forgotten = [evidence.sourceId, evidence.conversationId, evidence.messageId].some(
      id => id && this.coordinator.jobs.isForgottenSource(owner, id),
    );
    return {
      ...detail,
      receipt: forgotten ? { ...detail.receipt, evidence: { ...evidence, excerpt: '' } } : detail.receipt,
    };
  }
  async apps(
    owner: string,
  ): Promise<{ apps: PersonalApp[]; suggestions: PersonalAppSuggestion[]; accessRequired?: boolean }> {
    let apps: PersonalApp[] = [],
      savedIdeas: PersonalAppSuggestion[] = [];
    let accessRequired = false;
    try {
      const [appRows, ideaRows] = await Promise.all([
        this.capture.listed(owner, APPS_PROTOCOL_URI, 'app'),
        this.capture.listed(owner, APPS_PROTOCOL_URI, 'appSuggestion'),
      ]);
      apps = appRows.map(row => row.data as unknown as PersonalApp);
      savedIdeas = ideaRows.map(row => row.data as unknown as PersonalAppSuggestion);
    } catch (error) {
      if (error instanceof EntitlementError) throw error;
      if (![401, 403].includes((error as { status?: number }).status ?? 0)) throw error;
      accessRequired = true;
    }
    // Until the user opens or creates saved apps, suggestions live with their
    // completed jobs. Generating an idea must never trigger wallet consent.
    const suggestions = new Map(savedIdeas.map(idea => [idea.suggestionId, idea]));
    for (const job of this.coordinator.jobs.list(owner, { kind: 'apps.suggest' })) {
      if (job.status !== 'succeeded' || !isRecord(job.result) || !Array.isArray(job.result.ideas)) continue;
      for (const idea of job.result.ideas as PersonalAppSuggestion[]) {
        if (
          !suggestions.has(idea.suggestionId) &&
          !apps.some(app => app.manifest.bindings.some(binding => idea.modules.includes(binding.module)))
        )
          suggestions.set(idea.suggestionId, idea);
      }
    }
    const directory = apps.length ? await this.capture.directory(owner).catch(() => []) : [];
    const liveByUri = new Map(directory.map(entry => [entry.bundle.definition.module, entry.bundle]));
    const enrichedApps: PersonalApp[] = apps.map(app => {
      const updates: PersonalAppSchemaUpdate[] = [];
      for (const binding of app.manifest.bindings) {
        const liveBundle = liveByUri.get(binding.module);
        if (!liveBundle) {
          updates.push({
            module: binding.module,
            label: binding.module,
            currentFingerprint: '',
            compatibility: 'unknown',
            reasons: ['Current module definition is unavailable.'],
          });
          continue;
        }
        const currentFingerprint = createHash('sha256').update(moduleFingerprintSource(liveBundle)).digest('hex');
        if (currentFingerprint !== binding.fingerprint) {
          if (binding.schemaSnapshot?.definition && binding.schemaSnapshot?.schemas) {
            const check = isStrictlyAdditiveUpgrade(
              { definition: binding.schemaSnapshot.definition, schemas: binding.schemaSnapshot.schemas },
              { definition: liveBundle.definition, schemas: liveBundle.schemas },
            );
            updates.push({
              module: binding.module,
              label: moduleTitle(liveBundle),
              currentFingerprint,
              compatibility: check.additive ? 'additive' : 'breaking',
              ...(check.reasons.length ? { reasons: check.reasons.slice(0, 6) } : {}),
            });
          } else {
            updates.push({
              module: binding.module,
              label: moduleTitle(liveBundle),
              currentFingerprint,
              compatibility: 'unknown',
              reasons: ['Previous module schema snapshot is unavailable; inspect changes before rebuilding.'],
            });
          }
        }
      }
      const cleanApp: PersonalApp = {
        ...app,
        manifest: {
          ...app.manifest,
          bindings: app.manifest.bindings.map(({ schemaSnapshot: _snapshot, ...binding }) => binding),
        },
      };
      return updates.length ? { ...cleanApp, schemaUpdates: updates } : cleanApp;
    });
    return {
      apps: enrichedApps,
      suggestions: [...suggestions.values()],
      ...(accessRequired ? { accessRequired: true } : {}),
    };
  }
  appRefreshScheduleId(owner: string, appId: string): string {
    return `refresh-${hash(`${owner}\0${appId}`).slice(0, 32)}`;
  }
  appRefreshSchedule(owner: string, appId: string) {
    const id = this.appRefreshScheduleId(owner, appId);
    return this.coordinator.jobs.listSchedules(owner).find(schedule => schedule.id === id) ?? null;
  }
  async dismissSuggestion(owner: string, id: string, requestId: string): Promise<void> {
    const { suggestions } = await this.apps(owner);
    const suggestion = suggestions.find(item => item.suggestionId === id);
    if (!suggestion) throw new JobExecutionError('SUGGESTION_NOT_FOUND', 'App suggestion not found.', false);
    await this.capture.upsertModule(
      owner,
      APPS_PROTOCOL_URI,
      'appSuggestion',
      id,
      { ...suggestion, status: 'dismissed' },
      `dismiss-suggestion:${requestId}`,
    );
  }
  async deleteApp(owner: string, appId: string): Promise<{ deleted: true; appId: string }> {
    if (!/^[a-z0-9][a-z0-9-]{8,79}$/.test(appId)) {
      throw new JobExecutionError('INVALID_APP_ID', 'Invalid app ID.', false);
    }
    const access = await this.data(owner, { operation: 'check-access', module: APPS_PROTOCOL_URI, access: 'delete' });
    if (!access.ready) {
      throw new JobWaitError(
        'waiting_permission',
        'BACKGROUND_PERMISSION_REQUIRED',
        'Allow Briand to delete personal apps in your wallet to continue.',
        {
          permissionRequest: { modules: [APPS_PROTOCOL_URI], access: 'delete' },
        },
      );
    }

    return this.microapps.withAppLock(owner, appId, async () => {
      const status = await this.data(owner, { operation: 'status' });
      const [cacheRows, versionRows, appRows] = await Promise.all([
        status.modules?.includes(APP_CACHE_PROTOCOL_URI)
          ? this.capture.records(owner, APP_CACHE_PROTOCOL_URI, 'cache').catch(() => [])
          : Promise.resolve([]),
        this.capture.records(owner, APPS_PROTOCOL_URI, 'appVersion'),
        this.capture.records(owner, APPS_PROTOCOL_URI, 'app'),
      ]);

      const matchingAppRows = appRows.filter(row => row.data?.appId === appId || row.id === appId);
      const targets: Array<{ module: string; path: 'cache' | 'appVersion' | 'app'; row: (typeof appRows)[number] }> = [
        ...cacheRows
          .filter(row => row.data?.appId === appId)
          .map(row => ({ module: APP_CACHE_PROTOCOL_URI, path: 'cache' as const, row })),
        ...versionRows
          .filter(row => row.data?.appId === appId)
          .map(row => ({ module: APPS_PROTOCOL_URI, path: 'appVersion' as const, row })),
        ...matchingAppRows.map(row => ({ module: APPS_PROTOCOL_URI, path: 'app' as const, row })),
      ];

      // Cancel every active build/publish/refresh linked to this app, including initial builds
      // that have no input.appId or final result yet (identified by buildJobId or derived appId).
      const linkedBuildJobIds = new Set<string>();
      for (const row of matchingAppRows) {
        if (typeof row.data?.buildJobId === 'string' && row.data.buildJobId) {
          linkedBuildJobIds.add(row.data.buildJobId);
        }
      }
      const activeJobs = this.coordinator.jobs.list(owner, { activeOnly: true, limit: 100 });
      for (const job of activeJobs) {
        if (job.kind === 'apps.build' && `app-${hash(job.id).slice(0, 24)}` === appId) {
          linkedBuildJobIds.add(job.id);
        }
      }
      for (const job of activeJobs) {
        if (!['apps.build', 'apps.publish', 'apps.refresh'].includes(job.kind)) continue;
        const input = (() => {
          try {
            return this.coordinator.jobs.input(owner, job.id);
          } catch {
            return undefined;
          }
        })();
        const inputAppId = isRecord(input) && typeof input.appId === 'string' ? input.appId : undefined;
        const resultAppId =
          isRecord(job.result) && isRecord(job.result.app) && typeof job.result.app.appId === 'string'
            ? job.result.app.appId
            : isRecord(job.result) && typeof job.result.appId === 'string'
              ? job.result.appId
              : undefined;
        const contextBuildJobId =
          job.kind === 'apps.publish' && typeof job.appContext?.buildJobId === 'string'
            ? job.appContext.buildJobId
            : undefined;
        if (
          linkedBuildJobIds.has(job.id) ||
          inputAppId === appId ||
          resultAppId === appId ||
          (contextBuildJobId !== undefined && linkedBuildJobIds.has(contextBuildJobId))
        ) {
          this.coordinator.jobRunner.cancel(owner, job.id);
        }
      }

      const scheduleId = `refresh-${hash(`${owner}\0${appId}`).slice(0, 32)}`;
      this.coordinator.jobs.deleteSchedule(owner, scheduleId);

      await this.microapps.unpublish(owner, appId);

      for (const { module, path, row } of targets) {
        try {
          await this.data(owner, {
            operation: 'delete',
            module,
            path,
            operationId: `delete-app:${appId}:${path}:${row.id}:${row.dataCid.slice(0, 16)}`,
            recordId: row.id,
            expectedDataCid: row.dataCid,
          });
        } catch (error) {
          if ((error as { code?: string })?.code !== 'BACKGROUND_RECORD_MISSING') throw error;
        }
      }

      await this.coordinator.deleteAppArtifact?.(owner, appId)?.catch(() => undefined);
      this.capture.invalidateListing(owner, APPS_PROTOCOL_URI, 'app');
      this.capture.invalidateListing(owner, APPS_PROTOCOL_URI, 'appVersion');
      this.listingChanges.emit(owner, 'apps');
      return { deleted: true as const, appId };
    });
  }
  private async suggestApps(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    const owner = context.lease.ownerDid;
    const input = isRecord(raw) ? raw : {};
    const directory = await this.capture.directory(owner, context);
    const status = await this.data(owner, { operation: 'status' }, context);
    const allowed = new Set(status.modules);
    const { apps, suggestions } = await this.apps(owner);
    const ideas: PersonalAppSuggestion[] = [];
    const created: string[] = [];
    for (const item of directory) {
      const module = item.bundle.definition.module;
      if (!allowed.has(module) || (Array.isArray(input.modules) && !input.modules.includes(module))) continue;
      if (context.lease.job.origin?.channel === 'mcp' && !this.connector(owner, context.lease.job.origin, module).read)
        continue;
      if (apps.some(app => app.manifest.bindings.some(binding => binding.module === module))) continue;
      const suggestionId = `app-idea-${hash(module).slice(0, 24)}`;
      const existing = suggestions.find(suggestion => suggestion.suggestionId === suggestionId);
      if (existing) {
        if (existing.status === 'available' && context.lease.job.origin?.channel === 'mcp') {
          await this.data(owner, { operation: 'check-access', module, access: 'read' }, context);
          ideas.push(existing);
        }
        continue;
      }
      const paths = captureDescriptors(item.bundle).filter(path => !path.parentPath);
      let count = 0;
      for (const path of paths) count += (await this.capture.records(owner, module, path.path, context)).length;
      if (!count) continue;
      const suggestion: PersonalAppSuggestion = {
        schemaVersion: 1,
        suggestionId,
        name: `An app for ${item.bundle.label}`,
        description:
          item.bundle.description || `Build an app around your ${count} saved ${count === 1 ? 'record' : 'records'}.`,
        modules: [module],
        recordCount: count,
        status: 'available',
        createdAt: context.lease.job.createdAt,
      };
      if (allowed.has(APPS_PROTOCOL_URI)) {
        try {
          await this.capture.upsertModule(
            owner,
            APPS_PROTOCOL_URI,
            'appSuggestion',
            suggestionId,
            { ...suggestion, moduleFingerprint: hash(moduleFingerprintSource(item.bundle)) },
            `suggestion:${suggestionId}`,
            context,
          );
        } catch (error) {
          if (!(error instanceof JobWaitError) || error.status !== 'waiting_permission') throw error;
          ideas.push(suggestion);
        }
      } else ideas.push(suggestion);
      if (context.lease.job.origin?.channel === 'mcp' && !ideas.includes(suggestion)) ideas.push(suggestion);
      created.push(suggestionId);
      context.checkpoint('suggesting', { created });
    }
    return { result: { suggestions: created, ...(ideas.length ? { ideas } : {}) } };
  }
}
