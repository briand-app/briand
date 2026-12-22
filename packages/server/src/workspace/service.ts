import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind, TurnPlanStep } from '@briand/shared/background-jobs';
import type { SealedMachineDelegatedSessionEnvelope } from '@briand/shared/capability-contract';
import type { ModuleProposalDecisionRequest, ModuleProposalDetailResponse } from '@briand/shared/module-proposal';
import type { PersonalApp, PersonalAppSuggestion } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import {
  APPS_PROTOCOL_URI,
  WORKSPACE_PROTOCOL_URI,
  type CapturePolicy,
  type CaptureReview,
} from '@briand/shared/workspace-protocol';
import { withKeyedLock } from '../async-lock.js';
import {
  JobExecutionError,
  JobWaitError,
  type BackgroundJobHandler,
  type JobExecutionContext,
} from '../background-job-runner.js';
import { BackgroundSyncService } from '../background-sync.js';
import { CaptureService, validateCaptureInput } from '../capture/index.js';
import { OwnerChangeListeners } from '../change-feed.js';
import { BackgroundChatService, validateBackgroundChat } from '../chat/index.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import { MemoryDreamService } from '../dream/index.js';
import type { InferenceProvider } from '../inference.js';
import { BackgroundJobError } from '../jobs/index.js';
import { OpaqueCursorStore } from '../mcp/record-cursor.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import { MicroAppService, validateAppBuild, validateAppPublish } from '../microapps/index.js';
import { isGuardedInference } from '../policy.js';
import { RoutineService } from '../routine-service.js';
import type { SafetyChecker } from '../safety-classifier.js';
import { currentUsageScope } from '../usage-meter.js';
import * as workspaceApps from './apps.js';
import { readConnectorRecords, type ReadConnectorRecordsOptions } from './connector-records.js';
import { registerWorkspaceHandlers, registerWrappedJobHandler } from './handlers.js';
import * as moduleProposals from './module-proposals.js';
import * as reviewsFiles from './reviews-files.js';
import * as workspaceSessions from './sessions.js';
import type {
  BackgroundWorkspaceOptions,
  ConnectorAccess,
  ModuleAuthoringMode,
  RecordCursorState,
  ReviewDecision,
  WorkspaceAccess,
  WorkspaceHost,
  WorkspaceOrigin,
} from './types.js';

/** The shared application service behind the site and MCP. Generic jobs bind
 * account identity here; raw wallet keys are only unsealed in its worker. */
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
  private readonly decidedGraceMs: number;
  private readonly authoringLocks = new Map<string, Promise<unknown>>();
  private readonly recordCursors: OpaqueCursorStore<RecordCursorState>;
  private readonly continued = new Map<string, number>();
  private readonly deciding = new Map<string, number>();
  private readonly host: WorkspaceHost;

  constructor(
    readonly coordinator: CloudCoordinator,
    options: BackgroundWorkspaceOptions = {},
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
    this.microapps = new MicroAppService(this, { ...options, searchTools });
    this.memoryDream = new MemoryDreamService(this, { safety: options.safety, canRunDream: options.canRunDream });
    this.routines = new RoutineService(this, {
      safety: options.safety,
      webPush: options.webPush,
      searchTools,
      webFetchTool: options.webFetchTool,
      canRunRoutine: options.canRunRoutine,
      now: options.now,
    });
    this.host = {
      coordinator: this.coordinator,
      capture: this.capture,
      microapps: this.microapps,
      listingChanges: this.listingChanges,
      semanticIndex: this.semanticIndex,
      safety: this.safety,
      decidedGraceMs: this.decidedGraceMs,
      recordCursors: this.recordCursors,
      deciding: this.deciding,
      continued: this.continued,
      data: (owner, request, context) => this.data(owner, request, context),
      connector: (owner, origin, module) => this.connector(owner, origin, module),
      connectorHasScope: (owner, origin, scope, opts) => this.connectorHasScope(owner, origin, scope, opts),
      requireConnectorAccess: (owner, origin, module, access) =>
        this.requireConnectorAccess(owner, origin, module, access),
      readConnectorRecords: (owner, origin, input, context) => this.readConnectorRecords(owner, origin, input, context),
      withModuleAuthoringLock: (owner, fn) => this.withModuleAuthoringLock(owner, fn),
      notifyDirectoryChanged: owner => this.notifyDirectoryChanged(owner),
    };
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
    const sync = new BackgroundSyncService(this);
    registerWorkspaceHandlers(this.host, {
      runChat: (input, context) => chat.run(input, context),
      syncConversation: (input, context) => sync.conversation(input, context),
      syncMemory: (input, context) => sync.memory(input, context),
      runDream: (input, context) => this.memoryDream.run(input, context),
      runRoutine: (input, context) => this.routines.run(input, context),
    });
  }

  register(kind: BackgroundJobKind, handler: BackgroundJobHandler): void {
    registerWrappedJobHandler(this.host, kind, handler);
  }

  start(): void {
    this.coordinator.jobRunner.start();
  }

  private connector(owner: string, origin: WorkspaceOrigin, module: string) {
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

  connectorHasScope(
    owner: string,
    origin: WorkspaceOrigin,
    scope: string,
    options?: { requireExplicit?: boolean },
  ): boolean {
    if (origin?.channel !== 'mcp') return true;
    const grant = this.connector(owner, origin, APPS_PROTOCOL_URI);
    if (origin.grantedScopes !== undefined) {
      if (!origin.grantedScopes.includes(scope)) return false;
    } else if (options?.requireExplicit) {
      return false;
    }
    if (grant.grantedScopes !== undefined) {
      return grant.grantedScopes.includes(scope);
    }
    return true;
  }

  private requireConnectorAccess(owner: string, origin: WorkspaceOrigin, module: string, access: WorkspaceAccess) {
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

  connectorOwnsApp(owner: string, origin: WorkspaceOrigin, app: PersonalApp): boolean {
    const originLineage = origin?.lineageGeneration ?? origin?.grantGeneration;
    if (origin?.channel !== 'mcp' || originLineage === undefined || app.createdByActor !== origin.actorId) return false;
    const appLineage = app.createdByLineage ?? app.createdByGeneration;
    if (appLineage !== undefined) return appLineage === originLineage;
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

  async readOwnerData(owner: string, op: BackgroundDataOperation): Promise<BackgroundDataResult> {
    if (!['query', 'read-record', 'session-snapshots', 'exists'].includes(op.operation)) {
      throw new JobExecutionError('INVALID_READ', 'Unsupported read operation.', false);
    }
    return this.data(owner, op);
  }

  readConnectorRecords(
    owner: string,
    origin: WorkspaceOrigin,
    input: unknown,
    context?: JobExecutionContext,
    options?: ReadConnectorRecordsOptions,
  ) {
    return readConnectorRecords(this.host, owner, origin, input, context, options);
  }

  data(owner: string, request: BackgroundDataOperation, context?: JobExecutionContext): Promise<BackgroundDataResult> {
    return workspaceSessions.executeWorkspaceData(this.host, owner, request, context);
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

  registerSession(
    owner: string,
    input: { grantGeneration: number; allowedProtocols: string[]; envelope: SealedMachineDelegatedSessionEnvelope },
  ) {
    return workspaceSessions.registerWorkspaceSession(this.host, owner, input, id =>
      this.memoryDream.ensureDefaultSchedule(id),
    );
  }

  authorizeJob(
    owner: string,
    id: string,
    modules: string[],
    access: WorkspaceAccess | 'delete',
    moduleAccess?: Record<string, WorkspaceAccess | 'delete'>,
  ) {
    return workspaceSessions.authorizeWorkspaceJob(
      this.host,
      this.connectorAccess,
      owner,
      id,
      modules,
      access,
      moduleAccess,
    );
  }

  withModuleAuthoringLock<T>(owner: string, fn: () => Promise<T>): Promise<T> {
    return withKeyedLock(this.authoringLocks, owner, fn);
  }

  notifyDirectoryChanged(owner: string): void {
    this.listingChanges.emit(owner, 'directory');
  }

  getModuleProposal(owner: string, jobId: string): ModuleProposalDetailResponse {
    return moduleProposals.getModuleProposal(this.host, owner, jobId);
  }

  decideModuleProposal(owner: string, jobId: string, decision: ModuleProposalDecisionRequest): Promise<BackgroundJob> {
    return moduleProposals.decideModuleProposal(this.host, owner, jobId, decision);
  }

  async setPolicy(owner: string, module: string, mode: CapturePolicy['mode'], requestId: string) {
    return this.capture.setPolicy(owner, module, mode, requestId);
  }

  disable(owner: string): Promise<void> {
    return workspaceSessions.disableWorkspace(this.host, owner);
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
    return this.coordinator.jobs.addSteering(owner, jobId, trimmed);
  }

  async decideTurnPlan(
    owner: string,
    jobId: string,
    decision: { action: 'approve' | 'skip'; steps?: TurnPlanStep[]; userNote?: string },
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

  decideReviews(owner: string, decisions: ReviewDecision[], requestId: string) {
    return reviewsFiles.decideReviews(this.host, owner, decisions, requestId);
  }

  async reviews(owner: string) {
    const reviews = await this.capture.reviews(owner);
    reviewsFiles.continueDecidedReviews(this.host, owner, reviews);
    return reviewsFiles.filterActionableReviews(this.host, owner, reviews);
  }

  cachedReviews(owner: string) {
    const rows = this.capture.cachedListing(owner, WORKSPACE_PROTOCOL_URI, 'review');
    return (
      rows &&
      reviewsFiles.filterActionableReviews(
        this.host,
        owner,
        rows.map(record => ({ ...(record.data as unknown as CaptureReview), id: record.id })),
      )
    );
  }

  readAttachedFileMetadata(owner: string, kind: 'file' | 'attachment', recordId: string) {
    return reviewsFiles.readAttachedFileMetadata(this.host, owner, kind, recordId);
  }

  async receipts(owner: string) {
    return (await this.capture.receipts(owner)).map(receipt =>
      reviewsFiles.redactForgottenReceipt(this.host, owner, receipt),
    );
  }

  async receiptDetail(owner: string, operationId: string) {
    const detail = await this.capture.receiptDetail(owner, operationId);
    if (!detail) return undefined;
    return { ...detail, receipt: reviewsFiles.redactForgottenReceipt(this.host, owner, detail.receipt) };
  }

  apps(
    owner: string,
  ): Promise<{ apps: PersonalApp[]; suggestions: PersonalAppSuggestion[]; accessRequired?: boolean }> {
    return workspaceApps.listOwnerApps(this.host, owner);
  }

  appRefreshScheduleId(owner: string, appId: string): string {
    return workspaceApps.appRefreshScheduleId(owner, appId);
  }

  appRefreshSchedule(owner: string, appId: string) {
    return workspaceApps.getAppRefreshSchedule(this.host, owner, appId);
  }

  dismissSuggestion(owner: string, id: string, requestId: string): Promise<void> {
    return workspaceApps.dismissAppSuggestion(this.host, owner, id, requestId);
  }

  deleteApp(owner: string, appId: string): Promise<{ deleted: true; appId: string }> {
    return workspaceApps.deleteOwnerApp(this.host, owner, appId);
  }
}
