import {
  hasCompleteAppVerification,
  type AppArtifact,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import type { AppPublicationState } from '@briand/shared/background-jobs';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { moduleFingerprintSource, moduleTitle } from '@briand/shared/module-directory';
import {
  reachableAppPaths,
  type AppBuildInput,
  type PersonalApp,
  type PersonalAppVersion,
} from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { AppBuildTrace } from '@briand/shared/traces';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { sumUsage } from '../openrouter-http.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { withUsageScope } from '../usage-meter.js';
import { runCodegenAndVerifyPhase } from './codegen-phase.js';
import { ensureFilesModuleBundle, resolveBuildAccess, resolveRuntimeModules } from './permissions.js';
import { runPlanningPhase } from './planning-phase.js';
import type { MicroAppService } from './service.js';
import {
  hash,
  resetBuildCheckpointPlan,
  stripUndefined,
  traceError,
  type BuildCheckpoint,
  type BuildModels,
  type BuildRuntimeContext,
} from './types.js';
import { validateAppBuild } from './validation.js';

function createBuildTraceWriter(
  service: MicroAppService,
  owner: string,
  input: AppBuildInput & { request: string },
  state: BuildCheckpoint,
  buildModels: BuildModels,
  context: JobExecutionContext,
): BuildRuntimeContext['writeBuildTrace'] {
  let traceWritten = false;
  return async (status, extra = {}, traceContext = context) => {
    if (traceWritten) return;
    traceWritten = true;
    const planningAttempts = state.planningAttempts ?? [];
    const codeAttempts = state.codeAttempts ?? [];
    const trace = stripUndefined<AppBuildTrace>({
      schemaVersion: 1,
      traceId: context.lease.job.id,
      kind: 'apps.build',
      conversationId: input.context?.conversationId || undefined,
      messageId: input.context?.messageId || undefined,
      appId: state.appId,
      versionId: extra.versionId ?? state.artifact?.versionId,
      status,
      request: input.request || undefined,
      modules: input.modules,
      model: buildModels.appCode,
      buildModels,
      durationMs: Math.max(0, Date.now() - Date.parse(state.startedAt!)),
      usage: sumUsage([...planningAttempts.map(a => a.usage), ...codeAttempts.map(a => a.usage)]),
      planningAttempts,
      codeAttempts,
      question: extra.question || undefined,
      error: extra.error,
      createdAt: state.startedAt!,
      updatedAt: new Date().toISOString(),
    });
    await writeTraceBestEffort(service.workspace, owner, trace, traceContext);
  };
}

function applyCheckpointResets(state: BuildCheckpoint, input: AppBuildInput & { request: string }): void {
  state.fixtureDate ??= new Date().toISOString().slice(0, 10);
  if (state.exhausted || (!state.manifest && (state.planningFailures ?? 0) >= 3)) {
    const priorIssue = (state.repairDiagnostics ?? state.planningDiagnostics)?.trim().slice(0, 800);
    resetBuildCheckpointPlan(state, {
      fixtureDate: new Date().toISOString().slice(0, 10),
      resetPlanningTruncations: true,
      resetStarted: true,
      clearExhausted: true,
      planningDiagnostics: priorIssue
        ? `The previous build attempt exhausted repairs and failed. Produce a fresh, simpler, fully verifiable plan that avoids this failure: ${priorIssue}`
        : 'The previous build attempt exhausted repairs and failed. Produce a fresh, simpler, fully verifiable plan.',
    });
  }
  if ((input.clarifications?.length ?? 0) > (state.answersSeen ?? 0)) {
    resetBuildCheckpointPlan(state, {
      fixtureDate: new Date().toISOString().slice(0, 10),
      resetPlanningTruncations: true,
      answersSeen: input.clarifications?.length ?? 0,
      planningDiagnostics: undefined,
    });
  }
}

async function ensureAppStartedRecord(
  service: MicroAppService,
  ctx: BuildRuntimeContext,
  createdAt: string,
): Promise<PersonalApp> {
  const { state, context, owner, input } = ctx;
  const manifest = state.manifest!;
  const initial: PersonalApp = stripUndefined({
    ...state.previous,
    schemaVersion: 1,
    appId: state.appId,
    name: manifest.name,
    description: manifest.description,
    status: 'building',
    manifest,
    createdAt: state.previous?.createdAt ?? createdAt,
    updatedAt: createdAt,
    createdByActor: state.previous?.createdByActor ?? context.lease.job.origin?.actorId,
    createdByGeneration:
      !state.previous && context.lease.job.origin?.channel === 'mcp'
        ? context.lease.job.origin.grantGeneration
        : state.previous?.createdByGeneration,
    createdByLineage:
      !state.previous && context.lease.job.origin?.channel === 'mcp'
        ? (context.lease.job.origin.lineageGeneration ?? context.lease.job.origin.grantGeneration)
        : state.previous?.createdByLineage,
  });
  if (!state.started) {
    const startedKey =
      context.lease.job.attempts > 1
        ? `${context.lease.job.id}:app-started:${context.lease.job.attempts}`
        : `${context.lease.job.id}:app-started`;
    await service.mutateAppRecord(
      owner,
      state.appId,
      startedKey,
      context,
      existing => {
        const retryingFailed = existing?.status === 'failed' && !existing.currentVersion && !existing.publishedVersion;
        return stripUndefined({
          ...(existing ?? initial),
          schemaVersion: 1,
          appId: state.appId,
          name: retryingFailed ? initial.name : (existing?.name ?? initial.name),
          description: retryingFailed ? initial.description : (existing?.description ?? initial.description),
          status: existing?.publishedVersion ? 'published' : existing?.currentVersion ? 'preview' : 'building',
          manifest: retryingFailed ? initial.manifest : (existing?.manifest ?? initial.manifest),
          createdAt: existing?.createdAt ?? initial.createdAt,
          updatedAt: createdAt,
          createdByActor: existing?.createdByActor ?? initial.createdByActor,
          createdByGeneration: existing?.createdByGeneration ?? initial.createdByGeneration,
          createdByLineage: existing?.createdByLineage ?? initial.createdByLineage,
          buildJobId: context.lease.job.id,
        });
      },
      {
        requireExisting: Boolean(input.appId),
        isApplied: existing =>
          Boolean(existing && existing.buildJobId === context.lease.job.id && existing.status !== 'failed'),
      },
    );
    state.started = true;
    ctx.persistCheckpoint('app_started');
  }
  return initial;
}

async function persistBuiltVersionAndApp(
  service: MicroAppService,
  ctx: BuildRuntimeContext,
  artifact: AppArtifact,
  initial: PersonalApp,
  finalVerification: AppVerificationSummary | undefined,
  createdAt: string,
): Promise<PersonalApp> {
  const { owner, state, context, buildModels } = ctx;
  const persistedManifest = state.manifest!;
  const version: PersonalAppVersion = {
    schemaVersion: 1,
    appId: state.appId,
    versionId: artifact.versionId,
    manifest: persistedManifest,
    createdAt,
    artifactDigest: artifact.digest,
    source: state.source!,
    ...(state.previous?.currentVersion ? { parentVersion: state.previous.currentVersion } : {}),
    buildModels,
    ...(finalVerification ? { verification: finalVerification } : {}),
  };
  const readyAt = state.readyAt!;
  const appWithBuild = await service.withAppLock(owner, state.appId, async () => {
    context.assertActive();
    const liveAppRows = await service.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', context, {
      key: hash(state.appId),
    });
    if (liveAppRows.length === 0) {
      throw new JobExecutionError('APP_DELETED', 'This app was deleted while it was building.', false);
    }
    const existingVersion = (await service.versions(owner, state.appId)).find(
      existing => existing.versionId === version.versionId,
    );
    if (existingVersion && existingVersion.artifactDigest !== version.artifactDigest) {
      throw new JobExecutionError('APP_VERSION_CONFLICT', 'An existing app version has different artifacts.', false);
    }
    if (!existingVersion) {
      await service.workspace.capture.upsertModule(
        owner,
        APPS_PROTOCOL_URI,
        'appVersion',
        `${state.appId}:${artifact.versionId}`,
        version as unknown as Record<string, unknown>,
        `${context.lease.job.id}:version`,
        context,
      );
    }
    return service.mutateAppRecordUnlocked(
      owner,
      state.appId,
      `${context.lease.job.id}:app-ready`,
      context,
      existing => {
        const base: PersonalApp = {
          ...existing!,
          schemaVersion: 1,
          appId: state.appId,
          name: initial.name,
          description: initial.description,
          manifest: persistedManifest,
          createdAt: existing?.createdAt ?? initial.createdAt,
          updatedAt: readyAt,
          status: existing?.publishedVersion ? 'published' : 'preview',
          currentVersion: artifact.versionId,
        };
        if (finalVerification) base.verification = finalVerification;
        else delete base.verification;
        return { ...base, buildJobId: context.lease.job.id };
      },
      {
        requireExisting: true,
        isApplied: existing =>
          Boolean(
            existing &&
              existing.currentVersion === artifact.versionId &&
              (existing.buildJobId === context.lease.job.id || existing.updatedAt === readyAt),
          ),
      },
    );
  });
  const { buildJobId: _ignoredBuildJobId, ...app } = appWithBuild as PersonalApp & { buildJobId?: string };
  return app;
}

async function buildOutcomeWithReleaseGate(
  ctx: BuildRuntimeContext,
  app: PersonalApp,
  artifact: AppArtifact,
  finalVerification: AppVerificationSummary | undefined,
): Promise<JobOutcome> {
  const { input, buildModels, context } = ctx;
  const canAutoPublish =
    input.publish === true &&
    (hasCompleteAppVerification(finalVerification, { requireWalletUi: true }) ||
      finalVerification?.status === 'skipped');
  const publicationState: AppPublicationState = canAutoPublish ? 'pending' : 'not_requested';
  await ctx.writeBuildTrace('completed', { versionId: artifact.versionId });
  return {
    result: {
      app,
      versionId: artifact.versionId,
      publicationRequested: canAutoPublish,
      publicationState,
      ...(finalVerification ? { verification: finalVerification } : {}),
      buildModels,
    },
    ...(canAutoPublish
      ? {
          followups: [
            {
              kind: 'apps.publish' as const,
              title: `Publish ${app.name}`,
              input: {
                appId: app.appId,
                versionId: artifact.versionId,
                context: { ...input.context, buildJobId: context.lease.job.id },
              },
              idempotencyKey: `publish:${context.lease.job.id}`,
            },
          ],
        }
      : {}),
  };
}

async function handleBuildCatchError(
  service: MicroAppService,
  owner: string,
  state: BuildCheckpoint,
  context: JobExecutionContext,
  persistCheckpoint: (stage: string) => void,
  writeBuildTrace: BuildRuntimeContext['writeBuildTrace'],
  error: unknown,
): Promise<never> {
  const waitErr = error instanceof JobWaitError ? error : undefined;
  const timedOutByDeadline = Boolean(
    context.deadlineExceeded?.() ||
      (context.signal.aborted &&
        context.deadlineAt !== undefined &&
        Date.now() >= context.deadlineAt - 100 &&
        !context.cleanupSignal?.aborted),
  );
  const status: AppBuildTrace['status'] =
    waitErr &&
    (waitErr.status === 'waiting_review' ||
      waitErr.status === 'waiting_permission' ||
      waitErr.status === 'waiting_configuration')
      ? waitErr.status
      : timedOutByDeadline
        ? 'failed'
        : context.signal.aborted
          ? 'cancelled'
          : 'failed';
  const isTerminalFailure =
    status === 'failed' &&
    ((error instanceof JobExecutionError && !error.retryable) ||
      state.exhausted === true ||
      context.lease.job.attempts >= context.lease.job.maxAttempts);
  const cleanupContext: JobExecutionContext = timedOutByDeadline
    ? {
        ...context,
        signal: context.cleanupSignal
          ? AbortSignal.any([context.cleanupSignal, AbortSignal.timeout(10_000)])
          : AbortSignal.timeout(10_000),
        assertActive: () => {
          context.cleanupSignal?.throwIfAborted();
          context.assertLeaseActive?.();
        },
      }
    : context;
  if (isTerminalFailure && state.started && state.appId) {
    try {
      await service.mutateAppRecord(
        owner,
        state.appId,
        `${context.lease.job.id}:app-failed:${context.lease.job.attempts}`,
        cleanupContext,
        existing => {
          if (!existing || existing.status !== 'building' || existing.buildJobId !== context.lease.job.id) {
            return existing!;
          }
          return {
            ...existing,
            status: existing.publishedVersion ? 'published' : existing.currentVersion ? 'preview' : 'failed',
            updatedAt: new Date().toISOString(),
          };
        },
        {
          requireExisting: true,
          isApplied: existing =>
            Boolean(!existing || existing.status !== 'building' || existing.buildJobId !== context.lease.job.id),
        },
      );
      if (!state.exhausted) {
        state.started = false;
        const { planningAttempts: _p, codeAttempts: _c, ...durable } = state;
        if (timedOutByDeadline && context.cleanupCheckpoint) {
          context.cleanupCheckpoint('build_failed', durable);
        } else if (!timedOutByDeadline) {
          persistCheckpoint('build_failed');
        }
      }
    } catch {
      // Best-effort cleanup so a DWN write error never masks the root build failure.
    }
  }
  await writeBuildTrace(
    status,
    {
      ...(waitErr && isRecord(waitErr.result) && typeof waitErr.result.question === 'string'
        ? { question: waitErr.result.question }
        : {}),
      error: traceError(error, 'App build failed.', timedOutByDeadline ? 'JOB_TIMED_OUT' : undefined),
    },
    cleanupContext,
  );
  throw error;
}

function reconcileManifestAndBindings(
  state: BuildCheckpoint,
  selected: BuildRuntimeContext['selected'],
  selectedBundles: BuildRuntimeContext['selectedBundles'],
  directory: BuildRuntimeContext['directory'],
  allowedWrites: ReadonlySet<string>,
  allowedDeletes: ReadonlySet<string>,
  persistCheckpoint: (stage: string) => void,
): BuildRuntimeContext['bindings'] {
  if (
    state.manifest?.bindings.some(binding => {
      const bundle =
        selected.find(item => item.bundle.definition.module === binding.module)?.bundle ??
        directory.find(item => item.bundle.definition.module === binding.module)?.bundle;
      return !bundle || hash(moduleFingerprintSource(bundle)) !== binding.fingerprint;
    })
  ) {
    resetBuildCheckpointPlan(state, { planningDiagnostics: undefined });
    persistCheckpoint('module_changed');
  }
  const bindings = selected.map(({ bundle }) => ({
    module: bundle.definition.module,
    fingerprint: hash(moduleFingerprintSource(bundle)),
    paths:
      state.manifest?.bindings.find(binding => binding.module === bundle.definition.module)?.paths ??
      reachableAppPaths(bundle, selectedBundles),
    permissions: ['read'] as Array<'read' | 'write' | 'delete'>,
  }));
  if (bindings.some(binding => !binding.paths.length))
    throw new JobExecutionError(
      'APP_MODULE_UNSUPPORTED',
      'This app needs encrypted JSON module paths with bundled schemas.',
      false,
    );
  if (
    state.manifest?.bindings.some(
      binding =>
        (binding.permissions.includes('write') && !allowedWrites.has(binding.module)) ||
        (binding.permissions.includes('delete') && !allowedDeletes.has(binding.module)),
    )
  )
    throw new JobExecutionError(
      'APP_ACCESS_CHANGED',
      'App permissions changed during this build. Start a new build with the current access.',
      false,
    );
  return bindings;
}

async function prepareBuildRuntimeContext(params: {
  service: MicroAppService;
  owner: string;
  input: AppBuildInput & { request: string };
  state: BuildCheckpoint;
  context: JobExecutionContext;
  buildModels: BuildModels;
  eligibleWriteModules?: readonly string[];
  persistCheckpoint: (stage: string) => void;
  step: (stage: string) => void;
  note: (outcome: string, detail?: Record<string, unknown>) => void;
  remainingLlmBudgetMs: (reserveMs: number) => number;
  writeBuildTrace: BuildRuntimeContext['writeBuildTrace'];
}): Promise<BuildRuntimeContext> {
  const { service, owner, input, state, context, eligibleWriteModules, persistCheckpoint } = params;
  applyCheckpointResets(state, input);
  const directory = await service.workspace.capture.directory(owner, context);
  const { selected, selectedBundles, modules } = resolveRuntimeModules(
    input.modules,
    directory,
    Boolean(state.manifest),
  );
  state.moduleLabels = selectedBundles.map(bundle => moduleTitle(bundle).slice(0, 60)).slice(0, 12);
  if (input.appId) {
    const existing = await service.getOwnerApp(owner, input.appId, context);
    if (
      !existing ||
      (context.lease.job.origin?.channel === 'mcp' &&
        !service.workspace.connectorOwnsApp(owner, context.lease.job.origin, existing))
    ) {
      throw new JobExecutionError('APP_NOT_FOUND', 'The app to revise was not found.', false);
    }
    state.previous ??= existing;
  }
  let previousSourceLoaded = false;
  let cachedPreviousSource: { tsx: string; css: string } | undefined;
  const loadPreviousSource = async (): Promise<{ tsx: string; css: string } | undefined> => {
    if (previousSourceLoaded) return cachedPreviousSource;
    previousSourceLoaded = true;
    if (!state.previous?.currentVersion) return undefined;
    const matched = (await service.versions(owner, state.appId)).find(
      version => version.versionId === state.previous!.currentVersion,
    )?.source;
    if (matched && typeof matched.tsx === 'string' && typeof matched.css === 'string') {
      cachedPreviousSource = matched;
    }
    return cachedPreviousSource;
  };
  const { allowedWrites, allowedDeletes } = resolveBuildAccess(
    input,
    state.previous,
    selectedBundles,
    eligibleWriteModules,
  );
  const bindings = reconcileManifestAndBindings(
    state,
    selected,
    selectedBundles,
    directory,
    allowedWrites,
    allowedDeletes,
    persistCheckpoint,
  );
  const drainSteerings = (stage = 'applying_steering'): string[] => {
    const incoming = context.consumeSteerings?.() ?? [];
    if (!incoming.length) return [];
    const appliedAt = new Date().toISOString();
    const list = (state.appliedSteerings ??= []);
    for (const item of incoming) {
      list.push({ id: item.id, text: item.text, createdAt: item.createdAt, appliedAt });
    }
    persistCheckpoint(stage);
    return incoming.map(item => item.text);
  };
  const effectiveClarifications = () => [
    ...(input.clarifications ?? []),
    ...(state.appliedSteerings ?? []).map(item => `[Mid-build user guidance]: ${item.text}`),
  ];
  return {
    owner,
    input,
    state,
    context,
    workspace: service.workspace,
    options: service.options,
    buildModels: params.buildModels,
    directory,
    selected,
    selectedBundles,
    modules,
    bindings,
    allowedWrites,
    allowedDeletes,
    loadPreviousSource,
    persistCheckpoint,
    step: params.step,
    note: params.note,
    remainingLlmBudgetMs: params.remainingLlmBudgetMs,
    drainSteerings,
    effectiveClarifications,
    writeBuildTrace: params.writeBuildTrace,
  };
}

export async function runAppBuild(
  service: MicroAppService,
  raw: unknown,
  context: JobExecutionContext,
  eligibleWriteModules?: readonly string[],
): Promise<JobOutcome> {
  const input = validateAppBuild(raw, true);
  const owner = context.lease.ownerDid;
  const createdAt = context.lease.job.createdAt;
  if (!service.workspace.inference)
    throw new JobWaitError(
      'waiting_configuration',
      'INFERENCE_UNAVAILABLE',
      'The operator must configure inference before app generation can continue.',
    );
  const buildModels: BuildModels = {
    appPlanning: service.workspace.inference.models?.appPlanning ?? service.workspace.inference.model,
    appCode: service.workspace.inference.models?.appCode ?? service.workspace.inference.model,
  };
  return withUsageScope({ accountId: owner, operationId: context.lease.job.id, purpose: 'answer' }, async () => {
    const state: BuildCheckpoint =
      isRecord(context.lease.checkpoint) && typeof context.lease.checkpoint.appId === 'string'
        ? (context.lease.checkpoint as unknown as BuildCheckpoint)
        : { appId: input.appId ?? `app-${hash(context.lease.job.id).slice(0, 24)}` };
    state.startedAt ??= createdAt;
    state.planningAttempts ??= [];
    state.codeAttempts ??= [];
    const writeBuildTrace = createBuildTraceWriter(service, owner, input, state, buildModels, context);
    const persistCheckpoint = (stage: string) => {
      const { planningAttempts: _p, codeAttempts: _c, ...durable } = state;
      context.checkpoint(stage, durable);
    };
    const step = (stage: string) => persistCheckpoint(stage);
    const note = (outcome: string, detail: Record<string, unknown> = {}) =>
      console.info(
        JSON.stringify({
          event: 'app_build',
          job: context.lease.job.id,
          appPlanning: buildModels.appPlanning,
          appCode: buildModels.appCode,
          outcome,
          ...detail,
        }),
      );
    const fallbackBuildDeadlineAt = Date.now() + 12 * 60_000;
    const remainingLlmBudgetMs = (reserveMs: number) =>
      Math.max(0, (context.deadlineAt ?? fallbackBuildDeadlineAt) - Date.now() - reserveMs);

    try {
      const ctx = await prepareBuildRuntimeContext({
        service,
        owner,
        input,
        state,
        context,
        buildModels,
        eligibleWriteModules,
        persistCheckpoint,
        step,
        note,
        remainingLlmBudgetMs,
        writeBuildTrace,
      });
      await runPlanningPhase(ctx);
      if (state.manifest!.bindings.some(binding => binding.module === FILES_PROTOCOL_URI)) {
        ensureFilesModuleBundle(ctx.modules, ctx.directory);
      }
      const initial = await ensureAppStartedRecord(service, ctx, createdAt);
      const artifact = await runCodegenAndVerifyPhase(ctx);
      const finalVerification = state.artifact?.verification ?? artifact.verification ?? state.verification;
      state.verification = finalVerification;
      state.artifact = {
        versionId: artifact.versionId,
        digest: artifact.digest,
        ...(finalVerification ? { verification: finalVerification } : {}),
      };
      state.readyAt ??= new Date().toISOString();
      persistCheckpoint('saving_app');
      note('built', {
        repairs: state.sourceRepairs ?? 0,
        formatRepairs: state.formatRepairs ?? 0,
        verificationStatus: finalVerification?.status ?? 'legacy',
      });
      const app = await persistBuiltVersionAndApp(service, ctx, artifact, initial, finalVerification, createdAt);
      return buildOutcomeWithReleaseGate(ctx, app, artifact, finalVerification);
    } catch (error) {
      return handleBuildCatchError(service, owner, state, context, persistCheckpoint, writeBuildTrace, error);
    }
  });
}
