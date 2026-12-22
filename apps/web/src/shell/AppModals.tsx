import { Fragment, lazy, Suspense } from 'react';
import { Check, Database, LoaderCircle, Trash2 } from 'lucide-react';
import AppCreator, { draftFromApp } from '../apps/AppCreator';
import { findDirectoryBundle } from '../browser-protocols';
import { Modal } from '../shared/ui';
import { VoiceModeOverlay } from '../voice/VoiceModeOverlay';
import ConversationImport from './ConversationImport';
import FeedbackDialog from './FeedbackDialog';
import type { WorkspaceAppState } from './useWorkspaceApp';

const ProfileWizard = lazy(() => import('../settings/ProfileWizard'));

export function AppModals({ app }: { app: WorkspaceAppState }) {
  const { data, nav, session, chat, voice } = app;
  const ownerDid = session.browser.did;

  return (
    <>
      {nav.editingAppPane && ownerDid && (
        <AppCreator
          owner={ownerDid}
          draft={draftFromApp(nav.editingAppPane.app)}
          context={nav.editingAppPane.buildJobId ? { buildJobId: nav.editingAppPane.buildJobId } : undefined}
          onClose={() => nav.setEditingAppPane(undefined)}
          onCreated={() => {
            nav.setEditingAppPane(undefined);
            data.backgroundWork.reload();
          }}
        />
      )}

      {voice.voiceModeOpen && (
        <VoiceModeOverlay
          open={voice.voiceModeOpen}
          voices={session.status?.ttsVoices ?? []}
          selectedVoice={voice.activeTtsVoice}
          onSelectVoice={voice.selectTtsVoice}
          onTranscribe={voice.handleVoiceTranscribe}
          onSynthesize={voice.handleVoiceSynthesize}
          onRunTurn={(transcript, callbacks) =>
            chat.send(undefined, transcript, undefined, { ...callbacks, voiceMode: true })
          }
          onStopTurn={chat.stopTurn}
          onClose={() => voice.setVoiceModeOpen(false)}
        />
      )}

      {chat.feedbackModal &&
        ownerDid &&
        (chat.feedbackModal.conversation || chat.current || chat.feedbackModal.failure) && (
          <FeedbackDialog
            owner={ownerDid}
            conversation={chat.feedbackModal.conversation ?? chat.current}
            messages={
              chat.feedbackModal.messages ??
              (chat.feedbackModal.conversation ? undefined : chat.current ? chat.messages : undefined)
            }
            jobs={data.backgroundWork.jobs}
            briandVersion={session.serverStatus?.version}
            initialRating={chat.feedbackModal.rating}
            targetMessageId={chat.feedbackModal.targetMessageId}
            targetTraceId={chat.feedbackModal.targetTraceId}
            failure={chat.feedbackModal.failure}
            onSubmitted={record => chat.setFeedbacks(prev => [record, ...prev])}
            onClose={() => chat.setFeedbackModal(null)}
          />
        )}

      {nav.importing && (
        <Modal
          title="Import past conversations"
          description="Bring your ChatGPT or Claude history into Briand."
          onClose={() => nav.setImporting(false)}
          wide
        >
          <ConversationImport />
        </Modal>
      )}

      {data.editingMemory && (
        <Modal
          title="Edit memory"
          description="Update what Briand remembers across your chats and connected tools."
          onClose={() => data.setEditingMemory(null)}
        >
          <form className="edit-form" onSubmit={e => void data.saveMemory(e)}>
            <label htmlFor="memory-content">Memory</label>
            <textarea
              id="memory-content"
              value={data.editText}
              onChange={e => data.setEditText(e.target.value)}
              rows={5}
              maxLength={2000}
              autoFocus
            />
            <button className="button primary" disabled={data.memoryBusy || !data.editText.trim()}>
              {data.memoryBusy ? <LoaderCircle size={15} className="spin" /> : <Check size={15} />} Save memory
            </button>
          </form>
        </Modal>
      )}

      {data.purgePreview && (
        <Modal
          title="Forget and remove related items"
          description="Forgetting this also removes everything that was derived from it. Here is what will be cleared."
          onClose={() => data.setPurgePreview(null)}
        >
          <div className="purge-summary">
            <strong>{data.purgePreview.plan.summaryText}</strong>
          </div>
          {data.purgePreview.plan.derivedMemoryIds.length > 0 && (
            <div className="purge-list">
              <strong>Related memories ({data.purgePreview.plan.derivedMemoryIds.length}):</strong>
              <ul>
                {data.purgePreview.plan.derivedMemoryIds.map(id => (
                  <li key={id}>{data.memories.find(item => item.id === id)?.content || id}</li>
                ))}
              </ul>
            </div>
          )}
          {data.purgePreview.plan.workerNodeImpacts.length > 0 && (
            <div className="purge-list">
              <strong>Background workers:</strong>
              <ul>
                {data.purgePreview.plan.workerNodeImpacts.map(impact => (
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
            <button className="button secondary" disabled={data.memoryBusy} onClick={() => data.setPurgePreview(null)}>
              Keep it
            </button>
            <button
              className="button destructive"
              disabled={data.memoryBusy}
              onClick={() => void data.confirmCleanForget()}
            >
              {data.memoryBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />} Forget permanently
            </button>
          </div>
        </Modal>
      )}

      {session.disconnectWarning && (
        <Modal
          title="Unsynced changes on this device"
          description={session.disconnectWarning}
          onClose={() => {
            if (!session.disconnecting) session.setDisconnectWarning(null);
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
              disabled={session.disconnecting}
              onClick={() => session.setDisconnectWarning(null)}
            >
              Keep connected
            </button>
            <button
              type="button"
              className="button destructive"
              disabled={session.disconnecting}
              onClick={() => void session.disconnect(true)}
            >
              {session.disconnecting ? <LoaderCircle size={15} className="spin" /> : null} Disconnect anyway
            </button>
          </div>
        </Modal>
      )}

      {chat.deleting && (
        <Modal
          title="Delete this conversation?"
          description={`“${chat.deleting.title}” and its messages and unshared files will be removed from your Enbox Node. Memories are kept in Memory.`}
          closeDisabled={chat.deletingBusy}
          onClose={() => {
            if (!chat.deletingBusy) {
              chat.setDeleting(null);
              chat.setDeletingError('');
            }
          }}
        >
          <p className="field-hint">Deleted chats won’t reappear on your other devices.</p>
          {chat.deletingError && (
            <p className="inline-error" role="alert">
              {chat.deletingError}
            </p>
          )}
          <div className="modal-actions">
            <button
              className="button secondary"
              disabled={chat.deletingBusy}
              onClick={() => {
                chat.setDeleting(null);
                chat.setDeletingError('');
              }}
            >
              Keep it
            </button>
            <button
              className="button destructive"
              disabled={chat.deletingBusy}
              onClick={() => void chat.deleteConversation()}
            >
              {chat.deletingBusy ? <LoaderCircle size={15} className="spin" /> : <Trash2 size={15} />}{' '}
              {chat.deletingBusy ? 'Deleting…' : 'Delete conversation'}
            </button>
          </div>
        </Modal>
      )}

      {chat.renaming && (
        <Modal title="Rename conversation" onClose={() => chat.setRenaming(false)}>
          <form className="edit-form" onSubmit={e => void chat.renameConversation(e)}>
            <label htmlFor="conversation-title">Conversation title</label>
            <input
              id="conversation-title"
              value={chat.newTitle}
              onChange={e => chat.setNewTitle(e.target.value)}
              maxLength={120}
              autoFocus
            />
            <button className="button primary" disabled={!chat.newTitle.trim()}>
              Save title <Check size={15} />
            </button>
          </form>
        </Modal>
      )}

      {data.mcpApprovalOpen && (data.linkedDraft || data.savedDraftModule) && (
        <Modal
          title={data.savedDraftModule ? 'Record saved' : 'Review this save'}
          description={
            data.savedDraftModule
              ? undefined
              : 'A connected tool prepared this record. Check the fields, then save it to your Enbox Node or decline.'
          }
          onClose={() => {
            data.setMcpApprovalOpen(false);
            data.setMcpApprovalError('');
          }}
        >
          {data.savedDraftModule ? (
            <>
              <p>Saved to {data.savedDraftModule}.</p>
              <div className="modal-actions">
                <button
                  className="button primary"
                  onClick={() => {
                    data.setMcpApprovalOpen(false);
                    data.setMcpApprovalError('');
                  }}
                >
                  Done
                </button>
              </div>
            </>
          ) : (
            data.linkedDraft && (
              <>
                <h3 className="save-card-title">
                  <Database size={16} />{' '}
                  {findDirectoryBundle(data.linkedDraft.protocol)?.label || data.linkedDraft.protocol}
                </h3>
                <dl className="kv draft-fields">
                  {Object.entries(data.linkedDraft.data).map(([field, value]) => (
                    <Fragment key={field}>
                      <dt>{field}</dt>
                      <dd>{typeof value === 'object' ? JSON.stringify(value) : String(value ?? '')}</dd>
                    </Fragment>
                  ))}
                </dl>
                {data.mcpApprovalError && (
                  <p className="inline-error" role="alert">
                    {data.mcpApprovalError}
                  </p>
                )}
                <div className="modal-actions">
                  <button
                    className="button secondary"
                    disabled={data.mcpApproving}
                    onClick={() => void data.resolveLinkedDraft(false)}
                  >
                    Decline
                  </button>
                  <button
                    className="button primary"
                    disabled={data.mcpApproving}
                    onClick={() => void data.resolveLinkedDraft(true)}
                  >
                    {data.mcpApproving ? 'Working…' : 'Save record'}
                  </button>
                </div>
              </>
            )
          )}
        </Modal>
      )}

      {session.profileWizardMode && ownerDid && (
        <Suspense fallback={null}>
          <ProfileWizard
            ownerDid={ownerDid}
            mode={session.profileWizardMode}
            initialProfile={session.userProfile}
            onSaved={saved => {
              session.setUserProfile(saved);
              session.setProfileWizardMode(null);
              void data.refreshData().catch(() => {});
              data.bumpProtocolRevision();
            }}
            onClose={session.closeProfileWizard}
          />
        </Suspense>
      )}
    </>
  );
}
