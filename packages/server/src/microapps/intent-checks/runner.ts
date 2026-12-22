import type { Page } from 'playwright-core';
import {
  isWriteLikeCheck,
  type AppRuntimeCheck,
  type AppRuntimeCheckResult,
  type AppRuntimeCheckStep,
} from '@briand/shared/app-artifacts';
import { evaluateExpectation, type CheckFailure } from './expectations.js';
import {
  clearCapturedInvalidEvents,
  collectWorkspaceSnapshot,
  installFormInvalidTracker,
  isPlaywrightTimeoutError,
  type DemoWriteLogEntry,
  type WorkspaceSnapshot,
} from './snapshot.js';
import {
  clearTargetMarker,
  describeObscuringElement,
  formatAvailableHint,
  markMatchingTarget,
  normalizeInputValue,
  selectMatchingOption,
  SUBMIT_LABEL_PATTERN,
  summarizePlaywrightInteractionError,
  TARGET_ATTR,
  type ResolveMode,
} from './targets.js';
import { demoWriteMatchesCheck } from './write-matching.js';

interface StepOutcome {
  failure?: CheckFailure;
  filledValue?: string;
}

async function runSingleStep(page: Page, step: AppRuntimeCheckStep, stepIndex: number): Promise<StepOutcome> {
  const token = `s${stepIndex}-${Math.random().toString(36).slice(2, 8)}`;
  const mode: ResolveMode = step.action;
  const role = step.action === 'click' ? step.role : undefined;

  let resolved = await markMatchingTarget(page, mode, step.target, token, role);
  if (!resolved.found) {
    await page.waitForTimeout(250);
    resolved = await markMatchingTarget(page, mode, step.target, token, role);
  }
  if (!resolved.found) {
    const kind = mode === 'fill' ? 'inputs' : mode === 'select' ? 'dropdowns' : 'controls';
    return {
      failure: {
        kind: 'target_not_found',
        detail: `Step ${stepIndex + 1} (${step.action} "${step.target}") could not find a matching visible element. ${formatAvailableHint(kind, resolved.available)}`,
      },
    };
  }

  const locator = page.locator(`[${TARGET_ATTR}="${token}"]`);
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
    if (step.action === 'click') {
      const looksLikeSubmit = Boolean(resolved.isSubmit || SUBMIT_LABEL_PATTERN.test(step.target));
      if (looksLikeSubmit) await clearCapturedInvalidEvents(page);
      await locator.click({ timeout: 3000 });
      await page.waitForTimeout(looksLikeSubmit ? 550 : 350);
    } else if (step.action === 'fill') {
      if (resolved.tagName === 'select') {
        const selected = await selectMatchingOption(page, token, step.value);
        if (!selected.ok) {
          return {
            failure: {
              kind: 'validation_error',
              detail: `Step ${stepIndex + 1} (fill/select "${step.target}" = "${step.value}") found dropdown "${resolved.matchedLabel}" but no option matched "${step.value}". ${formatAvailableHint('options', selected.available)}`,
            },
          };
        }
        await page.waitForTimeout(180);
        return { filledValue: step.value };
      }
      const val = normalizeInputValue(step.value, resolved.inputType);
      await locator.fill(val, { timeout: 3000 });
      await page.waitForTimeout(140);
      return { filledValue: val };
    } else if (step.action === 'select') {
      if (resolved.tagName === 'select') {
        const selected = await selectMatchingOption(page, token, step.value);
        if (!selected.ok) {
          return {
            failure: {
              kind: 'validation_error',
              detail: `Step ${stepIndex + 1} (select "${step.target}" = "${step.value}") found dropdown "${resolved.matchedLabel}" but no option matched "${step.value}". ${formatAvailableHint('options', selected.available)}`,
            },
          };
        }
      } else {
        await locator.click({ timeout: 3000 });
      }
      await page.waitForTimeout(200);
    } else if (step.action === 'toggle') {
      await locator.click({ timeout: 3000 });
      await page.waitForTimeout(250);
    }
    return {};
  } catch (error) {
    const summary = summarizePlaywrightInteractionError(error);
    const obscured = await describeObscuringElement(page, token);
    const detailMsg = obscured && !summary.includes('intercepts pointer events') ? `${summary}; ${obscured}` : summary;
    return {
      failure: {
        kind: 'assertion_failed',
        detail: `Step ${stepIndex + 1} (${step.action} "${step.target}") failed to interact with "${resolved.matchedLabel ?? step.target}": ${detailMsg.slice(0, 460)}`,
      },
    };
  } finally {
    await clearTargetMarker(page, token);
  }
}

function extractNewDemoWrites(
  snap: WorkspaceSnapshot,
  beforeDemoWriteCount: number,
  beforeDemoWriteLogLen: number,
): DemoWriteLogEntry[] {
  const delta = Math.max(0, snap.demoWriteCount - beforeDemoWriteCount);
  if (delta === 0) return [];
  return snap.demoWriteLog.length >= beforeDemoWriteLogLen + delta
    ? snap.demoWriteLog.slice(beforeDemoWriteLogLen)
    : snap.demoWriteLog.slice(-delta);
}

export async function runAppIntentChecks(
  page: Page,
  baseUrl: string,
  checks: readonly AppRuntimeCheck[],
  options: {
    isTimedOut: () => boolean;
    waitForSettled: (page: Page, settleMs?: number) => Promise<void>;
    getUncaughtErrorCount: () => number;
    getLatestUncaughtError: () => string | undefined;
  },
): Promise<AppRuntimeCheckResult[]> {
  const results: AppRuntimeCheckResult[] = [];

  for (const check of checks) {
    if (options.isTimedOut()) break;

    try {
      await page.goto(`${baseUrl}/?demo=1`, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await options.waitForSettled(page, 400);
      await installFormInvalidTracker(page);
    } catch (error) {
      if (options.isTimedOut()) break;
      // Propagate infrastructure navigation timeouts to the outer verifier so they classify as
      // APP_VERIFICATION_TIMEOUT (`unavailable`) instead of consuming a source repair attempt.
      if (isPlaywrightTimeoutError(error)) throw error;
      results.push({
        id: check.id,
        description: check.description,
        passed: false,
        failureKind: 'navigation_error',
        detail: `Could not load demo mode for check: ${error instanceof Error ? error.message.slice(0, 180) : 'navigation failed'}`,
      });
      continue;
    }

    if (options.isTimedOut()) break;

    const beforeErrors = options.getUncaughtErrorCount();
    const beforeSnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
    const beforeFingerprint = beforeSnap?.fingerprint ?? '';
    const beforeDemoWriteCount = beforeSnap?.demoWriteCount ?? 0;
    const beforeDemoWriteLogLen = beforeSnap?.demoWriteLog.length ?? 0;
    const requiredWriteOp: 'create' | 'update' | 'delete' | 'any_write' | undefined =
      check.expectedOperation === 'create'
        ? 'create'
        : check.expectedOperation === 'update'
          ? 'update'
          : check.expectedOperation === 'delete'
            ? 'delete'
            : check.expectedOperation === 'read'
              ? undefined
              : isWriteLikeCheck(check.steps)
                ? 'any_write'
                : undefined;
    const writeLike = requiredWriteOp !== undefined;

    let failure: CheckFailure | undefined;
    const effectiveFillValues = new Map<number, string>();
    const trackIntermediateDom = check.steps.length > 1 && check.expect.some(exp => exp.kind === 'dom_changed');
    let sawIntermediateDomChange = false;
    for (let i = 0; i < check.steps.length; i++) {
      if (options.isTimedOut()) break;
      const stepOutcome = await runSingleStep(page, check.steps[i]!, i);
      if (stepOutcome.filledValue !== undefined) {
        effectiveFillValues.set(i, stepOutcome.filledValue);
      }
      if (stepOutcome.failure) {
        failure = stepOutcome.failure;
        break;
      }
      if (options.getUncaughtErrorCount() > beforeErrors) {
        failure = {
          kind: 'runtime_error',
          detail: `Step ${i + 1} (${check.steps[i]!.action} "${check.steps[i]!.target}") triggered an uncaught exception: ${options.getLatestUncaughtError() ?? 'runtime error'}`,
        };
        break;
      }
      if (trackIntermediateDom && !sawIntermediateDomChange && i < check.steps.length - 1) {
        const midSnap = await collectWorkspaceSnapshot(page).catch(() => undefined);
        if (midSnap && midSnap.fingerprint !== beforeFingerprint) {
          sawIntermediateDomChange = true;
        }
      }
    }

    // Check-level demo-store mutation assertion: runs ONCE independently of DOM expectations
    // so optimistic UI updates without ModuleStore mutations or unrelated writes NEVER pass.
    let writeConfirmed = false;
    if (!failure && !options.isTimedOut() && requiredWriteOp) {
      let latestSnap = await collectWorkspaceSnapshot(page);
      for (let attempt = 0; attempt < 6; attempt++) {
        if (options.isTimedOut()) break;
        const newEntries = extractNewDemoWrites(latestSnap, beforeDemoWriteCount, beforeDemoWriteLogLen);
        if (newEntries.some(entry => demoWriteMatchesCheck(entry, check, requiredWriteOp, effectiveFillValues))) {
          writeConfirmed = true;
          break;
        }
        if (attempt >= 2 && (latestSnap.visibleAlerts.length > 0 || latestSnap.capturedInvalidEvents.length > 0)) {
          break;
        }
        await page.waitForTimeout(200);
        latestSnap = await collectWorkspaceSnapshot(page);
      }

      if (!writeConfirmed && !options.isTimedOut()) {
        const newEntries = extractNewDemoWrites(latestSnap, beforeDemoWriteCount, beforeDemoWriteLogLen);
        if (latestSnap.visibleAlerts.length > 0) {
          failure = {
            kind: 'validation_error',
            detail: `Form submission did not persist a matching demo record (visible alert: "${latestSnap.visibleAlerts[0]}").`,
          };
        } else if (latestSnap.capturedInvalidEvents.length > 0) {
          failure = {
            kind: 'validation_error',
            detail: `Form submission was blocked by input validation (${latestSnap.capturedInvalidEvents[0]}) and did not save a demo record.`,
          };
        } else if (newEntries.length > 0) {
          const observed = newEntries.map(e => `${e.operation}(${e.path || e.module})`).join(', ');
          failure = {
            kind: 'assertion_failed',
            detail: `Expected a matching demo ${requiredWriteOp === 'any_write' ? 'write' : requiredWriteOp} carrying the submitted values, but only unrelated write(s) occurred: ${observed}.`,
          };
        } else {
          failure = {
            kind: 'assertion_failed',
            detail: `Expected a demo-mode ${requiredWriteOp === 'any_write' ? 'create/update' : requiredWriteOp} write to persist via ModuleStore (col.create.run / col.patch.run / col.delete.run on useFeature(AppStore)), but no demo record was written.`,
          };
        }
      }
    }

    if (!failure && !options.isTimedOut()) {
      const orderedExpectations = [
        ...check.expect.filter(exp => exp.kind !== 'no_alert_error'),
        ...check.expect.filter(exp => exp.kind === 'no_alert_error'),
      ];
      for (const exp of orderedExpectations) {
        if (options.isTimedOut()) break;
        const expError = await evaluateExpectation(page, exp, {
          beforeFingerprint,
          writeLike,
          writeConfirmed,
          sawIntermediateDomChange,
        });
        if (expError) {
          failure = expError;
          break;
        }
      }
    }

    if (!failure && options.getUncaughtErrorCount() > beforeErrors) {
      failure = {
        kind: 'runtime_error',
        detail: `Check triggered an uncaught exception: ${options.getLatestUncaughtError() ?? 'runtime error'}`,
      };
    }

    if (options.isTimedOut()) break;

    results.push({
      id: check.id,
      description: check.description,
      passed: !failure,
      ...(failure ? { failureKind: failure.kind, detail: failure.detail } : {}),
    });
  }

  return results;
}
