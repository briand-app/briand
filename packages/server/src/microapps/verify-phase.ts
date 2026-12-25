import {
  sanitizeAppVerificationSummary,
  type AppArtifact,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import type { AppCodeAttemptTrace } from '@briand/shared/traces';
import { JobExecutionError } from '../background-job-runner.js';
import { assertArtifactVerification, MicroAppBuildError } from '../microapp-artifacts.js';
import { MAX_SOURCE_REPAIRS, extractRequiredWrites, isInfraBuildFailure, type BuildRuntimeContext } from './types.js';

export interface VerifiedCandidate {
  artifact: AppArtifact;
  source: { tsx: string; css: string };
}

export function recordCodeAttemptCheck(
  ctx: BuildRuntimeContext,
  attempt: AppCodeAttemptTrace | undefined,
  buildCheck: NonNullable<AppCodeAttemptTrace['buildCheck']>,
): void {
  if (!attempt) return;
  attempt.buildCheck = buildCheck;
  ctx.state.codeAttempts!.push(attempt);
}

export async function loadCheckpointedArtifact(ctx: BuildRuntimeContext): Promise<AppArtifact | undefined> {
  if (!ctx.state.artifact) return undefined;
  const loaded = await ctx.workspace.coordinator.appArtifact(
    ctx.owner,
    { operation: 'read', appId: ctx.state.appId, versionId: ctx.state.artifact.versionId },
    ctx.context.signal,
  );
  if (
    loaded.appId !== ctx.state.appId ||
    loaded.versionId !== ctx.state.artifact.versionId ||
    loaded.digest !== ctx.state.artifact.digest
  )
    return undefined;
  const boundVerification = ctx.state.artifact.verification ?? ctx.state.verification ?? loaded.verification;
  return { ...loaded, ...(boundVerification ? { verification: boundVerification } : {}) };
}

export function restorePreviousArtifact(
  ctx: BuildRuntimeContext,
  previousArtifact: VerifiedCandidate | undefined,
): AppArtifact | undefined {
  if (!previousArtifact) return undefined;
  ctx.state.source = previousArtifact.source;
  ctx.state.verification = previousArtifact.artifact.verification;
  ctx.state.repairSource = undefined;
  ctx.state.repairDiagnostics = undefined;
  ctx.state.lastCodeTruncated = false;
  return previousArtifact.artifact;
}

export async function buildAndVerifyArtifact(ctx: BuildRuntimeContext): Promise<AppArtifact> {
  ctx.persistCheckpoint('checking_app');
  const requiredWrites = extractRequiredWrites(ctx.state.workflow);
  const buildPkg = {
    manifest: ctx.state.manifest!,
    modules: ctx.modules,
    source: ctx.state.source!,
    requireWalletUi: true,
    fixtureDate: ctx.state.fixtureDate,
    ...(requiredWrites?.length ? { requiredWrites } : {}),
  };
  const remainingVerifyMs =
    ctx.context.deadlineAt !== undefined ? ctx.context.deadlineAt - Date.now() - 15_000 : undefined;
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
  const builtVerification = assertArtifactVerification(built.verification, {
    requireWalletUi: true,
    allowSkipped: true,
    rejectFailedStatus: true,
    sourceLabel: 'App',
  });
  return { ...built, verification: builtVerification };
}

export async function handleBuildCheckFailure(
  ctx: BuildRuntimeContext,
  error: unknown,
  pendingCodeAttempt: AppCodeAttemptTrace | undefined,
  previousArtifact: VerifiedCandidate | undefined,
): Promise<{ status: 'fallback'; artifact: AppArtifact } | { status: 'repair'; errors: string }> {
  const buildCode = (error as { code?: string }).code;
  const errorVerification = sanitizeAppVerificationSummary((error as { verification?: unknown }).verification);
  const tryFallback = () => (!ctx.context.signal.aborted ? restorePreviousArtifact(ctx, previousArtifact) : undefined);

  if (isInfraBuildFailure(error)) {
    const infraCode = typeof buildCode === 'string' && buildCode ? buildCode : 'APP_BUILDER_UNAVAILABLE';
    recordCodeAttemptCheck(ctx, pendingCodeAttempt, {
      ok: false,
      code: infraCode,
      diagnostics: error instanceof Error ? error.message.slice(0, 4000) : 'Verification interrupted.',
    });
    const restored = tryFallback();
    if (restored) return { status: 'fallback', artifact: restored };
    const infraSummary: AppVerificationSummary = errorVerification ?? {
      status: 'unavailable',
      structuralPassed: false,
      requiredViews: [],
      timedOut: infraCode === 'APP_VERIFICATION_TIMEOUT' || infraCode === 'WORKER_TIMEOUT',
      infrastructureError: {
        code: infraCode,
        message: (error instanceof Error ? error.message : 'App verification was interrupted.').slice(0, 240),
      },
    };
    ctx.state.verification = infraSummary;
    ctx.persistCheckpoint('verification_interrupted');
    ctx.note('verification_unavailable', { code: infraCode, repairs: ctx.state.sourceRepairs ?? 0 });
    throw new JobExecutionError(
      infraCode,
      infraSummary.timedOut
        ? 'App verification timed out before finishing all checks. Retry to finish checking your app without rebuilding it.'
        : 'The app verifier was temporarily unavailable. Retry to finish checking your app without rebuilding it.',
      true,
    );
  }
  if (buildCode !== 'APP_BUILD_INVALID' && buildCode !== 'APP_EXTERNAL_CSS' && buildCode !== 'APP_RUNTIME_INVALID') {
    recordCodeAttemptCheck(ctx, pendingCodeAttempt, {
      ok: false,
      ...(typeof buildCode === 'string' ? { code: buildCode } : {}),
      diagnostics: error instanceof Error ? error.message.slice(0, 4000) : 'Build check failed.',
    });
    if (buildCode === 'APP_ARTIFACT_TOO_LARGE') {
      const restored = tryFallback();
      if (restored) return { status: 'fallback', artifact: restored };
      throw new JobExecutionError(
        'APP_ARTIFACT_TOO_LARGE',
        error instanceof Error && error.message ? error.message : 'App artifact exceeds the 16 MiB hosting limit.',
        false,
      );
    }
    throw error;
  }

  const errors = error instanceof Error ? error.message.slice(0, 12000) : 'Compilation failed.';
  recordCodeAttemptCheck(ctx, pendingCodeAttempt, { ok: false, code: buildCode, diagnostics: errors });
  const repairKind =
    buildCode === 'APP_EXTERNAL_CSS' ? 'styles' : buildCode === 'APP_RUNTIME_INVALID' ? 'runtime' : 'source';
  const completedRepairs = ctx.state.sourceRepairs ?? 0;
  ctx.note('repair', {
    kind: repairKind,
    attempt: completedRepairs + 1,
    problems: (errors.match(/App\.tsx line \d+:|^\d+\.\s+\[[A-Z_]+\]/gm) ?? []).length,
  });
  if (completedRepairs >= MAX_SOURCE_REPAIRS) {
    const restored = restorePreviousArtifact(ctx, previousArtifact);
    if (restored) return { status: 'fallback', artifact: restored };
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
  ctx.state.sourceRepairs = completedRepairs + 1;
  ctx.state.source = undefined;
  ctx.persistCheckpoint('repairing_source');
  return { status: 'repair', errors };
}
