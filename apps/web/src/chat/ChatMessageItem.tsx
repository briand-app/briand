import type { ComponentPropsWithoutRef } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  ChevronDown,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  Zap,
} from 'lucide-react';
import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundJob, JobProgressStep, JobSteeringNote } from '@briand/shared/background-jobs';
import type { PersonalApp } from '@briand/shared/personal-apps';
import type { AnyTraceRecord, AssistantTurnTrace, FeedbackRecord } from '@briand/shared/traces';
import { stripDsmlMarkup } from '@briand/shared/worker-triggers';
import type { Message, ProtocolAction, Run } from '../api';
import { BriandMark } from '../shared/BriandMark';
import { AppBuildCard, CollectionApp, messageAppJobs } from '../apps/ContextApp';
import { InlineSaveReceipt } from './InlineSaveReceipt';
import { MessageActions, MessageSources } from './MessageActions';
import MessageAttachments from './MessageAttachments';
import type { ActiveAppPane, FeedbackModalState } from '../shell/types';
import { CopyButton } from '../shared/ui';
import type { SpeechPlayerState } from '../voice-speech';
import { ChatThinking } from './ChatThinking';
import type { PendingAppIdea } from './types';

/** GitHub-flavored markdown: tables, task lists and strikethrough in replies. */
const markdownPlugins = [remarkGfm];
const markdownComponents = {
  table: ({ children, ...props }: ComponentPropsWithoutRef<'table'>) => (
    <div className="table-scroll">
      <table {...props}>{children}</table>
    </div>
  ),
};

function resolveCollectionModules(message: Message): string[] | null {
  const validModules =
    Array.isArray(message.savedModules) &&
    message.savedModules.length > 0 &&
    message.savedModules.every(module => typeof module === 'string')
      ? message.savedModules
      : [
          ...new Set(
            (message.savedReceipts ?? [])
              .filter(item => item && typeof item.module === 'string')
              .map(item => item.module),
          ),
        ];
  if (!validModules.length) return null;
  // Suppress manual Create app on delete-only receipts.
  const hasOnlyDeletes =
    Array.isArray(message.savedReceipts) &&
    message.savedReceipts.length > 0 &&
    message.savedReceipts.every(item => item.status === 'deleted');
  return hasOnlyDeletes ? null : validModules;
}

interface AssistantToolsProps {
  message: Message;
  ownerDid?: string;
  hasConversation: boolean;
  dataConnected: boolean;
  ttsReady?: boolean;
  isThisReading: boolean;
  isThisBuffering: boolean;
  isThisSpeaking: boolean;
  isLastAssistant: boolean;
  canManageChatTurns: boolean;
  lastUserMessageId?: string;
  runs: Run[];
  feedbacks: Array<FeedbackRecord & { id?: string }>;
  onToggleReadAloud: (messageId: string, content: string) => void;
  onOpenFeedback: (modal: FeedbackModalState) => void;
  onRegenerateLast: () => void;
  onOpenDetails: (traceId?: string) => void;
}

function AssistantMessageTools({
  message: m,
  ownerDid,
  hasConversation,
  dataConnected,
  ttsReady,
  isThisReading,
  isThisBuffering,
  isThisSpeaking,
  isLastAssistant,
  canManageChatTurns,
  lastUserMessageId,
  runs,
  feedbacks,
  onToggleReadAloud,
  onOpenFeedback,
  onRegenerateLast,
  onOpenDetails,
}: AssistantToolsProps) {
  const msgFeedback = feedbacks.filter(f => f.targetMessageId === m.id);
  const upActive = msgFeedback.some(f => f.rating === 'up');
  const downActive = msgFeedback.some(f => f.rating === 'down');
  const matchedTrace =
    runs.length > 0
      ? (runs.find(r => (r as AnyTraceRecord).traceId === m.runId || r.id === m.runId) as
          | AssistantTurnTrace
          | undefined)
      : undefined;
  const memCount = matchedTrace?.recalledMemories?.length ?? 0;
  const recCount = matchedTrace?.referencedRecords?.length ?? 0;
  const provLabel =
    memCount || recCount
      ? `Used ${[
          memCount ? `${memCount} ${memCount === 1 ? 'memory' : 'memories'}` : '',
          recCount ? `${recCount} ${recCount === 1 ? 'record' : 'records'}` : '',
        ]
          .filter(Boolean)
          .join(' · ')}`
      : 'Response details';

  return (
    <div className="message-tools">
      <CopyButton text={m.content} label="Copy response" />
      {dataConnected && ttsReady && !m.id.startsWith('stream-') && (
        <button
          type="button"
          className={`text-button voice-read-button${isThisReading ? ' is-active' : ''}`}
          aria-label={isThisReading ? 'Stop reading aloud' : 'Read aloud'}
          aria-pressed={isThisReading}
          title={isThisReading ? 'Stop reading (Esc)' : 'Read aloud'}
          onClick={() => onToggleReadAloud(m.id, m.content)}
        >
          {isThisBuffering ? (
            <LoaderCircle size={14} className="spin" />
          ) : isThisSpeaking ? (
            <>
              <Square size={11} fill="currentColor" />
              <span className="voice-mini-bars" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
            </>
          ) : isThisReading ? (
            <Square size={11} fill="currentColor" />
          ) : (
            <Volume2 size={14} />
          )}
          <span>{isThisBuffering ? 'Loading…' : isThisReading ? 'Stop' : 'Read aloud'}</span>
        </button>
      )}
      {ownerDid && hasConversation && (
        <>
          <button
            type="button"
            className={`text-button ${upActive ? 'is-active' : ''}`}
            aria-label="Thumbs up"
            aria-pressed={upActive}
            onClick={() => onOpenFeedback({ rating: 'up', targetMessageId: m.id, targetTraceId: m.runId })}
          >
            <ThumbsUp size={14} />
          </button>
          <button
            type="button"
            className={`text-button ${downActive ? 'is-active' : ''}`}
            aria-label="Thumbs down"
            aria-pressed={downActive}
            onClick={() => onOpenFeedback({ rating: 'down', targetMessageId: m.id, targetTraceId: m.runId })}
          >
            <ThumbsDown size={14} />
          </button>
        </>
      )}
      {isLastAssistant && canManageChatTurns && lastUserMessageId && (
        <button type="button" className="text-button" onClick={onRegenerateLast}>
          <RotateCcw size={14} /> Regenerate
        </button>
      )}
      {runs.length > 0 && (
        <button type="button" className="text-button" onClick={() => onOpenDetails(matchedTrace?.traceId ?? m.runId)}>
          <Zap size={14} /> {provLabel}
        </button>
      )}
    </div>
  );
}

export interface ChatMessageItemProps {
  message: Message;
  ownerDid?: string;
  selectedConversationId: string | null;
  hasConversation: boolean;
  dataConnected: boolean;
  ttsReady?: boolean;
  busy: boolean;
  canManageChatTurns: boolean;
  attachmentsAllowed: boolean;
  jobs: BackgroundJob[];
  runs: Run[];
  feedbacks: Array<FeedbackRecord & { id?: string }>;
  lastUserMessageId?: string;
  lastAssistantMessageId?: string;
  latestSavedMessageId?: string;
  focusedMessageId?: string;
  editingMessageId: string | null;
  editingDraft: string;
  readingMessageId: string | null;
  readingState: SpeechPlayerState;
  turnStatus: string;
  turnSteps: JobProgressStep[];
  turnSteerings: JobSteeringNote[];
  elapsedSec: number;
  approvedModuleActionIds: Record<string, boolean>;
  approvingModuleActionId: string | null;
  pendingAppIdea: PendingAppIdea | null;
  onEditingDraftChange: (value: string) => void;
  onCancelEdit: () => void;
  onStartEditMessage: (messageId: string, content: string) => void;
  onResubmitEdited: (message: Message, nextText: string) => void;
  onApproveModuleAction: (action: ProtocolAction) => void;
  onEditAction: (action: ProtocolAction) => void;
  onReviewAction: (action: ProtocolAction) => void;
  onOpenInbox: () => void;
  onOpenSavedModule: (moduleUri: string) => void;
  onSelectAppIdea: (idea: PendingAppIdea) => void;
  onClearPendingAppIdea: (messageId: string) => void;
  onOpenExistingApp: (app: PersonalApp) => void;
  onOpenAppInPane: (pane: ActiveAppPane) => void;
  onRememberConversation: (conversationId: string | null) => void;
  onReloadJobs: () => void;
  onToggleReadAloud: (messageId: string, content: string) => void;
  onOpenFeedback: (modal: FeedbackModalState) => void;
  onRegenerateLast: () => void;
  onOpenDetails: (traceId?: string) => void;
}

export function ChatMessageItem({
  message: raw,
  ownerDid,
  selectedConversationId,
  hasConversation,
  dataConnected,
  ttsReady,
  busy,
  canManageChatTurns,
  attachmentsAllowed,
  jobs,
  runs,
  feedbacks,
  lastUserMessageId,
  lastAssistantMessageId,
  latestSavedMessageId,
  focusedMessageId,
  editingMessageId,
  editingDraft,
  readingMessageId,
  readingState,
  turnStatus,
  turnSteps,
  turnSteerings,
  elapsedSec,
  approvedModuleActionIds,
  approvingModuleActionId,
  pendingAppIdea,
  onEditingDraftChange,
  onCancelEdit,
  onStartEditMessage,
  onResubmitEdited,
  onApproveModuleAction,
  onEditAction,
  onReviewAction,
  onOpenInbox,
  onOpenSavedModule,
  onSelectAppIdea,
  onClearPendingAppIdea,
  onOpenExistingApp,
  onOpenAppInPane,
  onRememberConversation,
  onReloadJobs,
  onToggleReadAloud,
  onOpenFeedback,
  onRegenerateLast,
  onOpenDetails,
}: ChatMessageItemProps) {
  const isAssistant = raw.role === 'assistant';
  // Older replies may contain DeepSeek tool-call markup saved before the server filtered it.
  const m = isAssistant && /DSML/i.test(raw.content) ? { ...raw, content: stripDsmlMarkup(raw.content) } : raw;
  const time = new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const hasAttachments = sanitizeAttachmentRefs(m.attachments).length > 0;
  const isEditingThis = !isAssistant && editingMessageId === m.id;
  const isLastUser = !isAssistant && m.id === lastUserMessageId;
  const isLastAssistant = isAssistant && m.id === lastAssistantMessageId;
  const isThisReading = isAssistant && readingMessageId === m.id && readingState !== 'idle';
  const isThisBuffering = isThisReading && readingState === 'buffering';
  const isThisSpeaking = isThisReading && readingState === 'speaking';
  const isCitedMessage = Boolean(
    focusedMessageId && (m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId)),
  );
  const appJobIds = isAssistant ? messageAppJobs(m) : [];
  const collectionModules = isAssistant && ownerDid && !appJobIds.length ? resolveCollectionModules(m) : null;

  return (
    <article
      data-message-id={m.id}
      data-logical-id={m.logicalId}
      data-cited={isCitedMessage ? 'true' : undefined}
      tabIndex={isCitedMessage ? -1 : undefined}
      className={`message message-${m.role}${isThisReading ? ' is-reading' : ''}${isThisSpeaking ? ' is-speaking' : ''}${isCitedMessage ? ' is-cited' : ''}`}
    >
      {isAssistant && (
        <div className="message-avatar">
          <BriandMark
            mood={isThisSpeaking ? 'happy' : 'bright'}
            className={isThisSpeaking ? 'lively' : ''}
            thinking={busy && !m.content}
          />
        </div>
      )}
      <div className="message-body">
        {isAssistant && (
          <div className="message-author">
            Briand <span>{time}</span>
          </div>
        )}
        {m.reasoning && (
          <details className="reasoning">
            <summary>
              <Sparkles size={14} /> Reasoning <ChevronDown size={14} />
            </summary>
            <p>{m.reasoning}</p>
          </details>
        )}
        {isEditingThis ? (
          <div className="inline-prompt-editor">
            <textarea
              aria-label="Edit message"
              value={editingDraft}
              onChange={event => onEditingDraftChange(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  onCancelEdit();
                } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  onResubmitEdited(m, editingDraft);
                }
              }}
              rows={Math.min(8, Math.max(2, editingDraft.split('\n').length))}
              autoFocus
            />
            <div className="inline-prompt-actions">
              <button type="button" className="button secondary small" onClick={onCancelEdit}>
                Cancel
              </button>
              <button
                type="button"
                className="button primary small"
                disabled={!editingDraft.trim() && !hasAttachments}
                onClick={() => onResubmitEdited(m, editingDraft)}
              >
                Save & send
              </button>
            </div>
          </div>
        ) : (
          (m.content || isAssistant || !hasAttachments) && (
            <div className="markdown">
              {m.content ? (
                <ReactMarkdown remarkPlugins={markdownPlugins} components={markdownComponents}>
                  {m.content}
                </ReactMarkdown>
              ) : busy && isAssistant ? (
                <ChatThinking
                  label={turnStatus}
                  steps={turnSteps}
                  showElapsed
                  elapsedSec={elapsedSec}
                  steerings={turnSteerings}
                />
              ) : (
                <p className="muted">No response was saved.</p>
              )}
            </div>
          )
        )}
        {ownerDid && hasAttachments && (
          <MessageAttachments
            key={`${ownerDid}:${m.id}`}
            attachments={m.attachments}
            ownerDid={ownerDid}
            enabled={attachmentsAllowed}
            autoPreview={isAssistant}
          />
        )}
        {m.actions && (
          <MessageActions
            actions={m.actions}
            savedIds={approvedModuleActionIds}
            savingId={approvingModuleActionId}
            onSave={onApproveModuleAction}
            onEdit={onEditAction}
            onReview={onReviewAction}
            onOpenInbox={onOpenInbox}
          />
        )}
        {isAssistant && <MessageSources sources={m.sources} />}
        {isAssistant && ownerDid && (
          <InlineSaveReceipt
            ownerDid={ownerDid}
            savedModules={m.savedModules}
            savedReceipts={m.savedReceipts}
            jobs={jobs}
            isLatestSave={m.id === latestSavedMessageId}
            hasLinkedAppJob={
              appJobIds.length > 0 ||
              jobs.some(
                job =>
                  job.kind === 'apps.build' &&
                  job.appContext?.messageId === m.id &&
                  !['failed', 'cancelled'].includes(job.status),
              )
            }
            onOpenModule={onOpenSavedModule}
            onSelectAppIdea={idea => {
              onSelectAppIdea({
                messageId: m.id,
                draft: {
                  modules: idea.modules,
                  initialRequest: idea.initialRequest,
                  ...(idea.suggestionId ? { suggestionId: idea.suggestionId } : {}),
                },
              });
            }}
            onOpenExistingApp={onOpenExistingApp}
            onReloadJobs={onReloadJobs}
          />
        )}
        {isAssistant &&
          ownerDid &&
          appJobIds.map(id => (
            <AppBuildCard
              key={id}
              owner={ownerDid}
              jobId={id}
              jobs={jobs}
              reload={onReloadJobs}
              onOpenInPane={onOpenAppInPane}
            />
          ))}
        {isAssistant && ownerDid && collectionModules && (
          <CollectionApp
            key={`${ownerDid}:${m.id}`}
            owner={ownerDid}
            modules={collectionModules}
            messageId={m.id}
            conversationId={m.conversationId ?? selectedConversationId ?? undefined}
            jobs={jobs}
            reload={onReloadJobs}
            onStart={() => onRememberConversation(m.conversationId ?? selectedConversationId)}
            externalDraft={pendingAppIdea?.messageId === m.id ? pendingAppIdea.draft : undefined}
            onExternalDraftHandled={() => onClearPendingAppIdea(m.id)}
          />
        )}
        {isAssistant && m.content && (
          <AssistantMessageTools
            message={m}
            ownerDid={ownerDid}
            hasConversation={hasConversation}
            dataConnected={dataConnected}
            ttsReady={ttsReady}
            isThisReading={isThisReading}
            isThisBuffering={isThisBuffering}
            isThisSpeaking={isThisSpeaking}
            isLastAssistant={isLastAssistant}
            canManageChatTurns={canManageChatTurns}
            lastUserMessageId={lastUserMessageId}
            runs={runs}
            feedbacks={feedbacks}
            onToggleReadAloud={onToggleReadAloud}
            onOpenFeedback={onOpenFeedback}
            onRegenerateLast={onRegenerateLast}
            onOpenDetails={onOpenDetails}
          />
        )}
        {!isAssistant && !isEditingThis && (
          <div className="user-message-tools">
            {m.content && <CopyButton text={m.content} label="Copy message" />}
            {isLastUser && canManageChatTurns && (
              <button type="button" className="text-button" onClick={() => onStartEditMessage(m.id, m.content)}>
                <Pencil size={13} /> Edit
              </button>
            )}
            <span className="message-time">{time}</span>
          </div>
        )}
      </div>
    </article>
  );
}
