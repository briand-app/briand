import type { AppRuntimeCheck } from '@briand/shared/app-artifacts';
import { APP_MODEL_VARIANT_ID_PATTERN } from '@briand/shared/app-model-variants';
import type { AppJobContext } from '@briand/shared/background-jobs';
import { detectCredentialLeak } from '@briand/shared/memory';
import { type AppBuildInput, type AppRevisionAccess, MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError } from '../background-job-runner.js';

export const appIdPattern = /^[a-z0-9][a-z0-9-]{8,79}$/;
const versionIdPattern = /^v-[a-f0-9]{40}$/;

const UPCOMING_VIEW_RE =
  /\b(?:upcoming|future|agenda|itinerary|countdown|due\s+soon|scheduled\s+ahead|this\s+week|this\s+month|next\s+\d+)\b/i;
const UPCOMING_MODULE_RE = /\/(?:events|reminders|trips)\//i;
const HISTORICAL_WORKFLOW_RE =
  /\b(?:past|history|historical|archive|archived|retrospective|log|logged|expense|expenses|spending|receipt|receipts|transaction|transactions|journal|diary|audit|completed|paid)\b/i;
const REVISION_ACCESS_MODES = new Set<AppRevisionAccess>(['keep', 'allow-added', 'automatic', 'read-only']);

/** The source a generation returned: two fenced blocks (tsx, then css), or the JSON object
 * {"tsx","css"} that earlier prompts asked for. A fence left inside either string is removed. */
export function parseAppSource(content: string): { tsx: string; css: string } | undefined {
  const unfence = (text: string) =>
    text
      .replace(/^\s*```[a-z]*[^\n]*\n/i, '')
      .replace(/\n```\s*$/, '')
      .trim();
  const block = (languages: string) =>
    new RegExp('```(?:' + languages + ')[^\\n]*\\n([\\s\\S]*?)\\n```', 'i').exec(content)?.[1];
  let tsx: unknown;
  let css: unknown;
  if (/^\s*(?:```(?:json)?\s*)?\{/.test(content)) {
    try {
      const parsed: unknown = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
      if (isRecord(parsed)) ({ tsx, css } = parsed);
    } catch {
      /* Not JSON after all: look for fenced blocks. */
    }
  }
  if (typeof tsx !== 'string' || typeof css !== 'string') {
    tsx = block('tsx|typescript|ts|jsx|javascript|js');
    css = block('css');
  }
  if (typeof tsx !== 'string' || typeof css !== 'string') return;
  const source = { tsx: unfence(tsx), css: unfence(css) };
  return source.tsx && source.tsx.length <= 128_000 && source.css.length <= 60_000 ? source : undefined;
}

/** Rejects stale past dates in planner verificationChecks ONLY for upcoming-oriented views/modules
 * where a created record is expected to appear visibly, never rejecting legitimate historical
 * workflows (such as past expense tracking, journals, or archives). */
export function validateVerificationCheckDates(
  checks: readonly AppRuntimeCheck[],
  context: {
    todayIso: string;
    userText: string;
    workflowText: string;
    modules: readonly string[];
  },
): string[] {
  const todayMs = Date.parse(`${context.todayIso}T00:00:00Z`);
  if (!Number.isFinite(todayMs)) return [];
  const suggestedDate = new Date(todayMs + 5 * 86_400_000).toISOString().slice(0, 10);
  const workflowIsUpcoming = UPCOMING_VIEW_RE.test(context.workflowText);
  const workflowIsHistorical =
    HISTORICAL_WORKFLOW_RE.test(context.workflowText) || HISTORICAL_WORKFLOW_RE.test(context.userText);
  const issues: string[] = [];
  for (const check of checks) {
    const checkIsHistorical = HISTORICAL_WORKFLOW_RE.test(check.description);
    if (checkIsHistorical) continue;
    const targetModuleIsUpcoming = check.expectedModule
      ? UPCOMING_MODULE_RE.test(check.expectedModule)
      : context.modules.length > 0 && context.modules.every(uri => UPCOMING_MODULE_RE.test(uri));
    const checkIsUpcoming =
      UPCOMING_VIEW_RE.test(check.description) ||
      workflowIsUpcoming ||
      (!workflowIsHistorical && targetModuleIsUpcoming);
    if (!checkIsUpcoming) continue;
    for (const step of check.steps) {
      if (step.action !== 'fill') continue;
      const m = /^(\d{4}-\d{2}-\d{2})(?:$|T|\s)/.exec(step.value.trim());
      if (!m) continue;
      const dateStr = m[1]!;
      const yearStr = dateStr.slice(0, 4);
      const valMs = Date.parse(`${dateStr}T00:00:00Z`);
      if (!Number.isFinite(valMs) || valMs >= todayMs) continue;
      if (context.userText.includes(dateStr) || context.userText.includes(yearStr)) continue;
      issues.push(
        `Verification check "${check.id}" fills past date "${step.value}" (today is ${context.todayIso}). Use a near-future date after ${context.todayIso} (for example "${suggestedDate}") so upcoming views display the created record.`,
      );
    }
  }
  return issues;
}

function appContext(value: unknown): AppJobContext | undefined {
  if (value === undefined) return;
  if (
    !isRecord(value) ||
    Object.keys(value).some(key => !['conversationId', 'module', 'messageId', 'buildJobId'].includes(key)) ||
    (value.conversationId !== undefined &&
      (typeof value.conversationId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(value.conversationId))) ||
    (value.module !== undefined &&
      (typeof value.module !== 'string' || value.module.length > 2048 || !/^https:\/\//.test(value.module))) ||
    (value.messageId !== undefined &&
      (typeof value.messageId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(value.messageId))) ||
    (value.buildJobId !== undefined &&
      (typeof value.buildJobId !== 'string' || !/^job-[a-zA-Z0-9-]{1,100}$/.test(value.buildJobId)))
  ) {
    throw new JobExecutionError('INVALID_APP_CONTEXT', 'Open the saved collection or app build and try again.', false);
  }
  return value as AppJobContext;
}

export function validateAppPublish(value: unknown) {
  if (
    !isRecord(value) ||
    typeof value.appId !== 'string' ||
    !appIdPattern.test(value.appId) ||
    typeof value.versionId !== 'string' ||
    !versionIdPattern.test(value.versionId)
  ) {
    throw new JobExecutionError('INVALID_PUBLICATION', 'Choose an app version to publish.', false);
  }
  const ack = value.acknowledgeUnverifiedVersionId;
  if (ack !== undefined && (typeof ack !== 'string' || !versionIdPattern.test(ack))) {
    throw new JobExecutionError('INVALID_PUBLICATION', 'Invalid review confirmation version.', false);
  }
  let expectedPublishedVersion: string | null | undefined;
  if (value.expectedPublishedVersion !== undefined) {
    if (value.expectedPublishedVersion === null || value.expectedPublishedVersion === '') {
      expectedPublishedVersion = null;
    } else if (
      typeof value.expectedPublishedVersion === 'string' &&
      versionIdPattern.test(value.expectedPublishedVersion)
    ) {
      expectedPublishedVersion = value.expectedPublishedVersion;
    } else {
      throw new JobExecutionError('INVALID_PUBLICATION', 'Invalid expectedPublishedVersion.', false);
    }
  }
  return {
    appId: value.appId,
    versionId: value.versionId,
    ...(ack ? { acknowledgeUnverifiedVersionId: ack } : {}),
    ...(expectedPublishedVersion !== undefined ? { expectedPublishedVersion } : {}),
    ...(value.context ? { context: appContext(value.context) } : {}),
  };
}

export function validateAppBuild(value: unknown, acceptRecordedApprovals = false): AppBuildInput & { request: string } {
  if (
    !isRecord(value) ||
    !Array.isArray(value.modules) ||
    value.modules.length < 1 ||
    value.modules.some(uri => typeof uri !== 'string' || uri.length > 2048 || !uri.startsWith('https://'))
  )
    throw new JobExecutionError('INVALID_APP_REQUEST', 'Select at least one data module.', false);
  if (
    value.request !== undefined &&
    (typeof value.request !== 'string' || value.request.length > MAX_APP_REQUEST_LENGTH)
  )
    throw new JobExecutionError('INVALID_APP_REQUEST', 'Use a description of up to 4,000 characters.', false);
  if (
    (value.appId !== undefined && (typeof value.appId !== 'string' || !appIdPattern.test(value.appId))) ||
    (value.publish !== undefined && typeof value.publish !== 'boolean') ||
    (value.interactive !== undefined && typeof value.interactive !== 'boolean' && value.interactive !== 'auto')
  )
    throw new JobExecutionError('INVALID_APP_REQUEST', 'Invalid app build options.', false);
  if (
    value.revisionAccess !== undefined &&
    (typeof value.revisionAccess !== 'string' || !REVISION_ACCESS_MODES.has(value.revisionAccess as AppRevisionAccess))
  )
    throw new JobExecutionError('INVALID_APP_REQUEST', 'Invalid app revision access option.', false);
  const request =
    value.request?.trim() ||
    (value.appId
      ? 'Adapt the current app to the selected modules. Preserve its existing features where they fit the selected data and access.'
      : '');
  if (
    detectCredentialLeak(request).leaked ||
    (Array.isArray(value.clarifications) &&
      value.clarifications.some((answer: unknown) => typeof answer === 'string' && detectCredentialLeak(answer).leaked))
  )
    throw new JobExecutionError(
      'CREDENTIAL_BLOCKED',
      'Do not include credentials in app requests. Connect the required service separately.',
      false,
    );
  if (
    value.writeModules !== undefined &&
    (!Array.isArray(value.writeModules) || value.writeModules.some((uri: unknown) => !value.modules.includes(uri)))
  )
    throw new JobExecutionError('INVALID_APP_PERMISSIONS', 'Editable modules must be part of this app.', false);
  if (
    value.clarifications !== undefined &&
    (!Array.isArray(value.clarifications) ||
      value.clarifications.length > 10 ||
      value.clarifications.some((answer: unknown) => typeof answer !== 'string' || answer.length > 4000))
  )
    throw new JobExecutionError('INVALID_APP_ANSWER', 'App clarifications must be short text answers.', false);
  if (
    value.modelVariant !== undefined &&
    (typeof value.modelVariant !== 'string' || !APP_MODEL_VARIANT_ID_PATTERN.test(value.modelVariant))
  )
    throw new JobExecutionError('INVALID_APP_VARIANT', 'Choose a supported app builder variant.', false);
  const context = appContext(value.context);
  // A collection can launch the creator even if the user replaces it in their selection.
  if (context?.buildJobId)
    throw new JobExecutionError('INVALID_APP_CONTEXT', 'A build cannot refer to another build as its origin.', false);
  return {
    request,
    modules: [...new Set(value.modules)] as string[],
    ...(value.appId ? { appId: value.appId } : {}),
    ...(typeof value.suggestionId === 'string' ? { suggestionId: value.suggestionId.slice(0, 160) } : {}),
    publish: value.publish === true,
    ...(value.interactive === true || value.interactive === false || value.interactive === 'auto'
      ? { interactive: value.interactive }
      : {}),
    ...(value.writeModules !== undefined ? { writeModules: [...new Set(value.writeModules)] as string[] } : {}),
    ...(value.revisionAccess ? { revisionAccess: value.revisionAccess as AppRevisionAccess } : {}),
    ...(context ? { context } : {}),
    ...(value.clarifications ? { clarifications: value.clarifications } : {}),
    ...(value.modelVariant ? { modelVariant: value.modelVariant } : {}),
    ...(acceptRecordedApprovals && Array.isArray(value.approvedSourceBindings)
      ? { approvedSourceBindings: value.approvedSourceBindings.filter((key: unknown) => typeof key === 'string') }
      : {}),
  };
}
