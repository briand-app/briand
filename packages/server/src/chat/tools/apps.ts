import { createHash } from 'node:crypto';
import { moduleTitle, type DirectoryModule } from '@briand/shared/module-directory';
import {
  APP_BUILD_CONFIRM_WAIT_CODE,
  appModuleSelectionIssue,
  MAX_APP_REQUEST_LENGTH,
  type AppBuildConfirmation,
} from '@briand/shared/personal-apps';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { InferenceTool } from '../../inference.js';
import { chatTurnUserText, negatedAppBuild, requiresSaveBeforeBuild } from '../intent.js';
import {
  type ChatCheckpoint,
  type ChatSaveEntry,
  type ChatTurnContext,
  type DeferredAppBuild,
  type QueuedAppEntry,
  defineChatTool,
} from '../types.js';

export { requiresSaveBeforeBuild };

const nonEmptyUniqueStrings = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((m): m is string => typeof m === 'string' && m.trim().length > 0))] : [];

const moduleKey = (appId: string | undefined, modules: readonly string[] | undefined): string =>
  `${appId ?? ''}\0${[...(modules ?? [])].sort().join(',')}`;

function saveEntryModules(save: Pick<ChatSaveEntry, 'input' | 'outcome'>): string[] {
  const fromCandidates = (save.input.candidates ?? [])
    .map(c => c.module)
    .filter((m): m is string => typeof m === 'string' && m.length > 0);
  const fromOutcome =
    isRecord(save.outcome?.result) && Array.isArray(save.outcome.result.records)
      ? (save.outcome.result.records as Array<{ module?: unknown }>)
          .map(r => r?.module)
          .filter((m): m is string => typeof m === 'string' && m.length > 0)
      : [];
  return [...new Set([...fromCandidates, ...fromOutcome])];
}

function summarizeSaves(state: Pick<ChatCheckpoint, 'saves'>, explicitModules?: readonly string[]) {
  const entries = Object.entries(state.saves ?? {});
  const targetSet = explicitModules?.length ? new Set(explicitModules) : undefined;
  const relevantEntries = targetSet
    ? entries.filter(([, entry]) => saveEntryModules(entry).some(m => targetSet.has(m)))
    : entries;
  const pending: string[] = [];
  const committed = new Set<string>();
  const parentRequired = new Set<string>();
  const attempted = new Set<string>();
  for (const [key, entry] of relevantEntries) {
    for (const mod of saveEntryModules(entry)) attempted.add(mod);
    if (!entry.outcome) {
      pending.push(key);
      continue;
    }
    const res = entry.outcome.result;
    if (isRecord(res) && res.status === 'parent_setup_required') {
      for (const mod of saveEntryModules(entry)) parentRequired.add(mod);
      continue;
    }
    const recs = isRecord(res) && Array.isArray(res.records) ? res.records : [];
    for (const rec of recs) {
      if (isRecord(rec) && typeof rec.module === 'string' && (rec.status === 'saved' || rec.status === 'duplicate')) {
        committed.add(rec.module);
      }
    }
  }
  return {
    relevantCount: relevantEntries.length,
    hasPending: pending.length > 0,
    committed: [...committed],
    parentRequired: [...parentRequired],
    attempted,
  };
}

function moduleLabels(uris: readonly string[], dir: readonly DirectoryModule[]): string {
  return uris.map(uri => dir.find(entry => entry.bundle.definition.module === uri)?.bundle.label ?? uri).join(', ');
}

function recordQueuedApp(state: ChatCheckpoint, entry: QueuedAppEntry & { kind: 'apps.build' }) {
  const list = (state.queuedApps ??= []);
  if (!list.some(item => item.jobId === entry.jobId)) list.push(entry);
}

const APP_DECLINED_RESULT = {
  status: 'app_declined',
  message: 'The user asked not to build or update an app in this turn. Do not call app_build again.',
} as const;

const appTurnText = (ctx: ChatTurnContext): string => chatTurnUserText(ctx.input, ctx.state);

function evaluateSettledSaves(
  summary: ReturnType<typeof summarizeSaves>,
  explicitModules: readonly string[] | undefined,
  dir: readonly DirectoryModule[],
):
  | { outcome: 'ready'; modules: string[] }
  | { outcome: 'skipped_dismissed' }
  | { outcome: 'blocked_missing_modules'; missingModules: string[]; reason: string } {
  if (summary.committed.length === 0) {
    if (summary.parentRequired.length > 0) {
      return {
        outcome: 'blocked_missing_modules',
        missingModules: summary.parentRequired,
        reason: `Required parent setup is still needed for ${moduleLabels(summary.parentRequired, dir)} before building the app.`,
      };
    }
    return { outcome: 'skipped_dismissed' };
  }
  if (explicitModules?.length) {
    const missing = explicitModules.filter(
      mod => summary.parentRequired.includes(mod) || (summary.attempted.has(mod) && !summary.committed.includes(mod)),
    );
    if (missing.length > 0) {
      return {
        outcome: 'blocked_missing_modules',
        missingModules: missing,
        reason: `Skipped starting the app because ${moduleLabels(missing, dir)} was not saved. Ask the user whether to save the missing collection or build with ${moduleLabels(summary.committed, dir)} only.`,
      };
    }
  }
  return { outcome: 'ready', modules: explicitModules?.length ? [...explicitModules] : summary.committed };
}

async function submitAppBuild(
  ctx: ChatTurnContext,
  spec: DeferredAppBuild,
  dir: readonly DirectoryModule[],
  modulesOverride?: string[],
): Promise<{ status: string; jobId?: string; message?: string }> {
  if (negatedAppBuild(appTurnText(ctx))) {
    return APP_DECLINED_RESULT;
  }
  const modules = modulesOverride?.length
    ? [...new Set(modulesOverride)]
    : spec.explicitModules?.length
      ? [...new Set(spec.explicitModules)]
      : summarizeSaves(ctx.state).committed.length
        ? summarizeSaves(ctx.state).committed
        : await ctx.getRecentModules();
  if (!modules.length) {
    return { status: 'choose_collection', message: 'Use module_directory to find the collection named by the user.' };
  }
  const bundles = dir.map(item => item.bundle);
  const chosen = bundles.filter(bundle => modules.includes(bundle.definition.module));
  if (chosen.length !== modules.length) {
    return { status: 'choose_collection', message: 'Choose a module from the directory.' };
  }
  const selectionIssue = appModuleSelectionIssue(chosen, bundles);
  if (selectionIssue) return { status: 'blocked_missing_modules', message: selectionIssue };

  ctx.context.assertActive();
  const moduleLabels = modules
    .map(uri => {
      const bundle = chosen.find(b => b.definition.module === uri);
      return (bundle ? moduleTitle(bundle) : uri).slice(0, 60);
    })
    .slice(0, 12);
  const confirmBuild: AppBuildConfirmation = {
    request: spec.request ?? '',
    modules,
    moduleLabels,
    ...(spec.writeModules !== undefined ? { writeModules: spec.writeModules } : {}),
    ...(spec.appId ? { appId: spec.appId } : {}),
  };
  try {
    const job = ctx.workspace.submit(
      ctx.owner,
      'apps.build',
      {
        ...(spec.request !== undefined ? { request: spec.request } : {}),
        modules,
        ...(spec.writeModules !== undefined ? { writeModules: spec.writeModules } : {}),
        ...(spec.appId ? { appId: spec.appId } : {}),
        requireConfirmation: true,
        context: {
          conversationId: ctx.state.conversation!.id,
          messageId: ctx.state.userMessage!.id,
          module: modules[0],
        },
      },
      spec.idempotencyKey,
      ctx.context.lease.job.origin,
      ctx.context.lease.job.id,
      {
        status: 'waiting_review',
        code: APP_BUILD_CONFIRM_WAIT_CODE,
        stage: 'awaiting_build_confirmation',
        message: spec.appId
          ? 'Review the proposed app changes before updating.'
          : 'Review the proposed app before building.',
        result: { confirmBuild, ...(spec.appId ? { appId: spec.appId } : {}) },
        checkpoint: { moduleLabels },
      },
    );
    recordQueuedApp(ctx.state, {
      jobId: job.id,
      kind: 'apps.build',
      ...(spec.appId ? { appId: spec.appId } : {}),
      modules,
    });
    ctx.persist('app_queued');
    return {
      status: 'awaiting_confirmation',
      jobId: job.id,
      message:
        'Staged an inline app confirmation card for the user to review, edit if needed, and start the build. Do not claim the build has already started; tell the user to review and click Build on the card.',
    };
  } catch (error) {
    if (ctx.context.signal.aborted) throw error;
    const reason = error instanceof Error ? error.message.slice(0, 300) : 'App build could not be queued.';
    (ctx.state.appBuildOutcomes ??= []).push({
      status: 'failed',
      ...(spec.appId ? { appId: spec.appId } : {}),
      reason,
    });
    ctx.persist('app_build_failed');
    return { status: 'failed', message: reason };
  }
}

/** Submits any deferred app builds whose relevant saves have settled (or records dismissal/missing-module outcomes). */
export async function submitSettledAppBuilds(ctx: ChatTurnContext, opts: { endOfPass: boolean }): Promise<void> {
  const deferred = ctx.state.deferredAppBuilds;
  if (!deferred?.length) return;
  const dir = await ctx.getDirectory();
  const remaining: DeferredAppBuild[] = [];
  for (const spec of deferred) {
    const summary = summarizeSaves(ctx.state, spec.explicitModules);
    if (summary.hasPending) {
      remaining.push(spec);
      continue;
    }
    if (summary.relevantCount > 0) {
      const verdict = evaluateSettledSaves(summary, spec.explicitModules, dir);
      if (verdict.outcome === 'ready') {
        await submitAppBuild(ctx, spec, dir, verdict.modules);
      } else {
        (ctx.state.appBuildOutcomes ??= []).push({
          status: verdict.outcome,
          ...(spec.appId ? { appId: spec.appId } : {}),
          ...(verdict.outcome === 'blocked_missing_modules'
            ? { missingModules: verdict.missingModules, reason: verdict.reason }
            : {}),
        });
      }
      continue;
    }
    if (!opts.endOfPass) {
      remaining.push(spec);
      continue;
    }
    if (requiresSaveBeforeBuild(appTurnText(ctx), Boolean(spec.appId))) {
      (ctx.state.appBuildOutcomes ??= []).push({
        status: 'blocked_missing_modules',
        ...(spec.appId ? { appId: spec.appId } : {}),
        ...(spec.explicitModules?.length ? { missingModules: [...spec.explicitModules] } : {}),
        reason: 'No records were saved yet for this request. Save the requested records before building the app.',
      });
    } else {
      await submitAppBuild(ctx, spec, dir);
    }
  }
  ctx.state.deferredAppBuilds = remaining.length ? remaining : undefined;
  ctx.persist('app_build_reconciled');
}

async function executeAppBuild(
  ctx: ChatTurnContext,
  args: Record<string, unknown>,
  priorQueuedCount: number,
): Promise<{ result: unknown }> {
  const appId = typeof args.appId === 'string' && args.appId.trim() ? args.appId.trim() : undefined;
  const turnText = appTurnText(ctx);
  if (negatedAppBuild(turnText)) {
    return { result: APP_DECLINED_RESULT };
  }
  const writeModules = Array.isArray(args.writeModules) ? nonEmptyUniqueStrings(args.writeModules) : undefined;
  const rawModules =
    Array.isArray(args.modules) && args.modules.length ? nonEmptyUniqueStrings(args.modules) : undefined;
  const explicitModules = rawModules?.length ? rawModules : writeModules?.length ? writeModules : undefined;
  const reqText = typeof args.request === 'string' ? args.request.slice(0, MAX_APP_REQUEST_LENGTH) : undefined;

  const dir = await ctx.getDirectory();
  if (explicitModules?.length) {
    const bundles = dir.map(item => item.bundle);
    const chosen = bundles.filter(bundle => explicitModules.includes(bundle.definition.module));
    if (chosen.length !== explicitModules.length) {
      return { result: { status: 'choose_collection', message: 'Choose a module from the directory.' } };
    }
    const selectionIssue = appModuleSelectionIssue(chosen, bundles);
    if (selectionIssue) return { result: { status: 'choose_collection', message: selectionIssue } };
  }

  const intentId = createHash('sha256')
    .update(
      canonicalJson({
        request: reqText ?? '',
        explicitModules: explicitModules ? [...explicitModules].sort() : null,
        writeModules: writeModules ? [...writeModules].sort() : null,
        appId: appId ?? null,
      }),
    )
    .digest('hex')
    .slice(0, 16);

  if (ctx.state.deferredAppBuilds?.some(item => item.id === intentId)) {
    return {
      result: {
        status: 'deferred_until_saved',
        intentId,
        message: 'An app build confirmation card will appear once the pending saves are approved.',
      },
    };
  }
  // Plain (appId, sorted modules) dedupe against builds already queued BEFORE this pass started.
  if (ctx.state.resumedFromWait && priorQueuedCount > 0) {
    const targetKey = explicitModules ? moduleKey(appId, explicitModules) : undefined;
    const priorQueued = (ctx.state.queuedApps ?? [])
      .slice(0, priorQueuedCount)
      .find(item => item.appId === appId && (!targetKey || moduleKey(item.appId, item.modules) === targetKey));
    if (priorQueued) {
      return {
        result: {
          status: 'already_queued',
          jobId: priorQueued.jobId,
          job: ctx.workspace.coordinator.jobs.get(ctx.owner, priorQueued.jobId),
          message: 'This app build is already staged or queued.',
        },
      };
    }
  }

  const spec: DeferredAppBuild = {
    id: intentId,
    ...(reqText !== undefined ? { request: reqText } : {}),
    ...(explicitModules ? { explicitModules } : {}),
    ...(writeModules !== undefined ? { writeModules } : {}),
    ...(appId ? { appId } : {}),
    idempotencyKey: `${ctx.context.lease.job.id}:app:${intentId}`,
  };

  const summary = summarizeSaves(ctx.state, explicitModules);
  if (summary.hasPending || (summary.relevantCount === 0 && requiresSaveBeforeBuild(turnText, Boolean(appId)))) {
    (ctx.state.deferredAppBuilds ??= []).push(spec);
    ctx.persist('app_build_deferred');
    return {
      result: {
        status: 'deferred_until_saved',
        intentId: spec.id,
        message: 'An app build confirmation card will appear once the requested records are saved.',
      },
    };
  }
  if (summary.relevantCount > 0) {
    const verdict = evaluateSettledSaves(summary, explicitModules, dir);
    if (verdict.outcome !== 'ready') {
      (ctx.state.appBuildOutcomes ??= []).push({
        status: verdict.outcome,
        ...(appId ? { appId } : {}),
        ...(verdict.outcome === 'blocked_missing_modules'
          ? { missingModules: verdict.missingModules, reason: verdict.reason }
          : {}),
      });
      ctx.persist('app_build_reconciled');
      return {
        result:
          verdict.outcome === 'skipped_dismissed'
            ? {
                status: 'skipped_dismissed',
                message: 'The relevant records were not saved, so no app build was started.',
              }
            : { status: 'blocked_missing_modules', missingModules: verdict.missingModules, message: verdict.reason },
      };
    }
    return { result: await submitAppBuild(ctx, spec, dir, verdict.modules) };
  }
  return { result: await submitAppBuild(ctx, spec, dir) };
}

/** Builds personal micro-app tools (`apps_list`, `app_build`), omitting `app_build` when requested. */
export function buildAppTools(ctx: ChatTurnContext, options?: { omitAppBuild?: boolean }): InferenceTool[] {
  const priorQueuedCount = (ctx.state.queuedApps ?? []).length;
  const tools: InferenceTool[] = [
    defineChatTool('apps_list', 'List the user’s personal apps and their current version IDs.', {}, [], async () => {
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
          })),
        },
      };
    }),
  ];
  if (!options?.omitAppBuild) {
    tools.push(
      defineChatTool(
        'app_build',
        'Build a personal app preview that helps the user accomplish a task with their selected collections. The builder can choose the task from the module definitions. Pass any specific requirements the user gave in request. Omit modules to reuse the last confirmed save. Omit writeModules to let the builder choose the minimum access its workflow needs. Use [] if the user wants a read-only app. The app requests access when its user connects a wallet.',
        {
          request: { type: 'string', maxLength: MAX_APP_REQUEST_LENGTH },
          modules: { type: 'array', minItems: 1, items: { type: 'string' } },
          writeModules: { type: 'array', items: { type: 'string' } },
          appId: { type: 'string' },
        },
        [],
        args => executeAppBuild(ctx, args, priorQueuedCount),
      ),
    );
  }
  return tools;
}
