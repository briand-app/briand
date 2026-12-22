import { Fragment, type ComponentPropsWithoutRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ArrowRight, Flag, Inbox, LoaderCircle, Pencil, RotateCcw, Wallet } from 'lucide-react';
import type { AttachmentRef } from '@briand/shared/attachments';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { jobModuleProposal } from '@briand/shared/module-proposal';
import { isRecord } from '@briand/shared/record-schema';
import { ApiError, type Message } from '../api';
import { backgroundApi } from '../background-client';
import { BriandMark } from '../shared/BriandMark';
import { JobAccessPrompt, waitsForWallet } from '../inbox/JobAccessCard';
import { turnStep } from '../job-progress';
import { MessageSources } from './MessageActions';
import { ModuleProposalCard } from '../data/ModuleProposalCard';
import { ReviewRequest, type PendingReview } from '../inbox/ReviewRequest';
import type { FeedbackModalState } from '../shell/types';
import TurnPlanCard, { jobPlanPreview } from './TurnPlanCard';
import { errorText, isEntitlementErrorCode } from '../shared/ui';
import { ChatThinking } from './ChatThinking';
import type { FailedTurnState } from './types';

const markdownPlugins = [remarkGfm];
const markdownComponents = {
  table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
    <div className="table-scroll">
      <table {...props}>{children}</table>
    </div>
  ),
};

function FailedJobNotice({
  job,
  shownMessages,
  ownerDid,
  hasConversation,
  canManageChatTurns,
  onOpenSettings,
  onReloadJobs,
  onError,
  onOpenFeedback,
  onStartEditMessage,
}: {
  job: BackgroundJob;
  shownMessages: Message[];
  ownerDid?: string;
  hasConversation: boolean;
  canManageChatTurns: boolean;
  onOpenSettings: () => void;
  onReloadJobs: () => void;
  onError: (problem: unknown) => void;
  onOpenFeedback: (modal: FeedbackModalState) => void;
  onStartEditMessage: (messageId: string, content: string) => void;
}) {
  const jobUserMsg = isRecord(job.progress?.userMessage) ? job.progress.userMessage : undefined;
  const jobTarget = [...shownMessages]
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
          <button type="button" className="button primary small" onClick={onOpenSettings}>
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
              .then(() => onReloadJobs())
              .catch(err => onError(err));
          }}
        >
          <RotateCcw size={13} /> Retry
        </button>
        {ownerDid && hasConversation && (
          <button
            type="button"
            className="button secondary small"
            onClick={() =>
              onOpenFeedback({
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
        {canManageChatTurns && jobTarget && (
          <button
            type="button"
            className="button secondary small"
            onClick={() => onStartEditMessage(jobTarget.id, jobTarget.content)}
          >
            <Pencil size={13} /> Edit prompt
          </button>
        )}
      </div>
    </div>
  );
}

function FailedTurnNotice({
  failedTurn,
  shownMessages,
  ownerDid,
  hasConversation,
  selectedConversationId,
  onOpenSettings,
  onResubmitEdited,
  onRetryFailedTurn,
  onOpenFeedback,
  onStartEditMessage,
  onEditFailedTurnInComposer,
  onReloadConversation,
}: {
  failedTurn: FailedTurnState;
  shownMessages: Message[];
  ownerDid?: string;
  hasConversation: boolean;
  selectedConversationId: string | null;
  onOpenSettings: () => void;
  onResubmitEdited: (message: Message, nextText: string, fallbackAttachments?: AttachmentRef[]) => void;
  onRetryFailedTurn: (text: string, attachments?: AttachmentRef[]) => void;
  onOpenFeedback: (modal: FeedbackModalState) => void;
  onStartEditMessage: (messageId: string, content: string) => void;
  onEditFailedTurnInComposer: (text: string) => void;
  onReloadConversation: (conversationId: string) => void;
}) {
  const target = [...shownMessages]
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
          <button type="button" className="button primary small" onClick={onOpenSettings}>
            Open Plan &amp; Credits
          </button>
        )}
        <button
          type="button"
          className="button secondary small"
          onClick={() => {
            if (target) onResubmitEdited(target, failedTurn.text, failedTurn.attachments);
            else onRetryFailedTurn(failedTurn.text, failedTurn.attachments);
          }}
        >
          <RotateCcw size={13} /> Retry
        </button>
        {isFailed && ownerDid && hasConversation && (
          <button
            type="button"
            className="button secondary small"
            onClick={() =>
              onOpenFeedback({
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
            if (target) onStartEditMessage(target.id, target.content);
            else onEditFailedTurnInComposer(failedTurn.text);
          }}
        >
          <Pencil size={13} /> Edit prompt
        </button>
        {isFailed && selectedConversationId && (
          <button
            type="button"
            className="button secondary small"
            onClick={() => onReloadConversation(selectedConversationId)}
          >
            Reload
          </button>
        )}
      </div>
    </div>
  );
}

function WaitingTurnItem({
  job,
  shownMessages,
  pendingReviews,
  backgroundConnecting,
  lastAsked,
  onReloadJobs,
  onReviewsDecided,
  onOpenActivity,
}: {
  job: BackgroundJob;
  shownMessages: Message[];
  pendingReviews: PendingReview[];
  backgroundConnecting: boolean;
  lastAsked?: string;
  onReloadJobs: () => void;
  onReviewsDecided: () => void;
  onOpenActivity: (jobId?: string) => void;
}) {
  const jobReviews = pendingReviews.filter(review => review.jobId === job.id);
  const hasFinalReply = shownMessages.some(
    message =>
      message.role === 'assistant' && (message.logicalId === `${job.id}-assistant` || message.runId === job.id),
  );
  const draftText =
    !hasFinalReply && typeof job.progress?.draftText === 'string' && job.progress.draftText.trim()
      ? job.progress.draftText
      : undefined;

  let waitCard = (
    <button className="live-activity" onClick={() => onOpenActivity(job.id)}>
      {job.status === 'waiting_permission' ? <Wallet size={15} /> : <Inbox size={15} />}
      <span>{job.status === 'waiting_permission' ? 'Review wallet access' : 'Review this save'}</span>
      <ArrowRight size={15} />
    </button>
  );
  if (waitsForWallet(job)) {
    waitCard = (
      <JobAccessPrompt job={job} reason={lastAsked ? { said: lastAsked } : undefined} onChange={onReloadJobs} />
    );
  } else if (job.status === 'waiting_review' && jobModuleProposal(job)) {
    waitCard = <ModuleProposalCard job={job} inChat onChange={onReloadJobs} />;
  } else if (jobPlanPreview(job)) {
    waitCard = <TurnPlanCard job={job} onChanged={onReloadJobs} />;
  } else if (jobReviews.length) {
    waitCard = <ReviewRequest inChat reviews={jobReviews} onDecided={onReviewsDecided} />;
  } else if (job.status === 'waiting_review' && backgroundConnecting) {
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

export interface ChatTurnExtrasProps {
  busy: boolean;
  ownerDid?: string;
  selectedConversationId: string | null;
  hasConversation: boolean;
  canManageChatTurns: boolean;
  editingMessageId: string | null;
  shownMessages: Message[];
  conversationWork: BackgroundJob[];
  conversationFailed?: BackgroundJob;
  failedTurn: FailedTurnState | null;
  conversationWaits: BackgroundJob[];
  pendingReviews: PendingReview[];
  passiveConversationReviews: PendingReview[][];
  backgroundConnecting: boolean;
  lastAsked?: string;
  onOpenSettings: () => void;
  onOpenActivity: (jobId?: string) => void;
  onReloadJobs: () => void;
  onRefreshReviews: () => void;
  onError: (problem: unknown) => void;
  onOpenFeedback: (modal: FeedbackModalState) => void;
  onStartEditMessage: (messageId: string, content: string) => void;
  onResubmitEdited: (message: Message, nextText: string, fallbackAttachments?: AttachmentRef[]) => void;
  onRetryFailedTurn: (text: string, attachments?: AttachmentRef[]) => void;
  onEditFailedTurnInComposer: (text: string) => void;
  onReloadConversation: (conversationId: string) => void;
}

export function ChatTurnExtras({
  busy,
  ownerDid,
  selectedConversationId,
  hasConversation,
  canManageChatTurns,
  editingMessageId,
  shownMessages,
  conversationWork,
  conversationFailed,
  failedTurn,
  conversationWaits,
  pendingReviews,
  passiveConversationReviews,
  backgroundConnecting,
  lastAsked,
  onOpenSettings,
  onOpenActivity,
  onReloadJobs,
  onRefreshReviews,
  onError,
  onOpenFeedback,
  onStartEditMessage,
  onResubmitEdited,
  onRetryFailedTurn,
  onEditFailedTurnInComposer,
  onReloadConversation,
}: ChatTurnExtrasProps) {
  const onReviewsDecided = () => {
    onReloadJobs();
    onRefreshReviews();
  };

  return (
    <>
      {/* A turn back at work after its approval: what it is doing, and its reply as it is written. */}
      {!busy &&
        conversationWork.map(job => (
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

      {conversationFailed && !editingMessageId && (
        <FailedJobNotice
          job={conversationFailed}
          shownMessages={shownMessages}
          ownerDid={ownerDid}
          hasConversation={hasConversation}
          canManageChatTurns={canManageChatTurns}
          onOpenSettings={onOpenSettings}
          onReloadJobs={onReloadJobs}
          onError={onError}
          onOpenFeedback={onOpenFeedback}
          onStartEditMessage={onStartEditMessage}
        />
      )}

      {!busy && failedTurn && canManageChatTurns && !editingMessageId && (
        <FailedTurnNotice
          failedTurn={failedTurn}
          shownMessages={shownMessages}
          ownerDid={ownerDid}
          hasConversation={hasConversation}
          selectedConversationId={selectedConversationId}
          onOpenSettings={onOpenSettings}
          onResubmitEdited={onResubmitEdited}
          onRetryFailedTurn={onRetryFailedTurn}
          onOpenFeedback={onOpenFeedback}
          onStartEditMessage={onStartEditMessage}
          onEditFailedTurnInComposer={onEditFailedTurnInComposer}
          onReloadConversation={onReloadConversation}
        />
      )}

      {/* Approvals this chat asked for appear right here, below any findings/explanation Briand produced; the Inbox shows the same requests. */}
      {!busy &&
        conversationWaits.map(job => (
          <WaitingTurnItem
            key={job.id}
            job={job}
            shownMessages={shownMessages}
            pendingReviews={pendingReviews}
            backgroundConnecting={backgroundConnecting}
            lastAsked={lastAsked}
            onReloadJobs={onReloadJobs}
            onReviewsDecided={onReviewsDecided}
            onOpenActivity={onOpenActivity}
          />
        ))}

      {!busy &&
        passiveConversationReviews.map(reviews => (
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
