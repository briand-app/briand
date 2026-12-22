import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { browserBackground } from '../background-client';
import { browserData } from '../enbox-client';
import { errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import { BriandMark } from '../shared/BriandMark';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { ChatComposer } from './ChatComposer';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatTurnExtras } from './ChatTurnExtras';
import { ChatWelcome } from './ChatWelcome';
import ResponseDetails from './ResponseDetails';
import './chat-workspace.css';

export interface ChatWorkspaceProps {
  app: WorkspaceAppState;
}

/** Main chat pane: welcome/message stream, composer, and optional right-hand ResponseDetails split pane. */
export function ChatWorkspace({ app }: ChatWorkspaceProps) {
  const { invite, data, nav, session, attachments, chat, voice } = app;
  const hasMessageAttachments = chat.messages.some(message => sanitizeAttachmentRefs(message.attachments).length > 0);

  return (
    <div className="workspace" hidden={nav.workspaceView !== 'chat'}>
      <div className="chat-column" onClick={chat.focusComposerFromPane}>
        <div
          className={`chat-scroll ${!chat.shownMessages.length ? 'chat-scroll-empty' : ''}`}
          onScroll={chat.handleChatScroll}
        >
          {chat.loadingChat ? (
            <div className="loading-state">
              <BriandMark thinking />
              <p>Fetching your conversation…</p>
            </div>
          ) : !chat.shownMessages.length ? (
            <ChatWelcome
              initializing={session.browser.phase === 'initializing'}
              connected={!!session.status?.connected}
              ownerDid={session.browser.did}
              browserError={session.browser.phase === 'error'}
              error={session.error}
              preparingStorage={invite.preparingStorage}
              walletConnecting={session.browser.phase === 'connecting'}
              workspacePhase={session.backgroundConnection.phase}
              workspaceStage={session.backgroundConnection.stage}
              workspaceError={session.backgroundConnection.error}
              workspaceErrorCode={session.backgroundConnection.errorCode}
              loadingData={data.loadingData}
              cancelledNote={session.connectNote}
              justConnected={session.justConnected}
              pendingInviteCode={invite.pendingInviteCode}
              pendingInvitePreview={invite.pendingInvitePreview}
              onboardingCreditsReady={invite.onboardingCreditsReady}
              storageAlreadySplit={invite.storageAlreadySplit}
              applyingInvite={invite.applyingInvite}
              inviteAppliedNote={invite.inviteAppliedNote}
              inviteApplyError={invite.inviteApplyError}
              citedConversationMissing={chat.citedConversationMissing}
              onDismissError={session.clearAppError}
              onPendingInviteChange={invite.setPendingInvite}
              onPendingInvitePreviewChange={invite.setPendingInvitePreview}
              onConnect={intent => void session.startConnection(undefined, intent)}
              onConnectWithoutInvite={session.connectWithoutInvite}
              onRetryInvite={() => {
                if (!session.browser.did) return;
                session.clearAppError();
                retrySignInNow();
                void invite.applyOnboardingInvite(session.browser.did).then(ok => {
                  if (ok) {
                    retrySignInNow();
                    void browserBackground.ensureReady().catch(err => session.setAppError(err));
                  }
                });
              }}
              onDismissInviteError={() => {
                session.clearAppError();
                retrySignInNow();
                invite.dismissInviteError();
                void browserBackground.ensureReady().catch(err => session.setAppError(err));
              }}
              onRetryWorkspace={() => {
                session.clearAppError();
                retrySignInNow();
                const owner = browserData.getSnapshot().did;
                void (owner ? invite.applyOnboardingInvite(owner) : Promise.resolve(true))
                  .then(ok => {
                    if (ok) {
                      retrySignInNow();
                      return browserBackground.ensureReady();
                    }
                  })
                  .catch(err => session.setAppError(err));
              }}
              onRenewWallet={() => void session.renewBrowser()}
              onDisconnect={() => void session.disconnect()}
              onOpenSettings={() => nav.navigate('settings')}
              onDismissReady={() => {
                session.setJustConnected(false);
                invite.clearInviteAppliedNote();
              }}
              onSelectPrompt={text => {
                chat.setDraft(text);
                chat.composerRef.current?.focus();
              }}
            />
          ) : (
            <div className="messages">
              {chat.citedMessageMissing && (
                <div className="inline-warning" role="status" data-testid="citation-unavailable">
                  <strong>This cited message is no longer available.</strong>
                  <p className="field-hint">It may have been deleted, forgotten, or belongs to another conversation.</p>
                </div>
              )}
              {chat.shownMessages.map(message => (
                <ChatMessageItem
                  key={message.id}
                  message={message}
                  ownerDid={session.browser.did}
                  selectedConversationId={chat.selected}
                  hasConversation={Boolean(chat.current)}
                  dataConnected={session.dataConnected}
                  ttsReady={session.status?.ttsReady}
                  busy={chat.busy}
                  canManageChatTurns={chat.canManageChatTurns}
                  attachmentsAllowed={attachments.attachmentsAllowed}
                  jobs={data.backgroundWork.jobs}
                  runs={chat.runs}
                  feedbacks={chat.feedbacks}
                  lastUserMessageId={chat.lastUserMessageId}
                  lastAssistantMessageId={chat.lastAssistantMessageId}
                  latestSavedMessageId={chat.latestSavedMessageId}
                  focusedMessageId={nav.focusedMessageId}
                  editingMessageId={chat.editingMessageId}
                  editingDraft={chat.editingDraft}
                  readingMessageId={voice.readingMessageId}
                  readingState={voice.readingState}
                  turnStatus={chat.turnStatus}
                  turnSteps={chat.turnSteps}
                  turnSteerings={chat.turnSteerings}
                  elapsedSec={chat.elapsedSec}
                  approvedModuleActionIds={data.approvedModuleActionIds}
                  approvingModuleActionId={data.approvingModuleActionId}
                  pendingAppIdea={chat.pendingAppIdea}
                  onEditingDraftChange={chat.setEditingDraft}
                  onCancelEdit={() => chat.setEditingMessageId(null)}
                  onStartEditMessage={(messageId, content) => {
                    chat.setEditingMessageId(messageId);
                    chat.setEditingDraft(content);
                  }}
                  onResubmitEdited={(targetMsg, nextText) => void chat.resubmitEdited(targetMsg, nextText)}
                  onApproveModuleAction={action => void data.approveAndSaveModuleAction(action)}
                  onEditAction={data.editActionInData}
                  onReviewAction={data.reviewActionInData}
                  onOpenInbox={() => nav.setWorkspaceView('inbox')}
                  onOpenSavedModule={nav.openSavedModule}
                  onSelectAppIdea={chat.setPendingAppIdea}
                  onClearPendingAppIdea={messageId =>
                    chat.setPendingAppIdea(cur => (cur?.messageId === messageId ? null : cur))
                  }
                  onOpenExistingApp={existingApp => {
                    const url = new URL(location.href);
                    url.searchParams.set('view', 'apps');
                    url.searchParams.set('app', existingApp.appId);
                    url.searchParams.delete('job');
                    history.replaceState(null, '', url);
                    nav.setWorkspaceView('apps');
                  }}
                  onOpenAppInPane={pane => {
                    nav.setActiveAppPane(pane);
                    nav.setFocusedTraceId(undefined);
                    nav.setDetailsOpen(true);
                  }}
                  onRememberConversation={id => nav.rememberConversation(id)}
                  onReloadJobs={data.backgroundWork.reload}
                  onToggleReadAloud={voice.toggleReadAloud}
                  onOpenFeedback={chat.setFeedbackModal}
                  onRegenerateLast={() => void chat.regenerateLast()}
                  onOpenDetails={traceId => {
                    nav.setFocusedTraceId(traceId);
                    nav.setDetailsOpen(true);
                  }}
                />
              ))}
              <ChatTurnExtras
                busy={chat.busy}
                ownerDid={session.browser.did}
                selectedConversationId={chat.selected}
                hasConversation={Boolean(chat.current)}
                canManageChatTurns={chat.canManageChatTurns}
                editingMessageId={chat.editingMessageId}
                shownMessages={chat.shownMessages}
                conversationWork={chat.conversationWork}
                conversationFailed={chat.conversationFailed}
                failedTurn={chat.failedTurn}
                conversationWaits={chat.conversationWaits}
                pendingReviews={data.pendingReviews.reviews}
                passiveConversationReviews={chat.passiveConversationReviews}
                backgroundConnecting={session.backgroundConnection.phase === 'connecting'}
                lastAsked={chat.lastAsked}
                onOpenSettings={() => nav.navigate('settings')}
                onOpenActivity={nav.openActivity}
                onReloadJobs={data.backgroundWork.reload}
                onRefreshReviews={() => void data.pendingReviews.refresh()}
                onError={session.setAppError}
                onOpenFeedback={chat.setFeedbackModal}
                onStartEditMessage={(messageId, content) => {
                  chat.setEditingMessageId(messageId);
                  chat.setEditingDraft(content);
                }}
                onResubmitEdited={(targetMsg, nextText, fallback) =>
                  void chat.resubmitEdited(targetMsg, nextText, fallback)
                }
                onRetryFailedTurn={(text, savedAttachments) => {
                  chat.setFailedTurn(null);
                  void chat.send(undefined, text, savedAttachments);
                }}
                onEditFailedTurnInComposer={text => {
                  chat.setDraft(text);
                  chat.composerRef.current?.focus();
                  chat.setFailedTurn(null);
                }}
                onReloadConversation={id => void chat.selectConversation(id, true)}
              />
            </div>
          )}
          <div ref={chat.messageEndRef} />
        </div>

        {session.status?.connected && (
          <ChatComposer
            composerRef={chat.composerRef}
            ownerDid={session.browser.did}
            selectedConversationId={chat.selected}
            dataConnected={session.dataConnected}
            needsRenewal={session.needsRenewal}
            serverStatusLoaded={session.serverStatus !== null}
            inferenceReady={session.status.inferenceReady}
            speechReady={session.status.speechReady}
            ttsReady={session.status.ttsReady}
            backgroundConnecting={session.backgroundConnection.phase === 'connecting'}
            backgroundStage={session.backgroundConnection.stage}
            pendingSync={session.browser.pendingSync}
            hasShownMessages={chat.shownMessages.length > 0}
            hasMessageAttachments={hasMessageAttachments}
            showScroll={chat.showScroll}
            error={session.error}
            errorCode={session.errorCode}
            failedTurn={chat.failedTurn}
            shareBanner={attachments.shareBanner}
            draft={chat.draft}
            draftAttachments={attachments.draftAttachments}
            attachmentsAllowed={attachments.attachmentsAllowed}
            enablingAttachments={attachments.enablingAttachments}
            removingAttachment={attachments.removingAttachment}
            draggingFiles={attachments.draggingFiles}
            busy={chat.busy}
            hasConversationWork={chat.conversationWork.length > 0}
            loadingChat={chat.loadingChat}
            stopping={chat.stopping}
            steerBusy={chat.steerBusy}
            canSteer={Boolean(chat.activeJobIdRef.current || chat.conversationWork[0]?.id)}
            canEditLastUser={Boolean(chat.canManageChatTurns && chat.lastUserMessageId)}
            voice={voice.voice}
            onScrollToBottom={chat.scrollToBottom}
            onDisconnect={() => void session.disconnect()}
            onRenewBrowser={() => void session.renewBrowser()}
            onOpenSettings={() => nav.navigate('settings')}
            onOpenFeedback={chat.setFeedbackModal}
            onReloadConversation={id => void chat.selectConversation(id, true)}
            onDismissError={session.clearAppError}
            onEnableAttachments={() => void attachments.enableAttachments()}
            onDismissShareBanner={() => attachments.setShareBanner('')}
            onDraftChange={chat.setDraft}
            onPasteFiles={attachments.pasteFiles}
            onAddFiles={attachments.addFiles}
            onRemoveAttachment={id => void attachments.removeAttachment(id)}
            onQuickCapture={() => void chat.send(undefined, undefined, undefined, undefined, { quickCapture: true })}
            onSubmit={e => void chat.send(e)}
            onSendSteering={() => void chat.sendSteering()}
            onStopTurn={() => void chat.stopTurn()}
            onEditLastUser={() => {
              const lastUser = chat.shownMessages.find(message => message.id === chat.lastUserMessageId);
              if (!lastUser) return;
              chat.setEditingMessageId(lastUser.id);
              chat.setEditingDraft(lastUser.content);
            }}
            onOpenVoiceMode={voice.openVoiceMode}
            onSyncPending={() => {
              void browserData
                .flushPending()
                .then(() => data.refreshData())
                .catch(err => session.setError(errorText(err)));
            }}
          />
        )}
      </div>

      {nav.detailsOpen && (
        <ResponseDetails
          runs={chat.runs}
          activities={chat.activities}
          focusedTraceId={nav.focusedTraceId}
          memories={data.memories}
          activeApp={nav.activeAppPane}
          onClearApp={() => nav.setActiveAppPane(undefined)}
          onEditApp={(appItem, buildJobId) => nav.setEditingAppPane({ app: appItem, buildJobId })}
          onCorrectMemory={data.correctMemory}
          onForgetMemory={memory => void data.forgetMemory(memory)}
          onOpenConversation={conversationId => void chat.selectConversation(conversationId)}
          onOpenModule={nav.openSavedModule}
          onUndoReceipt={async operationId => {
            await browserBackground.submit('capture.undo', { operationId }, `undo:${operationId}`);
            data.backgroundWork.reload();
          }}
          onShareFeedback={
            chat.current && session.browser.did ? () => chat.setFeedbackModal({ rating: 'note' }) : undefined
          }
          onClose={() => {
            nav.setDetailsOpen(false);
            nav.setFocusedTraceId(undefined);
          }}
        />
      )}
    </div>
  );
}
