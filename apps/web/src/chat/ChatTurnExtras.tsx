import { Fragment, type ComponentPropsWithoutRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowRight, Flag, Inbox, LoaderCircle, Pencil, RotateCcw, Wallet } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { jobModuleProposal } from '@briand/shared/module-proposal';
import { isRecord } from '@briand/shared/record-schema';
import { ApiError } from '../api';
import { backgroundApi } from '../background-client';
import { ModuleProposalCard } from '../data/ModuleProposalCard';
import { JobAccessPrompt, waitsForWallet } from '../inbox/JobAccessCard';
import { ReviewRequest } from '../inbox/ReviewRequest';
import { turnStep } from '../job-progress';
import { BriandMark } from '../shared/BriandMark';
import { errorText, isEntitlementErrorCode } from '../shared/ui';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { ChatThinking } from './ChatThinking';
import { MessageSources } from './MessageSources';
import TurnPlanCard, { jobPlanPreview } from './TurnPlanCard';
import type { FailedTurnState } from './types';

const markdownPlugins = [remarkGfm];
const markdownComponents = {
  table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
    <div className="table-scroll">
      <table {...props}>{children}</table>
    </div>
  ),
};

function FailedJobNotice({ app, job }: { app: WorkspaceAppState; job: BackgroundJob }) {
  const { data, nav, session, chat } = app;
  const ownerDid = session.browser.did;
  const jobUserMsg = isRecord(job.progress?.userMessage) ? job.progress.userMessage : undefined;
  const jobTarget = [...chat.shownMessages]
    .reverse()
    .find(
      message =>
        message.role === 'user' &&
        ((typeof jobUserMsg?.id === 'string' && message.id === jobUserMsg.id) ||
          message.logicalId === `${job.id}-user`),
    );
  const failureText = errorText(
    new ApiError(job.error?.message || 'Briand could not finish this reply.', 500, [], job.error?.code),
  );
  return (
    <div className="turn-feedback is-error" role="alert">
      <span>{failureText}</span>
      <div className="turn-feedback-actions">
        {isEntitlementErrorCode(job.error?.code) && (
          <button type="button" className="button primary small" onClick={() => nav.navigate('settings')}>
            Open Plan &amp; Credits
          </button>
        )}
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            void backgroundApi(`/jobs/${encodeURIComponent(job.id)}/retry`, {
              method: 'POST',
            })
              .then(() => data.backgroundWork.reload())
              .catch(err => session.setAppError(err));
          }}
        >
          <RotateCcw size={13} /> Retry
        </button>
        {ownerDid && Boolean(chat.current) && (
          <button
            type="button"
            className="button secondary small"
            onClick={() =>
              chat.setFeedbackModal({
                rating: 'down',
                targetMessageId: jobTarget?.id,
                targetTraceId: job.id,
                failure: {
                  source: 'chat-job',
                  title: job.title,
                  jobId: job.id,
                  jobKind: job.kind,
                  jobStatus: job.status,
                  jobStage: job.stage,
                  attempts: job.attempts,
                  maxAttempts: job.maxAttempts,
                  ...(job.error?.code ? { errorCode: job.error.code } : {}),
                  errorMessage: failureText,
                  ...(jobTarget?.content ? { promptPreview: jobTarget.content.slice(0, 400) } : {}),
                  ...(job.progress?.steps?.length ? { steps: job.progress.steps } : {}),
                  occurredAt: job.completedAt || job.updatedAt,
                },
              })
            }
          >
            <Flag size={13} /> Report issue
          </button>
        )}
        {chat.canManageChatTurns && jobTarget && (
          <button
            type="button"
            className="button secondary small"
            onClick={() => {
              chat.setEditingMessageId(jobTarget.id);
              chat.setEditingDraft(jobTarget.content);
            }}
          >
            <Pencil size={13} /> Edit prompt
          </button>
        )}
      </div>
    </div>
  );
}

function FailedTurnNotice({ app, failedTurn }: { app: WorkspaceAppState; failedTurn: FailedTurnState }) {
  const { nav, session, chat } = app;
  const ownerDid = session.browser.did;
  const target = [...chat.shownMessages]
    .reverse()
    .find(
      message =>
        message.role === 'user' &&
        ((failedTurn.messageId && message.id === failedTurn.messageId) ||
          (failedTurn.logicalId && message.logicalId === failedTurn.logicalId)),
    );
  const isFailed = failedTurn.reason === 'failed';
  const failureText = failedTurn.error || 'Briand could not finish this reply.';
  return (
    <div className={`turn-feedback${isFailed ? ' is-error' : ''}`} role={isFailed ? 'alert' : undefined}>
      <span>{isFailed ? failureText : 'Stopped before finishing.'}</span>
      <div className="turn-feedback-actions">
        {isFailed && isEntitlementErrorCode(failedTurn.errorCode) && (
          <button type="button" className="button primary small" onClick={() => nav.navigate('settings')}>
            Open Plan &amp; Credits
          </button>
        )}
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            if (target) void chat.resubmitEdited(target, failedTurn.text, failedTurn.attachments);
            else {
              chat.setFailedTurn(null);
              void chat.send(undefined, failedTurn.text, failedTurn.attachments);
            }
          }}
        >
          <RotateCcw size={13} /> Retry
        </button>
        {isFailed && ownerDid && Boolean(chat.current) && (
          <button
            type="button"
            className="button secondary small"
            onClick={() =>
              chat.setFeedbackModal({
                rating: 'down',
                targetMessageId: target?.id ?? failedTurn.messageId,
                targetTraceId: failedTurn.jobId,
                failure: {
                  source: 'chat-turn',
                  ...(failedTurn.jobId ? { jobId: failedTurn.jobId } : {}),
                  ...(failedTurn.errorCode ? { errorCode: failedTurn.errorCode } : {}),
                  errorMessage: failureText,
                  ...(failedTurn.text ? { promptPreview: failedTurn.text.slice(0, 400) } : {}),
                  occurredAt: failedTurn.createdAt,
                },
              })
            }
          >
            <Flag size={13} /> Report issue
          </button>
        )}
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            if (target) {
              chat.setEditingMessageId(target.id);
              chat.setEditingDraft(target.content);
            } else {
              chat.setDraft(failedTurn.text);
              chat.composerRef.current?.focus();
              chat.setFailedTurn(null);
            }
          }}
        >
          <Pencil size={13} /> Edit prompt
        </button>
        {isFailed && chat.selected && (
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
  } else if (job.status === 'waiting_review' && jobModuleProposal(job)) {
    waitCard = <ModuleProposalCard job={job} inChat onChange={data.backgroundWork.reload} />;
  } else if (jobPlanPreview(job)) {
    waitCard = <TurnPlanCard job={job} onChanged={data.backgroundWork.reload} />;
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
              <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
                {draftText}
              </ReactMarkdown>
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
        chat.conversationWork.map(job => (
          <article key={job.id} className="message message-assistant" aria-label="Briand is working">
            <div className="message-avatar">
              <BriandMark thinking />
            </div>
            <div className="message-body">
              <div className="message-author">Briand</div>
              <div className="markdown">
                {job.progress?.text ? (
                  <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
                    {job.progress.text}
                  </ReactMarkdown>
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

      {chat.conversationFailed && !chat.editingMessageId && <FailedJobNotice app={app} job={chat.conversationFailed} />}

      {!chat.busy && chat.failedTurn && chat.canManageChatTurns && !chat.editingMessageId && (
        <FailedTurnNotice app={app} failedTurn={chat.failedTurn} />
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
