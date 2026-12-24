import { createHash } from 'node:crypto';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { appModuleSelectionIssue, MAX_APP_REQUEST_LENGTH } from '@briand/shared/personal-apps';
import { canonicalJson, isRecord } from '@briand/shared/record-schema';
import type { InferenceTool } from '../../inference.js';
import { requestedAppChange, requestedPublication } from '../intent.js';
import {
  type ChatCheckpoint,
  type ChatSaveEntry,
  type ChatTurnContext,
  type DeferredAppBuild,
  type QueuedAppEntry,
  defineChatTool,
} from '../types.js';

const SELF_ADVICE_RE =
  /^\s*(?:(?:how|why|what|when|where|which|who)\s+(?:should|can|could|would|do|did|will)\s+i\b|(?:should|do|would)\s+i\b)/i;
const NEGATED_CLAUSE_RE = /^(?:please\s+)?(?:do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to)\b/i;
const SAVE_PREFIX_RE =
  /^(?:(?:please|also|now|first)\s+)*(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)(?:\s+(?:for\s+)?you)?\s+to|(?:can|could|would|will)\s+(?:you|we)(?:\s+please)?|let['’]s|we\s+should)\s+)?(?:(?:please|first)\s+)*(?:go\s+ahead\s+and\s+)?/i;
const CLAUSE_SPLIT_RE =
  /(?:[.!?;]+|\s*,\s*|\s+\b(?:and|then|but)\b\s+(?=(?:please\s+|first\s+)?(?:(?:i(?:['’]d|\s+would)?\s+(?:like|love|want|need)|(?:can|could|would|will)\s+(?:you|we)|let['’]s|we\s+should|go\s+ahead\s+and|do\s+not|don['’]t|never|avoid|skip|no\s+need\s+to|save|remember|record|log|store|add|track|watch|follow|keep\s+track|bookmark|catalog(?:ue)?|schedule|put|create|make|build|generate|design|turn|convert|craft|spin\s+up|update|edit|revise|redesign|improve|remove|change|fix|refresh|rebuild|modify|upgrade|extend|explain|tell|show|find|search|look\s+up|check|keep|use|switch|set|rename|mark|delete)\b)))/i;
const UI_FEATURE_OBJECT_PAT =
  '(?:(?:pie|bar|line|area|donut|doughnut|scatter|sparkline)?\\s*charts?|graphs?|plots?|(?:search|filter|progress|nav|status|side)\\s+bars?|(?:calendar|data|card|photo)?\\s*grids?|(?:map|weekly|daily|monthly|agenda|timeline|kanban|board|grid|list|table|calendar|card|split|compact|detail)\\s+views?|views?|filters?|breakdowns?|summaries|summary|toggles?|columns?|tabs?|editors?|lists?|tables?|forms?|widgets?|cards?|(?:dark|light)\\s+mode|themes?|buttons?|(?:countdown\\s+)?timers?|counters?|sidebars?|drawers?|modals?|panels?|toolbars?|tooltips?|dropdowns?|sorting|sort|search|pagination|badges?|exports?)';
const UI_NOUN_PAT =
  '(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|dashboard|dashboards|tracker|trackers|board|boards|website|websites|tool|tools|viewer|viewers|workspace|workspaces|explorer|explorers|visualizer|visualizers|portal|portals|ui|uis|interface|interfaces|views?|charts?|graphs?|plots?|progress\\s+bars?|bars?|grids?|filters?|breakdowns?|summaries|summary|toggles?|columns?|rows?|tabs?|editors?|lists?|tables?|forms?|widgets?|buttons?|timers?|counters?|modes?|themes?|cards?|badges?|banners?|headers?|footers?|sidebars?|drawers?|modals?|dialogs?|popups?|panels?|pages?|screens?|sections?|layouts?|toolbars?|tooltips?|menus?|dropdowns?|pickers?|selectors?|sliders?|inputs?|checkboxes?|switches?|icons?|maps?|calendars?|agendas?|planners?|galleries|gallery|showcases?|managers?|organizers?|sorting|sort|search|pagination|navigation|export|exports|import|imports|preview|previews)';
const RECORD_NOUN_PAT =
  '(?:event|events|task|tasks|todo|todos|to-do|to-dos|reminder|reminders|note|notes|bookmark|bookmarks|expense|expenses|receipt|receipts|recipe|recipes|contact|contacts|goal|goals|habit|habits|bill|bills|place|places|workout|workouts|run|runs|watchlist|watchlists|entry|entries|record|records|stock|stocks|ticker|tickers|holdings?|positions?|transactions?|payments?|appointments?|meetings?)';
const UI_FEATURE_ADD_RE = new RegExp(
  `^(?:add|put)\\s+(?:me\\s+|us\\s+)?(?:(?:a|an|the|some)\\s+)?(?:[\\w-]+\\s+){0,3}${UI_FEATURE_OBJECT_PAT}(?=\\s*(?:$|[.!?,;]|(?:to|in|into|on|under|for|by|with|that|which|at|above|below|next|and)\\b))`,
  'i',
);
const UI_STATE_REMEMBER_RE = new RegExp(
  `^remember\\s+(?:(?:the|this|that|my|our)\\s+)?(?:(?:last|current|active|selected|previous|chosen|preferred|default|open|expanded|collapsed)\\s+){0,3}(?:${UI_FEATURE_OBJECT_PAT}|state|selection|selections|sort\\s+order|scroll(?:\\s+position)?|zoom(?:\\s+level)?|layout|settings?)\\b`,
  'i',
);
const EXPLICIT_SAVE_VERB_RE =
  /^(?:save|remember|record|log|store|bookmark|catalog(?:ue)?|schedule)\b(?!\s+(?:the\s+|this\s+|that\s+|my\s+|our\s+)?(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|changes?|edits?|preview|version)\b)/i;
const COLLECTION_TARGET_RE =
  /\b(?:to|in|into|on|under)\s+(?:my|the|our)\s+(?:[\w-]+\s+){0,2}(?:watchlist|watchlists|calendar|events?|places?|bookmarks?|notes?|tasks?|todos?|to-dos?|reminders?|expenses?|receipts?|recipes?|contacts?|goals?|habits?|portfolio|holdings?|positions?|accounts?|collection|collections|wallet|dwn)\b(?!\s+(?:app|apps|dapp|dapps|micro-?apps?|micro-?dapps?|dashboard|tracker|viewer|website|workspace|interface|portal|preview|ui)\b)/i;
const MODIFIER_WORD_PAT =
  '(?:(?!(?:to|for|in|into|on|under|of|from|with|over|by|about|across|per|my|the|our|this|that)\\b)[\\w-]+\\s+)';
const ADD_CONCRETE_RECORD_RE = new RegExp(
  `^(?:add|put)\\s+(?:me\\s+|us\\s+)?(?:(?:a|an|some|the|my|our|new|\\d+)\\s+){0,3}${MODIFIER_WORD_PAT}{0,2}${RECORD_NOUN_PAT}\\b(?!\\s+${UI_NOUN_PAT}\\b)`,
  'i',
);
const NON_TICKER_ACRONYMS = new Set([
  'UI',
  'UX',
  'AI',
  'ML',
  'AR',
  'VR',
  'API',
  'URL',
  'URI',
  'CSS',
  'HTML',
  'JSON',
  'CSV',
  'PDF',
  'ICS',
  'SVG',
  'PNG',
  'JPG',
  'GIF',
  'XML',
  'YAML',
  'SQL',
  'KPI',
  'FAQ',
  'CTA',
  'TOC',
  'SEO',
  'RSS',
  'RTL',
  'LTR',
  'FAB',
  'NAV',
  'SSO',
  'MFA',
  'GPS',
  'QR',
  'ID',
  'RGB',
  'HEX',
  'OK',
  'AM',
  'PM',
  'UTC',
]);
const ADD_TICKERS_RE =
  /^[Aa]dd\s+(?:these\s+|the\s+)?(\$?[A-Z]{2,5}(?:\.[A-Z])?(?:\s*(?:,|and)\s*\$?[A-Z]{2,5}(?:\.[A-Z])?)*)(?:\s*(?:$|[.!?,;])|\s+(?:to|in|into|on|under|at|for|with)\b)/;
const TRACK_CONCRETE_RE =
  /^(?:(?:track|watch|keep\s+track(?:\s+of)?)\s+(?:(?:these|those|them|this|that|the\s+(?:above|following|new|stocks?|tickers?|events?|tasks?|items?|expenses?|bills?|links?))\b|.*:)|follow\s+(?:this|that|these|those|them|the\s+(?:stock|ticker|company|companies))\b|(?:track|watch|keep\s+track(?:\s+of)?)\b.+\b(?:to|in|into|on|under)\s+(?:my|the|our)\s+)/i;
const CREATE_RECORD_RE = new RegExp(
  `^(?:create|make)\\s+(?:me\\s+|us\\s+)?(?:(?:a|an|some|the|my|new|\\d+)\\s+){0,2}${MODIFIER_WORD_PAT}{0,2}${RECORD_NOUN_PAT}\\b(?!\\s+${UI_NOUN_PAT}\\b)`,
  'i',
);

function isAddTickersClause(action: string): boolean {
  const match = ADD_TICKERS_RE.exec(action);
  if (!match) return false;
  const symbols = match[1]!.match(/[A-Z]{2,5}(?:\.[A-Z])?/g) ?? [];
  return symbols.length > 0 && symbols.every(sym => !NON_TICKER_ACRONYMS.has(sym));
}

/**
 * Returns true only when an app build/revision turn also explicitly requested saving new records first,
 * ignoring UI feature clauses ("Add a pie chart.", "Build a task dashboard and add a progress bar.").
 */
export function requiresSaveBeforeBuild(text: string, isRevision: boolean): boolean {
  if (SELF_ADVICE_RE.test(text)) return false;
  for (const rawClause of text.split(CLAUSE_SPLIT_RE)) {
    const clause = rawClause.trim();
    if (!clause || NEGATED_CLAUSE_RE.test(clause)) continue;
    const action = clause.replace(SAVE_PREFIX_RE, '').trim();
    if (!action) continue;
    if (UI_STATE_REMEMBER_RE.test(action) || UI_FEATURE_ADD_RE.test(action)) continue;
    if (EXPLICIT_SAVE_VERB_RE.test(action)) return true;
    if (/^(?:add|put)\b/i.test(action) && COLLECTION_TARGET_RE.test(action)) return true;
    if (ADD_CONCRETE_RECORD_RE.test(action) || isAddTickersClause(action)) return true;
    if (requestedAppChange(clause, isRevision, false)) continue;
    if (TRACK_CONCRETE_RE.test(action)) return true;
    if (CREATE_RECORD_RE.test(action)) return true;
  }
  return false;
}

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

function recordQueuedApp(state: ChatCheckpoint, entry: QueuedAppEntry & { kind: 'apps.build' | 'apps.publish' }) {
  const list = (state.queuedApps ??= []);
  if (!list.some(item => item.jobId === entry.jobId)) list.push(entry);
}

async function hasAppBuildContext(ctx: ChatTurnContext): Promise<boolean> {
  if (summarizeSaves(ctx.state).committed.length > 0) return true;
  return (await ctx.getRecentModules()).length > 0 || ctx.hasHistoryAppBuilds;
}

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
  if (!requestedAppChange(ctx.input.text, Boolean(spec.appId), await hasAppBuildContext(ctx))) {
    return { status: 'no_app_requested', message: 'Offer an app if useful and wait for a request to build it.' };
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
  try {
    const job = ctx.workspace.submit(
      ctx.owner,
      'apps.build',
      {
        ...(spec.request !== undefined ? { request: spec.request } : {}),
        modules,
        ...(spec.writeModules !== undefined ? { writeModules: spec.writeModules } : {}),
        ...(spec.appId ? { appId: spec.appId } : {}),
        publish: spec.publish && requestedPublication(ctx.input.text),
        context: {
          conversationId: ctx.state.conversation!.id,
          messageId: ctx.state.userMessage!.id,
          module: modules[0],
        },
      },
      spec.idempotencyKey,
      ctx.context.lease.job.origin,
      ctx.context.lease.job.id,
    );
    recordQueuedApp(ctx.state, {
      jobId: job.id,
      kind: 'apps.build',
      ...(spec.appId ? { appId: spec.appId } : {}),
      modules,
    });
    ctx.persist('app_queued');
    return { status: job.status, jobId: job.id };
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
    if (requiresSaveBeforeBuild(ctx.input.text, Boolean(spec.appId))) {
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
  if (!requestedAppChange(ctx.input.text, Boolean(appId), await hasAppBuildContext(ctx))) {
    return {
      result: { status: 'no_app_requested', message: 'Offer an app if useful and wait for a request to build it.' },
    };
  }
  const explicitModules =
    Array.isArray(args.modules) && args.modules.length ? nonEmptyUniqueStrings(args.modules) : undefined;
  const writeModules = Array.isArray(args.writeModules) ? nonEmptyUniqueStrings(args.writeModules) : undefined;
  const reqText = typeof args.request === 'string' ? args.request.slice(0, MAX_APP_REQUEST_LENGTH) : undefined;
  const publish = args.publish === true && requestedPublication(ctx.input.text);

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
        publish,
      }),
    )
    .digest('hex')
    .slice(0, 16);

  if (ctx.state.deferredAppBuilds?.some(item => item.id === intentId)) {
    return {
      result: {
        status: 'deferred_until_saved',
        intentId,
        message: 'This app build will start automatically once the pending saves are approved.',
      },
    };
  }
  // Plain (appId, sorted modules) dedupe against builds already queued BEFORE this pass started.
  if (ctx.state.resumedFromWait && priorQueuedCount > 0) {
    const targetKey = explicitModules ? moduleKey(appId, explicitModules) : undefined;
    const priorQueued = (ctx.state.queuedApps ?? [])
      .slice(0, priorQueuedCount)
      .find(
        item =>
          item.kind !== 'apps.publish' &&
          item.appId === appId &&
          (!targetKey || moduleKey(item.appId, item.modules) === targetKey),
      );
    if (priorQueued) {
      return {
        result: {
          status: 'already_queued',
          jobId: priorQueued.jobId,
          job: ctx.workspace.coordinator.jobs.get(ctx.owner, priorQueued.jobId),
          message: 'This app build is already queued.',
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
    publish,
    idempotencyKey: `${ctx.context.lease.job.id}:app:${intentId}`,
  };

  const summary = summarizeSaves(ctx.state, explicitModules);
  if (summary.hasPending || (summary.relevantCount === 0 && requiresSaveBeforeBuild(ctx.input.text, Boolean(appId)))) {
    (ctx.state.deferredAppBuilds ??= []).push(spec);
    ctx.persist('app_build_deferred');
    return {
      result: {
        status: 'deferred_until_saved',
        intentId: spec.id,
        message: 'App build will start automatically once the requested records are saved.',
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

/** Builds personal micro-app tools (`apps_list`, `app_build`, `app_publish`), omitting `app_build` when requested. */
export function buildAppTools(ctx: ChatTurnContext, options?: { omitAppBuild?: boolean }): InferenceTool[] {
  const priorQueuedCount = (ctx.state.queuedApps ?? []).length;
  const tools: InferenceTool[] = [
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
  ];
  if (!options?.omitAppBuild) {
    tools.push(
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
        args => executeAppBuild(ctx, args, priorQueuedCount),
      ),
    );
  }
  tools.push(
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
          `${ctx.context.lease.job.id}:publish:${publishId}`,
          ctx.context.lease.job.origin,
          ctx.context.lease.job.id,
        );
        recordQueuedApp(ctx.state, { jobId: job.id, kind: 'apps.publish', buildJobId });
        ctx.persist('publication_queued');
        return { result: { status: job.status, jobId: job.id } };
      },
    ),
  );
  return tools;
}
