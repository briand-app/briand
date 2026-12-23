import type { PersonalAppManifest } from './personal-apps.js';
import { isRecord, type ProtocolBundle, type ProtocolPathDescriptor } from './record-schema.js';

export type RuntimeModuleBundle = ProtocolBundle & { paths: Array<ProtocolPathDescriptor & { parentModule?: string }> };
/** Byte budget for a signed build request, including custom module schemas and generated source. */
export const MAX_APP_BUILD_BYTES = 4 * 1024 * 1024;

const MAX_APP_VERIFICATION_CHECKS = 4;
const MAX_APP_VERIFICATION_STEPS = 10;
const MAX_APP_VERIFICATION_EXPECTATIONS = 4;

export const APP_VERIFICATION_LIMITS = {
  maxChecks: MAX_APP_VERIFICATION_CHECKS,
  maxSteps: MAX_APP_VERIFICATION_STEPS,
  maxExpectations: MAX_APP_VERIFICATION_EXPECTATIONS,
} as const;

export type AppRuntimeClickRole = 'button' | 'tab' | 'link' | 'checkbox' | 'radio' | 'menuitem' | 'any';
export type AppRuntimeElementRole = 'button' | 'tab' | 'dialog' | 'form' | 'heading' | 'any';
type AppRuntimeCheckOperation = 'read' | 'create' | 'update' | 'delete';
export type AppRuntimeCheckFailureKind =
  'target_not_found' | 'validation_error' | 'runtime_error' | 'assertion_failed' | 'navigation_error';

type AppVerificationStatus = 'verified' | 'workflow_unverified' | 'failed' | 'unavailable' | 'skipped';

export type AppVisualQaStatus = 'passed' | 'failed' | 'skipped' | 'timeout' | 'not_run';

export type AppRuntimeCheckStep =
  | { action: 'click'; target: string; role?: AppRuntimeClickRole }
  | { action: 'fill'; target: string; value: string }
  | { action: 'select'; target: string; value: string }
  | { action: 'toggle'; target: string };

export type AppRuntimeCheckExpectation =
  | { kind: 'text_visible'; text: string }
  | { kind: 'text_absent'; text: string }
  | { kind: 'element_visible'; target: string; role?: AppRuntimeElementRole }
  | { kind: 'map_markers'; minCount?: number }
  | { kind: 'dom_changed' }
  | { kind: 'no_alert_error' };

export interface AppRuntimeCheck {
  /** Short machine-friendly identifier, e.g. "map-view-pins" or "add-expense". */
  id: string;
  /** Plain-English intent description of what this check validates. */
  description: string;
  /** Explicit intended data operation (`read`, `create`, or `update`) verified at check level in demo mode. */
  expectedOperation?: AppRuntimeCheckOperation;
  /** Optional target module URI for write verification. */
  expectedModule?: string;
  /** Optional target record path for write verification. */
  expectedPath?: string;
  /** Interactive demo-mode steps run in sequence (0 to MAX_APP_VERIFICATION_STEPS steps). */
  steps: AppRuntimeCheckStep[];
  /** Assertions verified after steps complete (1 to MAX_APP_VERIFICATION_EXPECTATIONS assertions). */
  expect: AppRuntimeCheckExpectation[];
}

export interface AppRuntimeCheckResult {
  id: string;
  description: string;
  passed: boolean;
  failureKind?: AppRuntimeCheckFailureKind;
  detail?: string;
}

interface AppVerificationCheckFailure {
  id: string;
  kind: AppRuntimeCheckFailureKind;
  summary: string;
}

export interface AppVerificationSummary {
  status: AppVerificationStatus;
  structuralPassed: boolean;
  requiredViews: Array<{ id: string; completed: boolean }>;
  requestedCheckIds: string[];
  executedCheckIds: string[];
  passedCheckIds: string[];
  failedChecks: AppVerificationCheckFailure[];
  timedOut: boolean;
  infrastructureError?: { code: string; message: string };
  visualQaStatus?: AppVisualQaStatus;
}

const CLICK_ROLES = new Set<AppRuntimeClickRole>(['button', 'tab', 'link', 'checkbox', 'radio', 'menuitem', 'any']);
const ELEMENT_ROLES = new Set<AppRuntimeElementRole>(['button', 'tab', 'dialog', 'form', 'heading', 'any']);
const CHECK_OPERATIONS = new Set<AppRuntimeCheckOperation>(['read', 'create', 'update', 'delete']);
const FAILURE_KINDS = new Set<AppRuntimeCheckFailureKind>([
  'target_not_found',
  'validation_error',
  'runtime_error',
  'assertion_failed',
  'navigation_error',
]);
const VERIFICATION_STATUSES = new Set<AppVerificationStatus>([
  'verified',
  'workflow_unverified',
  'failed',
  'unavailable',
  'skipped',
]);
const VISUAL_QA_STATUSES = new Set<AppVisualQaStatus>(['passed', 'failed', 'skipped', 'timeout', 'not_run']);
const SUBMIT_ACTION_PATTERN = /\b(save|submit|create|add|update|log|record|confirm|done|apply|post|send)\b/i;

function sanitizeCheckSlug(raw: unknown, fallback: string): string {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const slug = text
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || fallback;
}

function sanitizeShortText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function isWriteLikeCheck(steps: readonly AppRuntimeCheckStep[]): boolean {
  const hasInput = steps.some(step => step.action === 'fill' || step.action === 'select');
  if (!hasInput) return false;
  return steps.some(step => step.action === 'click' && SUBMIT_ACTION_PATTERN.test(step.target));
}

function hasWriteProofExpectation(expect: readonly AppRuntimeCheckExpectation[]): boolean {
  return expect.some(
    exp =>
      exp.kind === 'text_visible' ||
      exp.kind === 'text_absent' ||
      exp.kind === 'map_markers' ||
      exp.kind === 'element_visible',
  );
}

interface ValidateAppVerificationChecksResult {
  checks: AppRuntimeCheck[];
  issues: string[];
}

function parseAppVerificationChecks(
  raw: unknown,
  { strict }: { strict: boolean },
): ValidateAppVerificationChecksResult {
  if (raw === undefined || raw === null) return { checks: [], issues: [] };
  if (!Array.isArray(raw)) {
    return {
      checks: [],
      issues: strict ? ['verificationChecks must be an array of declarative checks.'] : [],
    };
  }
  const checks: AppRuntimeCheck[] = [];
  const issues: string[] = [];
  const usedIds = new Set<string>();
  const priorFilledValues = new Set<string>();

  if (strict && raw.length > MAX_APP_VERIFICATION_CHECKS) {
    issues.push(
      `verificationChecks contains ${raw.length} checks, exceeding the limit of ${MAX_APP_VERIFICATION_CHECKS}. Keep at most ${MAX_APP_VERIFICATION_CHECKS} focused checks.`,
    );
  }

  for (let checkIdx = 0; checkIdx < raw.length; checkIdx++) {
    if (checks.length >= MAX_APP_VERIFICATION_CHECKS) break;
    const item = raw[checkIdx];
    if (!isRecord(item)) {
      if (strict) issues.push(`verificationChecks[${checkIdx}] must be an object.`);
      continue;
    }
    const description = sanitizeShortText(item.description, 200);
    if (!description) {
      if (strict) issues.push(`verificationChecks[${checkIdx}] is missing a plain-English description.`);
      continue;
    }

    const baseId = sanitizeCheckSlug(item.id, `check-${checks.length + 1}`);
    let id = baseId;
    if (usedIds.has(id)) {
      let n = 2;
      while (true) {
        const suffix = `-${n}`;
        const candidate = `${baseId.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
        if (!usedIds.has(candidate)) {
          id = candidate;
          break;
        }
        n++;
      }
    }

    const rawSteps = item.steps;
    if (strict && rawSteps !== undefined && !Array.isArray(rawSteps)) {
      issues.push(`Check "${id}" must provide steps as an array.`);
      continue;
    }
    const rawStepList = Array.isArray(rawSteps) ? rawSteps : [];
    if (strict && rawStepList.length > MAX_APP_VERIFICATION_STEPS) {
      issues.push(
        `Check "${id}" has ${rawStepList.length} steps, exceeding the maximum of ${MAX_APP_VERIFICATION_STEPS}. Shorten the flow (for example fill only required fields) rather than omitting the submit action.`,
      );
      continue;
    }

    const steps: AppRuntimeCheckStep[] = [];
    const currentFilledValues = new Set<string>();
    let abortCheck = false;
    for (let stepIdx = 0; stepIdx < rawStepList.length; stepIdx++) {
      const rawStep = rawStepList[stepIdx];
      if (!isRecord(rawStep) || typeof rawStep.action !== 'string') {
        if (strict) {
          issues.push(`Check "${id}" step ${stepIdx + 1} is missing a valid action.`);
          abortCheck = true;
          break;
        }
        continue;
      }
      const action = rawStep.action.trim().toLowerCase();
      const target = sanitizeShortText(rawStep.target, 80);
      if (!target) {
        if (strict) {
          issues.push(`Check "${id}" step ${stepIdx + 1} (${action}) is missing a target label.`);
          abortCheck = true;
          break;
        }
        continue;
      }
      if (action === 'click' || action === 'toggle') {
        if (!strict && steps.length >= MAX_APP_VERIFICATION_STEPS) {
          abortCheck = true;
          break;
        }
        const normTarget = target.toLowerCase();
        if (priorFilledValues.has(normTarget) && !currentFilledValues.has(normTarget)) {
          if (strict) {
            issues.push(
              action === 'click'
                ? `Check "${id}" depends on value "${target}" created by an earlier check. Each check starts from a fresh demo fixture reload and must be completely independent.`
                : `Check "${id}" depends on value "${target}" created by an earlier check. Each check starts from a fresh demo fixture reload.`,
            );
          }
          abortCheck = true;
          break;
        }
        if (action === 'click') {
          const role =
            typeof rawStep.role === 'string' && CLICK_ROLES.has(rawStep.role as AppRuntimeClickRole)
              ? (rawStep.role as AppRuntimeClickRole)
              : undefined;
          steps.push({ action: 'click', target, ...(role && role !== 'any' ? { role } : {}) });
        } else {
          steps.push({ action: 'toggle', target });
        }
      } else if (action === 'fill' || action === 'select') {
        if (!strict && steps.length >= MAX_APP_VERIFICATION_STEPS) {
          abortCheck = true;
          break;
        }
        const value =
          typeof rawStep.value === 'number' || (action === 'fill' && typeof rawStep.value === 'boolean')
            ? String(rawStep.value)
            : sanitizeShortText(rawStep.value, 120);
        if (!value) {
          if (strict) {
            issues.push(`Check "${id}" step ${stepIdx + 1} (${action} "${target}") is missing a non-empty value.`);
            abortCheck = true;
            break;
          }
          continue;
        }
        if (action === 'fill') currentFilledValues.add(value.toLowerCase());
        steps.push({ action, target, value });
      } else if (strict) {
        issues.push(
          `Check "${id}" step ${stepIdx + 1} uses unsupported action "${action}". Use click, fill, select, or toggle.`,
        );
        abortCheck = true;
        break;
      }
    }
    if (abortCheck) continue;

    const rawExpects = Array.isArray(item.expect) ? item.expect : [];
    if (strict) {
      if (rawExpects.length === 0) {
        issues.push(`Check "${id}" must include 1 to ${MAX_APP_VERIFICATION_EXPECTATIONS} expectations.`);
        continue;
      }
      if (rawExpects.length > MAX_APP_VERIFICATION_EXPECTATIONS) {
        issues.push(
          `Check "${id}" has ${rawExpects.length} expectations, exceeding the maximum of ${MAX_APP_VERIFICATION_EXPECTATIONS}.`,
        );
        continue;
      }
    }

    const expect: AppRuntimeCheckExpectation[] = [];
    for (let expIdx = 0; expIdx < rawExpects.length; expIdx++) {
      if (!strict && expect.length >= MAX_APP_VERIFICATION_EXPECTATIONS) break;
      const rawExp = rawExpects[expIdx];
      if (!isRecord(rawExp) || typeof rawExp.kind !== 'string') {
        if (strict) {
          issues.push(`Check "${id}" expectation ${expIdx + 1} is malformed.`);
          abortCheck = true;
          break;
        }
        continue;
      }
      const kind = rawExp.kind.trim().toLowerCase();
      if (kind === 'text_visible' || kind === 'text_absent') {
        const text = sanitizeShortText(rawExp.text, 120);
        if (!text) {
          if (strict) {
            issues.push(`Check "${id}" ${kind} expectation is missing text.`);
            abortCheck = true;
            break;
          }
          continue;
        }
        expect.push({ kind, text });
      } else if (kind === 'element_visible') {
        const target = sanitizeShortText(rawExp.target, 80);
        if (!target) {
          if (strict) {
            issues.push(`Check "${id}" element_visible expectation is missing target.`);
            abortCheck = true;
            break;
          }
          continue;
        }
        const role =
          typeof rawExp.role === 'string' && ELEMENT_ROLES.has(rawExp.role as AppRuntimeElementRole)
            ? (rawExp.role as AppRuntimeElementRole)
            : undefined;
        expect.push({ kind: 'element_visible', target, ...(role && role !== 'any' ? { role } : {}) });
      } else if (kind === 'map_markers') {
        const minCount =
          typeof rawExp.minCount === 'number' && Number.isInteger(rawExp.minCount)
            ? Math.max(1, Math.min(20, rawExp.minCount))
            : 1;
        expect.push({ kind: 'map_markers', minCount });
      } else if (kind === 'dom_changed' || kind === 'no_alert_error') {
        expect.push({ kind });
      } else if (strict) {
        issues.push(`Check "${id}" expectation ${expIdx + 1} uses unsupported kind "${kind}".`);
        abortCheck = true;
        break;
      }
    }
    if (abortCheck || !expect.length) continue;

    let expectedOperation: AppRuntimeCheckOperation | undefined;
    if (item.expectedOperation !== undefined) {
      const normalizedOp =
        typeof item.expectedOperation === 'string' ? item.expectedOperation.trim().toLowerCase() : '';
      if (CHECK_OPERATIONS.has(normalizedOp as AppRuntimeCheckOperation)) {
        expectedOperation = normalizedOp as AppRuntimeCheckOperation;
      } else if (strict) {
        issues.push(
          `Check "${id}" has invalid expectedOperation "${String(item.expectedOperation)}". Use "read", "create", "update", or "delete".`,
        );
        continue;
      }
    }
    const expectedModule =
      typeof item.expectedModule === 'string' && item.expectedModule.trim().startsWith('https://')
        ? item.expectedModule.trim().slice(0, 2048)
        : undefined;
    const expectedPath =
      typeof item.expectedPath === 'string' && item.expectedPath.trim().length > 0
        ? item.expectedPath.trim().slice(0, 120)
        : undefined;

    if (strict) {
      const isExpectedWrite =
        expectedOperation === 'create' ||
        expectedOperation === 'update' ||
        expectedOperation === 'delete' ||
        (expectedOperation === undefined && isWriteLikeCheck(steps));
      if (isExpectedWrite && !hasWriteProofExpectation(expect)) {
        issues.push(
          `Check "${id}" submits a form write but only asserts dom_changed/no_alert_error. Assert the created, updated, or deleted visible record change with text_visible or text_absent (in addition to no_alert_error).`,
        );
        continue;
      }
    }

    usedIds.add(id);
    for (const v of currentFilledValues) priorFilledValues.add(v);
    checks.push({
      id,
      description,
      ...(expectedOperation ? { expectedOperation } : {}),
      ...(expectedModule ? { expectedModule } : {}),
      ...(expectedPath ? { expectedPath } : {}),
      steps,
      expect,
    });
  }

  return { checks, issues };
}

/**
 * Validate planner-authored declarative runtime checks as WHOLE checks before generation.
 * Never silently chops trailing actions (such as a final Save click) while retaining expectations:
 * over-limit or structurally broken checks are rejected with concrete diagnostics for bounded plan repair.
 */
export function validateAppVerificationChecks(raw: unknown): ValidateAppVerificationChecksResult {
  return parseAppVerificationChecks(raw, { strict: true });
}

/** Validate and bound declarative runtime checks before build/Playwright execution.
 * Drops over-limit checks whole instead of silently truncating trailing actions (e.g. Save). */
export function sanitizeAppVerificationChecks(raw: unknown): AppRuntimeCheck[] {
  return parseAppVerificationChecks(raw, { strict: false }).checks;
}

/** Sanitize and bound a verification summary crossing builder/network/job boundaries. */
export function sanitizeAppVerificationSummary(raw: unknown): AppVerificationSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const status =
    typeof raw.status === 'string' && VERIFICATION_STATUSES.has(raw.status as AppVerificationStatus)
      ? (raw.status as AppVerificationStatus)
      : undefined;
  if (!status) return undefined;

  const stringIds = (value: unknown): string[] =>
    Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map(item => item.trim().slice(0, 64))
          .slice(0, 16)
      : [];

  const requiredViews = Array.isArray(raw.requiredViews)
    ? raw.requiredViews
        .filter(
          (item): item is { id: string; completed: boolean } =>
            isRecord(item) &&
            typeof item.id === 'string' &&
            item.id.trim().length > 0 &&
            typeof item.completed === 'boolean',
        )
        .map(item => ({ id: item.id.trim().slice(0, 48), completed: item.completed }))
        .slice(0, 8)
    : [];

  const failedChecks: AppVerificationCheckFailure[] = Array.isArray(raw.failedChecks)
    ? raw.failedChecks
        .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === 'string')
        .map(item => ({
          id: sanitizeCheckSlug(item.id, 'check'),
          kind:
            typeof item.kind === 'string' && FAILURE_KINDS.has(item.kind as AppRuntimeCheckFailureKind)
              ? (item.kind as AppRuntimeCheckFailureKind)
              : 'assertion_failed',
          summary: sanitizeShortText(item.summary, 240) || 'Verification check failed.',
        }))
        .slice(0, MAX_APP_VERIFICATION_CHECKS)
    : [];

  const infra =
    isRecord(raw.infrastructureError) && typeof raw.infrastructureError.code === 'string'
      ? {
          code: sanitizeShortText(raw.infrastructureError.code, 64) || 'APP_VERIFIER_UNAVAILABLE',
          message: sanitizeShortText(raw.infrastructureError.message, 240) || 'App verification could not complete.',
        }
      : undefined;

  const visualQaStatus =
    typeof raw.visualQaStatus === 'string' && VISUAL_QA_STATUSES.has(raw.visualQaStatus as AppVisualQaStatus)
      ? (raw.visualQaStatus as AppVisualQaStatus)
      : undefined;

  return {
    status,
    structuralPassed: raw.structuralPassed === true,
    requiredViews,
    requestedCheckIds: stringIds(raw.requestedCheckIds),
    executedCheckIds: stringIds(raw.executedCheckIds),
    passedCheckIds: stringIds(raw.passedCheckIds),
    failedChecks,
    timedOut: raw.timedOut === true,
    ...(infra ? { infrastructureError: infra } : {}),
    ...(visualQaStatus ? { visualQaStatus } : {}),
  };
}

export function sameCheckIdSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const id of setA) {
    if (!setB.has(id)) return false;
  }
  return true;
}

/**
 * Affirmative verification check shared by artifact caches, remote builder validation,
 * automatic build follow-ups, and manual/connector publication gates.
 * Returns true ONLY when mandatory views completed, nothing timed out or failed,
 * and every expected check ID was requested, executed, and passed.
 */
export function hasCompleteAppVerification(
  verification: AppVerificationSummary | undefined,
  expectedCheckIds: readonly string[],
  options?: { requireWalletUi?: boolean },
): boolean {
  if (!verification) return false;
  if (verification.status !== 'verified') return false;
  if (!verification.structuralPassed) return false;
  if (verification.timedOut) return false;
  if (verification.infrastructureError) return false;
  if (verification.failedChecks.length > 0) return false;

  const completedViews = new Set(verification.requiredViews.filter(v => v.completed).map(v => v.id));
  const mandatoryViews = options?.requireWalletUi
    ? ['desktop-overview', 'mobile-overview', 'connect-screen']
    : ['desktop-overview', 'mobile-overview'];
  if (!mandatoryViews.every(viewId => completedViews.has(viewId))) {
    return false;
  }
  if (verification.requiredViews.some(v => !v.completed)) {
    return false;
  }

  if (
    !sameCheckIdSet(verification.requestedCheckIds, expectedCheckIds) ||
    !sameCheckIdSet(verification.executedCheckIds, expectedCheckIds) ||
    !sameCheckIdSet(verification.passedCheckIds, expectedCheckIds)
  ) {
    return false;
  }
  return true;
}

export interface AppBuildPackage {
  manifest: PersonalAppManifest;
  modules: RuntimeModuleBundle[];
  source: { tsx: string; css: string };
  /** Compiler checks for planned ModuleStore mutation calls before publishing, outside the exported app. */
  requiredWrites?: Array<{ module: string; path: string; operation: 'create' | 'update' | 'delete' }>;
  /** Compiler check that the app uses useEnboxConnection() to own its splash/connect experience. */
  requireWalletUi?: boolean;
  /** Declarative app-specific runtime verification checks executed in Playwright demo mode, outside exported files. */
  verificationChecks?: AppRuntimeCheck[];
  /** Pinned UTC calendar date (YYYY-MM-DD) for deterministic sample fixture generation across UTC midnight and remote builders. */
  fixtureDate?: string;
}
export interface AppPreviewScreenshot {
  id: string;
  caption: string;
  width: number;
  height: number;
  viewport?: 'desktop' | 'mobile';
  mimeType: 'image/jpeg';
  data: string;
}

export interface AppArtifact {
  appId: string;
  versionId: string;
  digest: string;
  files: Array<{ path: string; sha256: string; size: number; data: string }>;
  /** Captured demo-mode screenshots kept outside `files` and `digest` so versions stay deterministic. */
  previews?: AppPreviewScreenshot[];
  /** Explicit verification summary kept outside `files` and `digest`. */
  verification?: AppVerificationSummary;
}
