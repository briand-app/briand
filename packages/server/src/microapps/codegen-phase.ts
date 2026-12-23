import type { AppArtifact, AppVerificationSummary, AppVisualQaStatus } from '@briand/shared/app-artifacts';
import { FILES_PROTOCOL_URI, moduleUsesFileLinks } from '@briand/shared/files-protocol';
import { moduleAgentGuidance, moduleDescription, moduleTitle } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import type { AppCodeAttemptTrace, TraceUsage } from '@briand/shared/traces';
import { JobExecutionError } from '../background-job-runner.js';
import { EntitlementError } from '../entitlement-ledger.js';
import { errorOrigin } from '../error-origin.js';
import { appGenerationPrompt, appPathCapabilities, detectAppPromptCapabilities } from '../microapp-planning.js';
import {
  DEFAULT_APP_VISUAL_QA_MODEL,
  formatVisualIssuesForRepair,
  reviewAppVisuals,
  type AppVisualQaVerdict,
} from '../microapp-visual-qa.js';
import { buildAppGenerationInstructions, buildAppRepairInstructions } from './instructions.js';
import {
  BUILD_FINALIZE_RESERVE_MS,
  BUILD_VISUAL_QA_RESERVE_MS,
  HIGH_REASONING_MIN_BUDGET_MS,
  MAX_FORMAT_REPAIRS,
  MAX_VISUAL_REPAIRS,
  MIN_LLM_BUDGET_MS,
  portableManifest,
  sourceRepairCount,
  type BuildRuntimeContext,
} from './types.js';
import { parseAppSource } from './validation.js';
import {
  buildAndVerifyArtifact,
  fallbackToVerified,
  handleBuildCheckFailure,
  loadCheckpointedArtifact,
  type VerifiedCandidate,
} from './verify-phase.js';

function buildCodegenPromptModules(ctx: BuildRuntimeContext) {
  return ctx.selected.map(({ bundle }, index) => {
    const binding = ctx.state.manifest!.bindings.find(item => item.module === bundle.definition.module);
    const description = moduleDescription(bundle);
    const agentGuidance = moduleAgentGuidance(bundle);
    return {
      uri: bundle.definition.module,
      label: moduleTitle(bundle),
      ...(description ? { description } : {}),
      ...(agentGuidance ? { agentGuidance } : {}),
      paths: protocolPaths(bundle)
        .filter(path => ctx.bindings[index]!.paths.includes(path.path))
        .map(path => ({
          ...appPathCapabilities(
            bundle,
            path,
            binding?.permissions.includes('write') === true,
            binding?.permissions.includes('delete') === true,
          ),
          schema: path.schema,
        })),
    };
  });
}

async function handleMissingParsedSource(
  ctx: BuildRuntimeContext,
  generationContent: string,
  truncated: boolean,
  pendingCodeAttempt: AppCodeAttemptTrace,
  lastVerified: VerifiedCandidate | undefined,
): Promise<{ status: 'retry_format'; errors: string } | { status: 'fallback'; artifact: AppArtifact }> {
  const formatCode = truncated ? 'TRUNCATED' : 'INVALID_FORMAT';
  ctx.note('repair', { kind: truncated ? 'truncated' : 'format', attempt: (ctx.state.formatRepairs ?? 0) + 1 });
  if ((ctx.state.formatRepairs ?? 0) >= MAX_FORMAT_REPAIRS) {
    pendingCodeAttempt.buildCheck = {
      ok: false,
      code: formatCode,
      diagnostics: 'Format repair budget exhausted.',
    };
    ctx.state.codeAttempts!.push(pendingCodeAttempt);
    const restored = await fallbackToVerified(ctx, lastVerified, formatCode);
    if (restored) return { status: 'fallback', artifact: restored };
    ctx.state.exhausted = true;
    ctx.persistCheckpoint('build_failed');
    ctx.note('failed', { kind: 'format' });
    throw new JobExecutionError(
      'INVALID_APP_SOURCE',
      'Briand could not finish writing this app. Try again, or ask for something simpler.',
      false,
    );
  }
  ctx.state.formatRepairs = (ctx.state.formatRepairs ?? 0) + 1;
  ctx.state.lastCodeTruncated = truncated;
  ctx.state.nextRepairKind = truncated ? 'truncated' : 'format';
  const compilerNotes =
    ctx.state.repairSource && ctx.state.repairDiagnostics
      ? ctx.state.repairDiagnostics.replace(/^[\s\S]*?Problems found in repairSource:\n/, '')
      : '';
  // A reply that is the specification again (same keys, no source) is told so plainly.
  const echoed = /^\s*\{\s*"(?:request|clarifications|workflow|manifest|modules)"/.test(generationContent);
  let nextErrors = truncated
    ? 'The previous output was cut off before it finished. Produce a smaller, complete app: keep the required features and reduce decorative code and styles.'
    : echoed
      ? 'The previous response repeated the specification instead of writing the app. Write the source now and reply with only {"tsx":"<the complete App.tsx>","css":"<the complete stylesheet>"}.'
      : 'The previous response was not a complete source package. Reply with only one JSON object {"tsx":"<the complete App.tsx>","css":"<the complete stylesheet>"}, escaping newlines and quotes inside both strings.';
  if (compilerNotes) nextErrors += '\nProblems found in repairSource:\n' + compilerNotes;
  pendingCodeAttempt.buildCheck = { ok: false, code: formatCode, diagnostics: nextErrors.slice(0, 4000) };
  ctx.state.codeAttempts!.push(pendingCodeAttempt);
  ctx.state.repairDiagnostics = nextErrors;
  ctx.persistCheckpoint('repairing_source_format');
  return { status: 'retry_format', errors: nextErrors };
}

function resolveCodegenConfig(
  ctx: BuildRuntimeContext,
  errors: string,
  codeBudgetMs: number,
  previousSource: { tsx: string; css: string } | undefined,
) {
  const isVisualRepair = Boolean(ctx.state.repairSource && ctx.state.nextRepairKind === 'visual');
  const isTruncationRetry = ctx.state.lastCodeTruncated === true;
  const isSourceRepair = Boolean(ctx.state.repairSource && !isVisualRepair);
  const completedSourceRepairs = sourceRepairCount(ctx.state);
  const isRepair = Boolean(ctx.state.repairSource);
  const codeModuleUris = [
    ...new Set([
      ...ctx.state.manifest!.bindings.map(binding => binding.module),
      ...(ctx.selectedBundles.some(bundle => moduleUsesFileLinks(bundle)) ? [FILES_PROTOCOL_URI] : []),
    ]),
  ];
  const codeWorkflowText = ctx.state.workflow
    ? [ctx.state.workflow.outcome, ...ctx.state.workflow.interactions.map(item => item.description)].join('\n')
    : '';
  const codeCapabilities = detectAppPromptCapabilities({
    request: ctx.input.request,
    clarifications: ctx.input.clarifications ?? [],
    moduleUris: codeModuleUris,
    workflowText: codeWorkflowText,
    designPrimaryView: ctx.state.design?.primaryView,
    dataSourceCount: ctx.state.manifest!.dataSources.length,
    previousApp: ctx.state.previous
      ? { description: ctx.state.previous.description, dataSources: ctx.state.previous.manifest.dataSources }
      : undefined,
    previousSource: ctx.state.repairSource ?? previousSource,
    repairDiagnostics: errors || undefined,
    stage: isRepair ? 'repair' : 'generation',
  });
  // Escalation policy:
  // - Truncation recovery takes precedence (low effort, 48k) so thinking tokens don't starve output.
  // - 2nd+ source repair (never visual polish) escalates to high effort + 64k when >=2 min remains.
  // - Initial generation, 1st source repair, visual polish, and format retries use medium + 48k.
  const reasoningEffort: 'low' | 'medium' | 'high' = isTruncationRetry
    ? 'low'
    : isSourceRepair && completedSourceRepairs >= 2 && codeBudgetMs >= HIGH_REASONING_MIN_BUDGET_MS
      ? 'high'
      : 'medium';
  const maxTokens = isTruncationRetry ? 48_000 : isSourceRepair && completedSourceRepairs >= 2 ? 64_000 : 48_000;
  const attemptKind: AppCodeAttemptTrace['kind'] = isRepair
    ? 'source_repair'
    : ctx.state.formatRepairs
      ? 'format_repair'
      : 'initial';
  return { isRepair, codeCapabilities, reasoningEffort, maxTokens, attemptKind };
}

async function handleCodegenInferenceError(
  ctx: BuildRuntimeContext,
  error: unknown,
  attemptKind: AppCodeAttemptTrace['kind'],
  codeStartedAt: string,
  codeStartMs: number,
  errors: string,
  lastVerified: VerifiedCandidate | undefined,
): Promise<AppArtifact> {
  const partial = (
    error as {
      partialCompletion?: {
        model?: string;
        generationId?: string;
        finishReason?: string;
        usage?: TraceUsage;
        reasoningDetails?: unknown[];
        policy?: AppCodeAttemptTrace['policy'];
      };
    }
  )?.partialCompletion;
  ctx.state.codeAttempts!.push({
    attempt: ctx.state.codeAttempts!.length + 1,
    kind: attemptKind,
    startedAt: codeStartedAt,
    durationMs: Math.max(0, Date.now() - codeStartMs),
    model: partial?.model ?? ctx.buildModels.appCode,
    ...(partial?.generationId ? { generationId: partial.generationId } : {}),
    ...(partial?.finishReason ? { finishReason: partial.finishReason } : {}),
    ...(partial?.usage ? { usage: partial.usage } : {}),
    ...(partial?.reasoningDetails?.length ? { reasoningDetails: partial.reasoningDetails } : {}),
    ...(partial?.policy ? { policy: partial.policy } : {}),
    ...(errors ? { repairDiagnostics: errors } : {}),
    error: {
      ...(typeof (error as { code?: string }).code === 'string' ? { code: (error as { code?: string }).code } : {}),
      message: error instanceof Error ? error.message.slice(0, 500) : 'App code generation failed.',
      ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
    },
  });
  if (!(error instanceof EntitlementError) && !ctx.context.signal.aborted) {
    const restored = await fallbackToVerified(ctx, lastVerified, 'GENERATION_FAILED');
    if (restored) return restored;
  }
  if (
    (error as { code?: unknown })?.code === 'INFERENCE_POLICY_BLOCKED' ||
    (error as { status?: unknown })?.status === 403
  ) {
    throw new JobExecutionError(
      'INFERENCE_POLICY_BLOCKED',
      error instanceof Error ? error.message : 'The generated app was withheld by safety checks.',
      false,
    );
  }
  throw error;
}

async function generateAppCodeAttempt(
  ctx: BuildRuntimeContext,
  errors: string,
  lastVerified: VerifiedCandidate | undefined,
): Promise<
  | { status: 'generated'; pendingCodeAttempt: AppCodeAttemptTrace }
  | { status: 'retry_format'; errors: string }
  | { status: 'fallback'; artifact: AppArtifact }
> {
  ctx.drainSteerings('applying_steering');
  const isVisualRepair = Boolean(ctx.state.repairSource && ctx.state.nextRepairKind === 'visual');
  const completedSourceRepairs = sourceRepairCount(ctx.state);
  if (!errors) {
    ctx.step('writing_app');
  } else {
    ctx.step(
      isVisualRepair
        ? 'polishing_app_visuals'
        : ctx.state.formatRepairs && !completedSourceRepairs
          ? 'repairing_source_format'
          : 'repairing_source',
    );
  }
  const codeBudgetMs = ctx.remainingLlmBudgetMs(BUILD_FINALIZE_RESERVE_MS);
  if (codeBudgetMs < MIN_LLM_BUDGET_MS) {
    const restored = await fallbackToVerified(ctx, lastVerified, 'BUILD_DEADLINE_EXCEEDED');
    if (restored) return { status: 'fallback', artifact: restored };
    ctx.state.exhausted = true;
    ctx.persistCheckpoint('build_failed');
    ctx.note('failed', { kind: 'deadline', stage: 'code' });
    throw new JobExecutionError(
      'APP_BUILD_DEADLINE',
      'This build ran out of time before finishing verification. Try again or simplify the request.',
      false,
    );
  }
  const previousSource = !ctx.state.repairSource ? await ctx.loadPreviousSource() : undefined;
  const { isRepair, codeCapabilities, reasoningEffort, maxTokens, attemptKind } = resolveCodegenConfig(
    ctx,
    errors,
    codeBudgetMs,
    previousSource,
  );
  const codeStartedAt = new Date().toISOString();
  const codeStartMs = Date.now();
  let generation;
  try {
    generation = await ctx.workspace.inference!.generate({
      purpose: 'app-code',
      reasoningEffort,
      timeoutMs: Math.min(240_000, codeBudgetMs),
      system: isRepair
        ? buildAppRepairInstructions(codeCapabilities)
        : buildAppGenerationInstructions(codeCapabilities),
      prompt: appGenerationPrompt({
        request: ctx.input.request,
        clarifications: ctx.effectiveClarifications(),
        currentDate: ctx.state.fixtureDate!,
        workflow: ctx.state.workflow,
        ...(ctx.state.design ? { design: ctx.state.design } : {}),
        ...(ctx.state.verificationChecks?.length ? { verificationChecks: ctx.state.verificationChecks } : {}),
        manifest: { ...portableManifest(ctx.state.manifest!), services: undefined },
        modules: buildCodegenPromptModules(ctx),
        previousSource,
        repairSource: ctx.state.repairSource,
        ...(errors ? { repairDiagnostics: errors } : {}),
      }),
      signal: ctx.context.signal,
      maxTokens,
    });
  } catch (error) {
    const restored = await handleCodegenInferenceError(
      ctx,
      error,
      attemptKind,
      codeStartedAt,
      codeStartMs,
      errors,
      lastVerified,
    );
    return { status: 'fallback', artifact: restored };
  }
  const truncated = generation.finishReason === 'length';
  const source = truncated ? undefined : parseAppSource(generation.content);
  const pendingCodeAttempt: AppCodeAttemptTrace = {
    attempt: ctx.state.codeAttempts!.length + 1,
    kind: attemptKind,
    startedAt: codeStartedAt,
    durationMs: Math.max(0, Date.now() - codeStartMs),
    model: generation.model ?? ctx.buildModels.appCode,
    ...(generation.generationId ? { generationId: generation.generationId } : {}),
    ...(generation.finishReason ? { finishReason: generation.finishReason } : {}),
    usage: generation.usage,
    ...(generation.reasoningDetails.length ? { reasoningDetails: generation.reasoningDetails } : {}),
    ...(generation.policy ? { policy: generation.policy } : {}),
    ...(errors ? { repairDiagnostics: errors } : {}),
    rawContent: generation.content,
    ...(source ? { source } : {}),
  };
  if (!source) {
    return handleMissingParsedSource(ctx, generation.content, truncated, pendingCodeAttempt, lastVerified);
  }
  ctx.state.source = source;
  ctx.state.repairSource = undefined;
  ctx.state.lastCodeTruncated = false;
  ctx.state.nextRepairKind = undefined;
  ctx.persistCheckpoint('source_generated');
  return { status: 'generated', pendingCodeAttempt };
}

async function runVisualQaPolish(
  ctx: BuildRuntimeContext,
  artifact: AppArtifact,
  pendingCodeAttempt: AppCodeAttemptTrace | undefined,
): Promise<
  { status: 'polish'; errors: string; lastVerified: VerifiedCandidate } | { status: 'done'; artifact: AppArtifact }
> {
  let visualQa: AppVisualQaVerdict | undefined;
  let visualQaStatus: AppVisualQaStatus = 'not_run';
  const configuredVisualQaModel = ctx.workspace.inference!.models?.appVisualQa;
  const visualQaBudgetMs = ctx.remainingLlmBudgetMs(BUILD_VISUAL_QA_RESERVE_MS);
  if (
    artifact.previews?.length &&
    configuredVisualQaModel !== null &&
    (ctx.state.visualRepairs ?? 0) < MAX_VISUAL_REPAIRS &&
    visualQaBudgetMs >= 15_000
  ) {
    ctx.step('reviewing_app_visuals');
    try {
      visualQa = await reviewAppVisuals(ctx.workspace.inference!, {
        appName: ctx.state.manifest!.name,
        description: ctx.state.manifest!.description,
        request: ctx.input.request,
        previews: artifact.previews,
        model: configuredVisualQaModel || DEFAULT_APP_VISUAL_QA_MODEL,
        timeoutMs: Math.min(30_000, visualQaBudgetMs),
        signal: ctx.context.signal,
        onOutcome: status => {
          visualQaStatus = status;
        },
      });
    } catch (error) {
      if (pendingCodeAttempt) {
        pendingCodeAttempt.buildCheck = { ok: true };
        ctx.state.codeAttempts!.push(pendingCodeAttempt);
      }
      throw error;
    }
  }
  const attachVisualQa = (verdict: AppVisualQaVerdict) => {
    const target =
      pendingCodeAttempt ??
      (ctx.state.codeAttempts!.length ? ctx.state.codeAttempts![ctx.state.codeAttempts!.length - 1] : undefined);
    if (target && !target.visualQa) target.visualQa = verdict;
  };
  if (visualQa && !visualQa.pass && ctx.remainingLlmBudgetMs(BUILD_FINALIZE_RESERVE_MS) >= MIN_LLM_BUDGET_MS) {
    const visualErrors = formatVisualIssuesForRepair(visualQa.issues);
    attachVisualQa(visualQa);
    if (pendingCodeAttempt) {
      pendingCodeAttempt.buildCheck = { ok: false, code: 'APP_VISUAL_QA_FAILED', diagnostics: visualErrors };
      ctx.state.codeAttempts!.push(pendingCodeAttempt);
    }
    ctx.note('repair', {
      kind: 'visual',
      attempt: (ctx.state.visualRepairs ?? 0) + 1,
      problems: visualQa.issues.filter(item => item.severity === 'blocking').length,
    });
    const verifiedBeforePolish: AppVerificationSummary | undefined = artifact.verification
      ? { ...artifact.verification, visualQaStatus: 'failed' }
      : undefined;
    const nextLastVerified: VerifiedCandidate = {
      artifact: verifiedBeforePolish ? { ...artifact, verification: verifiedBeforePolish } : artifact,
      source: ctx.state.source!,
    };
    ctx.state.lastVerified = {
      versionId: artifact.versionId,
      digest: artifact.digest,
      source: ctx.state.source!,
      ...(verifiedBeforePolish ? { verification: verifiedBeforePolish } : {}),
    };
    ctx.state.verification = verifiedBeforePolish;
    ctx.state.repairDiagnostics = visualErrors;
    ctx.state.repairSource = ctx.state.source;
    // Track visual polish separately from sourceRepairs so visual QA never consumes
    // source repair slots or triggers high-effort source escalation.
    ctx.state.visualRepairs = (ctx.state.visualRepairs ?? 0) + 1;
    ctx.state.nextRepairKind = 'visual';
    ctx.state.source = undefined;
    ctx.persistCheckpoint('polishing_app_visuals');
    return { status: 'polish', errors: visualErrors, lastVerified: nextLastVerified };
  }
  const updatedArtifact: AppArtifact = artifact.verification
    ? { ...artifact, verification: { ...artifact.verification, visualQaStatus } }
    : artifact;
  if (visualQa) attachVisualQa(visualQa);
  if (pendingCodeAttempt) {
    pendingCodeAttempt.buildCheck = { ok: true };
    ctx.state.codeAttempts!.push(pendingCodeAttempt);
  }
  return { status: 'done', artifact: updatedArtifact };
}

function applyPostVerifySteerings(
  ctx: BuildRuntimeContext,
  artifact: AppArtifact,
): { steered: true; lastVerified: VerifiedCandidate; errors: string } | { steered: false } {
  const postVerifySteerings = ctx.drainSteerings('applying_steering');
  if (
    postVerifySteerings.length > 0 &&
    (ctx.state.steeringPasses ?? 0) < 2 &&
    ctx.remainingLlmBudgetMs(BUILD_FINALIZE_RESERVE_MS) >= MIN_LLM_BUDGET_MS &&
    ctx.state.source
  ) {
    const savedVerified: VerifiedCandidate = { artifact, source: ctx.state.source };
    ctx.state.lastVerified = {
      versionId: artifact.versionId,
      digest: artifact.digest,
      source: ctx.state.source,
      ...(artifact.verification ? { verification: artifact.verification } : {}),
    };
    ctx.state.verification = artifact.verification;
    ctx.state.steeringPasses = (ctx.state.steeringPasses ?? 0) + 1;
    ctx.state.repairSource = ctx.state.source;
    ctx.state.repairDiagnostics =
      'Apply these live user steering instructions while preserving all passing functionality:\n' +
      postVerifySteerings.map(noteText => `- ${noteText}`).join('\n');
    ctx.state.nextRepairKind = 'source';
    ctx.state.source = undefined;
    ctx.persistCheckpoint('applying_steering');
    return { steered: true, lastVerified: savedVerified, errors: ctx.state.repairDiagnostics ?? '' };
  }
  return { steered: false };
}

export async function runCodegenAndVerifyPhase(
  ctx: BuildRuntimeContext,
  expectedCheckIds: readonly string[],
): Promise<AppArtifact> {
  let artifact = await loadCheckpointedArtifact(ctx, expectedCheckIds);
  let errors = ctx.state.repairDiagnostics ?? '';
  // Keep the last compiled + Playwright-verified candidate in memory and in a lightweight
  // checkpoint reference so an interrupted or failed visual polish never loses a verified app.
  let lastVerified: VerifiedCandidate | undefined;

  while (!artifact) {
    let pendingCodeAttempt: AppCodeAttemptTrace | undefined;
    if (!ctx.state.source) {
      const gen = await generateAppCodeAttempt(ctx, errors, lastVerified);
      if (gen.status === 'fallback') {
        artifact = gen.artifact;
        break;
      }
      if (gen.status === 'retry_format') {
        errors = gen.errors;
        continue;
      }
      pendingCodeAttempt = gen.pendingCodeAttempt;
    }
    try {
      artifact = await buildAndVerifyArtifact(ctx, expectedCheckIds);
    } catch (error) {
      const outcome = await handleBuildCheckFailure(ctx, error, expectedCheckIds, pendingCodeAttempt, lastVerified);
      if (outcome.status === 'fallback') {
        artifact = outcome.artifact;
        break;
      }
      errors = outcome.errors;
      continue;
    }
    errors = '';
    ctx.state.repairDiagnostics = undefined;
    const visual = await runVisualQaPolish(ctx, artifact, pendingCodeAttempt);
    if (visual.status === 'polish') {
      errors = visual.errors;
      lastVerified = visual.lastVerified;
      artifact = undefined;
      continue;
    }
    artifact = visual.artifact;
    const steered = applyPostVerifySteerings(ctx, artifact);
    if (steered.steered) {
      errors = steered.errors;
      lastVerified = steered.lastVerified;
      artifact = undefined;
      continue;
    }
  }
  return artifact;
}
