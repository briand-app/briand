import type { DirectoryModule } from '@briand/shared/module-directory';
import { appModuleSelectionIssue } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import { requestedAppChange, requestedPublication } from './intent.js';
import type { ChatCheckpoint, ChatSaveEntry, ChatTurnContext, PendingAppBuildIntent, QueuedAppEntry } from './types.js';

export interface SaveKeySummary {
  pendingKeys: string[];
  committedModules: string[];
  dismissedModules: string[];
  parentRequiredModules: string[];
  totalRecords: number;
}

export interface SubmitAppBuildResult {
  status: string;
  jobId?: string;
  job?: unknown;
  message?: string;
  missingModules?: string[];
}

export type SettledBuildSavesVerdict =
  | { outcome: 'ready'; resolvedModules: string[] }
  | { outcome: 'skipped_dismissed' }
  | { outcome: 'blocked_missing_modules'; missingModules: string[]; failureReason: string };

/** Returns all turn save entries except internal initial ingestion saves for module proposals. */
export function getNonProposalSaveEntries(state: Pick<ChatCheckpoint, 'saves'>): Array<[string, ChatSaveEntry]> {
  return Object.entries(state.saves ?? {}).filter(([key]) => !key.startsWith('proposal-initial:'));
}

/** Collects every distinct module URI referenced by a save entry's candidates or outcome records. */
export function saveEntryModules(save: Pick<ChatSaveEntry, 'input' | 'outcome'>): string[] {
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

/** Summarizes pending, committed, dismissed, and parent-blocked modules across a set of save keys. */
export function summarizeSaveKeys(state: Pick<ChatCheckpoint, 'saves'>, keys: readonly string[]): SaveKeySummary {
  const pendingKeys: string[] = [];
  const committedModules = new Set<string>();
  const dismissedModules = new Set<string>();
  const parentRequiredModules = new Set<string>();
  let totalRecords = 0;
  for (const key of keys) {
    const entry = state.saves?.[key];
    if (!entry) continue;
    if (!entry.outcome) {
      pendingKeys.push(key);
      continue;
    }
    const res = entry.outcome.result;
    if (isRecord(res) && res.status === 'parent_setup_required') {
      for (const mod of saveEntryModules(entry)) parentRequiredModules.add(mod);
      continue;
    }
    const recs = isRecord(res) && Array.isArray(res.records) ? res.records : [];
    for (const rec of recs) {
      if (!isRecord(rec)) continue;
      totalRecords++;
      const mod = typeof rec.module === 'string' ? rec.module : undefined;
      if (!mod) continue;
      if (rec.status === 'saved' || rec.status === 'duplicate') committedModules.add(mod);
      else if (rec.status === 'disabled') dismissedModules.add(mod);
    }
  }
  return {
    pendingKeys,
    committedModules: [...committedModules],
    dismissedModules: [...dismissedModules],
    parentRequiredModules: [...parentRequiredModules],
    totalRecords,
  };
}

/** Finds non-proposal save keys relevant to an app build's explicit modules (or all turn saves if omitted). */
export function findRelevantSaveKeys(
  state: Pick<ChatCheckpoint, 'saves'>,
  explicitModules?: readonly string[],
  existingKeys?: readonly string[],
): string[] {
  const entries = getNonProposalSaveEntries(state);
  if (!entries.length) return [];
  const keys = new Set<string>((existingKeys ?? []).filter(k => Boolean(state.saves?.[k])));
  if (explicitModules?.length) {
    const targetSet = new Set(explicitModules);
    for (const [k, entry] of entries) {
      const mods = saveEntryModules(entry);
      if (mods.some(m => targetSet.has(m))) keys.add(k);
    }
  } else if (keys.size === 0) {
    for (const [k] of entries) keys.add(k);
  }
  return [...keys];
}

/** Appends a queued app build or publish job entry once (deduplicated by `jobId`). */
export function recordQueuedApp(
  state: ChatCheckpoint,
  entry: QueuedAppEntry & { kind: 'apps.build' | 'apps.publish' },
): void {
  const list = (state.queuedApps ??= []);
  if (!list.some(item => item.jobId === entry.jobId)) {
    list.push(entry);
  }
}

/** Formats a comma-separated list of human-readable module labels from the directory. */
export function moduleLabelList(uris: readonly string[], dir: readonly DirectoryModule[]): string {
  return uris.map(uri => dir.find(entry => entry.bundle.definition.module === uri)?.bundle.label ?? uri).join(', ');
}

/** True when this turn or conversation already has saved collections or prior app builds as context. */
export async function hasAppBuildContext(ctx: ChatTurnContext): Promise<boolean> {
  const freshCommitted = summarizeSaveKeys(
    ctx.state,
    getNonProposalSaveEntries(ctx.state).map(([k]) => k),
  ).committedModules;
  if (freshCommitted.length > 0) return true;
  const recent = await ctx.getRecentModules();
  return recent.length > 0 || ctx.hasHistoryAppBuilds;
}

/** Validates modules and submits a pending `apps.build` job, mutating `intent` and persisting state. */
export async function submitAppBuildIntent(
  ctx: ChatTurnContext,
  intent: PendingAppBuildIntent,
  dir: readonly DirectoryModule[],
  resolvedModulesOverride?: string[],
): Promise<SubmitAppBuildResult> {
  if (intent.status === 'queued' && intent.jobId) {
    return {
      status: 'queued',
      jobId: intent.jobId,
      job: ctx.workspace.coordinator.jobs.get(ctx.owner, intent.jobId),
    };
  }
  const appCtx = await hasAppBuildContext(ctx);
  if (!requestedAppChange(ctx.input.text, Boolean(intent.appId), appCtx)) {
    intent.status = 'failed';
    intent.failureReason = 'No app build was requested.';
    ctx.persist('app_build_skipped');
    return {
      status: 'no_app_requested',
      message: 'Offer an app if useful and wait for a request to build it.',
    };
  }
  const modules = resolvedModulesOverride?.length
    ? [...new Set(resolvedModulesOverride)]
    : intent.explicitModules?.length
      ? [...new Set(intent.explicitModules)]
      : intent.saveKeys.length > 0
        ? summarizeSaveKeys(ctx.state, intent.saveKeys).committedModules
        : await ctx.getRecentModules();
  if (!modules.length) {
    intent.status = 'blocked_missing_modules';
    intent.failureReason = 'Choose a collection from the directory before building this app.';
    ctx.persist('app_build_blocked');
    return {
      status: 'choose_collection',
      message: 'Use module_directory to find the collection named by the user.',
    };
  }
  const bundles = dir.map(item => item.bundle);
  const chosen = bundles.filter(bundle => modules.includes(bundle.definition.module));
  if (chosen.length !== modules.length) {
    intent.status = 'blocked_missing_modules';
    intent.failureReason = 'One or more requested collections were not found in the directory.';
    ctx.persist('app_build_blocked');
    return { status: 'choose_collection', message: 'Choose a module from the directory.' };
  }
  const selectionIssue = appModuleSelectionIssue(chosen, bundles);
  if (selectionIssue) {
    intent.status = 'blocked_missing_modules';
    intent.failureReason = selectionIssue;
    ctx.persist('app_build_blocked');
    return { status: 'blocked_missing_modules', message: selectionIssue };
  }
  ctx.context.assertActive();
  const activeVariant =
    intent.modelVariant && ctx.workspace.microapps.resolveVariant(intent.modelVariant)
      ? intent.modelVariant
      : ctx.input.appModelVariant && ctx.workspace.microapps.resolveVariant(ctx.input.appModelVariant)
        ? ctx.input.appModelVariant
        : undefined;
  const publishAllowed = intent.publish === true && requestedPublication(ctx.input.text);
  try {
    const job = ctx.workspace.submit(
      ctx.owner,
      'apps.build',
      {
        ...(intent.request !== undefined ? { request: intent.request } : {}),
        modules,
        ...(intent.writeModules !== undefined ? { writeModules: intent.writeModules } : {}),
        ...(intent.appId ? { appId: intent.appId } : {}),
        ...(activeVariant ? { modelVariant: activeVariant } : {}),
        publish: publishAllowed,
        context: {
          conversationId: ctx.state.conversation!.id,
          messageId: ctx.state.userMessage!.id,
          module: modules[0],
        },
      },
      intent.idempotencyKey,
      ctx.context.lease.job.origin,
      ctx.context.lease.job.id,
    );
    intent.status = 'queued';
    intent.jobId = job.id;
    intent.resolvedModules = modules;
    intent.awaitEndOfPass = undefined;
    recordQueuedApp(ctx.state, { jobId: job.id, kind: 'apps.build' });
    ctx.persist('app_queued');
    return { status: job.status, jobId: job.id };
  } catch (error) {
    if (ctx.context.signal.aborted) throw error;
    intent.status = 'failed';
    intent.awaitEndOfPass = undefined;
    intent.failureReason = error instanceof Error ? error.message.slice(0, 300) : 'App build could not be queued.';
    ctx.persist('app_build_failed');
    return { status: 'failed', message: intent.failureReason };
  }
}

/** Evaluates settled save outcomes to determine whether a deferred app build can proceed, skip, or block. */
export function evaluateSettledBuildSaves(
  state: Pick<ChatCheckpoint, 'saves'>,
  explicitModules: string[] | undefined,
  relevantKeys: readonly string[],
  dir: readonly DirectoryModule[],
): SettledBuildSavesVerdict {
  const summary = summarizeSaveKeys(state, relevantKeys);
  if (summary.committedModules.length === 0) {
    if (summary.parentRequiredModules.length > 0) {
      return {
        outcome: 'blocked_missing_modules',
        missingModules: summary.parentRequiredModules,
        failureReason: `Required parent setup is still needed for ${moduleLabelList(summary.parentRequiredModules, dir)} before building the app.`,
      };
    }
    return { outcome: 'skipped_dismissed' };
  }
  if (explicitModules?.length) {
    const relevantByModule = new Map<string, { committed: boolean; hadSave: boolean; parentMissing: boolean }>();
    for (const mod of explicitModules) {
      relevantByModule.set(mod, {
        committed: summary.committedModules.includes(mod),
        hadSave: false,
        parentMissing: summary.parentRequiredModules.includes(mod),
      });
    }
    for (const key of relevantKeys) {
      const entry = state.saves?.[key];
      if (!entry) continue;
      for (const mod of saveEntryModules(entry)) {
        const info = relevantByModule.get(mod);
        if (info) info.hadSave = true;
      }
    }
    const missing = explicitModules.filter(mod => {
      const info = relevantByModule.get(mod);
      return Boolean(info && (info.parentMissing || (info.hadSave && !info.committed)));
    });
    if (missing.length > 0) {
      return {
        outcome: 'blocked_missing_modules',
        missingModules: missing,
        failureReason: `Skipped starting the app because ${moduleLabelList(missing, dir)} was not saved. Ask the user whether to save the missing collection or build with ${moduleLabelList(summary.committedModules, dir)} only.`,
      };
    }
  }
  return {
    outcome: 'ready',
    resolvedModules: explicitModules?.length ? explicitModules : summary.committedModules,
  };
}

/** Attaches newly created saves to pending app build intents and submits or settles any whose saves have completed. */
export async function reconcilePendingAppBuilds(
  ctx: ChatTurnContext,
  opts: { endOfPass: boolean; attachOnly?: boolean },
): Promise<void> {
  const pendingList = ctx.state.pendingAppBuilds ?? [];
  if (!pendingList.some(item => item.status === 'pending')) return;
  const dir = opts.attachOnly ? undefined : await ctx.getDirectory();
  for (const intent of pendingList) {
    if (intent.status !== 'pending') continue;
    const relevantKeys = findRelevantSaveKeys(ctx.state, intent.explicitModules, intent.saveKeys);
    intent.saveKeys = relevantKeys;
    const summary = summarizeSaveKeys(ctx.state, relevantKeys);
    if (opts.attachOnly) {
      if (relevantKeys.length > 0) intent.awaitEndOfPass = undefined;
      continue;
    }
    // Wait until every relevant save has settled.
    if (summary.pendingKeys.length > 0) {
      intent.awaitEndOfPass = undefined;
      continue;
    }
    if (relevantKeys.length > 0) {
      intent.awaitEndOfPass = undefined;
      const verdict = evaluateSettledBuildSaves(ctx.state, intent.explicitModules, relevantKeys, dir!);
      if (verdict.outcome === 'skipped_dismissed') {
        intent.status = 'skipped_dismissed';
        ctx.persist('app_build_reconciled');
        continue;
      }
      if (verdict.outcome === 'blocked_missing_modules') {
        intent.status = 'blocked_missing_modules';
        intent.missingModules = verdict.missingModules;
        intent.failureReason = verdict.failureReason;
        ctx.persist('app_build_blocked');
        continue;
      }
      await submitAppBuildIntent(ctx, intent, dir!, verdict.resolvedModules);
    } else if (opts.endOfPass) {
      intent.awaitEndOfPass = undefined;
      if (intent.requiresSave) {
        intent.status = 'blocked_missing_modules';
        if (intent.explicitModules?.length) intent.missingModules = [...intent.explicitModules];
        intent.failureReason =
          'No records were saved yet for this request. Save the requested records before building the app.';
        ctx.persist('app_build_blocked');
        continue;
      }
      await submitAppBuildIntent(ctx, intent, dir!);
    }
  }
  if (opts.attachOnly) ctx.persist('app_build_deferred');
}
