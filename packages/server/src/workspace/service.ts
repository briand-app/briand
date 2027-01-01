import { randomUUID } from 'node:crypto';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import type { BackgroundJob, BackgroundJobKind, TurnPlanStep } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import {
  APPS_PROTOCOL_URI,
  WORKSPACE_PROTOCOL_URI,
  type CapturePolicy,
  type CaptureReview,
} from '@briand/shared/workspace-protocol';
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
import { MemoryDreamService } from '../dream/index.js';
import { ExternalMediaService } from '../external-media/index.js';
import { runWithMeteringContext, type InferenceProvider } from '../inference.js';
import { BackgroundJobError, type MediaApprovalOutcome } from '../jobs/index.js';
import { validateSteeringText, validateTurnPlanDecision } from '../jobs/decisions.js';
import { OpaqueCursorStore } from '../mcp/record-cursor.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import { MicroAppService, validateAppBuild } from '../microapps/index.js';
import { isGuardedInference } from '../policy.js';
import { RoutineService } from '../routine-service.js';
import type { SafetyChecker } from '../safety-classifier.js';
import * as workspaceApps from './apps.js';
import { readConnectorRecords, type ReadConnectorRecordsOptions } from './connector-records.js';
import { registerWorkspaceHandlers, registerWrappedJobHandler } from './handlers.js';
import * as reviewsFiles from './reviews-files.js';
import * as workspaceSessions from './sessions.js';
import type {
  BackgroundWorkspaceOptions,
  ConnectorAccess,
  RecordCursorState,
  ReviewDecision,
  WorkspaceAccess,
  WorkspaceCoordinator,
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
  readonly externalMedia: ExternalMediaService;
  readonly semanticIndex?: MemorySemanticIndex;
  private readonly safety?: SafetyChecker;
  private readonly resolveExternalMediaEnabled: () => boolean;
  private unsubscribeTimedOut?: () => void;
  /** @internal */ readonly connectorAccess?: ConnectorAccess;
  /** @internal */ readonly decidedGraceMs: number;
  /** @internal */ readonly recordCursors: OpaqueCursorStore<RecordCursorState>;
  /** @internal */ readonly continued = new Map<string, number>();
  /** @internal */ readonly deciding = new Map<string, number>();

  constructor(
    readonly coordinator: WorkspaceCoordinator,
    options: BackgroundWorkspaceOptions = {},
  ) {
    this.recordCursors = new OpaqueCursorStore({ prefix: 'rc_', now: options.now, ttlMs: options.cursorTtlMs });
    this.connectorAccess = options.connectorAccess;
    this.safety = options.safety;
    this.resolveExternalMediaEnabled =
      typeof options.externalMediaEnabled === 'function'
        ? options.externalMediaEnabled
        : () => options.externalMediaEnabled === true;
    this.semanticIndex = options.semanticIndex;
    this.decidedGraceMs = options.decidedGraceMs ?? 20_000;
    const provider = options.inference;
    this.inference = provider
      ? {
          model: provider.model,
          ...(provider.models ? { models: provider.models } : {}),
          ...(isGuardedInference(provider) ? { guarded: true } : {}),
          run: input => provider.run(input),
          generate: input => provider.generate(input),
        }
      : undefined;
    this.capture = new CaptureService({
      ...options,
      data: (owner, request, context) => this.data(owner, request, context),
      onListingChange: (owner, _module, path) =>
        this.listingChanges.emit(owner, path === 'app' ? 'apps' : path === 'review' ? 'reviews' : 'receipts'),
      checkRequester: (context, module, access = 'write') => {
        if (context.lease.job.origin?.channel === 'mcp')
          return this.requireConnectorAccess(context.lease.ownerDid, context.lease.job.origin, module, access);
      },
    });
    const searchTools = options.searchTools;
    this.microapps = new MicroAppService(this, { ...options, searchTools });
    this.memoryDream = new MemoryDreamService(this, { safety: options.safety, now: options.now });
    this.routines = new RoutineService(this, {
      safety: options.safety,
      webPush: options.webPush,
      searchTools,
      webFetchTool: options.webFetchTool,
      now: options.now,
    });
    this.externalMedia = new ExternalMediaService(this, {
      ...options.externalMedia,
      safety: options.externalMedia?.safety ?? options.safety,
      nowMs: options.externalMedia?.nowMs ?? options.now,
      onMediaUpdated: (ownerDid, detail) => {
        this.listingChanges.emit(ownerDid, 'media');
        options.externalMedia?.onMediaUpdated?.(ownerDid, detail);
      },
    });
    const chat = new BackgroundChatService(this, {
      safety: options.safety,
      semanticIndex: options.semanticIndex,
      attachmentAnalyzer: options.attachmentAnalyzer,
      imageGenerator: options.imageGenerator,
      codeSandbox: options.codeSandbox,
      codeSandboxRetryDelaysMs: options.codeSandboxRetryDelaysMs,
      webFetchTool: options.webFetchTool,
      searchTools,
      geocodeFetch: options.geocodeFetch,
    });
    const sync = new BackgroundSyncService(this);
    registerWorkspaceHandlers(this, {
      runChat: (input, context) => chat.run(input, context),
      syncConversation: (input, context) => sync.conversation(input, context),
      syncMemory: (input, context) => sync.memory(input, context),
      runDream: (input, context) => this.memoryDream.run(input, context),
      runRoutine: (input, context) => this.routines.run(input, context),
      runMedia: (input, context) => this.externalMedia.runMediaGenerateJob(input, context),
    });
    this.unsubscribeTimedOut = this.coordinator.jobRunner.onJobTimedOut?.(event => {
      if (event.kind === 'media.generate') {
        void this.externalMedia.reconcileActiveMedia(event.ownerDid).catch(() => {});
      }
    });
  }

  register(kind: BackgroundJobKind, handler: BackgroundJobHandler): void {
    registerWrappedJobHandler(this, kind, handler);
  }

  start(): void {
    this.coordinator.jobRunner.start();
  }

  /** @internal */
  connector(owner: string, origin: WorkspaceOrigin, module: string) {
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

  /** @internal */
  requireConnectorAccess(owner: string, origin: WorkspaceOrigin, module: string, access: WorkspaceAccess) {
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

  connectorOwnsApp(_owner: string, origin: WorkspaceOrigin, app: PersonalApp): boolean {
    const originLineage = origin?.lineageGeneration ?? origin?.grantGeneration;
    if (origin?.channel !== 'mcp' || originLineage === undefined || app.createdByActor !== origin.actorId) return false;
    const appLineage = app.createdByLineage ?? app.createdByGeneration;
    return appLineage !== undefined && appLineage === originLineage;
  }

  async readOwnerData(owner: string, op: BackgroundDataOperation): Promise<BackgroundDataResult> {
    if (!['query', 'read-record', 'exists'].includes(op.operation)) {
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
    return readConnectorRecords(this, owner, origin, input, context, options);
  }

  data(owner: string, request: BackgroundDataOperation, context?: JobExecutionContext): Promise<BackgroundDataResult> {
    return workspaceSessions.executeWorkspaceData(this, owner, request, context);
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
      input = validateAppBuild(input);
    }
    if (kind === 'apps.publish') {
      throw new JobExecutionError(
        'APP_PUBLISH_UNAVAILABLE',
        'Public app hosting has been removed. Export your app source ZIP instead.',
        false,
      );
    }
    const titles: Record<Exclude<BackgroundJobKind, 'apps.publish'>, string> = {
      'assistant.turn': 'Continue conversation',
      'capture.records': 'Organize conversation data',
      'capture.undo': 'Undo captured save',
      'apps.build': 'Build your app',
      'module.access': 'Allow module access',
      'conversation.sync': 'Sync connected conversation',
      'memory.propose': 'Save memory proposal',
      'memory.dream': 'Consolidate memories',
      'routine.run': 'Run routine',
      'media.generate': 'Generate media',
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

  authorizeJob(
    owner: string,
    id: string,
    modules: string[],
    access: WorkspaceAccess | 'delete',
    moduleAccess?: Record<string, WorkspaceAccess | 'delete'>,
  ) {
    return workspaceSessions.authorizeWorkspaceJob(this, owner, id, modules, access, moduleAccess);
  }

  async setPolicy(owner: string, module: string, mode: CapturePolicy['mode'], requestId: string) {
    return this.capture.setPolicy(owner, module, mode, requestId);
  }

  disable(owner: string): Promise<void> {
    return workspaceSessions.disableWorkspace(this, owner);
  }

  async steerJob(owner: string, jobId: string, text: string) {
    const trimmed = validateSteeringText(text);
    if (this.safety) {
      const verdict = await runWithMeteringContext(
        { taskId: `steer-${jobId}-${randomUUID().slice(0, 8)}`, category: 'interactive', singleCall: true },
        () =>
          this.safety!.check({
            stage: 'input',
            intent: 'Mid-flight user steering guidance for an active assistant turn or app build.',
            content: { text: trimmed },
          }),
      );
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
    const validated = validateTurnPlanDecision(decision);
    if (this.safety && validated.action === 'approve' && (validated.steps?.length || validated.userNote)) {
      const verdict = await runWithMeteringContext(
        { taskId: `plan-${jobId}-${randomUUID().slice(0, 8)}`, category: 'interactive', singleCall: true },
        () =>
          this.safety!.check({
            stage: 'input',
            intent: 'Owner-edited execution plan preview for a compound assistant request.',
            content: {
              steps: validated.steps ?? [],
              ...(validated.userNote ? { userNote: validated.userNote } : {}),
            },
          }),
      );
      if (!verdict.allowed) {
        throw new BackgroundJobError('That plan update could not pass safety checks.', 'PLAN_POLICY_BLOCKED', 422);
      }
    }
    const job = this.coordinator.jobs.decidePlan(owner, jobId, validated);
    this.coordinator.jobRunner.tick();
    return job;
  }

  decideReviews(owner: string, decisions: ReviewDecision[], requestId: string) {
    return reviewsFiles.decideReviews(this, owner, decisions, requestId);
  }

  async reviews(owner: string) {
    const reviews = await this.capture.reviews(owner);
    reviewsFiles.continueDecidedReviews(this, owner, reviews);
    return reviewsFiles.filterActionableReviews(this, owner, reviews);
  }

  cachedReviews(owner: string) {
    const rows = this.capture.cachedListing(owner, WORKSPACE_PROTOCOL_URI, 'review');
    return (
      rows &&
      reviewsFiles.filterActionableReviews(
        this,
        owner,
        rows.map(record => ({ ...(record.data as unknown as CaptureReview), id: record.id })),
      )
    );
  }

  async receipts(owner: string) {
    return (await this.capture.receipts(owner)).map(receipt =>
      reviewsFiles.redactForgottenReceipt(this, owner, receipt),
    );
  }

  async receiptDetail(owner: string, operationId: string) {
    const detail = await this.capture.receiptDetail(owner, operationId);
    if (!detail) return undefined;
    return { ...detail, receipt: reviewsFiles.redactForgottenReceipt(this, owner, detail.receipt) };
  }

  apps(owner: string): Promise<{ apps: PersonalApp[]; accessRequired?: boolean }> {
    return workspaceApps.listOwnerApps(this, owner);
  }

  decideMediaApproval(owner: string, jobId: string, request: unknown): MediaApprovalOutcome {
    const result = this.coordinator.jobs.decideMediaApproval(owner, jobId, request);
    if (result.outcome === 'decided' && !result.replayed) {
      this.coordinator.jobRunner.tick();
    }
    return result;
  }

  isExternalMediaEnabled(): boolean {
    return this.resolveExternalMediaEnabled();
  }

  dispose(): void {
    this.unsubscribeTimedOut?.();
    this.unsubscribeTimedOut = undefined;
    this.externalMedia.dispose();
  }

  deleteApp(owner: string, appId: string): Promise<{ deleted: true; appId: string }> {
    return workspaceApps.deleteOwnerApp(this, owner, appId);
  }
}
