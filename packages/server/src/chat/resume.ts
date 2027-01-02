import { APP_BUILD_CONFIRM_WAIT_CODE } from '@briand/shared/personal-apps';
import { isRecord } from '@briand/shared/record-schema';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { chatTurnUserText, describeAppBuildStatusForResume, requestedAppChange } from './intent.js';
import type { BackgroundChatInput, ChatCheckpoint } from './types.js';

/** Builds the Pass-2 resume settlement prompt and whether research/mutation tools should be disabled. */
export function buildResumeContext(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  input: BackgroundChatInput;
  state: ChatCheckpoint;
  freshSaved: unknown[];
  hasAppContext?: boolean;
}): { finishing: boolean; resumeContext?: { draft?: string; settlementSummary: string } } {
  const { workspace, owner, input, state, freshSaved, hasAppContext } = params;
  const parentSetupNeeded = Object.values(state.saves ?? {})
    .map(save => save.outcome?.result)
    .filter(
      (res): res is { status: 'parent_setup_required'; message?: string } =>
        isRecord(res) && res.status === 'parent_setup_required',
    );
  const hasSettledSaves = Object.values(state.saves ?? {}).some(
    save =>
      save.outcome && (save.outcome.result as { status?: string } | undefined)?.status !== 'parent_setup_required',
  );
  const queuedBuilds = state.queuedApps ?? [];
  const buildOutcomes = state.appBuildOutcomes ?? [];
  const hasSettledBuilds = queuedBuilds.length > 0 || buildOutcomes.length > 0;
  const mediaCancelled = state.pendingMedia?.decision?.action === 'cancel';
  const finishing =
    Boolean(
      state.resumedFromWait || (typeof state.draft?.content === 'string' && state.draft.content.trim().length > 0),
    ) &&
    (hasSettledSaves || hasSettledBuilds || mediaCancelled) &&
    !parentSetupNeeded.length &&
    !state.pendingToolWait;

  const nbWrites = Object.values(state.notebookWrites ?? {});
  const rtWrites = Object.values(state.routineWrites ?? {});
  const completedNonSaveActions: string[] = [];
  if (nbWrites.length) {
    completedNonSaveActions.push(
      `Notebook updates (${nbWrites.map(w => (w.title ? `"${w.title}"` : w.pageContextId)).join(', ')})`,
    );
  }
  if (rtWrites.length) {
    completedNonSaveActions.push(`scheduled routine updates (${rtWrites.length})`);
  }
  if (state.generatedAttachments?.length) {
    completedNonSaveActions.push(
      `saved generated files (${state.generatedAttachments.map(a => a.filename).join(', ')})`,
    );
  }

  if (finishing) {
    const anyCommitted = freshSaved.some(
      item => isRecord(item) && (item.status === 'saved' || item.status === 'duplicate' || item.status === 'deleted'),
    );
    const parts: string[] = [];
    if (hasSettledSaves || hasSettledBuilds) {
      parts.push(
        anyCommitted
          ? 'Those records are now settled, as the verified outcomes above say. Report the saved/duplicate/skipped record outcomes separately from any app status. Do not look anything up again.'
          : 'The user chose not to save those proposed records. Keep your helpful findings and briefly confirm that nothing was saved. Do not look anything up again.',
      );
    }
    if (completedNonSaveActions.length) {
      parts.push(
        `Earlier in this turn you already completed: ${completedNonSaveActions.join('; ')}. Do not repeat or recreate those already-completed writes.`,
      );
    }
    if (mediaCancelled) {
      const kind = state.pendingMedia!.draft.kind;
      parts.push(
        `The user canceled the proposed ${kind} generation request. Nothing was sent outside the enclave and nothing was charged. Do not attempt to generate media again in this reply; briefly confirm the cancellation and offer to help with anything else.`,
      );
    }
    for (const build of queuedBuilds) {
      const liveJob = workspace.coordinator.jobs.get(owner, build.jobId);
      const liveStatus = liveJob?.status ?? 'queued';
      const buildOutcomePrompt =
        liveStatus === 'waiting_review' && liveJob?.error?.code === APP_BUILD_CONFIRM_WAIT_CODE
          ? 'note that an app build card is ready below for the user to review and start (do not claim it is already building)'
          : describeAppBuildStatusForResume(liveStatus, liveJob?.error?.message);
      parts.push(
        `App build status: ${liveStatus} (jobId: ${build.jobId}). ${buildOutcomePrompt} and refer to the app card for live status.`,
      );
    }
    for (const outcome of buildOutcomes) {
      if (outcome.status === 'skipped_dismissed') {
        parts.push('App build status: not started because the records required for the app were dismissed.');
      } else if (outcome.status === 'blocked_missing_modules') {
        parts.push(
          `App build status: waiting on user decision — ${outcome.reason ?? 'a required collection was not saved'}. Explain the missing dependency clearly and ask how the user would like to proceed.`,
        );
      } else {
        parts.push(
          `App build status: failed to queue (${outcome.reason ?? 'unexpected error'}). Make clear that the saved records are intact in the user’s wallet while the app build did not start.`,
        );
      }
    }
    if (
      anyCommitted &&
      !hasSettledBuilds &&
      requestedAppChange(chatTurnUserText(input, state), Boolean(hasAppContext), true)
    ) {
      parts.push(
        'The user’s original request also asked to build or update an app. Call app_build now over the newly saved collection(s) before writing your final reply.',
      );
    }
    return {
      finishing: true,
      resumeContext: {
        ...(state.draft?.content?.trim() ? { draft: state.draft.content } : {}),
        settlementSummary: parts.join(' '),
      },
    };
  }
  if (parentSetupNeeded.length) {
    return {
      finishing: false,
      resumeContext: {
        settlementSummary: `Access was granted, but saving could not proceed because a required parent record does not exist yet: ${parentSetupNeeded.map(p => p.message || 'Create or choose a parent record first.').join(' ')} Either call records_save with parent: { path, data } if the parent details were provided, or explain clearly what parent record is needed first.`,
      },
    };
  }
  if ((state.passes?.length ?? 0) > 0) {
    const completedPriorActions: string[] = [];
    if (hasSettledSaves) {
      completedPriorActions.push('previously saved/updated/deleted records (already in recordResults)');
    }
    completedPriorActions.push(...completedNonSaveActions);
    if (queuedBuilds.length) {
      completedPriorActions.push(`queued app builds (${queuedBuilds.map(b => b.jobId).join(', ')})`);
    }
    if (completedPriorActions.length) {
      return {
        finishing: false,
        resumeContext: {
          settlementSummary: `An earlier attempt of this turn already completed: ${completedPriorActions.join('; ')}. Do not repeat or recreate those already-completed writes; continue only with the remaining work and write your final reply.`,
        },
      };
    }
  }
  return { finishing: false };
}
