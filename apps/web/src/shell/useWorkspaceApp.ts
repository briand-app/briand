import { useRef } from 'react';
import { type ChatAttachmentsBridge, useChatAttachments } from '../chat/useChatAttachments';
import { type ChatTurnBridge, useChatTurn } from '../chat/useChatTurn';
import { useChatVoice } from '../voice/useChatVoice';
import { useOnboardingInvite } from './useOnboardingInvite';
import { useWorkspaceData, type WorkspaceDataBridge } from './useWorkspaceData';
import { useWorkspaceNavigation, type WorkspaceNavigationBridge } from './useWorkspaceNavigation';
import { useWorkspaceSession, type WorkspaceSessionBridge } from './useWorkspaceSession';

/** Composes the 7 workspace/chat/voice hooks and connects their cross-slice event bridges. */
export function useWorkspaceApp() {
  const invite = useOnboardingInvite();
  const dataBridgeRef = useRef<WorkspaceDataBridge | null>(null);
  const data = useWorkspaceData(dataBridgeRef);
  const navBridgeRef = useRef<WorkspaceNavigationBridge | null>(null);
  const nav = useWorkspaceNavigation({ jobs: data.backgroundWork.jobs, bridgeRef: navBridgeRef });
  const sessionBridgeRef = useRef<WorkspaceSessionBridge | null>(null);
  const session = useWorkspaceSession({ invite, data, nav, bridgeRef: sessionBridgeRef });
  const attachmentsBridgeRef = useRef<ChatAttachmentsBridge | null>(null);
  const attachments = useChatAttachments({ session, onRefreshData: data.refreshData, bridgeRef: attachmentsBridgeRef });
  const chatBridgeRef = useRef<ChatTurnBridge | null>(null);
  const chat = useChatTurn({ session, data, nav, attachments, bridgeRef: chatBridgeRef });
  const voice = useChatVoice({ session, chat, hasDraftAttachments: attachments.draftAttachments.length > 0 });

  dataBridgeRef.current = {
    onError: session.setError,
    onSetDetailsOpen: nav.setDetailsOpen,
    onSetWorkspaceView: nav.setWorkspaceView,
    onNavigate: nav.navigate,
    onSelectConversation: id => void chat.selectConversation(id),
    onSetMessages: chat.setMessages,
    getActiveChat: () => ({ selected: chat.selected, busy: chat.busy }),
  };

  navBridgeRef.current = {
    onStopReadAloud: voice.stopReadAloud,
    onResetDataEditor: data.clearDataEditor,
    getConversations: () => data.conversations,
    onSelectConversation: (id, force, options) => void chat.selectConversation(id, force, options),
    onClearSelectedChat: chat.clearSelectedChat,
  };

  sessionBridgeRef.current = {
    onProtocolCatalogChanged: data.bumpProtocolRevision,
    onRefreshData: data.refreshData,
    onResumePendingWorkflow: data.resumePendingWorkflow,
    onRefreshInboxBadge: data.refreshInboxBadge,
    onRestrictIndex: () => nav.setDetailsOpen(false),
    hasDraftAttachments: () => attachments.draftAttachments.length > 0,
    onClearForNewAccount: () => {
      chat.clearForNewAccount();
      data.clearLoadedRecords();
    },
    onOwnerChange: previousOwner => {
      const hadPrevious = Boolean(previousOwner);
      chat.resetForOwnerSwitch(hadPrevious);
      voice.resetVoice();
      data.resetForOwnerSwitch(hadPrevious);
      nav.resetForOwnerSwitch(hadPrevious);
      attachments.resetForOwnerSwitch(hadPrevious);
    },
    onDisconnectBeforeLogout: () => {
      chat.bumpSelectionGeneration();
      data.bumpDataGeneration();
    },
    onDisconnectCleanup: () => {
      data.clearOnDisconnect();
      nav.setWorkspaceView('chat');
      chat.clearOnDisconnect();
      attachments.clearDraftAttachments();
      voice.resetVoice();
    },
  };

  attachmentsBridgeRef.current = {
    isBusy: () => chat.busy,
    onAppendSharedText: chat.appendSharedDraft,
  };

  chatBridgeRef.current = {
    onStopReadAloud: voice.stopReadAloud,
    isVoiceModeOpen: () => voice.voiceModeOpen,
  };

  const updateBlocked =
    chat.busy ||
    !!chat.draft.trim() ||
    data.memoryBusy ||
    !!data.editingMemory ||
    chat.renaming ||
    !!chat.deleting ||
    chat.deletingBusy ||
    session.browser.phase === 'connecting' ||
    session.browser.phase === 'initializing' ||
    chat.loadingChat ||
    data.loadingData ||
    session.protocolUpdateBlocked ||
    !!session.browser.pendingSync ||
    !!attachments.draftAttachments.length ||
    attachments.enablingAttachments ||
    !!attachments.removingAttachment;

  return { invite, data, nav, session, attachments, chat, voice, updateBlocked };
}

export type WorkspaceAppState = ReturnType<typeof useWorkspaceApp>;
