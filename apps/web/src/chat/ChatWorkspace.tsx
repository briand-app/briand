import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { BriandMark } from '../shared/BriandMark';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { submitTrackedUndo } from '../workspace-stores';
import { ChatComposer } from './ChatComposer';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatTurnExtras } from './ChatTurnExtras';
import { ChatWelcome } from './ChatWelcome';
import ResponseDetails from './ResponseDetails';
import './chat-workspace.css';

/** Main chat pane: welcome/message stream, composer, and optional right-hand ResponseDetails split pane. */
export function ChatWorkspace({ app }: { app: WorkspaceAppState }) {
  const { data, nav, session, chat } = app;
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
            <ChatWelcome app={app} />
          ) : (
            <div className="messages">
              {chat.citedMessageMissing && (
                <div className="inline-warning" role="status" data-testid="citation-unavailable">
                  <strong>This cited message is no longer available.</strong>
                  <p className="field-hint">It may have been deleted, forgotten, or belongs to another conversation.</p>
                </div>
              )}
              {chat.shownMessages.map(message => (
                <ChatMessageItem key={message.id} app={app} message={message} />
              ))}
              <ChatTurnExtras app={app} />
            </div>
          )}
          <div ref={chat.messageEndRef} />
        </div>

        {session.status?.connected && <ChatComposer app={app} hasMessageAttachments={hasMessageAttachments} />}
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
          onUndoReceipt={async (operationId, context) => {
            const ownerDid = session.browser.did;
            if (!ownerDid) throw new Error('Connect your wallet before undoing a save.');
            const status =
              context?.action === 'deleted'
                ? 'deleted'
                : context?.action === 'updated'
                  ? 'updated'
                  : context?.action === 'saved'
                    ? 'saved'
                    : undefined;
            const res = await submitTrackedUndo(ownerDid, [{ operationId, module: context?.module, status }], {
              recentJobs: data.backgroundWork.jobs,
              onReloadJobs: data.backgroundWork.reload,
            });
            if (res.errors.length) throw new Error(res.errors[0]);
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
