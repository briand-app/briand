import { createHash } from 'node:crypto';
import { appModuleSelectionIssue, MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { InferenceTool } from '../../inference.js';
import {
  matchesPriorQueuedBuildIntent,
  requestedAppChange,
  requestedPublication,
  requiresFreshRecordSaveForBuild,
} from '../intent.js';
import {
  evaluateSettledBuildSaves,
  findRelevantSaveKeys,
  hasAppBuildContext,
  recordQueuedApp,
  submitAppBuildIntent,
  summarizeSaveKeys,
} from '../pending-builds.js';
import { type ChatTurnContext, defineChatTool, type PendingAppBuildIntent } from '../types.js';

function nonEmptyUniqueStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((m): m is string => typeof m === 'string' && m.trim().length > 0))];
}

function computeAppBuildIntentId(params: {
  request?: string;
  explicitModules?: string[];
  writeModules?: string[];
  appId?: string;
  publish: boolean;
}): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        request: params.request ?? '',
        explicitModules: params.explicitModules ? [...params.explicitModules].sort() : null,
        writeModules: params.writeModules ? [...params.writeModules].sort() : null,
        appId: params.appId ?? null,
        publish: params.publish,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * Checks whether an `app_build` call matches an already-recorded intent in this turn,
 * including resumed-pass duplicate suppression against `ctx.priorQueuedAppBuildIds`
 * (read at execute time, never snapshotted at tool creation).
 */
function findExistingAppBuildOutcome(
  ctx: ChatTurnContext,
  existingList: readonly PendingAppBuildIntent[],
  intentId: string,
  candidate: { appId?: string; request?: string; explicitModules?: string[] },
): Record<string, unknown> | undefined {
  const exactExisting = existingList.find(item => item.id === intentId);
  if (exactExisting) {
    if (exactExisting.status === 'queued' && exactExisting.jobId) {
      return {
        status: 'already_queued',
        jobId: exactExisting.jobId,
        job: ctx.workspace.coordinator.jobs.get(ctx.owner, exactExisting.jobId),
        message: 'This app build is already queued.',
      };
    }
    if (exactExisting.status === 'pending') {
      return {
        status: 'deferred_until_saved',
        intentId: exactExisting.id,
        message: 'This app build will start automatically once the pending saves are approved.',
      };
    }
    if (exactExisting.status === 'skipped_dismissed') {
      return {
        status: 'skipped_dismissed',
        message: 'The required saves were dismissed, so no app build was started.',
      };
    }
    if (exactExisting.status === 'blocked_missing_modules') {
      return {
        status: 'blocked_missing_modules',
        missingModules: exactExisting.missingModules,
        message: exactExisting.failureReason ?? 'Required collection data was not saved.',
      };
    }
  }
  // On a resumed pass, suppress reworded duplicate calls for an app build that was already
  // queued BEFORE this pass started (or a partial-approval block awaiting the user's decision),
  // without suppressing two distinct apps requested together within the same pass.
  if (ctx.state.resumedFromWait) {
    const matchingQueued = existingList.find(
      item =>
        item.status === 'queued' &&
        Boolean(item.jobId) &&
        ctx.priorQueuedAppBuildIds.has(item.id) &&
        matchesPriorQueuedBuildIntent(item, candidate, ctx.input.text),
    );
    if (matchingQueued?.jobId) {
      return {
        status: 'already_queued',
        jobId: matchingQueued.jobId,
        job: ctx.workspace.coordinator.jobs.get(ctx.owner, matchingQueued.jobId),
        message: 'This app build is already queued for those collections.',
      };
    }
    const allCommitted = summarizeSaveKeys(ctx.state, Object.keys(ctx.state.saves ?? {})).committedModules;
    const priorBlocked = existingList.find(
      item =>
        item.status === 'blocked_missing_modules' &&
        item.appId === candidate.appId &&
        Boolean(item.missingModules?.some(m => !allCommitted.includes(m))),
    );
    if (priorBlocked) {
      return {
        status: 'blocked_missing_modules',
        missingModules: priorBlocked.missingModules,
        message:
          priorBlocked.failureReason ??
          'Required collection data was not saved. Ask the user how to proceed before building.',
      };
    }
  }
  return undefined;
}

async function executeAppBuild(ctx: ChatTurnContext, args: Record<string, unknown>): Promise<{ result: unknown }> {
  const appCtx = await hasAppBuildContext(ctx);
  if (!requestedAppChange(ctx.input.text, typeof args.appId === 'string', appCtx)) {
    return {
      result: {
        status: 'no_app_requested',
        message: 'Offer an app if useful and wait for a request to build it.',
      },
    };
  }
  const explicitModules =
    Array.isArray(args.modules) && args.modules.length ? nonEmptyUniqueStrings(args.modules) : undefined;
  const writeModules = Array.isArray(args.writeModules) ? nonEmptyUniqueStrings(args.writeModules) : undefined;
  const reqText = typeof args.request === 'string' ? args.request.slice(0, MAX_APP_REQUEST_LENGTH) : undefined;
  const appId = typeof args.appId === 'string' && args.appId.trim() ? args.appId.trim() : undefined;
  const publishRequested = args.publish === true && requestedPublication(ctx.input.text);

  const dir = await ctx.getDirectory();
  const bundles = dir.map(item => item.bundle);
  if (explicitModules?.length) {
    const chosen = bundles.filter(bundle => explicitModules.includes(bundle.definition.module));
    if (chosen.length !== explicitModules.length) {
      return { result: { status: 'choose_collection', message: 'Choose a module from the directory.' } };
    }
    const selectionIssue = appModuleSelectionIssue(chosen, bundles);
    if (selectionIssue) return { result: { status: 'choose_collection', message: selectionIssue } };
  }

  const intentId = computeAppBuildIntentId({
    request: reqText,
    explicitModules,
    writeModules,
    appId,
    publish: publishRequested,
  });
  const existingList = (ctx.state.pendingAppBuilds ??= []);
  const existingOutcome = findExistingAppBuildOutcome(ctx, existingList, intentId, {
    appId,
    request: reqText,
    explicitModules,
  });
  if (existingOutcome) return { result: existingOutcome };

  const relevantSaveKeys = findRelevantSaveKeys(ctx.state, explicitModules);
  const relevantSummary = summarizeSaveKeys(ctx.state, relevantSaveKeys);
  const intent: PendingAppBuildIntent = {
    id: intentId,
    ...(reqText !== undefined ? { request: reqText } : {}),
    ...(explicitModules ? { explicitModules } : {}),
    ...(writeModules !== undefined ? { writeModules } : {}),
    ...(appId ? { appId } : {}),
    publish: publishRequested,
    saveKeys: relevantSaveKeys,
    status: 'pending',
    idempotencyKey: `${ctx.context.lease.job.id}:app:${intentId}`,
  };

  // Defer ONLY when relevant saves are pending (never on unrelated read permissions).
  if (relevantSummary.pendingKeys.length > 0) {
    existingList.push(intent);
    ctx.persist('app_build_deferred');
    return {
      result: {
        status: 'deferred_until_saved',
        intentId: intent.id,
        message: 'App build is queued to start automatically as soon as you approve saving these records.',
      },
    };
  }
  // In an explicit save+build turn, NEVER let a prior turn's save bypass this turn's save
  // prerequisite: if no relevant save has run in this turn yet, defer until end-of-pass.
  // Ordinary app creation ("Create an interactive calendar from my saved events.") and
  // app revisions ("Add a dark mode toggle to my Events app.") do NOT require fresh saves.
  if (requiresFreshRecordSaveForBuild(ctx.input.text, Boolean(appId)) && relevantSaveKeys.length === 0) {
    intent.requiresSave = true;
    existingList.push(intent);
    ctx.persist('app_build_deferred');
    return {
      result: {
        status: 'deferred_until_saved',
        intentId: intent.id,
        message: 'App build will start automatically once the requested records are saved.',
      },
    };
  }
  // If relevant saves already settled in this pass, enforce dismissal / partial-approval rules now.
  if (relevantSaveKeys.length > 0) {
    const verdict = evaluateSettledBuildSaves(ctx.state, explicitModules, relevantSaveKeys, dir);
    if (verdict.outcome === 'skipped_dismissed') {
      intent.status = 'skipped_dismissed';
      existingList.push(intent);
      ctx.persist('app_build_reconciled');
      return {
        result: {
          status: 'skipped_dismissed',
          message: 'The relevant records were not saved, so no app build was started.',
        },
      };
    }
    if (verdict.outcome === 'blocked_missing_modules') {
      intent.status = 'blocked_missing_modules';
      intent.missingModules = verdict.missingModules;
      intent.failureReason = verdict.failureReason;
      existingList.push(intent);
      ctx.persist('app_build_blocked');
      return {
        result: {
          status: 'blocked_missing_modules',
          missingModules: verdict.missingModules,
          message: verdict.failureReason,
        },
      };
    }
    existingList.push(intent);
    const res = await submitAppBuildIntent(ctx, intent, dir, verdict.resolvedModules);
    return { result: res };
  }
  existingList.push(intent);
  const res = await submitAppBuildIntent(ctx, intent, dir);
  return { result: res };
}

/** Builds the personal micro-app tools (`apps_list`, `app_build`, `app_publish`) for a chat turn. */
export function buildAppTools(ctx: ChatTurnContext): InferenceTool[] {
  return [
    defineChatTool(
      'apps_list',
      'List the user’s personal apps, their current version IDs, and confirmed published URLs.',
      {},
      [],
      async () => {
        const listing = await ctx.workspace.apps(ctx.owner);
        return {
          result: {
            ...(listing.accessRequired
              ? {
                  accessRequired: true,
                  message: 'Personal apps access is needed in your wallet before existing apps can be listed.',
                }
              : {}),
            apps: listing.apps.map(app => ({
              appId: app.appId,
              name: app.name,
              currentVersion: app.currentVersion,
              publishedVersion: app.publishedVersion,
              publishedUrl: app.publishedUrl,
            })),
          },
        };
      },
    ),
    defineChatTool(
      'app_build',
      'Build a preview that helps the user accomplish a task with their selected collections. The builder can choose the task from the module definitions. Pass any specific requirements the user gave in request. Omit modules to reuse the last confirmed save. Omit writeModules to let the builder choose the minimum access its workflow needs. Use [] if the user wants a read-only app. The app requests access when its user connects a wallet.',
      {
        request: { type: 'string', maxLength: MAX_APP_REQUEST_LENGTH },
        modules: { type: 'array', minItems: 1, items: { type: 'string' } },
        writeModules: { type: 'array', items: { type: 'string' } },
        appId: { type: 'string' },
        publish: { type: 'boolean' },
      },
      [],
      args => executeAppBuild(ctx, args),
    ),
    defineChatTool(
      'app_publish',
      'Publish a finished version when the user explicitly requests publication. Find its identifiers in apps_list. The public URL becomes available when the job succeeds.',
      { appId: { type: 'string' }, versionId: { type: 'string' } },
      ['appId', 'versionId'],
      async args => {
        if (!requestedPublication(ctx.input.text)) {
          return { result: { status: 'preview_only', message: 'No publication was requested.' } };
        }
        const app = (await ctx.workspace.apps(ctx.owner)).apps.find(item => item.appId === args.appId);
        if (!app) return { result: { status: 'app_not_found' } };
        const publishId = createHash('sha256').update(`${args.appId}:${args.versionId}`).digest('hex').slice(0, 16);
        const publishIdempotencyKey = `${ctx.context.lease.job.id}:publish:${publishId}`;
        let buildJobId: string | undefined;
        if (app.currentVersion === args.versionId && app.buildJobId) {
          try {
            const build = ctx.workspace.coordinator.jobs.get(ctx.owner, app.buildJobId);
            const buildRes = isRecord(build.result) ? build.result : undefined;
            const buildApp = isRecord(buildRes?.app) ? buildRes.app : undefined;
            if (
              build.kind === 'apps.build' &&
              build.status === 'succeeded' &&
              buildApp?.appId === args.appId &&
              buildRes?.versionId === args.versionId
            ) {
              buildJobId = build.id;
            }
          } catch {
            /* Build job may have been pruned; publish without linking a stale buildJobId. */
          }
        }
        const job = ctx.workspace.submit(
          ctx.owner,
          'apps.publish',
          {
            ...args,
            context: {
              conversationId: ctx.state.conversation!.id,
              messageId: ctx.state.userMessage!.id,
              ...(buildJobId ? { buildJobId } : {}),
            },
          },
          publishIdempotencyKey,
          ctx.context.lease.job.origin,
          ctx.context.lease.job.id,
        );
        recordQueuedApp(ctx.state, { jobId: job.id, kind: 'apps.publish', buildJobId });
        ctx.persist('publication_queued');
        return { result: { status: job.status, jobId: job.id } };
      },
    ),
  ];
}
