import { useLayoutEffect, useState } from 'react';
import { ArrowDown, ArrowUp, LoaderCircle, Maximize2, Minimize2, ShieldCheck, Sparkles, Square, X } from 'lucide-react';
import { describeBackgroundStage } from '../background-client';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import { isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { formatResetCountdown, formatShortDate } from '../shell/usage-copy';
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
  const { data, nav, session, usage, attachments, chat, voice: chatVoice } = app;
  const voice = chatVoice.voice;
  const ownerDid = session.browser.did;
  const status = session.status!;
  const isRunning = chat.busy || chat.conversationWork.length > 0;
  const hasShownMessages = chat.shownMessages.length > 0;
  const canSteer = Boolean(chat.activeJobIdRef.current || chat.conversationWork[0]?.id);
  const canEditLastUser = Boolean(chat.canManageChatTurns && chat.lastUserMessageId);

  const plan = usage.plan;
  const privateAi = plan?.buckets.privateAi ?? null;
  const accountSuspended = Boolean(usage.overview?.suspended);
  const privateAiState = accountSuspended
    ? 'suspended'
    : plan && !plan.aiActive
      ? 'plan_expired'
      : (privateAi?.admissionState ?? null);
  const privateAiPaused =
    privateAiState === 'suspended' ||
    privateAiState === 'plan_expired' ||
    privateAiState === 'weekly_limit' ||
    privateAiState === 'buffer_exhausted' ||
    privateAiState === 'pending_hold';
  const showNearLimit = !privateAiPaused && privateAiState === 'near_limit' && privateAi !== null;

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
      {showNearLimit && privateAi && (
        <div className="composer-usage-banner is-warn" role="status" data-testid="composer-near-limit-banner">
          <span>
            You&apos;ve used {privateAi.percentUsed}% of this week&apos;s Private AI allowance. We&apos;ve set aside a
            little extra for work already in progress.
          </span>
        </div>
      )}
      {privateAiPaused && (
        <div
          className={`composer-usage-banner ${privateAiState === 'pending_hold' ? 'is-warn' : 'is-paused'}`}
          role="status"
          data-testid="composer-usage-paused-banner"
          data-usage-state={privateAiState ?? undefined}
        >
          <span>
            {privateAiState === 'suspended'
              ? 'This account is currently paused. Check Settings for your Support ID if you think this is a mistake.'
              : privateAiState === 'pending_hold'
                ? 'Remaining Private AI allowance is temporarily held by work in progress. Once active tasks finish, unused allowance becomes available again.'
                : privateAiState === 'plan_expired'
                  ? 'Your Private AI plan has ended. Chats, Library, Files, and built Apps stay usable — redeem an invite code in Plan & Usage to renew.'
                  : privateAi?.isFinalWeek && plan
                    ? `You've reached this week's Private AI allowance during your final week (Week ${plan.currentWeek}/${plan.totalWeeks}${plan.aiExpiresAt ? `, ends ${formatShortDate(plan.aiExpiresAt)}` : ''}). Chats, Library, Files, and Apps remain usable.`
                    : `You've reached this week's Private AI allowance${privateAi?.resetsAt ? ` (${formatResetCountdown(privateAi.resetsAt)})` : ''}. Your draft stays safe here, and Chats, Library, Files, and Apps remain usable.`}
          </span>
          <div className="composer-usage-actions">
            {(privateAiState === 'pending_hold' ||
              privateAiState === 'weekly_limit' ||
              privateAiState === 'buffer_exhausted') && (
              <button
                type="button"
                className="button secondary small"
                disabled={usage.loading}
                onClick={() => void usage.retry()}
              >
                {usage.loading ? <LoaderCircle size={12} className="spin" /> : null}
                {privateAiState === 'pending_hold' ? 'Refresh' : 'Retry'}
              </button>
            )}
            <button type="button" className="button secondary small" onClick={() => nav.navigate('settings')}>
              Open Plan &amp; Usage
            </button>
          </div>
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
          if (privateAiPaused) {
            e.preventDefault();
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
              else if (!privateAiPaused) void chat.send();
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
                    disabled={
                      privateAiPaused ||
                      chat.loadingChat ||
                      attachments.enablingAttachments ||
                      !!attachments.removingAttachment
                    }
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
                      privateAiPaused ||
                      (!chat.draft.trim() && !attachments.draftAttachments.length) ||
                      chat.loadingChat ||
                      attachments.enablingAttachments ||
                      !!attachments.removingAttachment ||
                      (session.dataConnected &&
                        !!attachments.draftAttachments.length &&
                        !attachments.attachmentsAllowed)
                    }
                    aria-label={
                      privateAiPaused
                        ? 'Private AI paused'
                        : session.needsRenewal
                          ? 'Renew wallet access to send'
                          : 'Send message'
                    }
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
