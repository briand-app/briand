import {
  ChevronDown,
  LoaderCircle,
  Pencil,
  RotateCcw,
  Share2,
  Sparkles,
  Square,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  Info,
} from 'lucide-react';
import { sanitizeAssistantAttachmentRefs, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { AnyTraceRecord, AssistantTurnTrace } from '@briand/shared/traces';
import type { Message } from '../api';
import { AppBuildCard, CollectionApp, messageAppJobs } from '../apps/ContextApp';
import { copyTextToClipboard } from '../format';
import { canNativeShare, nativeShare } from '../pwa';
import { BriandMark } from '../shared/BriandMark';
import { MarkdownContent } from '../shared/markdown';
import { CopyButton } from '../shared/ui';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import '../voice/voice-mode.css';
import { ChatThinking } from './ChatThinking';
import { InlineSaveReceipt } from './InlineSaveReceipt';
import MediaGenerationCard from './MediaGenerationCard';
import { extractMessageMediaOrder, shouldShowPendingMediaCard } from './media-helpers';
import { MessageSources } from './MessageSources';
import MessageAttachments from './MessageAttachments';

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

function AssistantMessageTools({
  app,
  message: m,
  isThisReading,
  isThisBuffering,
  isThisSpeaking,
  isLastAssistant,
}: {
  app: WorkspaceAppState;
  message: Message;
  isThisReading: boolean;
  isThisBuffering: boolean;
  isThisSpeaking: boolean;
  isLastAssistant: boolean;
}) {
  const { nav, session, chat, voice } = app;
  const ownerDid = session.browser.did;
  const matchedTrace =
    chat.runs.length > 0
      ? (chat.runs.find(r => (r as AnyTraceRecord).traceId === m.runId || r.id === m.runId) as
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
    <div className="message-tools" role="group" aria-label="Reply actions">
      <CopyButton text={m.content} label="Copy response" compact />
      {Boolean(m.content) && canNativeShare({ title: 'Briand', text: m.content }) && (
        <button
          type="button"
          className="text-button message-action"
          aria-label="Share response"
          title="Share response"
          onClick={() =>
            void nativeShare({ title: 'Briand', text: m.content }).then(result => {
              if (result === 'unsupported') void copyTextToClipboard(m.content);
            })
          }
        >
          <Share2 size={14} aria-hidden="true" /> <span>Share</span>
        </button>
      )}
      {session.dataConnected && session.status?.ttsReady && !m.id.startsWith('stream-') && (
        <button
          type="button"
          className={`text-button voice-read-button${isThisReading ? ' is-active' : ' message-action'}`}
          aria-label={isThisReading ? 'Stop reading aloud' : 'Read aloud'}
          aria-pressed={isThisReading}
          title={isThisReading ? 'Stop reading (Esc)' : 'Read aloud'}
          onClick={() => voice.toggleReadAloud(m.id, m.content)}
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
      {ownerDid && Boolean(chat.current) && (
        <>
          <button
            type="button"
            className="text-button"
            aria-label="Thumbs up"
            title="Thumbs up"
            onClick={() => {
              const conv = chat.current;
              if (!conv) return;
              chat.setFeedbackModal({
                scope: { kind: 'conversation', conversationId: conv.id },
                conversation: conv,
                messages: [...chat.messages],
                rating: 'up',
                source: 'message_thumbs_up',
                targetMessageId: m.id,
                targetTraceId: m.runId,
              });
            }}
          >
            <ThumbsUp size={14} />
          </button>
          <button
            type="button"
            className="text-button"
            aria-label="Thumbs down"
            title="Thumbs down"
            onClick={() => {
              const conv = chat.current;
              if (!conv) return;
              chat.setFeedbackModal({
                scope: { kind: 'conversation', conversationId: conv.id },
                conversation: conv,
                messages: [...chat.messages],
                rating: 'down',
                source: 'message_thumbs_down',
                targetMessageId: m.id,
                targetTraceId: m.runId,
              });
            }}
          >
            <ThumbsDown size={14} />
          </button>
        </>
      )}
      {isLastAssistant && chat.canManageChatTurns && chat.lastUserMessageId && (
        <button
          type="button"
          className="text-button message-action regenerate"
          title="Regenerate"
          onClick={() => void chat.regenerateLast()}
        >
          <RotateCcw size={14} /> <span>Regenerate</span>
        </button>
      )}
      {chat.runs.length > 0 && (
        <button
          type="button"
          className={memCount || recCount ? 'text-button reply-context' : 'text-button message-action'}
          title={provLabel}
          onClick={() => {
            nav.setFocusedTraceId(matchedTrace?.traceId ?? m.runId);
            nav.setDetailsOpen(true);
          }}
        >
          <Info size={14} /> <span>{provLabel}</span>
        </button>
      )}
    </div>
  );
}

export function ChatMessageItem({ app, message: m }: { app: WorkspaceAppState; message: Message }) {
  const { data, nav, session, attachments, chat, voice } = app;
  const ownerDid = session.browser.did;
  const jobs = data.backgroundWork.jobs;
  const isAssistant = m.role === 'assistant';
  const time = new Date(m.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const hasAttachments =
    (isAssistant ? sanitizeAssistantAttachmentRefs(m.attachments) : sanitizeAttachmentRefs(m.attachments)).length > 0;
  const isEditingThis = !isAssistant && chat.editingMessageId === m.id;
  const isLastUser = !isAssistant && m.id === chat.lastUserMessageId;
  const isLastAssistant = isAssistant && m.id === chat.lastAssistantMessageId;
  const isThisReading = isAssistant && voice.readingMessageId === m.id && voice.readingState !== 'idle';
  const isThisBuffering = isThisReading && voice.readingState === 'buffering';
  const isThisSpeaking = isThisReading && voice.readingState === 'speaking';
  const isCitedMessage = Boolean(
    nav.focusedMessageId &&
      (m.id === nav.focusedMessageId || (Boolean(m.logicalId) && m.logicalId === nav.focusedMessageId)),
  );
  const appJobIds = isAssistant ? messageAppJobs(m) : [];
  const mediaOrder = isAssistant ? extractMessageMediaOrder(m) : undefined;
  const showPendingMediaCard = shouldShowPendingMediaCard(m, ownerDid);
  const hideBareMediaPlaceholder =
    showPendingMediaCard && (m.content === 'Creating your video…' || m.content === 'Creating your image…');
  const collectionModules = isAssistant && ownerDid && !appJobIds.length ? resolveCollectionModules(m) : null;

  return (
    <article
      data-message-id={m.id}
      data-logical-id={m.logicalId}
      data-cited={isCitedMessage ? 'true' : undefined}
      tabIndex={isCitedMessage || !isAssistant ? -1 : undefined}
      className={`message message-${m.role}${isThisReading ? ' is-reading' : ''}${isThisSpeaking ? ' is-speaking' : ''}${isCitedMessage ? ' is-cited' : ''}`}
    >
      {isAssistant && (
        <div className="message-avatar">
          <BriandMark
            mood={isThisSpeaking ? 'happy' : 'bright'}
            className={isThisSpeaking ? 'lively' : ''}
            thinking={chat.busy && !m.content}
          />
        </div>
      )}
      <div className="message-body">
        {isAssistant && (
          <div className="message-author">
            Briand <time dateTime={m.createdAt}>{time}</time>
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
              value={chat.editingDraft}
              onChange={event => chat.setEditingDraft(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  chat.setEditingMessageId(null);
                } else if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void chat.resubmitEdited(m, chat.editingDraft);
                }
              }}
              rows={Math.min(8, Math.max(2, chat.editingDraft.split('\n').length))}
              autoFocus
            />
            <div className="inline-prompt-actions">
              <button type="button" className="button secondary small" onClick={() => chat.setEditingMessageId(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="button primary small"
                disabled={!chat.editingDraft.trim() && !hasAttachments}
                onClick={() => void chat.resubmitEdited(m, chat.editingDraft)}
              >
                Save & send
              </button>
            </div>
          </div>
        ) : (
          !hideBareMediaPlaceholder &&
          (m.content || isAssistant || !hasAttachments) && (
            <div className="markdown">
              {m.content ? (
                <MarkdownContent>{m.content}</MarkdownContent>
              ) : chat.busy && isAssistant ? (
                <ChatThinking
                  label={chat.turnStatus}
                  steps={chat.turnSteps}
                  showElapsed
                  elapsedSec={chat.elapsedSec}
                  steerings={chat.turnSteerings}
                />
              ) : (
                <p className="muted">No response was saved.</p>
              )}
            </div>
          )
        )}
        {showPendingMediaCard && mediaOrder && (
          <MediaGenerationCard
            key={mediaOrder.purchaseId}
            order={mediaOrder}
            activeOrder={chat.activeMediaOrders.find(item => item.purchaseId === mediaOrder.purchaseId)}
            message={m}
            jobs={jobs}
            onChanged={() => {
              data.backgroundWork.reload();
              void chat.refreshConversation();
            }}
            onOpenActivity={jobId => nav.openActivity(jobId)}
          />
        )}
        {ownerDid && hasAttachments && (
          <MessageAttachments
            key={`${ownerDid}:${m.id}`}
            attachments={m.attachments}
            ownerDid={ownerDid}
            enabled={attachments.attachmentsAllowed}
            autoPreview={isAssistant}
            isAssistant={isAssistant}
          />
        )}
        {isAssistant && <MessageSources sources={m.sources} />}
        {isAssistant && ownerDid && (
          <InlineSaveReceipt
            ownerDid={ownerDid}
            savedModules={m.savedModules}
            savedReceipts={m.savedReceipts}
            jobs={jobs}
            isLatestSave={m.id === chat.latestSavedMessageId}
            hasLinkedAppJob={
              appJobIds.length > 0 ||
              jobs.some(
                job =>
                  job.kind === 'apps.build' &&
                  job.appContext?.messageId === m.id &&
                  !['failed', 'cancelled'].includes(job.status),
              )
            }
            onOpenModule={nav.openSavedModule}
            onSelectAppIdea={idea => {
              chat.setPendingAppIdea({
                messageId: m.id,
                draft: {
                  modules: idea.modules,
                  initialRequest: idea.initialRequest,
                },
              });
            }}
            onOpenExistingApp={existingApp => nav.openApp(existingApp.appId)}
            onReloadJobs={data.backgroundWork.reload}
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
              reload={data.backgroundWork.reload}
              onOpenInPane={pane => {
                nav.setActiveAppPane(pane);
                nav.setFocusedTraceId(undefined);
                nav.setDetailsOpen(true);
              }}
              onAppDeleted={nav.closeAppPane}
            />
          ))}
        {isAssistant && ownerDid && collectionModules && (
          <CollectionApp
            key={`${ownerDid}:${m.id}`}
            owner={ownerDid}
            modules={collectionModules}
            messageId={m.id}
            conversationId={m.conversationId ?? chat.selected ?? undefined}
            jobs={jobs}
            reload={data.backgroundWork.reload}
            onStart={() => nav.rememberConversation(m.conversationId ?? chat.selected)}
            externalDraft={chat.pendingAppIdea?.messageId === m.id ? chat.pendingAppIdea.draft : undefined}
            onExternalDraftHandled={() => chat.setPendingAppIdea(cur => (cur?.messageId === m.id ? null : cur))}
          />
        )}
        {isAssistant && m.content && !m.id.startsWith('stream-') && !showPendingMediaCard && (
          <AssistantMessageTools
            app={app}
            message={m}
            isThisReading={isThisReading}
            isThisBuffering={isThisBuffering}
            isThisSpeaking={isThisSpeaking}
            isLastAssistant={isLastAssistant}
          />
        )}
        {!isAssistant && !isEditingThis && (
          <div className="user-message-tools" role="group" aria-label="Message actions">
            {m.content && <CopyButton text={m.content} label="Copy message" compact />}
            {isLastUser && chat.canManageChatTurns && (
              <button
                type="button"
                className="text-button message-action"
                title="Edit"
                onClick={() => {
                  chat.setEditingMessageId(m.id);
                  chat.setEditingDraft(m.content);
                }}
              >
                <Pencil size={13} /> <span>Edit</span>
              </button>
            )}
            <time dateTime={m.createdAt} className="message-time">
              {time}
            </time>
          </div>
        )}
      </div>
    </article>
  );
}
