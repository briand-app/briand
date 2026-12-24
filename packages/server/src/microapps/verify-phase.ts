import {
  sanitizeAppVerificationSummary,
  type AppArtifact,
  type AppVerificationSummary,
} from '@briand/shared/app-artifacts';
import type { AppCodeAttemptTrace } from '@briand/shared/traces';
import { JobExecutionError } from '../background-job-runner.js';
import { assertArtifactVerification, MicroAppBuildError } from '../microapp-artifacts.js';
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

export async function loadCheckpointedArtifact(ctx: BuildRuntimeContext): Promise<AppArtifact | undefined> {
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
  if (!identityMatches) return undefined;
  const boundVerification = ctx.state.artifact.verification ?? ctx.state.verification ?? loaded.verification;
  return {
    ...loaded,
    ...(boundVerification ? { verification: boundVerification } : {}),
  };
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
  ctx.state.nextRepairKind = undefined;
  ctx.state.lastCodeTruncated = false;
  return previousArtifact.artifact;
}

export async function buildAndVerifyArtifact(ctx: BuildRuntimeContext): Promise<AppArtifact> {
  ctx.step('checking_app');
  const requiredWrites = extractRequiredWrites(ctx.state.workflow);
  const buildPkg = {
    manifest: portableManifest(ctx.state.manifest!),
    modules: ctx.modules,
    source: ctx.state.source!,
    requireWalletUi: true,
    fixtureDate: ctx.state.fixtureDate,
    ...(requiredWrites?.length ? { requiredWrites } : {}),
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
      const builtVerification = assertArtifactVerification(built.verification, {
        requireWalletUi: true,
        allowSkipped: true,
        rejectFailedStatus: true,
        sourceLabel: 'App',
      });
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
  pendingCodeAttempt?: AppCodeAttemptTrace,
): never {
  const buildCode = (error as { code?: string }).code;
  const infraCode = typeof buildCode === 'string' && buildCode ? buildCode : 'APP_BUILDER_UNAVAILABLE';
  const errorVerification = sanitizeAppVerificationSummary((error as { verification?: unknown }).verification);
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
  ctx.note('verification_unavailable', { code: infraCode, repairs: ctx.state.sourceRepairs ?? 0 });
  throw new JobExecutionError(
    infraCode,
    infraSummary.timedOut
      ? 'App verification timed out before finishing all checks. Retry to finish checking your app without rebuilding it.'
      : 'The app verifier was temporarily unavailable. Retry to finish checking your app without rebuilding it.',
    true,
  );
}

export async function handleBuildCheckFailure(
  ctx: BuildRuntimeContext,
  error: unknown,
  pendingCodeAttempt: AppCodeAttemptTrace | undefined,
  previousArtifact: VerifiedCandidate | undefined,
): Promise<{ status: 'fallback'; artifact: AppArtifact } | { status: 'repair'; errors: string }> {
  const buildCode = (error as { code?: string }).code;
  const errorVerification = sanitizeAppVerificationSummary((error as { verification?: unknown }).verification);
  if (isInfraBuildFailure(error)) {
    if (previousArtifact && !ctx.context.signal.aborted) {
      const infraCode = typeof buildCode === 'string' && buildCode ? buildCode : 'APP_BUILDER_UNAVAILABLE';
      if (pendingCodeAttempt) {
        pendingCodeAttempt.buildCheck = {
          ok: false,
          code: infraCode,
          diagnostics: error instanceof Error ? error.message.slice(0, 4000) : 'Verification interrupted.',
        };
        ctx.state.codeAttempts!.push(pendingCodeAttempt);
      }
      const restored = restorePreviousArtifact(ctx, previousArtifact);
      if (restored) return { status: 'fallback', artifact: restored };
    }
    handleVerificationInfraFailure(ctx, error, pendingCodeAttempt);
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
    if (buildCode === 'APP_ARTIFACT_TOO_LARGE') {
      if (previousArtifact && !ctx.context.signal.aborted) {
        const restored = restorePreviousArtifact(ctx, previousArtifact);
        if (restored) return { status: 'fallback', artifact: restored };
      }
      throw new JobExecutionError(
        'APP_ARTIFACT_TOO_LARGE',
        error instanceof Error && error.message ? error.message : 'App artifact exceeds the 16 MiB hosting limit.',
        false,
      );
    }
    throw error;
  }
  const errors = error instanceof Error ? error.message.slice(0, 12000) : 'Compilation failed.';
  if (pendingCodeAttempt) {
    pendingCodeAttempt.buildCheck = { ok: false, code: buildCode, diagnostics: errors };
    ctx.state.codeAttempts!.push(pendingCodeAttempt);
  }
  const repairKind =
    buildCode === 'APP_EXTERNAL_CSS' ? 'styles' : buildCode === 'APP_RUNTIME_INVALID' ? 'runtime' : 'source';
  ctx.note('repair', {
    kind: repairKind,
    attempt: sourceRepairCount(ctx.state) + 1,
    problems: (errors.match(/App\.tsx line \d+:|^\d+\.\s+\[[A-Z_]+\]/gm) ?? []).length,
  });
  if (sourceRepairCount(ctx.state) >= MAX_SOURCE_REPAIRS) {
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
  ctx.state.sourceRepairs = sourceRepairCount(ctx.state) + 1;
  ctx.state.nextRepairKind = 'source';
  ctx.state.source = undefined;
  ctx.persistCheckpoint('repairing_source');
  return { status: 'repair', errors };
}
