import {
  hasCompleteAppVerification,
  sameCheckIdSet,
  sanitizeAppVerificationSummary,
  type AppArtifact,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import type { AppCodeAttemptTrace } from '@briand/shared/traces';
import { JobExecutionError } from '../background-job-runner.js';
import { MicroAppBuildError } from '../microapp-artifacts.js';
import {
  MAX_SOURCE_REPAIRS,
  extractRequiredWrites,
  isInfraBuildFailure,
  portableManifest,
  sourceRepairCount,
  type BuildRuntimeContext,
} from './types.js';

export interface VerifiedCandidate {
  artifact: AppArtifact;
  source: { tsx: string; css: string };
}

export async function loadCheckpointedArtifact(
  ctx: BuildRuntimeContext,
  expectedCheckIds: readonly string[],
): Promise<AppArtifact | undefined> {
  if (!ctx.state.artifact) return undefined;
  const loaded = await ctx.workspace.coordinator.appArtifact(
    ctx.owner,
    { operation: 'read', appId: ctx.state.appId, versionId: ctx.state.artifact.versionId },
    ctx.context.signal,
  );
  const identityMatches =
    loaded.appId === ctx.state.appId &&
    loaded.versionId === ctx.state.artifact.versionId &&
    loaded.digest === ctx.state.artifact.digest;
  const checkpointChecksMatch =
    ctx.state.artifact.requestedCheckIds !== undefined
      ? sameCheckIdSet(ctx.state.artifact.requestedCheckIds, expectedCheckIds)
      : expectedCheckIds.length === 0;
  if (!identityMatches || !checkpointChecksMatch) return undefined;
  // Never allow a narrower structural-only disk artifact to overwrite a checkpointed
  // workflow_unverified (or otherwise bound) verification verdict upon retry/restart!
  const boundVerification = ctx.state.artifact.verification ?? ctx.state.verification ?? loaded.verification;
  return {
    ...loaded,
    ...(boundVerification ? { verification: boundVerification } : {}),
  };
}

export async function fallbackToVerified(
  ctx: BuildRuntimeContext,
  lastVerified: VerifiedCandidate | undefined,
  reason: string,
): Promise<AppArtifact | undefined> {
  if (lastVerified) {
    ctx.state.source = lastVerified.source;
    ctx.state.verification = lastVerified.artifact.verification ?? ctx.state.lastVerified?.verification;
    ctx.state.repairSource = undefined;
    ctx.state.repairDiagnostics = undefined;
    ctx.note('visual_repair_fallback', { reason, source: 'memory' });
    return lastVerified.artifact;
  }
  if (!ctx.state.lastVerified) return undefined;
  const saved = ctx.state.lastVerified;
  try {
    const recovered = await ctx.workspace.coordinator.appArtifact(
      ctx.owner,
      { operation: 'read', appId: ctx.state.appId, versionId: saved.versionId },
      ctx.context.signal,
    );
    if (recovered.digest === saved.digest) {
      const restoredVerification = saved.verification ?? recovered.verification;
      const restoredArtifact: AppArtifact = {
        ...recovered,
        ...(restoredVerification ? { verification: restoredVerification } : {}),
      };
      ctx.state.source = saved.source;
      ctx.state.verification = restoredArtifact.verification;
      ctx.state.repairSource = undefined;
      ctx.state.repairDiagnostics = undefined;
      ctx.note('visual_repair_fallback', { reason, source: 'checkpoint' });
      return restoredArtifact;
    }
  } catch {
    // Fall through if the ephemeral artifact directory was evicted before recovery.
  }
  try {
    const requiredWritesForFallback = extractRequiredWrites(ctx.state.workflow);
    const rebuilt = await ctx.workspace.coordinator.appArtifact(
      ctx.owner,
      {
        operation: 'build',
        package: {
          manifest: portableManifest(ctx.state.manifest!),
          modules: ctx.modules,
          source: saved.source,
          requireWalletUi: true,
          fixtureDate: ctx.state.fixtureDate,
          ...(requiredWritesForFallback?.length ? { requiredWrites: requiredWritesForFallback } : {}),
          ...(ctx.state.verificationChecks?.length ? { verificationChecks: ctx.state.verificationChecks } : {}),
        },
      },
      ctx.context.signal,
    );
    ctx.state.source = saved.source;
    ctx.state.verification = rebuilt.verification ?? saved.verification;
    ctx.state.repairSource = undefined;
    ctx.state.repairDiagnostics = undefined;
    ctx.note('visual_repair_fallback', { reason, source: 'rebuilt_checkpoint' });
    return rebuilt;
  } catch {
    return undefined;
  }
}

export async function buildAndVerifyArtifact(
  ctx: BuildRuntimeContext,
  expectedCheckIds: readonly string[],
): Promise<AppArtifact> {
  ctx.step('checking_app');
  const requiredWrites = extractRequiredWrites(ctx.state.workflow);
  const buildPkg = {
    manifest: portableManifest(ctx.state.manifest!),
    modules: ctx.modules,
    source: ctx.state.source!,
    requireWalletUi: true,
    fixtureDate: ctx.state.fixtureDate,
    ...(requiredWrites?.length ? { requiredWrites } : {}),
    ...(ctx.state.verificationChecks?.length ? { verificationChecks: ctx.state.verificationChecks } : {}),
  };
  for (let verifyAttempt = 1; ; verifyAttempt++) {
    try {
      const verifyReserveMs = 15_000;
      const remainingVerifyMs =
        ctx.context.deadlineAt !== undefined ? ctx.context.deadlineAt - Date.now() - verifyReserveMs : undefined;
      const verifyTimeoutSignal =
        remainingVerifyMs !== undefined && remainingVerifyMs > 0 ? AbortSignal.timeout(remainingVerifyMs) : undefined;
      const verifySignal = verifyTimeoutSignal
        ? AbortSignal.any([ctx.context.signal, verifyTimeoutSignal])
        : ctx.context.signal;
      let built: AppArtifact;
      try {
        built = await ctx.workspace.coordinator.appArtifact(
          ctx.owner,
          { operation: 'build', package: buildPkg },
          verifySignal,
        );
      } catch (verifyErr) {
        if (verifyTimeoutSignal?.aborted && !ctx.context.signal.aborted) {
          throw new MicroAppBuildError(
            'App verification timed out before the build deadline.',
            'APP_VERIFICATION_TIMEOUT',
            504,
          );
        }
        throw verifyErr;
      }
      const builtVerification = sanitizeAppVerificationSummary(built.verification);
      if (!builtVerification) {
        throw new MicroAppBuildError(
          'App verification did not return a verification summary.',
          'APP_VERIFIER_UNAVAILABLE',
          503,
        );
      }
      if (builtVerification.status === 'unavailable' || builtVerification.timedOut) {
        throw new MicroAppBuildError(
          builtVerification.infrastructureError?.message || 'App verification did not complete.',
          builtVerification.infrastructureError?.code ||
            (builtVerification.timedOut ? 'APP_VERIFICATION_TIMEOUT' : 'APP_VERIFIER_UNAVAILABLE'),
          builtVerification.timedOut ? 504 : 503,
          builtVerification,
        );
      }
      if (
        builtVerification.status === 'verified' &&
        !hasCompleteAppVerification(builtVerification, expectedCheckIds, { requireWalletUi: true })
      ) {
        throw new MicroAppBuildError(
          'App verification returned an incomplete or mismatched verification report.',
          'APP_VERIFIER_UNAVAILABLE',
          503,
          builtVerification,
        );
      }
      return { ...built, verification: builtVerification };
    } catch (infraErr) {
      const infraErrCode =
        typeof (infraErr as { code?: unknown }).code === 'string' ? (infraErr as { code: string }).code : '';
      const isTimeoutInfra = infraErrCode === 'APP_VERIFICATION_TIMEOUT' || infraErrCode === 'WORKER_TIMEOUT';
      if (verifyAttempt === 1 && !ctx.context.signal.aborted && isInfraBuildFailure(infraErr) && !isTimeoutInfra) {
        ctx.note('verification_infra_retry', { code: infraErrCode || 'INFRA' });
        await new Promise<void>(resolveDelay => {
          const t = setTimeout(resolveDelay, 1_200);
          t.unref?.();
          ctx.context.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(t);
              resolveDelay();
            },
            { once: true },
          );
        });
        ctx.context.signal.throwIfAborted();
        continue;
      }
      throw infraErr;
    }
  }
}

function handleVerificationInfraFailure(
  ctx: BuildRuntimeContext,
  error: unknown,
  expectedCheckIds: readonly string[],
  pendingCodeAttempt?: AppCodeAttemptTrace,
): never {
  const buildCode = (error as { code?: string }).code;
  const infraCode = typeof buildCode === 'string' && buildCode ? buildCode : 'APP_BUILDER_UNAVAILABLE';
  const errorVerification = sanitizeAppVerificationSummary((error as { verification?: unknown }).verification);
  const infraSummary: AppVerificationSummary = errorVerification ?? {
    status: 'unavailable',
    structuralPassed: false,
    requiredViews: [],
    requestedCheckIds: [...expectedCheckIds],
    executedCheckIds: [],
    passedCheckIds: [],
    failedChecks: [],
    timedOut: infraCode === 'APP_VERIFICATION_TIMEOUT' || infraCode === 'WORKER_TIMEOUT',
    infrastructureError: {
      code: infraCode,
      message: (error instanceof Error ? error.message : 'App verification was interrupted.').slice(0, 240),
    },
  };
  ctx.state.verification = infraSummary;
  if (pendingCodeAttempt) {
    pendingCodeAttempt.buildCheck = {
      ok: false,
      code: infraCode,
      diagnostics: error instanceof Error ? error.message.slice(0, 4000) : 'Verification interrupted.',
    };
    ctx.state.codeAttempts!.push(pendingCodeAttempt);
  }
  // Keep state.source intact and consume zero source repairs so retry re-verifies the same candidate.
  ctx.persistCheckpoint('verification_interrupted');
  ctx.note('verification_unavailable', { code: infraCode, repairs: ctx.state.repairs ?? 0 });
  throw new JobExecutionError(
    infraCode,
    infraSummary.timedOut
      ? 'App verification timed out before finishing all checks. Retry to finish checking your app without rebuilding it.'
      : 'The app verifier was temporarily unavailable. Retry to finish checking your app without rebuilding it.',
    true,
  );
}

async function tryWorkflowUnverifiedFallback(
  ctx: BuildRuntimeContext,
  errorVerification: AppVerificationSummary,
  expectedCheckIds: readonly string[],
): Promise<AppArtifact | undefined> {
  if (!ctx.state.source) return undefined;
  const requiredWrites = extractRequiredWrites(ctx.state.workflow);
  try {
    const structuralArtifact = await ctx.workspace.coordinator.appArtifact(
      ctx.owner,
      {
        operation: 'build',
        package: {
          manifest: portableManifest(ctx.state.manifest!),
          modules: ctx.modules,
          source: ctx.state.source,
          requireWalletUi: true,
          fixtureDate: ctx.state.fixtureDate,
          ...(requiredWrites?.length ? { requiredWrites } : {}),
        },
      },
      ctx.context.signal,
    );
    const structuralViews = structuralArtifact.verification?.requiredViews?.length
      ? structuralArtifact.verification.requiredViews
      : errorVerification.requiredViews;
    const heldVerification: AppVerificationSummary = {
      ...(structuralArtifact.verification ?? {
        status: 'workflow_unverified',
        structuralPassed: true,
        requiredViews: structuralViews,
        requestedCheckIds: [],
        executedCheckIds: [],
        passedCheckIds: [],
        failedChecks: [],
        timedOut: false,
      }),
      status: 'workflow_unverified',
      structuralPassed: true,
      requiredViews: structuralViews,
      requestedCheckIds: errorVerification.requestedCheckIds,
      executedCheckIds: errorVerification.executedCheckIds,
      passedCheckIds: errorVerification.passedCheckIds,
      failedChecks: errorVerification.failedChecks,
      timedOut: false,
    };
    ctx.state.verification = heldVerification;
    ctx.note('workflow_unverified_preview', {
      repairs: ctx.state.repairs ?? 0,
      unverifiedChecks: errorVerification.failedChecks.length,
    });
    return {
      ...structuralArtifact,
      verification: heldVerification,
    };
  } catch (fallbackError) {
    // Preserve infrastructure/timeout failures during structural fallback instead of
    // misclassifying them as source exhaustion or spending source repairs.
    if (ctx.context.signal.aborted) throw fallbackError;
    if (isInfraBuildFailure(fallbackError)) {
      handleVerificationInfraFailure(ctx, fallbackError, expectedCheckIds);
    }
    // Fall through to standard build failure if structural verification itself fails.
    return undefined;
  }
}

export async function handleBuildCheckFailure(
  ctx: BuildRuntimeContext,
  error: unknown,
  expectedCheckIds: readonly string[],
  pendingCodeAttempt: AppCodeAttemptTrace | undefined,
  lastVerified: VerifiedCandidate | undefined,
): Promise<{ status: 'fallback'; artifact: AppArtifact } | { status: 'repair'; errors: string }> {
  const buildCode = (error as { code?: string }).code;
  const errorVerification = sanitizeAppVerificationSummary((error as { verification?: unknown }).verification);
  if (isInfraBuildFailure(error)) {
    handleVerificationInfraFailure(ctx, error, expectedCheckIds, pendingCodeAttempt);
  }
  if (buildCode !== 'APP_BUILD_INVALID' && buildCode !== 'APP_EXTERNAL_CSS' && buildCode !== 'APP_RUNTIME_INVALID') {
    if (pendingCodeAttempt) {
      pendingCodeAttempt.buildCheck = {
        ok: false,
        ...(typeof buildCode === 'string' ? { code: buildCode } : {}),
        diagnostics: error instanceof Error ? error.message.slice(0, 4000) : 'Build check failed.',
      };
      ctx.state.codeAttempts!.push(pendingCodeAttempt);
    }
    throw error;
  }
  const errors = error instanceof Error ? error.message.slice(0, 12000) : 'Compilation failed.';
  if (pendingCodeAttempt) {
    pendingCodeAttempt.buildCheck = { ok: false, code: buildCode, diagnostics: errors };
    ctx.state.codeAttempts!.push(pendingCodeAttempt);
  }
  // Which checks failed, never the source: enough to see patterns in the service log.
  const repairKind =
    buildCode === 'APP_EXTERNAL_CSS' ? 'styles' : buildCode === 'APP_RUNTIME_INVALID' ? 'runtime' : 'source';
  ctx.note('repair', {
    kind: repairKind,
    attempt: sourceRepairCount(ctx.state) + 1,
    problems: (errors.match(/App\.tsx line \d+:|^\d+\.\s+\[[A-Z_]+\]/gm) ?? []).length,
    ...(errorVerification?.failedChecks?.length
      ? { checkKinds: [...new Set(errorVerification.failedChecks.map(c => c.kind))] }
      : {}),
  });
  if (sourceRepairCount(ctx.state) >= MAX_SOURCE_REPAIRS) {
    const restored = await fallbackToVerified(ctx, lastVerified, buildCode);
    if (restored) return { status: 'fallback', artifact: restored };
    // Release rule row 2: ONLY when compilation + all required structural views passed
    // AND every workflow check failure is strictly an unresolved planner target (`target_not_found`),
    // keep a structural-only preview marked `workflow_unverified` and HOLD automatic publication.
    // Concrete validation, runtime, schema, or assertion failures (e.g. broken Save) never qualify.
    const isPlannerTargetOnly =
      buildCode === 'APP_RUNTIME_INVALID' &&
      Boolean(ctx.state.verificationChecks?.length) &&
      errorVerification?.status === 'workflow_unverified' &&
      errorVerification.structuralPassed === true &&
      !errorVerification.timedOut &&
      errorVerification.failedChecks.length > 0 &&
      errorVerification.failedChecks.every(check => check.kind === 'target_not_found');
    if (isPlannerTargetOnly && errorVerification) {
      const heldArtifact = await tryWorkflowUnverifiedFallback(ctx, errorVerification, expectedCheckIds);
      if (heldArtifact) return { status: 'fallback', artifact: heldArtifact };
    }
    if (errorVerification) ctx.state.verification = errorVerification;
    ctx.state.exhausted = true;
    ctx.state.repairDiagnostics = errors;
    ctx.state.repairSource = ctx.state.source;
    ctx.state.source = undefined;
    ctx.persistCheckpoint('build_failed');
    ctx.note('failed', { kind: repairKind });
    throw new JobExecutionError(
      'APP_BUILD_INVALID',
      'Briand wrote this app but could not get it working after several fixes. Try again, or simplify what you asked for.',
      false,
    );
  }
  if (errorVerification) ctx.state.verification = errorVerification;
  ctx.state.repairDiagnostics = errors;
  ctx.state.repairSource = ctx.state.source;
  ctx.state.sourceRepairs = sourceRepairCount(ctx.state) + 1;
  ctx.state.repairs = ctx.state.sourceRepairs;
  ctx.state.nextRepairKind = 'source';
  ctx.state.source = undefined;
  ctx.persistCheckpoint('repairing_source');
  return { status: 'repair', errors };
}
