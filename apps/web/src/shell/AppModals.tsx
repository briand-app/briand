import { lazy, Suspense } from 'react';
import { Check, LoaderCircle, Trash2 } from 'lucide-react';
import { draftFromApp } from '../apps/useAppActions';
import { Modal } from '../shared/ui';
import type { WorkspaceAppState } from './useWorkspaceApp';

const AppCreator = lazy(() => import('../apps/AppCreator'));
const ConversationImport = lazy(() => import('./ConversationImport'));
const FeedbackDialog = lazy(() => import('./FeedbackDialog'));
const ProfileWizard = lazy(() => import('../settings/ProfileWizard'));

export function AppModals({ app }: { app: WorkspaceAppState }) {
  const { data, nav, session, chat } = app;
  const ownerDid = session.browser.did;

  return (
    <>
      {nav.editingAppPane && ownerDid && (
        <Suspense fallback={null}>
          <AppCreator
            key={ownerDid}
            owner={ownerDid}
            draft={draftFromApp(nav.editingAppPane.app)}
            onClose={() => nav.setEditingAppPane(undefined)}
            onCreated={() => {
              nav.setEditingAppPane(undefined);
              data.backgroundWork.reload();
            }}
          />
        </Suspense>
      )}

      {chat.feedbackModal &&
        ownerDid &&
        (chat.feedbackModal.scope.kind !== 'conversation' || Boolean(chat.feedbackModal.conversation)) && (
          <Suspense fallback={null}>
            <FeedbackDialog
              key={`${ownerDid}:${chat.feedbackModal.scope.kind}:${
                chat.feedbackModal.scope.kind === 'conversation'
                  ? chat.feedbackModal.scope.conversationId
                  : chat.feedbackModal.scope.kind === 'job'
                    ? chat.feedbackModal.scope.jobId
                    : 'general'
              }:${chat.feedbackModal.targetMessageId ?? ''}:${chat.feedbackModal.targetTraceId ?? ''}`}
              owner={ownerDid}
              scope={chat.feedbackModal.scope}
              conversation={
                chat.feedbackModal.scope.kind === 'conversation' ? chat.feedbackModal.conversation : undefined
              }
              messages={chat.feedbackModal.scope.kind === 'conversation' ? chat.feedbackModal.messages : undefined}
              jobs={data.backgroundWork.jobs}
              briandVersion={session.serverStatus?.version}
              initialRating={chat.feedbackModal.rating}
              source={chat.feedbackModal.source}
              targetMessageId={chat.feedbackModal.targetMessageId}
              targetTraceId={chat.feedbackModal.targetTraceId}
              failure={chat.feedbackModal.failure}
              onClose={() => chat.setFeedbackModal(null)}
            />
          </Suspense>
        )}

      {nav.importing && ownerDid && (
        <Modal
          title="Import past conversations"
          description="Bring your ChatGPT or Claude history into Briand."
          onClose={() => nav.setImporting(false)}
          wide
        >
          <Suspense fallback={null}>
            <ConversationImport key={ownerDid} ownerDid={ownerDid} />
          </Suspense>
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

      {data.purgePreview && ownerDid && (!data.purgePreview.ownerDid || data.purgePreview.ownerDid === ownerDid) && (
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

      {session.profileWizardMode &&
        ownerDid &&
        !(app.oauthConsent.pending && session.profileWizardMode === 'onboarding') && (
          <Suspense fallback={null}>
            <ProfileWizard
              key={ownerDid}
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
