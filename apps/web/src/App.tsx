import { Sparkles } from 'lucide-react';
import { ChatWorkspace } from './chat/ChatWorkspace';
import { AppModals } from './shell/AppModals';
import { Sidebar } from './shell/Sidebar';
import { useWorkspaceApp } from './shell/useWorkspaceApp';
import { WorkspaceTopbar } from './shell/WorkspaceTopbar';
import { WorkspaceViews } from './shell/WorkspaceViews';

export default function App() {
  const app = useWorkspaceApp();
  const { data, nav, session, attachments, chat, voice, updateBlocked } = app;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      {nav.sidebar && <button className="sidebar-scrim" aria-label="Close navigation" onClick={nav.closeSidebar} />}
      <Sidebar
        open={nav.sidebar}
        closeButton={nav.sidebarClose}
        onClose={nav.closeSidebar}
        active={nav.activeView}
        pending={data.totalPendingInbox}
        onNavigate={nav.navigate}
        busy={chat.busy}
        canSearch={session.dataReady}
        onNewChat={() => void chat.selectConversation(null)}
        conversations={data.conversations}
        selectedId={chat.selected}
        chatVisible={nav.workspaceView === 'chat'}
        loading={data.loadingData}
        onSelect={id => void chat.selectConversation(id)}
        onDelete={conversation => {
          chat.setDeletingError('');
          chat.setDeleting(conversation);
        }}
        onImport={
          session.dataReady
            ? () => {
                nav.setSidebar(false);
                nav.setImporting(true);
              }
            : undefined
        }
        wallet={{
          connected: !!session.status?.connected,
          connecting: session.browser.phase === 'connecting',
          initializing: session.browser.phase === 'initializing',
          settingUp: !!session.status?.connected && session.backgroundConnection.phase === 'connecting',
          label: session.walletState,
          warning: session.walletWarning,
          avatarUrl: session.profileAvatarUrl,
        }}
        onWallet={() => (session.status?.connected ? nav.navigate('settings') : void session.startConnection())}
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="main"
        onDragOver={attachments.dragFiles}
        onDrop={attachments.dropFiles}
        onDragLeave={attachments.dragLeaveFiles}
      >
        {attachments.draggingFiles && session.status?.connected && (
          <div className="drop-capture-overlay" aria-hidden="true">
            <div className="drop-capture-card">
              <Sparkles size={22} />
              <strong>Drop to Quick Capture</strong>
              <span>Stage files to auto-detect collections or ask a question</span>
            </div>
          </div>
        )}

        <WorkspaceTopbar
          workspaceView={nav.workspaceView}
          activeView={nav.activeView}
          sidebarOpen={nav.sidebar}
          menuButtonRef={nav.menuButton}
          currentConversation={chat.current}
          selectedConversationId={chat.selected}
          ownerDid={session.browser.did}
          connected={!!session.status?.connected}
          connectionState={session.status?.connection}
          busy={chat.busy}
          hasDetails={chat.runs.length > 0 || chat.activities.length > 0}
          detailsOpen={nav.detailsOpen}
          totalPendingInbox={data.totalPendingInbox}
          offline={session.offline}
          appUpdate={session.appUpdate}
          dismissedUpdate={session.dismissedUpdate}
          updateBlocked={updateBlocked}
          tenantInactive={session.tenantInactive}
          definitionOutdated={session.definitionOutdated}
          needsRenewal={session.needsRenewal}
          error={session.error}
          errorCode={session.errorCode}
          onOpenSidebar={() => nav.setSidebar(true)}
          onStartRename={title => {
            chat.setNewTitle(title);
            chat.setRenaming(true);
          }}
          onShareFeedback={() => chat.setFeedbackModal({ rating: 'note' })}
          onToggleDetails={() => nav.setDetailsOpen(open => !open)}
          onNewChat={() => void chat.selectConversation(null)}
          onNavigate={nav.navigate}
          onApplyUpdate={() => void session.applyAppUpdate(updateBlocked)}
          onDismissUpdate={() => session.setDismissedUpdate(true)}
          onDisconnect={() => void session.disconnect()}
          onRenew={() => void session.renewBrowser()}
          onConnect={() => void session.startConnection()}
          onDismissError={session.clearAppError}
        />

        {nav.workspaceView !== 'chat' && (
          <WorkspaceViews
            workspaceView={nav.workspaceView}
            activeView={nav.activeView}
            initializing={session.browser.phase === 'initializing'}
            connected={!!session.status?.connected}
            dataConnected={session.dataConnected}
            dataReady={session.dataReady}
            needsRenewal={session.needsRenewal}
            tenantInactive={session.tenantInactive}
            ownerDid={session.browser.did}
            delegateDid={session.browser.delegateDid}
            grantExpiresAt={session.status?.grantExpiresAt}
            model={session.status?.model}
            models={session.status?.models}
            ttsReady={session.status?.ttsReady}
            ttsVoices={session.status?.ttsVoices}
            activeTtsVoice={voice.activeTtsVoice}
            userProfile={session.userProfile}
            profileAvatarUrl={session.profileAvatarUrl}
            profileHeroUrl={session.profileHeroUrl}
            busy={chat.busy}
            memoryBusy={data.memoryBusy}
            loadingData={data.loadingData}
            dataSyncedForOwner={data.dataSyncedForOwner}
            conversations={data.conversations}
            memories={data.memories}
            memoriesToReview={data.memoriesToReview}
            jobs={data.backgroundWork.jobs}
            remoteInboxTotal={data.remoteInboxCounts.remoteTotal}
            protocolRevision={data.protocolRevision}
            protocolAction={data.protocolAction}
            dataEditorModule={data.dataEditorModule}
            focusedJobId={nav.focusedJobId}
            focusedReceiptId={nav.focusedReceiptId}
            focusedMemoryId={nav.focusedMemoryId}
            focusedReviewId={nav.focusedReviewId}
            focusedModuleUri={nav.focusedModuleUri}
            focusedRecordId={nav.focusedRecordId}
            focusedRecordPath={nav.focusedRecordPath}
            focusedRecordParent={nav.focusedRecordParent}
            onConnect={() => void session.startConnection()}
            onAuthorizeProtocol={protocolId => void session.startConnection(protocolId)}
            onCloseProtocolEditor={data.clearDataEditor}
            onProtocolActionHandled={() => {
              data.setDataEditorModule('');
              data.setProtocolAction(null);
            }}
            onCatalogChanged={data.bumpProtocolRevision}
            onProtocolUpdateBlockedChange={session.setProtocolUpdateBlocked}
            onSelectModuleUri={uri => {
              nav.setFocusedModuleUri(uri);
              nav.setFocusedRecordId(undefined);
              nav.setFocusedRecordPath(undefined);
              nav.setFocusedRecordParent(undefined);
            }}
            onEditModule={id => data.setDataEditorModule(id ?? '')}
            onEditProfile={() => session.setProfileWizardMode('edit')}
            onReloadJobs={data.backgroundWork.reload}
            onOpenActivity={nav.openActivity}
            onNavigate={nav.navigate}
            onSelectView={nav.setWorkspaceView}
            onSelectConversation={id => void chat.selectConversation(id)}
            onReportJobFailure={job => void chat.reportJobFailure(job)}
            onConfirmMemory={data.confirmMemory}
            onHideMemory={data.hideMemory}
            onEditMemory={memory => {
              data.setEditingMemory(memory);
              data.setEditText(memory.content);
            }}
            onForgetMemory={memory => void data.forgetMemory(memory)}
            onRefreshData={() => void data.refreshData()}
            onOpenModuleFromInbox={idOrUri => void data.openModuleFromInbox(idOrUri)}
            onInboxPendingCountChange={data.handleInboxPendingCountChange}
            onSelectMemory={memoryId => {
              nav.setFocusedMemoryId(memoryId);
              nav.setFocusedReviewId(undefined);
              const url = new URL(window.location.href);
              url.searchParams.set('view', 'memory');
              url.searchParams.delete('review');
              if (memoryId) url.searchParams.set('memory', memoryId);
              else url.searchParams.delete('memory');
              nav.pushOrReplaceUrl(url, 'push');
            }}
            onOpenIndexedSource={hit => void data.openIndexedSource(hit)}
            onSelectTtsVoice={voice.selectTtsVoice}
            onPreviewTtsVoice={session.status?.ttsReady ? voice.previewTtsVoice : undefined}
            onRenew={() => void session.renewBrowser()}
            onDisconnect={() => void session.disconnect()}
          />
        )}

        <ChatWorkspace app={app} />
      </main>

      <AppModals
        ownerDid={session.browser.did}
        currentConversation={chat.current}
        messages={chat.messages}
        memories={data.memories}
        jobs={data.backgroundWork.jobs}
        briandVersion={session.serverStatus?.version}
        editingAppPane={nav.editingAppPane}
        onCloseEditingApp={() => nav.setEditingAppPane(undefined)}
        onAppCreated={() => {
          nav.setEditingAppPane(undefined);
          data.backgroundWork.reload();
        }}
        voiceModeOpen={voice.voiceModeOpen}
        ttsVoices={session.status?.ttsVoices ?? []}
        activeTtsVoice={voice.activeTtsVoice}
        onSelectTtsVoice={voice.selectTtsVoice}
        onVoiceTranscribe={voice.handleVoiceTranscribe}
        onVoiceSynthesize={voice.handleVoiceSynthesize}
        onRunVoiceTurn={(transcript, callbacks) =>
          chat.send(undefined, transcript, undefined, { ...callbacks, voiceMode: true })
        }
        onStopTurn={chat.stopTurn}
        onCloseVoiceMode={() => voice.setVoiceModeOpen(false)}
        feedbackModal={chat.feedbackModal}
        onFeedbackSubmitted={record => chat.setFeedbacks(prev => [record, ...prev])}
        onCloseFeedback={() => chat.setFeedbackModal(null)}
        importing={nav.importing}
        onCloseImporting={() => nav.setImporting(false)}
        editingMemory={data.editingMemory}
        editText={data.editText}
        memoryBusy={data.memoryBusy}
        onEditTextChange={data.setEditText}
        onSaveMemory={data.saveMemory}
        onCloseEditingMemory={() => data.setEditingMemory(null)}
        purgePreview={data.purgePreview}
        onConfirmCleanForget={() => void data.confirmCleanForget()}
        onClosePurgePreview={() => data.setPurgePreview(null)}
        disconnectWarning={session.disconnectWarning}
        disconnecting={session.disconnecting}
        onForceDisconnect={() => void session.disconnect(true)}
        onCloseDisconnectWarning={() => session.setDisconnectWarning(null)}
        deleting={chat.deleting}
        deletingBusy={chat.deletingBusy}
        deletingError={chat.deletingError}
        onConfirmDeleteConversation={() => void chat.deleteConversation()}
        onCancelDeleteConversation={() => {
          chat.setDeleting(null);
          chat.setDeletingError('');
        }}
        renaming={chat.renaming}
        newTitle={chat.newTitle}
        onNewTitleChange={chat.setNewTitle}
        onRenameConversation={chat.renameConversation}
        onCloseRenaming={() => chat.setRenaming(false)}
        mcpApprovalOpen={data.mcpApprovalOpen}
        linkedDraft={data.linkedDraft}
        savedDraftModule={data.savedDraftModule}
        mcpApproving={data.mcpApproving}
        mcpApprovalError={data.mcpApprovalError}
        onResolveLinkedDraft={approve => void data.resolveLinkedDraft(approve)}
        onCloseMcpApproval={() => {
          data.setMcpApprovalOpen(false);
          data.setMcpApprovalError('');
        }}
        profileWizardMode={session.profileWizardMode}
        userProfile={session.userProfile}
        onProfileSaved={saved => {
          session.setUserProfile(saved);
          session.setProfileWizardMode(null);
          void data.refreshData().catch(() => {});
          data.bumpProtocolRevision();
        }}
        onCloseProfileWizard={session.closeProfileWizard}
      />
    </div>
  );
}
