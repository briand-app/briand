import { ArrowDown, ArrowUp, LoaderCircle, ShieldCheck, Square, X } from 'lucide-react';
import { describeBackgroundStage } from '../background-client';
import { browserData } from '../enbox-client';
import { errorText } from '../error-text';
import { isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { isVoiceCaptureSupported } from '../voice-capture';
import { VoiceDictationBar, VoiceDictationButton, VoiceDictationNotice } from '../voice/VoiceDictation';
import { VoiceModeButton } from '../voice/VoiceModeOverlay';
import AttachmentComposer, { AttachmentPicker } from './AttachmentComposer';

export function ChatComposer({
  app,
  hasMessageAttachments,
}: {
  app: WorkspaceAppState;
  hasMessageAttachments: boolean;
}) {
  const { data, nav, session, attachments, chat, voice: chatVoice } = app;
  const voice = chatVoice.voice;
  const ownerDid = session.browser.did;
  const status = session.status!;
  const isRunning = chat.busy || chat.conversationWork.length > 0;
  const hasShownMessages = chat.shownMessages.length > 0;
  const canSteer = Boolean(chat.activeJobIdRef.current || chat.conversationWork[0]?.id);
  const canEditLastUser = Boolean(chat.canManageChatTurns && chat.lastUserMessageId);

  const editLastUser = () => {
    const lastUser = chat.shownMessages.find(message => message.id === chat.lastUserMessageId);
    if (!lastUser) return;
    chat.setEditingMessageId(lastUser.id);
    chat.setEditingDraft(lastUser.content);
  };

  return (
    <div className="composer-area">
      {chat.showScroll && (
        <button
          className="scroll-bottom icon-button"
          title="Jump to latest"
          aria-label="Jump to latest"
          onClick={chat.scrollToBottom}
        >
          <ArrowDown size={18} />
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
              <button onClick={() => nav.navigate('settings')}>Open Plan &amp; Credits</button>
            )}
            {ownerDid && (
              <button
                type="button"
                onClick={() =>
                  chat.setFeedbackModal({
                    rating: 'down',
                    failure: {
                      source: 'error-banner',
                      ...(session.errorCode ? { errorCode: session.errorCode } : {}),
                      errorMessage: session.error,
                      occurredAt: new Date().toISOString(),
                    },
                  })
                }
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
      {attachments.shareBanner && (
        <div className="notice-banner share-banner" role="status">
          <span>{attachments.shareBanner}</span>
          <button type="button" aria-label="Dismiss notice" onClick={() => attachments.setShareBanner('')}>
            <X size={14} />
          </button>
        </div>
      )}
      <form
        className={`composer ${attachments.draggingFiles ? 'attachment-dragging' : ''} ${voice.phase !== 'idle' ? 'voice-active' : ''}`}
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
          onQuickCapture={
            session.dataConnected &&
            attachments.attachmentsAllowed &&
            attachments.draftAttachments.length > 0 &&
            !chat.busy
              ? () => void chat.send(undefined, undefined, undefined, undefined, { quickCapture: true })
              : undefined
          }
        />
        <VoiceDictationNotice message={voice.notice} onDismiss={voice.dismissNotice} />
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
                    ? 'Send guidance mid-flight (or press Stop)…'
                    : chat.selected
                      ? 'Reply to Briand…'
                      : 'Ask Briand anything, or share something worth remembering…'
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
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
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
        <div className="composer-bottom">
          {voice.phase !== 'idle' ? (
            <VoiceDictationBar
              phase={voice.phase}
              elapsedMs={voice.elapsedMs}
              liveStreaming={voice.liveStreaming}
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
              </div>
              <div className="composer-right-actions">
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
                        disabled={chat.steerBusy}
                        onClick={() => void chat.sendSteering()}
                      >
                        {chat.steerBusy ? <LoaderCircle size={13} className="spin" /> : 'Steer'}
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
                ) : session.dataConnected &&
                  !session.needsRenewal &&
                  status.speechReady &&
                  status.ttsReady &&
                  isVoiceCaptureSupported() &&
                  !chat.draft.trim() &&
                  !attachments.draftAttachments.length ? (
                  <VoiceModeButton
                    disabled={chat.loadingChat || attachments.enablingAttachments || !!attachments.removingAttachment}
                    onStart={chatVoice.openVoiceMode}
                  />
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
          <span>Enter to send · Shift + Enter for a new line</span>
        )}
      </p>
    </div>
  );
}
