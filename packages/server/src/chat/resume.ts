import { isRecord } from '@briand/shared/record-schema';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { describeAppBuildStatusForResume, requestedAppChange } from './intent.js';
import type { BackgroundChatInput, ChatCheckpoint } from './types.js';

/** Builds the Pass-2 resume settlement prompt and whether research tools should be disabled. */
export function buildResumeContext(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  input: BackgroundChatInput;
  state: ChatCheckpoint;
  freshSaved: unknown[];
}): { finishing: boolean; resumeContext?: { draft?: string; settlementSummary: string } } {
  const { workspace, owner, input, state, freshSaved } = params;
  const proposalSettled = state.moduleProposal?.status === 'imported' && state.moduleProposal.resumedDone === true;
  const proposalUseExisting = state.moduleProposal?.status === 'use_existing';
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
  const settledAppBuilds = (state.pendingAppBuilds ?? []).filter(item => item.status !== 'pending');
  const finishing =
    Boolean(
      state.resumedFromWait || (typeof state.draft?.content === 'string' && state.draft.content.trim().length > 0),
    ) &&
    (hasSettledSaves || proposalSettled || settledAppBuilds.length > 0) &&
    !parentSetupNeeded.length;

  if (finishing) {
    let settledNote: string;
    if (proposalSettled) {
      const prop = state.moduleProposal!;
      const counts = prop.ingestionState?.counts;
      const verifiedSaved = counts?.saved ?? 0;
      const verifiedUnchanged = counts?.unchanged ?? 0;
      const verifiedDismissed = counts?.dismissed ?? 0;
      const verifiedBlocked = counts?.blocked ?? 0;
      const verifiedRejected = counts?.rejected ?? 0;
      const verifiedFailed = counts?.failed ?? 0;
      const outcomeSummary = counts
        ? `${verifiedSaved} saved, ${verifiedUnchanged} unchanged, ${verifiedDismissed} dismissed, ${verifiedBlocked} blocked due to missing or dismissed parent, ${verifiedRejected} rejected, ${verifiedFailed} failed`
        : 'no initial rows were staged';
      settledNote =
        verifiedSaved > 0 || verifiedUnchanged > 0
          ? `The private collection “${prop.draft.title}” (${prop.bundle.definition.module}) is now created and authorized. Verified initial batch outcome: ${outcomeSummary}. Report only these exact verified counts plainly (never claim dismissed, blocked, or failed records were saved) and offer to build a read-only comparison app over its ${prop.draft.types.map(t => t.name).join(', ')} paths (with sample data and no external data sources). Do not look anything up again.`
          : `The private collection “${prop.draft.title}” (${prop.bundle.definition.module}) is now created and authorized, and NO initial records were saved (${outcomeSummary}). State clearly that no records were saved yet and that the collection is ready whenever the user wants to add records. Do not claim any records were saved and do not look anything up again.`;
    } else {
      const anyCommitted = freshSaved.some(
        item => isRecord(item) && (item.status === 'saved' || item.status === 'duplicate' || item.status === 'deleted'),
      );
      const parts: string[] = [
        anyCommitted
          ? 'Those records are now settled, as the verified outcomes above say. Report the saved/duplicate/skipped record outcomes separately from any app status. Do not look anything up again and do not call records_save again.'
          : 'The user chose not to save those proposed records. Keep your helpful findings and briefly confirm that nothing was saved. Do not look anything up again and do not call records_save.',
      ];
      for (const build of settledAppBuilds) {
        if (build.status === 'queued' && build.jobId) {
          const liveJob = workspace.coordinator.jobs.get(owner, build.jobId);
          const liveStatus = liveJob?.status ?? 'queued';
          const buildOutcomePrompt = describeAppBuildStatusForResume(liveStatus, liveJob?.error?.message);
          parts.push(
            `App build status: ${liveStatus} (jobId: ${build.jobId}). Do NOT call app_build again for this request; ${buildOutcomePrompt} and refer to the app card for live status.`,
          );
        } else if (build.status === 'skipped_dismissed') {
          parts.push(
            'App build status: not started because the records required for the app were dismissed. Do not call app_build.',
          );
        } else if (build.status === 'blocked_missing_modules') {
          parts.push(
            `App build status: waiting on user decision — ${build.failureReason ?? 'a required collection was not saved'}. Explain the missing dependency clearly and ask how the user would like to proceed; do not call app_build yet.`,
          );
        } else if (build.status === 'failed') {
          parts.push(
            `App build status: failed to queue (${build.failureReason ?? 'unexpected error'}). Make clear that the saved records are intact in the user’s wallet while the app build did not start.`,
          );
        }
      }
      if (
        anyCommitted &&
        !settledAppBuilds.length &&
        !state.queuedApps?.length &&
        requestedAppChange(input.text, false, true)
      ) {
        parts.push(
          'The user’s original request also asked to build an app. Call app_build now over the newly saved collection(s) before writing your final reply.',
        );
      }
      settledNote = parts.join(' ');
    }
    return {
      finishing: true,
      resumeContext: {
        ...(state.draft?.content?.trim() ? { draft: state.draft.content } : {}),
        settlementSummary: settledNote,
      },
    };
  }
  if (proposalUseExisting && state.moduleProposal?.selectedExistingModule) {
    return {
      finishing: false,
      resumeContext: {
        settlementSummary: `Instead of creating a new collection, use the user’s existing collection ${state.moduleProposal.selectedExistingModule} to finish the request.`,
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
  return { finishing: false };
}
