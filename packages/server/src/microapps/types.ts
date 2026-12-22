import { createHash } from 'node:crypto';
import type {
  AppArtifact,
  AppRuntimeCheck,
  AppVerificationSummary,
  RuntimeModuleBundle,
} from '@briand/shared/app-artifacts';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import type { DirectoryModule } from '@briand/shared/module-directory';
import type {
  AppBuildInput,
  PersonalApp,
  PersonalAppBinding,
  PersonalAppManifest,
  PersonalAppVersion,
} from '@briand/shared/personal-apps';
import { isRecord, type ProtocolBundle } from '@briand/shared/record-schema';
import type { AppBuildTrace, AppCodeAttemptTrace, AppPlanningAttemptTrace, TraceUsage } from '@briand/shared/traces';
import type { AppDataSources } from '../app-data-sources.js';
import type { JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { InferenceTool } from '../inference.js';
import type { AppDesign, AppWorkflow } from '../microapp-planning.js';

export interface AppPublication {
  url: string;
  deploymentId: string;
  publishedAt: string;
  generation?: number;
}

export interface CurrentAppDeployment {
  deleted: boolean;
  generation?: number;
  deploymentId?: string;
  versionId?: string;
  url?: string;
}

export interface AppPublisher {
  readonly configured: boolean;
  publish(ownerDid: string, artifact: AppArtifact, requestId: string, signal?: AbortSignal): Promise<AppPublication>;
  unpublish?(ownerDid: string, appId: string, signal?: AbortSignal): Promise<void>;
  isDeleted?(ownerDid: string, appId: string, sinceGeneration?: number): boolean;
  currentDeployment?(ownerDid: string, appId: string, signal?: AbortSignal): Promise<CurrentAppDeployment | undefined>;
  close?(): void;
}

export interface MicroAppServiceOptions {
  publisher?: AppPublisher;
  dataSources?: AppDataSources;
  dataSourceUrl?: string;
  searchTools?: () => readonly InferenceTool[];
  appModelVariants?: readonly AppModelVariant[];
}

export interface MutateAppRecordOptions {
  requireExisting?: boolean;
  isApplied?: (existing: PersonalApp | undefined) => boolean;
}

export interface MicroAppStore {
  readonly workspace: BackgroundWorkspace;
  readonly options: MicroAppServiceOptions;
  withAppLock<T>(owner: string, appId: string, fn: () => Promise<T>): Promise<T>;
  mutateAppRecord<T extends Record<string, unknown>>(
    owner: string,
    appId: string,
    operationId: string,
    context: JobExecutionContext,
    merge: (existing: PersonalApp | undefined) => T,
    options?: MutateAppRecordOptions,
  ): Promise<T>;
  mutateAppRecordUnlocked<T extends Record<string, unknown>>(
    owner: string,
    appId: string,
    operationId: string,
    context: JobExecutionContext,
    merge: (existing: PersonalApp | undefined) => T,
    options?: MutateAppRecordOptions,
  ): Promise<T>;
  resolveVariant(id?: string): AppModelVariant | undefined;
  versions(owner: string, appId: string): Promise<PersonalAppVersion[]>;
  artifact(owner: string, appId: string, versionId: string): Promise<AppArtifact>;
  unpublish(owner: string, appId: string, signal?: AbortSignal): Promise<void>;
}

export interface BuildModels {
  appPlanning: string;
  appCode: string;
}

export interface BuildCheckpoint {
  appId: string;
  moduleLabels?: string[];
  manifest?: PersonalAppManifest;
  workflow?: AppWorkflow;
  design?: AppDesign;
  verificationChecks?: AppRuntimeCheck[];
  source?: { tsx: string; css: string };
  artifact?: {
    versionId: string;
    digest: string;
    requestedCheckIds?: string[];
    verification?: AppVerificationSummary;
  };
  verification?: AppVerificationSummary;
  /** Lightweight checkpoint reference to the last genuinely verified candidate before visual polish (no screenshots or trace histories). */
  lastVerified?: {
    versionId: string;
    digest: string;
    source: { tsx: string; css: string };
    verification?: AppVerificationSummary;
  };
  /** Fixes asked of the model after the build check rejected its source (canonical counter). */
  sourceRepairs?: number;
  /** Legacy alias mirrored from sourceRepairs for backward-compatible job progress display. */
  repairs?: number;
  /** Fixes asked after multimodal visual QA rejected the rendered preview screenshots. */
  visualRepairs?: number;
  /** Fixes asked after a reply that was cut off or was not a source package. */
  formatRepairs?: number;
  /** Explicit kind of the next scheduled codegen repair attempt. */
  nextRepairKind?: 'source' | 'visual' | 'format' | 'truncated';
  /** True when the last codegen reply ended with finishReason === 'length' so truncation recovery takes precedence. */
  lastCodeTruncated?: boolean;
  /** Set when a budget ran out, so the owner's retry starts a fresh round from the last candidate. */
  exhausted?: boolean;
  repairDiagnostics?: string;
  repairSource?: { tsx: string; css: string };
  started?: boolean;
  previous?: PersonalApp;
  answersSeen?: number;
  planningFailures?: number;
  /** Separate counter for truncated planning outputs (`finishReason === 'length'`) so truncations do not starve semantic plan repairs. */
  planningTruncations?: number;
  /** Mid-flight user steering notes consumed during this app build. */
  appliedSteerings?: Array<{ id: string; text: string; createdAt: string; appliedAt: string }>;
  /** Number of steering-triggered rebuild passes after a verified candidate. */
  steeringPasses?: number;
  /** Pinned UTC calendar date (YYYY-MM-DD) shared across planning, generation, fixtures, and remote builds even across UTC midnight. */
  fixtureDate?: string;
  /** A plan waiting on the owner's consent to share fields; reused once they allow it. */
  pendingPlan?: { description: Record<string, unknown>; keys: string[] };
  planningDiagnostics?: string;
  startedAt?: string;
  /** Deterministic timestamp persisted once the build enters saving_app so lost-ack retries never change payload digest. */
  readyAt?: string;
  planningAttempts?: AppPlanningAttemptTrace[];
  codeAttempts?: AppCodeAttemptTrace[];
}

export interface BuildRuntimeContext {
  owner: string;
  input: AppBuildInput & { request: string };
  state: BuildCheckpoint;
  context: JobExecutionContext;
  workspace: BackgroundWorkspace;
  options: MicroAppServiceOptions;
  variant: AppModelVariant | undefined;
  buildModels: BuildModels;
  directory: DirectoryModule[];
  selected: DirectoryModule[];
  selectedBundles: ProtocolBundle[];
  modules: RuntimeModuleBundle[];
  bindings: PersonalAppBinding[];
  allowedWrites: Set<string>;
  allowedDeletes: Set<string>;
  loadPreviousSource: () => Promise<{ tsx: string; css: string } | undefined>;
  persistCheckpoint: (stage: string) => void;
  step: (stage: string) => void;
  note: (outcome: string, detail?: Record<string, unknown>) => void;
  remainingLlmBudgetMs: (reserveMs: number) => number;
  drainSteerings: (stage?: string) => string[];
  effectiveClarifications: () => string[];
  writeBuildTrace: (
    status: AppBuildTrace['status'],
    extra?: { versionId?: string; question?: string; error?: AppBuildTrace['error'] },
    traceContext?: JobExecutionContext,
  ) => Promise<void>;
}

export const MAX_SOURCE_REPAIRS = 3;
export const MAX_VISUAL_REPAIRS = 1;
export const MAX_FORMAT_REPAIRS = 2;

// Budget every planning, codegen, and visual QA call against the parent 720 s build execution
// deadline, reserving enough time for compilation, Playwright verification, and DWN persistence.
export const BUILD_FINALIZE_RESERVE_MS = 90_000;
export const BUILD_VISUAL_QA_RESERVE_MS = 35_000;
export const MIN_LLM_BUDGET_MS = 20_000;
export const HIGH_REASONING_MIN_BUDGET_MS = 120_000;

const INFRA_BUILD_CODES = new Set([
  'APP_BUILDER_UNAVAILABLE',
  'APP_VERIFIER_UNAVAILABLE',
  'APP_VERIFICATION_TIMEOUT',
  'WORKER_TIMEOUT',
  'WORKER_UNREACHABLE',
]);

export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function sumUsageList(items: readonly (TraceUsage | undefined)[]): TraceUsage | undefined {
  const valid = items.filter((item): item is TraceUsage => Boolean(item));
  if (!valid.length) return undefined;
  return valid.reduce<TraceUsage>(
    (acc, part) => ({
      promptTokens: acc.promptTokens + part.promptTokens,
      completionTokens: acc.completionTokens + part.completionTokens,
      totalTokens: acc.totalTokens + part.totalTokens,
      ...(acc.cost !== undefined || part.cost !== undefined ? { cost: (acc.cost ?? 0) + (part.cost ?? 0) } : {}),
    }),
    { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  );
}

export function trimDescription(text: string, max = 300): string {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (cleaned.length <= max) return cleaned;
  const cut = cleaned.slice(0, max - 1);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace >= Math.floor(max * 0.6) ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[,;:\-–—]+$/, '')}…`;
}

/** The service a source URL reaches, ignoring its {placeholders}: what the owner consents to. */
export function sourceHost(url: string): string {
  try {
    return new URL(url.replace(/\{[^}]+\}/g, 'example')).hostname;
  } catch {
    return 'an outside service';
  }
}

export function isInfraBuildFailure(error: unknown): boolean {
  const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined;
  if (code && INFRA_BUILD_CODES.has(code)) return true;
  const status =
    typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : undefined;
  return status !== undefined && status >= 500 && status <= 599 && code !== 'APP_ARTIFACT_CORRUPT';
}

/** Attaches bounded schema snapshots ONLY onto DWN-persisted PersonalApp/PersonalAppVersion manifests for upgrade checks (Plan 18). */
export function manifestWithSchemaSnapshots(
  manifest: PersonalAppManifest,
  bundles: readonly ProtocolBundle[],
): PersonalAppManifest {
  const byUri = new Map(bundles.map(b => [b.definition.module, b]));
  let remainingBudget = 128_000;
  return {
    ...manifest,
    bindings: manifest.bindings.map(binding => {
      const { schemaSnapshot: _existing, ...clean } = binding;
      const bundle = byUri.get(binding.module);
      if (!bundle) return clean;
      const snapshot = { definition: bundle.definition, schemas: bundle.schemas };
      const size = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
      if (size > 65_536 || size > remainingBudget) return clean;
      remainingBudget -= size;
      return { ...clean, schemaSnapshot: snapshot };
    }),
  };
}

/** Removes internal build-time schema snapshots before serializing a manifest into prompts or portable artifacts. */
export function portableManifest(manifest: PersonalAppManifest): PersonalAppManifest {
  return {
    ...manifest,
    bindings: manifest.bindings.map(({ schemaSnapshot: _snapshot, ...binding }) => binding),
  };
}

export function sourceExample(value: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.slice(0, 3).map(item => sourceExample(item, depth + 1));
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 40)
        .map(([key, item]) => [key, sourceExample(item, depth + 1)]),
    );
  return typeof value === 'string' ? value.slice(0, 600) : value;
}

export function extractRequiredWrites(
  workflow: AppWorkflow | undefined,
): Array<{ module: string; path: string; operation: 'create' | 'update' | 'delete' }> | undefined {
  return workflow?.interactions.flatMap(interaction =>
    interaction.uses.flatMap(use =>
      use.operation === 'read' ? [] : [{ module: use.module, path: use.path, operation: use.operation }],
    ),
  );
}

export function sourceRepairCount(state: BuildCheckpoint): number {
  return state.sourceRepairs ?? state.repairs ?? 0;
}

export function resetBuildCheckpointPlan(
  state: BuildCheckpoint,
  options: {
    fixtureDate?: string;
    planningDiagnostics?: string;
    resetPlanningTruncations?: boolean;
    resetStarted?: boolean;
    clearExhausted?: boolean;
    answersSeen?: number;
  } = {},
): void {
  if (options.fixtureDate !== undefined) state.fixtureDate = options.fixtureDate;
  state.workflow = undefined;
  state.design = undefined;
  state.verificationChecks = undefined;
  state.manifest = undefined;
  state.source = undefined;
  state.artifact = undefined;
  state.lastVerified = undefined;
  state.verification = undefined;
  state.repairSource = undefined;
  state.repairDiagnostics = undefined;
  state.sourceRepairs = 0;
  state.repairs = 0;
  state.visualRepairs = 0;
  state.formatRepairs = 0;
  state.nextRepairKind = undefined;
  state.lastCodeTruncated = false;
  state.planningFailures = 0;
  if (options.resetPlanningTruncations) state.planningTruncations = 0;
  if (options.resetStarted) state.started = false;
  if (options.clearExhausted) state.exhausted = undefined;
  if (options.answersSeen !== undefined) state.answersSeen = options.answersSeen;
  state.planningDiagnostics = options.planningDiagnostics;
}
