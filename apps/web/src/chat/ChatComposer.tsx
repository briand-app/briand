import type { ClipboardEvent, FormEvent, RefObject } from 'react';
import { ArrowDown, ArrowUp, LoaderCircle, ShieldCheck, Square, X } from 'lucide-react';
import AttachmentComposer, { AttachmentPicker } from './AttachmentComposer';
import { describeBackgroundStage, type BackgroundSetupStage } from '../background-client';
import type { FeedbackModalState } from '../shell/types';
import { isEntitlementErrorCode, isRenewalRequiredError, isTenantInactiveError } from '../shared/ui';
import { isVoiceCaptureSupported } from '../voice-capture';
import {
  VoiceDictationBar,
  VoiceDictationButton,
  VoiceDictationNotice,
  type useVoiceDictation,
} from '../voice/VoiceDictation';
import { VoiceModeButton } from '../voice/VoiceModeOverlay';
import type { DraftAttachment, FailedTurnState } from './types';

export interface ChatComposerProps {
  composerRef: RefObject<HTMLTextAreaElement | null>;
  ownerDid?: string;
  selectedConversationId: string | null;
  dataConnected: boolean;
  needsRenewal: boolean;
  serverStatusLoaded: boolean;
  inferenceReady: boolean;
  speechReady?: boolean;
  ttsReady?: boolean;
  backgroundConnecting: boolean;
  backgroundStage?: BackgroundSetupStage;
  pendingSync?: number;
  hasShownMessages: boolean;
  hasMessageAttachments: boolean;
  showScroll: boolean;
  error: string;
  errorCode?: string;
  failedTurn: FailedTurnState | null;
  shareBanner: string;
  draft: string;
  draftAttachments: DraftAttachment[];
  attachmentsAllowed: boolean;
  enablingAttachments: boolean;
  removingAttachment: string | null;
  draggingFiles: boolean;
  busy: boolean;
  hasConversationWork: boolean;
  loadingChat: boolean;
  stopping: boolean;
  steerBusy: boolean;
  canSteer: boolean;
  canEditLastUser: boolean;
  voice: ReturnType<typeof useVoiceDictation>;
  onScrollToBottom: () => void;
  onDisconnect: () => void;
  onRenewBrowser: () => void;
  onOpenSettings: () => void;
  onOpenFeedback: (modal: FeedbackModalState) => void;
  onReloadConversation: (conversationId: string) => void;
  onDismissError: () => void;
  onEnableAttachments: () => void;
  onDismissShareBanner: () => void;
  onDraftChange: (value: string) => void;
  onPasteFiles: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  onAddFiles: (files: File[]) => void;
  onRemoveAttachment: (uploadId: string) => void;
  onQuickCapture: () => void;
  onSubmit: (event?: FormEvent) => void;
  onSendSteering: () => void;
  onStopTurn: () => void;
  onEditLastUser: () => void;
  onOpenVoiceMode: () => void;
  onSyncPending: () => void;
}

export function ChatComposer({
  composerRef,
  ownerDid,
  selectedConversationId,
  dataConnected,
  needsRenewal,
  serverStatusLoaded,
  inferenceReady,
  speechReady,
  ttsReady,
  backgroundConnecting,
  backgroundStage,
  pendingSync,
  hasShownMessages,
  hasMessageAttachments,
  showScroll,
  error,
  errorCode,
  failedTurn,
  shareBanner,
  draft,
  draftAttachments,
  attachmentsAllowed,
  enablingAttachments,
  removingAttachment,
  draggingFiles,
  busy,
  hasConversationWork,
  loadingChat,
  stopping,
  steerBusy,
  canSteer,
  canEditLastUser,
  voice,
  onScrollToBottom,
  onDisconnect,
  onRenewBrowser,
  onOpenSettings,
  onOpenFeedback,
  onReloadConversation,
  onDismissError,
  onEnableAttachments,
  onDismissShareBanner,
  onDraftChange,
  onPasteFiles,
  onAddFiles,
  onRemoveAttachment,
  onQuickCapture,
  onSubmit,
  onSendSteering,
  onStopTurn,
  onEditLastUser,
  onOpenVoiceMode,
  onSyncPending,
}: ChatComposerProps) {
  const isRunning = busy || hasConversationWork;

  return (
    <div className="composer-area">
      {showScroll && (
        <button
          className="scroll-bottom icon-button"
          title="Jump to latest"
          aria-label="Jump to latest"
          onClick={onScrollToBottom}
        >
          <ArrowDown size={18} />
        </button>
      )}
      {error && !(failedTurn?.reason === 'failed' && hasShownMessages) && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <div>
            {isTenantInactiveError(error, errorCode) && <button onClick={onDisconnect}>Disconnect</button>}
            {isRenewalRequiredError(error, errorCode) && <button onClick={onRenewBrowser}>Renew access</button>}
            {isEntitlementErrorCode(errorCode) && <button onClick={onOpenSettings}>Open Plan &amp; Credits</button>}
            {ownerDid && (
              <button
                type="button"
                onClick={() =>
                  onOpenFeedback({
                    rating: 'down',
                    failure: {
                      source: 'error-banner',
                      ...(errorCode ? { errorCode } : {}),
                      errorMessage: error,
                      occurredAt: new Date().toISOString(),
                    },
                  })
                }
              >
                Report issue
              </button>
            )}
            {selectedConversationId && !busy && (
              <button onClick={() => onReloadConversation(selectedConversationId)}>Reload</button>
            )}
            <button aria-label="Dismiss error" onClick={onDismissError}>
              <X size={15} />
            </button>
          </div>
        </div>
      )}
      {backgroundConnecting && hasShownMessages && (
        <div className="notice-banner workspace-status-banner" role="status">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          <span>{describeBackgroundStage(backgroundStage).title}</span>
        </div>
      )}
      {serverStatusLoaded && !inferenceReady && (
        <div className="notice-banner" role="status">
          Your wallet is connected, but Briand’s AI service isn’t available right now.
        </div>
      )}
      {dataConnected && !attachmentsAllowed && !draftAttachments.length && hasMessageAttachments && (
        <div className="notice-banner renewal-banner">
          <span>Allow attachment access to open the files in this chat.</span>
          <button disabled={busy || enablingAttachments} onClick={onEnableAttachments}>
            Enable attachments
          </button>
        </div>
      )}
      {shareBanner && (
        <div className="notice-banner share-banner" role="status">
          <span>{shareBanner}</span>
          <button type="button" aria-label="Dismiss notice" onClick={onDismissShareBanner}>
            <X size={14} />
          </button>
        </div>
      )}
      <form
        className={`composer ${draggingFiles ? 'attachment-dragging' : ''} ${voice.phase !== 'idle' ? 'voice-active' : ''}`}
        onSubmit={e => {
          if (voice.phase !== 'idle') {
            e.preventDefault();
            return;
          }
          if (isRunning) {
            e.preventDefault();
            onSendSteering();
            return;
          }
          onSubmit(e);
        }}
      >
        <AttachmentComposer
          files={draftAttachments}
          onRemove={onRemoveAttachment}
          disabled={busy || !!removingAttachment || voice.phase !== 'idle'}
          authorized={attachmentsAllowed}
          enabling={enablingAttachments}
          onEnable={onEnableAttachments}
          connected={dataConnected}
          onQuickCapture={
            dataConnected && attachmentsAllowed && draftAttachments.length > 0 && !busy ? onQuickCapture : undefined
          }
        />
        <VoiceDictationNotice message={voice.notice} onDismiss={voice.dismissNotice} />
        <textarea
          ref={composerRef}
          aria-label="Message Briand"
          placeholder={
            voice.phase === 'recording'
              ? 'Listening…'
              : voice.phase === 'transcribing'
                ? 'Transcribing…'
                : isRunning
                  ? 'Send guidance mid-flight (or press Stop)…'
                  : selectedConversationId
                    ? 'Reply to Briand…'
                    : 'Ask Briand anything, or share something worth remembering…'
          }
          value={draft}
          readOnly={voice.phase !== 'idle'}
          onChange={e => onDraftChange(e.target.value)}
          onPaste={onPasteFiles}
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
              if (isRunning) onSendSteering();
              else onSubmit();
            } else if (e.key === 'ArrowUp' && !draft && canEditLastUser) {
              e.preventDefault();
              onEditLastUser();
            }
          }}
          rows={1}
          maxLength={24000}
          disabled={loadingChat || (busy && !!draftAttachments.length)}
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
                <AttachmentPicker onFiles={onAddFiles} disabled={busy || !!removingAttachment || enablingAttachments} />
              </div>
              <div className="composer-right-actions">
                {voice.available && !isRunning && (
                  <VoiceDictationButton
                    disabled={loadingChat || enablingAttachments || !!removingAttachment}
                    onStart={() => void voice.start()}
                  />
                )}
                {isRunning ? (
                  <div className="composer-running-actions">
                    {draft.trim() && canSteer && (
                      <button
                        type="button"
                        className="button secondary small composer-steer-btn"
                        disabled={steerBusy}
                        onClick={onSendSteering}
                      >
                        {steerBusy ? <LoaderCircle size={13} className="spin" /> : 'Steer'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="send-button stop"
                      disabled={stopping}
                      aria-label="Stop response"
                      title="Stop response"
                      onClick={onStopTurn}
                    >
                      <Square size={14} fill="currentColor" />
                    </button>
                  </div>
                ) : dataConnected &&
                  !needsRenewal &&
                  speechReady &&
                  ttsReady &&
                  isVoiceCaptureSupported() &&
                  !draft.trim() &&
                  !draftAttachments.length ? (
                  <VoiceModeButton
                    disabled={loadingChat || enablingAttachments || !!removingAttachment}
                    onStart={onOpenVoiceMode}
                  />
                ) : (
                  <button
                    className="send-button"
                    type="submit"
                    disabled={
                      (!draft.trim() && !draftAttachments.length) ||
                      loadingChat ||
                      enablingAttachments ||
                      !!removingAttachment ||
                      (dataConnected && !!draftAttachments.length && !attachmentsAllowed)
                    }
                    aria-label={needsRenewal ? 'Renew wallet access to send' : 'Send message'}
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
        {pendingSync ? (
          <>
            <ShieldCheck size={13} /> Waiting to sync with your Enbox Node.
            <button className="text-button" disabled={busy} onClick={onSyncPending}>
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
