import { useLayoutEffect, useState } from 'react';
import { ArrowDown, ArrowUp, LoaderCircle, Maximize2, Minimize2, ShieldCheck, Sparkles, Square, X } from 'lucide-react';
import { describeBackgroundStage } from '../background-client';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { formatResetCountdown } from '../shell/useAccountUsage';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { VoiceDictationBar, VoiceDictationButton, VoiceDictationNotice } from '../voice/VoiceDictation';
import { ChatOutline } from './ChatOutline';
import AttachmentComposer, { AttachmentPicker } from './AttachmentComposer';

const followUps = [
  ['Summarize', 'Summarize this conversation in a few bullets.'],
  ['Next steps', 'What should I do next? Give me a short, prioritized checklist.'],
  ['Explain simply', 'Explain your last answer in simpler terms, with an example.'],
];

export function ChatComposer({
  app,
  hasMessageAttachments,
}: {
  app: WorkspaceAppState;
  hasMessageAttachments: boolean;
}) {
  const { data, nav, session, attachments, chat, voice: chatVoice, usage } = app;
  const overview = usage.overview;
  const privateAi = overview?.usage.privateAi;
  const resetCountdown = overview?.plan.active
    ? formatResetCountdown(privateAi?.resetsAt ?? overview.plan.weekResetsAt)
    : null;
  const voice = chatVoice.voice;
  const ownerDid = session.browser.did;
  const status = session.status!;
  const isRunning = chat.busy || chat.conversationWork.length > 0;
  const hasShownMessages = chat.shownMessages.length > 0;
  const canSteer = Boolean(chat.activeJobIdRef.current || chat.conversationWork[0]?.id);
  const canEditLastUser = Boolean(chat.canManageChatTurns && chat.lastUserMessageId);

  const [expanded, setExpanded] = useState(false);
  const [offerIdeas, setOfferIdeas] = useState(false);
  const hasText = !!chat.draft.trim();
  const hasFiles = attachments.draftAttachments.length > 0;
  const canSuggest =
    hasShownMessages &&
    !hasText &&
    !hasFiles &&
    !isRunning &&
    chat.canManageChatTurns &&
    !!chat.lastAssistantMessageId &&
    voice.phase === 'idle';
  const writing = expanded && !!chat.draft && voice.phase === 'idle' && !isRunning;
  const singleRow =
    hasShownMessages &&
    !writing &&
    !isRunning &&
    voice.phase === 'idle' &&
    !hasFiles &&
    chat.draft.length < 62 &&
    !chat.draft.includes('\n');

  // The composer stays mounted across views. Re-measure after returning to
  // chat, opening the detail pane, or resizing the window.
  const { composerRef, draft, selected } = chat;
  useLayoutEffect(() => {
    if (!draft) setExpanded(false);
    if (!canSuggest) setOfferIdeas(false);
    const field = composerRef.current;
    if (!field || nav.workspaceView !== 'chat') return;
    let width = -1;
    const fit = () => {
      if (field.clientWidth === width) return;
      width = field.clientWidth;
      if (writing) {
        field.style.height = '';
        return;
      }
      const scrollTop = field.scrollTop;
      field.style.height = 'auto';
      field.style.height = field.scrollHeight + 'px';
      field.scrollTop = scrollTop;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(field);
    return () => observer.disconnect();
  }, [composerRef, draft, canSuggest, nav.workspaceView, writing]);

  useLayoutEffect(() => {
    setExpanded(false);
    setOfferIdeas(false);
  }, [selected, ownerDid]);

  const suggest = (text: string) => {
    if (chat.draft.trim()) return;
    chat.setDraft(text);
    composerRef.current?.focus();
  };

  const editLastUser = () => {
    const lastUser = chat.shownMessages.find(message => message.id === chat.lastUserMessageId);
    if (!lastUser) return;
    chat.setEditingMessageId(lastUser.id);
    chat.setEditingDraft(lastUser.content);
  };

  return (
    <div className="composer-area">
      {chat.showScroll && hasShownMessages && (
        <button
          className="scroll-bottom"
          title="Jump to latest"
          aria-label="Jump to latest"
          onClick={chat.scrollToBottom}
        >
          <ArrowDown size={15} /> Latest
        </button>
      )}
      {session.error && !(chat.failedTurn?.reason === 'failed' && hasShownMessages) && (
        <div className="error-banner" role="alert">
          <span>{session.error}</span>
          <div>
            {isTenantInactiveError(session.error, session.errorCode) && (
              <button onClick={() => void session.disconnect()}>Disconnect</button>
            )}
            {isRenewalRequiredError(session.error, session.errorCode) && (
              <button onClick={() => void session.renewBrowser()}>Renew access</button>
            )}
            {isEntitlementErrorCode(session.errorCode) && (
              <button onClick={() => nav.navigate('settings')}>Open Plan &amp; Usage</button>
            )}
            {ownerDid && (
              <button
                type="button"
                onClick={() => {
                  const conv = chat.current;
                  chat.setFeedbackModal({
                    scope: conv
                      ? { kind: 'conversation', conversationId: conv.id }
                      : { kind: 'general', conversationId: null },
                    ...(conv ? { conversation: conv, messages: [...chat.messages] } : {}),
                    rating: 'down',
                    source: 'error_banner',
                    failure: {
                      source: 'error-banner',
                      ...(session.errorCode ? { errorCode: session.errorCode } : {}),
                      errorMessage: session.error,
                      occurredAt: new Date().toISOString(),
                    },
                  });
                }}
              >
                Report issue
              </button>
            )}
            {chat.selected && !chat.busy && (
              <button onClick={() => void chat.selectConversation(chat.selected!, true)}>Reload</button>
            )}
            <button aria-label="Dismiss error" onClick={session.clearAppError}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
      {overview?.suspended ? (
        <div className="error-banner" role="alert" data-testid="composer-suspended-banner">
          <span>This account is currently paused. Contact support if you think this is a mistake.</span>
          <div>
            <button type="button" onClick={() => nav.navigate('settings')}>
              Open Plan &amp; Usage
            </button>
          </div>
        </div>
      ) : overview && !overview.plan.active ? (
        <div className="notice-banner usage-banner-warn" role="status" data-testid="composer-plan-expired-banner">
          <span>
            Your 13-week Briand AI plan has ended.
            {overview.plan.vmSeatActive ? ' Your chats, Library, and Files remain available.' : ''}
          </span>
          <button type="button" onClick={() => nav.navigate('settings')}>
            Renew plan
          </button>
        </div>
      ) : overview && privateAi?.inBuffer ? (
        <div className="notice-banner usage-banner-warn" role="status" data-testid="composer-buffer-banner">
          <span>
            Finishing active work using your completion buffer. New tasks resume after reset
            {resetCountdown ? ` (${resetCountdown.toLowerCase()})` : ''}.
          </span>
          <button type="button" onClick={() => nav.navigate('settings')}>
            View usage
          </button>
        </div>
      ) : overview && privateAi?.exhausted ? (
        <div className="notice-banner usage-banner-danger" role="status" data-testid="composer-limit-banner">
          <span>
            You’ve reached 100% of your weekly Private AI allowance.{resetCountdown ? ` ${resetCountdown}.` : ''}
          </span>
          <button type="button" onClick={() => nav.navigate('settings')}>
            View usage
          </button>
        </div>
      ) : overview && privateAi && privateAi.percent >= 90 ? (
        <div className="notice-banner usage-banner-warn" role="status" data-testid="composer-near-limit-banner">
          <span>
            You’ve used {Math.round(privateAi.percent)}% of your weekly Private AI allowance. Scheduled routines pause
            at 90%.{resetCountdown ? ` ${resetCountdown}.` : ''}
          </span>
          <button type="button" onClick={() => nav.navigate('settings')}>
            View usage
          </button>
        </div>
      ) : null}
      {session.backgroundConnection.phase === 'connecting' && hasShownMessages && (
        <div className="notice-banner workspace-status-banner" role="status">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          <span>{describeBackgroundStage(session.backgroundConnection.stage).title}</span>
        </div>
      )}
      {session.serverStatus !== null && !status.inferenceReady && (
        <div className="notice-banner" role="status">
          Your wallet is connected, but Briand’s AI service isn’t available right now.
        </div>
      )}
      {session.dataConnected &&
        !attachments.attachmentsAllowed &&
        !attachments.draftAttachments.length &&
        hasMessageAttachments && (
          <div className="notice-banner renewal-banner">
            <span>Allow attachment access to open the files in this chat.</span>
            <button
              disabled={chat.busy || attachments.enablingAttachments}
              onClick={() => void attachments.enableAttachments()}
            >
              Enable attachments
            </button>
          </div>
        )}
      {attachments.shareBanner && (
        <div className="notice-banner share-banner" role="status">
          <span>{attachments.shareBanner}</span>
          <button type="button" aria-label="Dismiss notice" onClick={() => attachments.setShareBanner('')}>
            <X size={14} />
          </button>
        </div>
      )}
      <form
        className={`composer${singleRow ? ' single-row' : ''}${writing ? ' writing' : ''} ${attachments.draggingFiles ? 'attachment-dragging' : ''} ${voice.phase !== 'idle' ? 'voice-active' : ''}`}
        onSubmit={e => {
          if (voice.phase !== 'idle') {
            e.preventDefault();
            return;
          }
          if (isRunning) {
            e.preventDefault();
            void chat.sendSteering();
            return;
          }
          void chat.send(e);
        }}
      >
        <AttachmentComposer
          files={attachments.draftAttachments}
          onRemove={id => void attachments.removeAttachment(id)}
          disabled={chat.busy || !!attachments.removingAttachment || voice.phase !== 'idle'}
          authorized={attachments.attachmentsAllowed}
          enabling={attachments.enablingAttachments}
          onEnable={() => void attachments.enableAttachments()}
          connected={session.dataConnected}
          onSuggest={!hasText && !isRunning && voice.phase === 'idle' ? suggest : undefined}
          onQuickCapture={
            session.dataConnected &&
            attachments.attachmentsAllowed &&
            attachments.draftAttachments.length > 0 &&
            !chat.busy
              ? () => void chat.send(undefined, undefined, undefined, { quickCapture: true })
              : undefined
          }
        />
        <VoiceDictationNotice message={voice.notice} onDismiss={voice.dismissNotice} />
        {canSuggest && offerIdeas && (
          <div className="follow-ups" role="group" aria-label="Follow-up ideas">
            {followUps.map(([label, text]) => (
              <button className="chip" type="button" key={label} onClick={() => suggest(text)}>
                {label}
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={chat.composerRef}
          aria-label="Message Briand"
          placeholder={
            voice.phase === 'starting'
              ? 'Starting microphone…'
              : voice.phase === 'recording'
                ? 'Listening…'
                : voice.phase === 'transcribing'
                  ? 'Transcribing…'
                  : isRunning
                    ? 'Add instructions while Briand works…'
                    : hasFiles
                      ? 'Ask about your files…'
                      : chat.selected
                        ? 'Reply to Briand…'
                        : 'Ask Briand anything…'
          }
          value={chat.draft}
          readOnly={voice.phase !== 'idle'}
          onChange={e => chat.setDraft(e.target.value)}
          onPaste={attachments.pasteFiles}
          onKeyDown={e => {
            if (voice.phase !== 'idle') {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (voice.phase === 'recording') void voice.finish({ autoSubmit: true });
              }
              return;
            }
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape' && (writing || offerIdeas)) {
              e.preventDefault();
              setExpanded(false);
              setOfferIdeas(false);
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && (!writing || e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              if (isRunning) void chat.sendSteering();
              else void chat.send();
            } else if (e.key === 'ArrowUp' && !chat.draft && canEditLastUser) {
              e.preventDefault();
              editLastUser();
            }
          }}
          rows={1}
          maxLength={24000}
          disabled={chat.loadingChat || (chat.busy && !!attachments.draftAttachments.length)}
        />
        {voice.phase === 'recording' && (
          <label className="voice-pause-option">
            <input
              type="checkbox"
              checked={voice.sendOnPause}
              onChange={event => voice.chooseSendOnPause(event.target.checked)}
            />
            Send on pause
          </label>
        )}
        <div className="composer-bottom">
          {voice.phase !== 'idle' ? (
            <VoiceDictationBar
              phase={voice.phase}
              elapsedMs={voice.elapsedMs}
              levelRef={voice.levelRef}
              onCancel={voice.cancel}
              onFinish={() => void voice.finish()}
            />
          ) : (
            <>
              <div className="composer-left-actions">
                <AttachmentPicker
                  onFiles={attachments.addFiles}
                  disabled={chat.busy || !!attachments.removingAttachment || attachments.enablingAttachments}
                />
                {hasShownMessages && <ChatOutline key={selected} messages={chat.shownMessages} />}
              </div>
              <div className="composer-right-actions">
                {canSuggest && (
                  <button
                    type="button"
                    className="icon-button composer-ideas"
                    aria-label="Follow-up ideas"
                    aria-expanded={offerIdeas}
                    title="Follow-up ideas"
                    onClick={() => setOfferIdeas(open => !open)}
                  >
                    <Sparkles size={17} /> <span>Ideas</span>
                  </button>
                )}
                {hasText && !isRunning && (
                  <button
                    type="button"
                    className="icon-button composer-expand"
                    aria-label={writing ? 'Collapse editor' : 'Expand editor'}
                    title={writing ? 'Collapse editor (Esc)' : 'Expand editor'}
                    aria-expanded={writing}
                    onClick={() => {
                      setExpanded(!writing);
                      composerRef.current?.focus();
                    }}
                  >
                    {writing ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
                  </button>
                )}
                {voice.available && !isRunning && (
                  <VoiceDictationButton
                    disabled={chat.loadingChat || attachments.enablingAttachments || !!attachments.removingAttachment}
                    onStart={() => void voice.start()}
                  />
                )}
                {isRunning ? (
                  <div className="composer-running-actions">
                    {chat.draft.trim() && canSteer && (
                      <button
                        type="button"
                        className="button secondary small composer-steer-btn"
                        title="Add instructions to this request"
                        disabled={chat.steerBusy}
                        onClick={() => void chat.sendSteering()}
                      >
                        {chat.steerBusy ? <LoaderCircle size={13} className="spin" /> : 'Guide'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="send-button stop"
                      disabled={chat.stopping}
                      aria-label="Stop response"
                      title="Stop response"
                      onClick={() => void chat.stopTurn()}
                    >
                      <Square size={14} fill="currentColor" />
                    </button>
                  </div>
                ) : (
                  <button
                    className="send-button"
                    type="submit"
                    disabled={
                      (!chat.draft.trim() && !attachments.draftAttachments.length) ||
                      chat.loadingChat ||
                      attachments.enablingAttachments ||
                      !!attachments.removingAttachment ||
                      (session.dataConnected &&
                        !!attachments.draftAttachments.length &&
                        !attachments.attachmentsAllowed)
                    }
                    aria-label={session.needsRenewal ? 'Renew wallet access to send' : 'Send message'}
                  >
                    <ArrowUp size={19} />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </form>
      <p className="composer-footnote">
        {session.browser.pendingSync ? (
          <>
            <ShieldCheck size={13} /> Waiting to sync with your Enbox Node.
            <button
              className="text-button"
              disabled={chat.busy}
              onClick={() => {
                void browserData
                  .flushPending()
                  .then(() => data.refreshData())
                  .catch(err => session.setError(errorText(err)));
              }}
            >
              Sync now
            </button>
          </>
        ) : (
          <span>
            {writing
              ? 'Enter for a new line · Ctrl or ⌘ + Enter to send'
              : voice.phase === 'recording'
                ? 'Review to edit before sending · Esc to cancel'
                : isRunning
                  ? 'Add instructions while Briand works'
                  : 'Enter to send · Shift + Enter for a new line'}
          </span>
        )}
      </p>
    </div>
  );
}
