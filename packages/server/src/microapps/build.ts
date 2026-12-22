import {
  hasCompleteAppVerification,
  type AppArtifact,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import type { AppPublicationState } from '@briand/shared/background-jobs';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { moduleFingerprintSource, moduleTitle } from '@briand/shared/module-directory';
import {
  reachableAppPaths,
  type AppBuildInput,
  type PersonalApp,
  type PersonalAppVersion,
} from '@briand/shared/personal-apps';
import { isRecord, protocolPaths } from '@briand/shared/record-schema';
import type { AppBuildTrace } from '@briand/shared/traces';
import { APP_CACHE_PROTOCOL_URI, APPS_PROTOCOL_URI, internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import {
  JobExecutionError,
  JobWaitError,
  type JobExecutionContext,
  type JobOutcome,
} from '../background-job-runner.js';
import { errorOrigin } from '../error-origin.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import { withUsageScope } from '../usage-meter.js';
import { runCodegenAndVerifyPhase } from './codegen-phase.js';
import { ensureFilesModuleBundle, resolveBuildAccess, resolveRuntimeModules } from './permissions.js';
import { runPlanningPhase } from './planning-phase.js';
import {
  hash,
  manifestWithSchemaSnapshots,
  resetBuildCheckpointPlan,
  sumUsageList,
  type BuildCheckpoint,
  type BuildModels,
  type BuildRuntimeContext,
  type MicroAppStore,
} from './types.js';
import { validateAppBuild } from './validation.js';

function createBuildTraceWriter(
  store: MicroAppStore,
  owner: string,
  input: AppBuildInput & { request: string },
  state: BuildCheckpoint,
  variant: AppModelVariant | undefined,
  buildModels: BuildModels,
  context: JobExecutionContext,
): BuildRuntimeContext['writeBuildTrace'] {
  let traceWritten = false;
  return async (status, extra = {}, traceContext = context) => {
    if (traceWritten) return;
    traceWritten = true;
    const planningAttempts = state.planningAttempts ?? [];
    const codeAttempts = state.codeAttempts ?? [];
    const totalUsage = sumUsageList([
      ...planningAttempts.map(a => a.usage),
      ...codeAttempts.map(a => a.usage),
      ...codeAttempts.map(a => a.visualQa?.usage),
    ]);
    const trace: AppBuildTrace = {
      schemaVersion: 1,
      traceId: context.lease.job.id,
      kind: 'apps.build',
      ...(input.context?.conversationId ? { conversationId: input.context.conversationId } : {}),
      ...(input.context?.messageId ? { messageId: input.context.messageId } : {}),
      appId: state.appId,
      ...((extra.versionId ?? state.artifact?.versionId)
        ? { versionId: extra.versionId ?? state.artifact?.versionId }
        : {}),
      status,
      ...(input.request ? { request: input.request } : {}),
      modules: input.modules,
      model: buildModels.appCode,
      ...(variant ? { modelVariant: variant.id } : {}),
      buildModels,
      durationMs: Math.max(0, Date.now() - Date.parse(state.startedAt!)),
      ...(totalUsage ? { usage: totalUsage } : {}),
      planningAttempts,
      codeAttempts,
      ...(extra.question ? { question: extra.question } : {}),
      ...(extra.error ? { error: extra.error } : {}),
      createdAt: state.startedAt!,
      updatedAt: new Date().toISOString(),
    };
    await writeTraceBestEffort(store.workspace, owner, trace, traceContext);
  };
}

function applyCheckpointResets(state: BuildCheckpoint, input: AppBuildInput & { request: string }): void {
  state.fixtureDate ??= new Date().toISOString().slice(0, 10);
  // The owner retried a build that ran out of fixes: reset the flawed plan, verificationChecks,
  // and prior candidate so retry replans cleanly with context on what failed instead of looping.
  if (state.exhausted || (!state.manifest && (state.planningFailures ?? 0) >= 3)) {
    const priorIssue = (state.repairDiagnostics ?? state.planningDiagnostics)?.trim().slice(0, 800);
    const todayIso = new Date().toISOString().slice(0, 10);
    resetBuildCheckpointPlan(state, {
      fixtureDate: todayIso,
      resetPlanningTruncations: true,
      resetStarted: true,
      clearExhausted: true,
      planningDiagnostics: priorIssue
        ? `The previous build attempt exhausted repairs and failed. Produce a fresh, simpler, fully verifiable plan and verificationChecks (using near-future dates after ${todayIso} for upcoming views) that avoid this failure: ${priorIssue}`
        : `The previous build attempt exhausted repairs and failed. Produce a fresh, simpler, fully verifiable plan and verificationChecks (using near-future dates after ${todayIso} for upcoming views).`,
    });
  }
  if ((input.clarifications?.length ?? 0) > (state.answersSeen ?? 0)) {
    // Refresh the demo date when starting a genuinely new plan after a long clarification wait,
    // then pin it through generation, remote compilation, and browser verification of this plan.
    resetBuildCheckpointPlan(state, {
      fixtureDate: new Date().toISOString().slice(0, 10),
      resetPlanningTruncations: true,
      answersSeen: input.clarifications?.length ?? 0,
      planningDiagnostics: undefined,
    });
  }
}

async function ensureAppStartedRecord(
  store: MicroAppStore,
  ctx: BuildRuntimeContext,
  createdAt: string,
): Promise<PersonalApp> {
  const { state, context, owner, input } = ctx;
  const manifest = state.manifest!;
  const initial: PersonalApp = {
    ...state.previous,
    schemaVersion: 1,
    appId: state.appId,
    name: manifest.name,
    description: manifest.description,
    status: 'building',
    manifest,
    createdAt: state.previous?.createdAt ?? createdAt,
    updatedAt: createdAt,
    ...(state.previous?.createdByActor || context.lease.job.origin?.actorId
      ? { createdByActor: state.previous?.createdByActor ?? context.lease.job.origin!.actorId }
      : {}),
    ...(!state.previous && context.lease.job.origin?.channel === 'mcp'
      ? {
          createdByGeneration: context.lease.job.origin.grantGeneration,
          createdByLineage: context.lease.job.origin.lineageGeneration ?? context.lease.job.origin.grantGeneration,
        }
      : {}),
  };
  if (!state.started) {
    const startedKey =
      context.lease.job.attempts > 1
        ? `${context.lease.job.id}:app-started:${context.lease.job.attempts}`
        : `${context.lease.job.id}:app-started`;
    await store.mutateAppRecord(
      owner,
      state.appId,
      startedKey,
      context,
      existing => {
        const retryingFailed = existing?.status === 'failed' && !existing.currentVersion && !existing.publishedVersion;
        return {
          ...(existing ?? initial),
          schemaVersion: 1,
          appId: state.appId,
          name: retryingFailed ? initial.name : (existing?.name ?? initial.name),
          description: retryingFailed ? initial.description : (existing?.description ?? initial.description),
          status: existing?.publishedVersion ? 'published' : existing?.currentVersion ? 'preview' : 'building',
          manifest: retryingFailed ? initial.manifest : (existing?.manifest ?? initial.manifest),
          createdAt: existing?.createdAt ?? initial.createdAt,
          updatedAt: createdAt,
          ...((existing?.createdByActor ?? initial.createdByActor)
            ? { createdByActor: existing?.createdByActor ?? initial.createdByActor }
            : {}),
          ...(existing?.createdByGeneration !== undefined
            ? { createdByGeneration: existing.createdByGeneration }
            : initial.createdByGeneration !== undefined
              ? { createdByGeneration: initial.createdByGeneration }
              : {}),
          ...(existing?.createdByLineage !== undefined
            ? { createdByLineage: existing.createdByLineage }
            : initial.createdByLineage !== undefined
              ? { createdByLineage: initial.createdByLineage }
              : {}),
          buildJobId: context.lease.job.id,
        };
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
  store: MicroAppStore,
  ctx: BuildRuntimeContext,
  artifact: AppArtifact,
  initial: PersonalApp,
  finalVerification: AppVerificationSummary | undefined,
  createdAt: string,
): Promise<PersonalApp> {
  const { owner, state, context, input, selectedBundles, variant, buildModels } = ctx;
  const persistedManifest = manifestWithSchemaSnapshots(state.manifest!, selectedBundles);
  const version: PersonalAppVersion = {
    schemaVersion: 1,
    appId: state.appId,
    versionId: artifact.versionId,
    manifest: persistedManifest,
    createdAt,
    artifactDigest: artifact.digest,
    sourceArchive: artifact.sourceArchive,
    source: state.source!,
    ...(state.previous?.currentVersion ? { parentVersion: state.previous.currentVersion } : {}),
    ...(variant ? { modelVariant: variant.id } : {}),
    buildModels,
    ...(finalVerification ? { verification: finalVerification } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(version)) > 430_000)
    throw new JobExecutionError(
      'APP_SOURCE_TOO_LARGE',
      'The generated source exceeds the encrypted app-version limit.',
      false,
    );
  const readyAt = state.readyAt!;
  // Serialize version & app-ready admission under the per-app lock so a deleted app
  // cannot be resurrected or receive late version rows after Delete succeeds.
  const appWithBuild = await store.withAppLock(owner, state.appId, async () => {
    context.assertActive();
    const liveAppRows = await store.workspace.capture.records(owner, APPS_PROTOCOL_URI, 'app', context, {
      key: hash(state.appId),
    });
    if (liveAppRows.length === 0) {
      throw new JobExecutionError('APP_DELETED', 'This app was deleted while it was building.', false);
    }
    const existingVersion = (await store.versions(owner, state.appId)).find(
      existing => existing.versionId === version.versionId,
    );
    if (existingVersion && existingVersion.artifactDigest !== version.artifactDigest) {
      throw new JobExecutionError('APP_VERSION_CONFLICT', 'An existing app version has different artifacts.', false);
    }
    if (!existingVersion) {
      await store.workspace.capture.upsertModule(
        owner,
        APPS_PROTOCOL_URI,
        'appVersion',
        `${state.appId}:${artifact.versionId}`,
        version as unknown as Record<string, unknown>,
        `${context.lease.job.id}:version`,
        context,
      );
    }
    return store.mutateAppRecordUnlocked(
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
  if (input.suggestionId) {
    const suggestion = (await store.workspace.apps(owner)).suggestions.find(
      item => item.suggestionId === input.suggestionId,
    );
    if (suggestion)
      await store.workspace.capture.upsertModule(
        owner,
        APPS_PROTOCOL_URI,
        'appSuggestion',
        suggestion.suggestionId,
        { ...suggestion, status: 'created' },
        `${context.lease.job.id}:suggestion-used`,
        context,
      );
  }
  return app;
}

async function buildOutcomeWithReleaseGate(
  ctx: BuildRuntimeContext,
  app: PersonalApp,
  artifact: AppArtifact,
  finalVerification: AppVerificationSummary | undefined,
  expectedCheckIds: readonly string[],
): Promise<JobOutcome> {
  const { input, variant, buildModels, context } = ctx;
  // Unified affirmative release gate: automatic publication requires a complete verified
  // report matching all mandatory views and expected check IDs (or explicitly disabled
  // preview capture with zero planned checks in local non-preview environments).
  const verificationComplete = hasCompleteAppVerification(finalVerification, expectedCheckIds, {
    requireWalletUi: true,
  });
  const explicitlySkippedNoChecks = finalVerification?.status === 'skipped' && expectedCheckIds.length === 0;
  const publicationHeld = input.publish === true && finalVerification?.status === 'workflow_unverified';
  const canAutoPublish =
    input.publish === true && !publicationHeld && (verificationComplete || explicitlySkippedNoChecks);
  const publicationState: AppPublicationState = publicationHeld ? 'held' : canAutoPublish ? 'pending' : 'not_requested';
  await ctx.writeBuildTrace('completed', { versionId: artifact.versionId });
  return {
    result: {
      app,
      versionId: artifact.versionId,
      publicationRequested: canAutoPublish,
      publicationState,
      ...(finalVerification ? { verification: finalVerification } : {}),
      ...(variant ? { modelVariant: variant.id } : {}),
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
  store: MicroAppStore,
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
      await store.mutateAppRecord(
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
      // Allow a later manual retry (e.g. after infra recovers) to flip `failed` back to `building`
      // without discarding `state.source` or forcing unnecessary code regeneration.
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
      error: {
        ...(typeof (error as { code?: string }).code === 'string'
          ? { code: (error as { code?: string }).code }
          : timedOutByDeadline
            ? { code: 'JOB_TIMED_OUT' }
            : {}),
        message: error instanceof Error ? error.message.slice(0, 500) : 'App build failed.',
        ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
      },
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
  // A collection's definition changed mid-build (a catalog update): design the app again
  // against the current one rather than asking the owner to start over.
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
  store: MicroAppStore;
  owner: string;
  input: AppBuildInput & { request: string };
  state: BuildCheckpoint;
  context: JobExecutionContext;
  variant: AppModelVariant | undefined;
  buildModels: BuildModels;
  eligibleWriteModules?: readonly string[];
  persistCheckpoint: (stage: string) => void;
  step: (stage: string) => void;
  note: (outcome: string, detail?: Record<string, unknown>) => void;
  remainingLlmBudgetMs: (reserveMs: number) => number;
  writeBuildTrace: BuildRuntimeContext['writeBuildTrace'];
}): Promise<BuildRuntimeContext> {
  const { store, owner, input, state, context, eligibleWriteModules, persistCheckpoint } = params;
  applyCheckpointResets(state, input);
  const directory = await store.workspace.capture.directory(owner, context);
  const { selected, selectedBundles, modules } = resolveRuntimeModules(
    input.modules,
    directory,
    Boolean(state.manifest),
  );
  state.moduleLabels = selectedBundles.map(bundle => moduleTitle(bundle).slice(0, 60)).slice(0, 12);
  if (input.appId) {
    const existing = (await store.workspace.apps(owner)).apps.find(app => app.appId === input.appId);
    if (
      !existing ||
      (context.lease.job.origin?.channel === 'mcp' &&
        !store.workspace.connectorOwnsApp(owner, context.lease.job.origin, existing))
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
    const matched = (await store.versions(owner, state.appId)).find(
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
    workspace: store.workspace,
    options: store.options,
    variant: params.variant,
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
  store: MicroAppStore,
  raw: unknown,
  context: JobExecutionContext,
  eligibleWriteModules?: readonly string[],
): Promise<JobOutcome> {
  const input = validateAppBuild(raw, true);
  const owner = context.lease.ownerDid;
  const createdAt = context.lease.job.createdAt;
  if (!store.workspace.inference)
    throw new JobWaitError(
      'waiting_configuration',
      'INFERENCE_UNAVAILABLE',
      'The operator must configure inference before app generation can continue.',
    );
  const variant = input.modelVariant ? store.resolveVariant(input.modelVariant) : undefined;
  if (input.modelVariant && !variant)
    throw new JobExecutionError(
      'INVALID_APP_VARIANT',
      'The selected app builder variant is not enabled on this server.',
      false,
    );
  const buildModels: BuildModels = {
    appPlanning:
      variant?.appPlanning ?? store.workspace.inference.models?.appPlanning ?? store.workspace.inference.model,
    appCode: variant?.appCode ?? store.workspace.inference.models?.appCode ?? store.workspace.inference.model,
  };
  return withUsageScope({ accountId: owner, operationId: context.lease.job.id, purpose: 'answer' }, async () => {
    const state: BuildCheckpoint =
      isRecord(context.lease.checkpoint) && typeof context.lease.checkpoint.appId === 'string'
        ? (context.lease.checkpoint as unknown as BuildCheckpoint)
        : { appId: input.appId ?? `app-${hash(context.lease.job.id).slice(0, 24)}` };
    state.startedAt ??= createdAt;
    state.planningAttempts ??= [];
    state.codeAttempts ??= [];
    const writeBuildTrace = createBuildTraceWriter(store, owner, input, state, variant, buildModels, context);
    // Strip bulky diagnostic trace payloads from durable SQLite checkpoints so multi-repair builds never trip JOB_INPUT_TOO_LARGE (413).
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
          variant: variant?.id ?? 'default',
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
        store,
        owner,
        input,
        state,
        context,
        variant,
        buildModels,
        eligibleWriteModules,
        persistCheckpoint,
        step,
        note,
        remainingLlmBudgetMs,
        writeBuildTrace,
      });
      await runPlanningPhase(ctx);
      if (state.manifest!.cache && !ctx.modules.some(bundle => bundle.definition.module === APP_CACHE_PROTOCOL_URI)) {
        const cache = internalWorkspaceBundle(APP_CACHE_PROTOCOL_URI)!;
        ctx.modules.push({ ...cache, paths: protocolPaths(cache) });
      }
      if (state.manifest!.bindings.some(binding => binding.module === FILES_PROTOCOL_URI)) {
        ensureFilesModuleBundle(ctx.modules, ctx.directory);
      }
      const initial = await ensureAppStartedRecord(store, ctx, createdAt);
      const expectedCheckIds = (state.verificationChecks ?? []).map(check => check.id);
      const artifact = await runCodegenAndVerifyPhase(ctx, expectedCheckIds);
      const finalVerification = state.artifact?.verification ?? artifact.verification ?? state.verification;
      state.verification = finalVerification;
      state.artifact = {
        versionId: artifact.versionId,
        digest: artifact.digest,
        requestedCheckIds: expectedCheckIds,
        ...(finalVerification ? { verification: finalVerification } : {}),
      };
      state.readyAt ??= new Date().toISOString();
      persistCheckpoint('saving_app');
      note('built', {
        repairs: state.repairs ?? 0,
        visualRepairs: state.visualRepairs ?? 0,
        formatRepairs: state.formatRepairs ?? 0,
        verificationStatus: finalVerification?.status ?? 'legacy',
      });
      const app = await persistBuiltVersionAndApp(store, ctx, artifact, initial, finalVerification, createdAt);
      return buildOutcomeWithReleaseGate(ctx, app, artifact, finalVerification, expectedCheckIds);
    } catch (error) {
      return handleBuildCatchError(store, owner, state, context, persistCheckpoint, writeBuildTrace, error);
    }
  });
}
