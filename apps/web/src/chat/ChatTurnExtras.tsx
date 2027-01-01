import { Fragment } from 'react';
import { ArrowRight, Flag, Inbox, LoaderCircle, Pencil, RotateCcw, Wallet } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import { ApiError, extractEntitlementErrorDetails } from '../api';
import { backgroundApi } from '../background-client';
import { JobAccessPrompt, waitsForWallet } from '../inbox/JobAccessCard';
import { ReviewRequest } from '../inbox/ReviewRequest';
import { turnStep } from '../job-progress';
import { BriandMark } from '../shared/BriandMark';
import { MarkdownContent } from '../shared/markdown';
import { errorText, isEntitlementErrorCode } from '../shared/ui';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { buildJobFailureContext } from '../trace-bundle';
import { ChatThinking } from './ChatThinking';
import MediaApprovalCard, { jobPendingMedia } from './MediaApprovalCard';
import { shouldRenderConversationWorkJob } from './media-helpers';
import { MessageSources } from './MessageSources';
import TurnPlanCard, { jobPlanPreview } from './TurnPlanCard';
import type { FailedTurnState } from './types';

function FailedTurnBanner({
  app,
  job,
  failedTurn,
}: {
  app: WorkspaceAppState;
  job?: BackgroundJob;
  failedTurn?: FailedTurnState;
}) {
  const { data, nav, session, chat } = app;
  const jobUserMsg = job && isRecord(job.progress?.userMessage) ? job.progress.userMessage : undefined;
  const target = [...chat.shownMessages]
    .reverse()
    .find(
      m =>
        m.role === 'user' &&
        (job
          ? (typeof jobUserMsg?.id === 'string' && m.id === jobUserMsg.id) || m.logicalId === `${job.id}-user`
          : (Boolean(failedTurn?.messageId) && m.id === failedTurn?.messageId) ||
            (Boolean(failedTurn?.logicalId) && m.logicalId === failedTurn?.logicalId)),
    );
  const isError = Boolean(job || failedTurn?.reason === 'failed');
  const errorCode = job ? job.error?.code : failedTurn?.errorCode;
  const failureText = job
    ? errorText(
        new ApiError(
          job.error?.message || 'Briand could not finish this reply.',
          500,
          [],
          job.error?.code,
          extractEntitlementErrorDetails(job.error),
        ),
      )
    : failedTurn?.error || 'Briand could not finish this reply.';
  const canEdit = job ? chat.canManageChatTurns && Boolean(target) : true;

  return (
    <div className={`turn-feedback${isError ? ' is-error' : ''}`} role={isError ? 'alert' : undefined}>
      <span>{isError ? failureText : 'Stopped before finishing.'}</span>
      <div className="turn-feedback-actions">
        {isError && isEntitlementErrorCode(errorCode) && (
          <button type="button" className="button primary small" onClick={() => nav.navigate('settings')}>
            Open Plan &amp; Usage
          </button>
        )}
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            if (job) {
              void backgroundApi(`/jobs/${encodeURIComponent(job.id)}/retry`, { method: 'POST' })
                .then(() => data.backgroundWork.reload())
                .catch(err => session.setAppError(err));
              return;
            }
            if (!failedTurn) return;
            const retryOptions = failedTurn.hasDraftAttachments ? { retryDraftAttachments: true } : undefined;
            if (target) void chat.resubmitEdited(target, failedTurn.text, failedTurn.attachments, retryOptions);
            else {
              chat.setFailedTurn(null);
              void chat.send(undefined, failedTurn.text, failedTurn.attachments, retryOptions);
            }
          }}
        >
          <RotateCcw size={13} /> Retry
        </button>
        {isError && session.browser.did && Boolean(chat.current) && (
          <button
            type="button"
            className="button secondary small"
            onClick={() => {
              const conv = chat.current;
              if (!conv) return;
              const conversationScope = {
                scope: { kind: 'conversation' as const, conversationId: conv.id },
                conversation: conv,
                messages: [...chat.messages],
              };
              chat.setFeedbackModal(
                job
                  ? {
                      ...conversationScope,
                      rating: 'down',
                      source: 'turn_error',
                      targetMessageId: target?.id,
                      targetTraceId: job.id,
                      failure: buildJobFailureContext(job, {
                        source: 'chat-job',
                        errorMessage: failureText,
                        promptPreview: target?.content,
                      }),
                    }
                  : {
                      ...conversationScope,
                      rating: 'down',
                      source: 'turn_error',
                      targetMessageId: target?.id ?? failedTurn?.messageId,
                      targetTraceId: failedTurn?.jobId,
                      failure: {
                        source: 'chat-turn',
                        ...(failedTurn?.jobId ? { jobId: failedTurn.jobId } : {}),
                        ...(failedTurn?.errorCode ? { errorCode: failedTurn.errorCode } : {}),
                        errorMessage: failureText,
                        ...(failedTurn?.text ? { promptPreview: failedTurn.text.slice(0, 400) } : {}),
                        occurredAt: failedTurn?.createdAt ?? new Date().toISOString(),
                      },
                    },
              );
            }}
          >
            <Flag size={13} /> Report issue
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            className="button secondary small"
            onClick={() => {
              if (target) {
                chat.setEditingMessageId(target.id);
                chat.setEditingDraft(target.content);
              } else if (failedTurn) {
                chat.setDraft(failedTurn.text);
                chat.composerRef.current?.focus();
                chat.setFailedTurn(null);
              }
            }}
          >
            <Pencil size={13} /> Edit prompt
          </button>
        )}
        {!job && isError && chat.selected && (
          <button
            type="button"
            className="button secondary small"
            onClick={() => void chat.selectConversation(chat.selected!, true)}
          >
            Reload
          </button>
        )}
      </div>
    </div>
  );
}

function WaitingTurnItem({
  app,
  job,
  onReviewsDecided,
}: {
  app: WorkspaceAppState;
  job: BackgroundJob;
  onReviewsDecided: () => void;
}) {
  const { data, nav, session, chat } = app;
  const jobReviews = data.pendingReviews.reviews.filter(review => review.jobId === job.id);
  const hasFinalReply = chat.shownMessages.some(
    message =>
      message.role === 'assistant' && (message.logicalId === `${job.id}-assistant` || message.runId === job.id),
  );
  const draftText =
    !hasFinalReply && typeof job.progress?.draftText === 'string' && job.progress.draftText.trim()
      ? job.progress.draftText
      : undefined;

  let waitCard = (
    <button className="live-activity" onClick={() => nav.openActivity(job.id)}>
      {job.status === 'waiting_permission' ? <Wallet size={15} /> : <Inbox size={15} />}
      <span>{job.status === 'waiting_permission' ? 'Review wallet access' : 'Review this save'}</span>
      <ArrowRight size={15} />
    </button>
  );
  if (waitsForWallet(job)) {
    waitCard = (
      <JobAccessPrompt
        job={job}
        reason={chat.lastAsked ? { said: chat.lastAsked } : undefined}
        onChange={data.backgroundWork.reload}
      />
    );
  } else if (jobPlanPreview(job)) {
    waitCard = <TurnPlanCard job={job} onChanged={data.backgroundWork.reload} />;
  } else if (jobPendingMedia(job)) {
    waitCard = (
      <MediaApprovalCard
        job={job}
        plan={app.usage.plan}
        onChanged={() => {
          data.backgroundWork.reload();
          void chat.refreshConversation();
          void app.usage.refresh({ force: true });
        }}
      />
    );
  } else if (jobReviews.length) {
    waitCard = <ReviewRequest inChat reviews={jobReviews} onDecided={onReviewsDecided} />;
  } else if (job.status === 'waiting_review' && session.backgroundConnection.phase === 'connecting') {
    waitCard = (
      <span className="live-activity" role="status">
        <LoaderCircle size={15} className="spin" />
        <span>Loading your review…</span>
      </span>
    );
  }

  return (
    <Fragment>
      {draftText && (
        <article className="message message-assistant" aria-label="Briand">
          <div className="message-avatar">
            <BriandMark />
          </div>
          <div className="message-body">
            <div className="message-author">Briand</div>
            <div className="markdown">
              <MarkdownContent>{draftText}</MarkdownContent>
            </div>
            <MessageSources sources={job.progress?.draftSources} />
          </div>
        </article>
      )}
      {waitCard}
    </Fragment>
  );
}

export function ChatTurnExtras({ app }: { app: WorkspaceAppState }) {
  const { data, chat } = app;
  const onReviewsDecided = () => {
    data.backgroundWork.reload();
    void data.pendingReviews.refresh();
  };

  return (
    <>
      {/* A turn back at work after its approval: what it is doing, and its reply as it is written. */}
      {!chat.busy &&
        chat.conversationWork
          .filter(job => shouldRenderConversationWorkJob(job, chat.shownMessages))
          .map(job => (
            <article key={job.id} className="message message-assistant" aria-label="Briand is working">
              <div className="message-avatar">
                <BriandMark thinking />
              </div>
              <div className="message-body">
                <div className="message-author">Briand</div>
                <div className="markdown">
                  {job.progress?.text ? (
                    <MarkdownContent>{job.progress.text}</MarkdownContent>
                  ) : (
                    <ChatThinking
                      label={turnStep(job)}
                      steps={job.progress?.steps ?? []}
                      showElapsed={false}
                      steerings={job.progress?.steerings ?? []}
                    />
                  )}
                </div>
              </div>
            </article>
          ))}

      {chat.conversationFailed && !chat.editingMessageId && (
        <FailedTurnBanner app={app} job={chat.conversationFailed} />
      )}

      {!chat.busy && chat.failedTurn && chat.canManageChatTurns && !chat.editingMessageId && (
        <FailedTurnBanner app={app} failedTurn={chat.failedTurn} />
      )}

      {/* Approvals this chat asked for appear right here, below any findings/explanation Briand produced; the Inbox shows the same requests. */}
      {!chat.busy &&
        chat.conversationWaits.map(job => (
          <WaitingTurnItem key={job.id} app={app} job={job} onReviewsDecided={onReviewsDecided} />
        ))}

      {!chat.busy &&
        chat.passiveConversationReviews.map(reviews => (
          <ReviewRequest
            key={reviews[0]?.id ?? reviews[0]?.jobId}
            inChat
            reviews={reviews}
            onDecided={onReviewsDecided}
          />
        ))}
    </>
  );
}
