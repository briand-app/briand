import { Fragment } from 'react';
import { chatDayLabel, dayNumber } from './chat-dates';
import { sanitizeAssistantAttachmentRefs, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import { BriandMark } from '../shared/BriandMark';
import type { WorkspaceAppState } from '../shell/useWorkspaceApp';
import { ChatComposer } from './ChatComposer';
import { ChatHome } from './ChatHome';
import { useHome } from './useHome';
import { ChatMessageItem } from './ChatMessageItem';
import { ChatTurnExtras } from './ChatTurnExtras';
import { ChatStarters, ChatWelcome } from './ChatWelcome';
import ResponseDetails from './ResponseDetails';
import './chat-workspace.css';

/** Main chat pane: welcome/message stream, composer, and optional right-hand ResponseDetails split pane. */
export function ChatWorkspace({ app }: { app: WorkspaceAppState }) {
  const { nav, session, chat } = app;
  const today = dayNumber(new Date());
  const starting = session.status?.connected && !chat.loadingChat && !chat.shownMessages.length;
  const home = useHome(
    app,
    !!starting && nav.workspaceView === 'chat' && !chat.selected && !chat.citedConversationMissing,
  );
  const showHome =
    home.owner &&
    !chat.draft &&
    !chat.busy &&
    !app.attachments.draftAttachments.length &&
    app.voice.voice.phase === 'idle';
  const hasMessageAttachments = chat.messages.some(
    message =>
      (message.role === 'assistant'
        ? sanitizeAssistantAttachmentRefs(message.attachments)
        : sanitizeAttachmentRefs(message.attachments)
      ).length > 0,
  );

  return (
    <div className="workspace" hidden={nav.workspaceView !== 'chat'}>
      <div
        className={starting ? 'chat-column starting-chat' : 'chat-column'}
        data-personal={home.populated || undefined}
        onClick={chat.focusComposerFromPane}
      >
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
            <ChatWelcome app={app} home={home} />
          ) : (
            <div className="messages">
              {chat.citedMessageMissing && (
                <div className="inline-warning" role="status" data-testid="citation-unavailable">
                  <strong>This cited message is no longer available.</strong>
                  <p className="field-hint">It may have been deleted, forgotten, or belongs to another conversation.</p>
                </div>
              )}
              {chat.shownMessages.map((message, index, messages) => {
                const date = new Date(message.createdAt);
                const previous = messages[index - 1];
                const newDay = !previous || dayNumber(date) !== dayNumber(new Date(previous.createdAt));
                const label = newDay && chatDayLabel(date, today);
                return (
                  <Fragment key={message.id}>
                    {label && (
                      <div className="chat-day">
                        <time dateTime={message.createdAt}>{label}</time>
                      </div>
                    )}
                    <ChatMessageItem app={app} message={message} />
                  </Fragment>
                );
              })}
              <ChatTurnExtras app={app} />
            </div>
          )}
          <div ref={chat.messageEndRef} />
        </div>

        {session.status?.connected && <ChatComposer app={app} hasMessageAttachments={hasMessageAttachments} />}
        {showHome && <ChatHome key={home.owner} app={app} home={home} />}
        {starting && !home.options?.minimal && <ChatStarters app={app} />}
      </div>

      {nav.detailsOpen && (
        <ResponseDetails
          runs={chat.runs}
          focusedTraceId={nav.focusedTraceId}
          activeApp={nav.activeAppPane}
          onClearApp={() => nav.setActiveAppPane(undefined)}
          onEditApp={(appItem, buildJobId) => nav.setEditingAppPane({ app: appItem, buildJobId })}
          onShareFeedback={
            chat.current && session.browser.did
              ? () => {
                  const conv = chat.current;
                  if (!conv) return;
                  chat.setFeedbackModal({
                    scope: { kind: 'conversation', conversationId: conv.id },
                    conversation: conv,
                    messages: [...chat.messages],
                    rating: 'note',
                    source: 'response_details',
                  });
                }
              : undefined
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
