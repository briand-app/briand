import { Fragment, lazy, Suspense, type FormEvent } from 'react';
import { Check, Database, LoaderCircle, Trash2 } from 'lucide-react';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import type { FeedbackRecord } from '@briand/shared/traces';
import type { Conversation, Memory, Message, SpeechVoiceOption } from '../api';
import AppCreator, { draftFromApp } from '../apps/AppCreator';
import { findDirectoryBundle } from '../browser-protocols';
import type { VoiceTurnCallbacks } from '../chat/types';
import ConversationImport from './ConversationImport';
import FeedbackDialog from './FeedbackDialog';
import type { PreparedConnectorModuleDraft } from '../inbox-service';
import type { UserProfile } from '../profile-service';
import { Modal } from '../shared/ui';
import type { CapturedVoiceAudio } from '../voice-capture';
import { VoiceModeOverlay } from '../voice/VoiceModeOverlay';
import type { EditingAppPane, FeedbackModalState, ProfileWizardMode, PurgePreviewState } from './types';

const ProfileWizard = lazy(() => import('../settings/ProfileWizard'));

export interface AppModalsProps {
  ownerDid?: string;
  currentConversation?: Conversation;
  messages: Message[];
  memories: Memory[];
  jobs: BackgroundJob[];
  briandVersion?: string;
  editingAppPane?: EditingAppPane;
  onCloseEditingApp: () => void;
  onAppCreated: () => void;
  voiceModeOpen: boolean;
  ttsVoices: readonly SpeechVoiceOption[];
  activeTtsVoice: string;
  onSelectTtsVoice: (voiceId: string) => void;
  onVoiceTranscribe: (
    audio: CapturedVoiceAudio,
    signal: AbortSignal,
    options?: { replace?: boolean },
  ) => Promise<string>;
  onVoiceSynthesize: (
    text: string,
    voiceId: string,
    signal: AbortSignal,
  ) => Promise<{ audio: ArrayBuffer; contentType: string }>;
  onRunVoiceTurn: (transcript: string, callbacks: VoiceTurnCallbacks) => Promise<void>;
  onStopTurn: () => Promise<void>;
  onCloseVoiceMode: () => void;
  feedbackModal: FeedbackModalState | null;
  onFeedbackSubmitted: (record: FeedbackRecord & { id?: string }) => void;
  onCloseFeedback: () => void;
  importing: boolean;
  onCloseImporting: () => void;
  editingMemory: Memory | null;
  editText: string;
  memoryBusy: boolean;
  onEditTextChange: (value: string) => void;
  onSaveMemory: (event: FormEvent) => void | Promise<void>;
  onCloseEditingMemory: () => void;
  purgePreview: PurgePreviewState | null;
  onConfirmCleanForget: () => void;
  onClosePurgePreview: () => void;
  disconnectWarning: string | null;
  disconnecting: boolean;
  onForceDisconnect: () => void;
  onCloseDisconnectWarning: () => void;
  deleting: Conversation | null;
  deletingBusy: boolean;
  deletingError: string;
  onConfirmDeleteConversation: () => void;
  onCancelDeleteConversation: () => void;
  renaming: boolean;
  newTitle: string;
  onNewTitleChange: (value: string) => void;
  onRenameConversation: (event: FormEvent) => void | Promise<void>;
  onCloseRenaming: () => void;
  mcpApprovalOpen: boolean;
  linkedDraft?: PreparedConnectorModuleDraft;
  savedDraftModule?: string;
  mcpApproving: boolean;
  mcpApprovalError: string;
  onResolveLinkedDraft: (approve: boolean) => void;
  onCloseMcpApproval: () => void;
  profileWizardMode: ProfileWizardMode;
  userProfile: UserProfile | null;
  onProfileSaved: (profile: UserProfile) => void;
  onCloseProfileWizard: () => void;
}

export function AppModals({
  ownerDid,
  currentConversation,
  messages,
  memories,
  jobs,
  briandVersion,
  editingAppPane,
  onCloseEditingApp,
  onAppCreated,
  voiceModeOpen,
  ttsVoices,
  activeTtsVoice,
  onSelectTtsVoice,
  onVoiceTranscribe,
  onVoiceSynthesize,
  onRunVoiceTurn,
  onStopTurn,
  onCloseVoiceMode,
  feedbackModal,
  onFeedbackSubmitted,
  onCloseFeedback,
  importing,
  onCloseImporting,
  editingMemory,
  editText,
  memoryBusy,
  onEditTextChange,
  onSaveMemory,
  onCloseEditingMemory,
  purgePreview,
  onConfirmCleanForget,
  onClosePurgePreview,
  disconnectWarning,
  disconnecting,
  onForceDisconnect,
  onCloseDisconnectWarning,
  deleting,
  deletingBusy,
  deletingError,
  onConfirmDeleteConversation,
  onCancelDeleteConversation,
  renaming,
  newTitle,
  onNewTitleChange,
  onRenameConversation,
  onCloseRenaming,
  mcpApprovalOpen,
  linkedDraft,
  savedDraftModule,
  mcpApproving,
  mcpApprovalError,
  onResolveLinkedDraft,
  onCloseMcpApproval,
  profileWizardMode,
  userProfile,
  onProfileSaved,
  onCloseProfileWizard,
}: AppModalsProps) {
  return (
    <>
      {editingAppPane && ownerDid && (
        <AppCreator
          owner={ownerDid}
          draft={draftFromApp(editingAppPane.app)}
          context={editingAppPane.buildJobId ? { buildJobId: editingAppPane.buildJobId } : undefined}
          onClose={onCloseEditingApp}
          onCreated={onAppCreated}
        />
      )}

      {voiceModeOpen && (
        <VoiceModeOverlay
          open={voiceModeOpen}
          voices={ttsVoices}
          selectedVoice={activeTtsVoice}
          onSelectVoice={onSelectTtsVoice}
          onTranscribe={onVoiceTranscribe}
          onSynthesize={onVoiceSynthesize}
          onRunTurn={onRunVoiceTurn}
          onStopTurn={onStopTurn}
          onClose={onCloseVoiceMode}
        />
      )}

      {feedbackModal && ownerDid && (feedbackModal.conversation || currentConversation || feedbackModal.failure) && (
        <FeedbackDialog
          owner={ownerDid}
          conversation={feedbackModal.conversation ?? currentConversation}
          messages={
            feedbackModal.messages ??
            (feedbackModal.conversation ? undefined : currentConversation ? messages : undefined)
          }
          jobs={jobs}
          briandVersion={briandVersion}
          initialRating={feedbackModal.rating}
          targetMessageId={feedbackModal.targetMessageId}
          targetTraceId={feedbackModal.targetTraceId}
          failure={feedbackModal.failure}
          onSubmitted={onFeedbackSubmitted}
          onClose={onCloseFeedback}
        />
      )}

      {importing && (
        <Modal
          title="Import past conversations"
          description="Bring your ChatGPT or Claude history into Briand."
          onClose={onCloseImporting}
          wide
        >
          <ConversationImport />
        </Modal>
      )}

      {editingMemory && (
        <Modal
          title="Edit memory"
          description="Update what Briand remembers across your chats and connected tools."
          onClose={onCloseEditingMemory}
        >
          <form className="edit-form" onSubmit={e => void onSaveMemory(e)}>
            <label htmlFor="memory-content">Memory</label>
            <textarea
              id="memory-content"
              value={editText}
              onChange={e => onEditTextChange(e.target.value)}
              rows={5}
              maxLength={2000}
              autoFocus
            />
            <button className="button primary" disabled={memoryBusy || !editText.trim()}>
              {memoryBusy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />} Save memory
            </button>
          </form>
        </Modal>
      )}

      {purgePreview && (
        <Modal
          title="Forget and remove related items"
          description="Forgetting this also removes everything that was derived from it. Here is what will be cleared."
          onClose={onClosePurgePreview}
        >
          <div className="purge-summary">
            <strong>{purgePreview.plan.summaryText}</strong>
          </div>
          {purgePreview.plan.derivedMemoryIds.length > 0 && (
            <div className="purge-list">
              <strong>Related memories ({purgePreview.plan.derivedMemoryIds.length}):</strong>
              <ul>
                {purgePreview.plan.derivedMemoryIds.map(id => (
                  <li key={id}>{memories.find(item => item.id === id)?.content || id}</li>
                ))}
              </ul>
            </div>
          )}
          {purgePreview.plan.workerNodeImpacts.length > 0 && (
            <div className="purge-list">
              <strong>Background workers:</strong>
              <ul>
                {purgePreview.plan.workerNodeImpacts.map(impact => (
                  <li key={impact.slotIndex}>
                    {impact.workerName} (Slot #{String(impact.slotIndex).padStart(2, '0')}): {impact.proposalsCount}{' '}
                    {impact.proposalsCount === 1 ? 'proposal' : 'proposals'}
                    {impact.contextScrubbed ? ' + active workspace summary' : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="modal-actions">
            <button className="button secondary" disabled={memoryBusy} onClick={onClosePurgePreview}>
              Keep it
            </button>
            <button className="button destructive" disabled={memoryBusy} onClick={onConfirmCleanForget}>
              {memoryBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />} Forget permanently
            </button>
          </div>
        </Modal>
      )}

      {disconnectWarning && (
        <Modal
          title="Unsynced changes on this device"
          description={disconnectWarning}
          onClose={() => {
            if (!disconnecting) onCloseDisconnectWarning();
          }}
        >
          <p className="field-hint">
            If you disconnect now, any changes that haven’t synced to your Enbox Node yet will be cleared from this
            browser.
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="button secondary"
              disabled={disconnecting}
              onClick={onCloseDisconnectWarning}
            >
              Keep connected
            </button>
            <button type="button" className="button destructive" disabled={disconnecting} onClick={onForceDisconnect}>
              {disconnecting ? <LoaderCircle size={15} className="spin" /> : null} Disconnect anyway
            </button>
          </div>
        </Modal>
      )}

      {deleting && (
        <Modal
          title="Delete this conversation?"
          description={`“${deleting.title}” and its messages and unshared files will be removed from your Enbox Node. Memories are kept in Memory.`}
          closeDisabled={deletingBusy}
          onClose={() => {
            if (!deletingBusy) onCancelDeleteConversation();
          }}
        >
          <p className="field-hint">Deleted chats won’t reappear on your other devices.</p>
          {deletingError && (
            <p className="inline-error" role="alert">
              {deletingError}
            </p>
          )}
          <div className="modal-actions">
            <button className="button secondary" disabled={deletingBusy} onClick={onCancelDeleteConversation}>
              Keep it
            </button>
            <button className="button destructive" disabled={deletingBusy} onClick={onConfirmDeleteConversation}>
              {deletingBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}{' '}
              {deletingBusy ? 'Deleting…' : 'Delete conversation'}
            </button>
          </div>
        </Modal>
      )}

      {renaming && (
        <Modal title="Rename conversation" onClose={onCloseRenaming}>
          <form className="edit-form" onSubmit={e => void onRenameConversation(e)}>
            <label htmlFor="conversation-title">Conversation title</label>
            <input
              id="conversation-title"
              value={newTitle}
              onChange={e => onNewTitleChange(e.target.value)}
              maxLength={120}
              autoFocus
            />
            <button className="button primary" disabled={!newTitle.trim()}>
              Save title <Check size={15} />
            </button>
          </form>
        </Modal>
      )}

      {mcpApprovalOpen && (linkedDraft || savedDraftModule) && (
        <Modal
          title={savedDraftModule ? 'Record saved' : 'Review this save'}
          description={
            savedDraftModule
              ? undefined
              : 'A connected tool prepared this record. Check the fields, then save it to your Enbox Node or decline.'
          }
          onClose={onCloseMcpApproval}
        >
          {savedDraftModule ? (
            <>
              <p>Saved to {savedDraftModule}.</p>
              <div className="modal-actions">
                <button className="button primary" onClick={onCloseMcpApproval}>
                  Done
                </button>
              </div>
            </>
          ) : (
            linkedDraft && (
              <>
                <h3 className="save-card-title">
                  <Database size={16} /> {findDirectoryBundle(linkedDraft.protocol)?.label || linkedDraft.protocol}
                </h3>
                <dl className="kv draft-fields">
                  {Object.entries(linkedDraft.data).map(([field, value]) => (
                    <Fragment key={field}>
                      <dt>{field}</dt>
                      <dd>{typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')}</dd>
                    </Fragment>
                  ))}
                </dl>
                {mcpApprovalError && (
                  <p className="inline-error" role="alert">
                    {mcpApprovalError}
                  </p>
                )}
                <div className="modal-actions">
                  <button
                    className="button secondary"
                    disabled={mcpApproving}
                    onClick={() => onResolveLinkedDraft(false)}
                  >
                    Decline
                  </button>
                  <button className="button primary" disabled={mcpApproving} onClick={() => onResolveLinkedDraft(true)}>
                    {mcpApproving ? 'Working…' : 'Save record'}
                  </button>
                </div>
              </>
            )
          )}
        </Modal>
      )}

      {profileWizardMode && ownerDid && (
        <Suspense fallback={null}>
          <ProfileWizard
            ownerDid={ownerDid}
            mode={profileWizardMode}
            initialProfile={userProfile}
            onSaved={onProfileSaved}
            onClose={onCloseProfileWizard}
          />
        </Suspense>
      )}
    </>
  );
}
