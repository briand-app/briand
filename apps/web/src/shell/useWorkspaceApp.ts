import { useCallback, useEffect, useRef, useState } from 'react';
import { clearAllOwnerDrafts } from '../chat/draft-storage';
import { type ChatAttachmentsBridge, useChatAttachments } from '../chat/useChatAttachments';
import { type ChatTurnBridge, useChatTurn } from '../chat/useChatTurn';
import {
  captureExternalOAuthConsentLaunch,
  clearPendingConfidentialOAuthConsent,
  hasOAuthConsentLocationParams,
  parseConfidentialOAuthConsentParams,
  type PendingConfidentialOAuthConsent,
} from '../confidential/oauth-consent-state';
import {
  consumeLaunchShortcut,
  normalizeLaunchUrl,
  resolveExternalLaunchAction,
  subscribeLaunchQueue,
  syncAppBadge,
} from '../pwa';
import { useChatVoice } from '../voice/useChatVoice';
import type { AccountOverviewResponse } from '@briand/shared/account-overview';
import { useAccountUsage } from './useAccountUsage';
import { useOnboardingInvite } from './useOnboardingInvite';
import { useWorkspaceData, type WorkspaceDataBridge } from './useWorkspaceData';
import { useWorkspaceNavigation, type WorkspaceNavigationBridge } from './useWorkspaceNavigation';
import { useWorkspaceSession, type WorkspaceSessionBridge } from './useWorkspaceSession';

/** Composes the workspace/chat/usage/voice hooks and connects their cross-slice event bridges. */
export function useWorkspaceApp() {
  const [pendingOAuthConsent, setPendingOAuthConsent] = useState<PendingConfidentialOAuthConsent | null>(() =>
    parseConfidentialOAuthConsentParams(),
  );
  const dismissOAuthConsent = useCallback(() => {
    clearPendingConfidentialOAuthConsent();
    setPendingOAuthConsent(null);
  }, []);
  const applyOverviewRef = useRef<((overview: AccountOverviewResponse) => void) | null>(null);
  const invite = useOnboardingInvite({
    onOverviewUpdated: overview => applyOverviewRef.current?.(overview),
  });
  const dataBridgeRef = useRef<WorkspaceDataBridge | null>(null);
  const data = useWorkspaceData(dataBridgeRef);
  const navBridgeRef = useRef<WorkspaceNavigationBridge | null>(null);
  const nav = useWorkspaceNavigation({ jobs: data.backgroundWork.jobs, bridgeRef: navBridgeRef });
  const sessionBridgeRef = useRef<WorkspaceSessionBridge | null>(null);
  const session = useWorkspaceSession({
    invite,
    data,
    nav,
    bridgeRef: sessionBridgeRef,
    hasPendingOAuthConsent: Boolean(pendingOAuthConsent),
  });
  const usage = useAccountUsage({
    connected: !!session.status?.connected,
    ownerDid: session.browser.did,
    needsRenewal: session.needsRenewal,
    tenantInactive: session.tenantInactive,
    jobs: data.backgroundWork.jobs,
  });
  applyOverviewRef.current = usage.applyOverview;
  const attachmentsBridgeRef = useRef<ChatAttachmentsBridge | null>(null);
  const attachments = useChatAttachments({ session, onRefreshData: data.refreshData, bridgeRef: attachmentsBridgeRef });
  const chatBridgeRef = useRef<ChatTurnBridge | null>(null);
  const chat = useChatTurn({ session, data, nav, attachments, bridgeRef: chatBridgeRef });
  const voice = useChatVoice({ session, chat, hasDraftAttachments: attachments.draftAttachments.length > 0 });

  dataBridgeRef.current = {
    onError: session.setError,
    onSelectConversation: id => void chat.selectConversation(id),
    onSetMessages: chat.setMessages,
    getActiveChat: () => ({ selected: chat.selected, busy: chat.busy }),
  };

  navBridgeRef.current = {
    onStopReadAloud: voice.stopReadAloud,
    getConversations: () => data.conversations,
    onSelectConversation: (id, force, options) => void chat.selectConversation(id, force, options),
    onClearSelectedChat: chat.clearSelectedChat,
  };

  sessionBridgeRef.current = {
    onProtocolCatalogChanged: data.bumpProtocolRevision,
    onRefreshData: data.refreshData,
    onRestrictIndex: () => nav.setDetailsOpen(false),
    hasDraftAttachments: () => attachments.draftAttachments.length > 0,
    onClearForNewAccount: () => {
      chat.clearForNewAccount();
      data.clearLoadedRecords();
    },
    onOwnerChange: previousOwner => {
      const hadPrevious = Boolean(previousOwner);
      if (previousOwner) {
        clearAllOwnerDrafts(previousOwner);
        dismissOAuthConsent();
      }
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
      dismissOAuthConsent();
      data.resetForOwnerSwitch(true);
      nav.clearOnDisconnect();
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
  };

  useEffect(() => {
    const updateBadge = () => syncAppBadge(session.status?.connected ? data.totalPendingInbox : 0);
    updateBadge();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') updateBadge();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', updateBadge);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', updateBadge);
    };
  }, [session.status?.connected, data.totalPendingInbox]);

  const [pendingVoiceShortcutAt, setPendingVoiceShortcutAt] = useState(0);
  const navRef = useRef(nav);
  navRef.current = nav;
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const setErrorRef = useRef(session.setError);
  setErrorRef.current = session.setError;

  useEffect(() => {
    const initialNormalizedUrl = normalizeLaunchUrl(new URL(window.location.href));
    let skippedInitialLaunch = false;

    const triggerChatShortcut = (startNewChat: boolean, startVoice: boolean) => {
      if (startNewChat) void chatRef.current.selectConversation(null, false, { historyMode: 'replace' });
      else if (navRef.current.workspaceView !== 'chat') navRef.current.navigate('chat');
      if (startVoice) {
        setPendingVoiceShortcutAt(Date.now());
      } else {
        requestAnimationFrame(() => chatRef.current.composerRef.current?.focus());
      }
    };

    const applyUrlShortcuts = () => {
      const { startNewChat, startVoice } = consumeLaunchShortcut();
      if (!startNewChat && !startVoice) return;
      triggerChatShortcut(startNewChat, startVoice);
    };

    const applyExternalTargetUrl = (target: URL, fromLaunchQueue: boolean) => {
      if (
        captureExternalOAuthConsentLaunch(target, {
          currentLocation: window.location,
          replaceHistory: cleanUrl => {
            if (hasOAuthConsentLocationParams(window.location)) {
              window.history.replaceState(null, '', cleanUrl);
            }
          },
          onCaptured: captured =>
            setPendingOAuthConsent(prev =>
              prev && prev.txId === captured.txId && prev.consentToken === captured.consentToken ? prev : captured,
            ),
        })
      ) {
        skippedInitialLaunch = true;
        return;
      }
      const currentRelative = window.location.pathname + window.location.search + window.location.hash;
      const resolved = resolveExternalLaunchAction(target, {
        fromLaunchQueue,
        skippedInitialLaunch,
        initialNormalizedUrl,
        currentRelative,
      });
      skippedInitialLaunch = resolved.skippedInitialLaunch;
      if (resolved.action.kind === 'ignore') return;
      if (resolved.action.kind === 'shortcut') {
        triggerChatShortcut(resolved.action.startNewChat, resolved.action.startVoice);
        return;
      }
      window.history.pushState(null, '', resolved.action.relativeUrl);
      window.dispatchEvent(new PopStateEvent('popstate'));
    };

    applyUrlShortcuts();
    window.addEventListener('popstate', applyUrlShortcuts);
    const unsubscribeLaunch = subscribeLaunchQueue(
      url => applyExternalTargetUrl(url, true),
      files => {
        if (navRef.current.workspaceView !== 'chat') navRef.current.navigate('chat');
        if (!attachmentsRef.current.addFiles(files)) return;
        attachmentsRef.current.setShareBanner(
          files.length === 1
            ? `Opened ${files[0]!.name} — press Quick capture or Send when ready.`
            : `Opened ${files.length} files — press Quick capture or Send when ready.`,
        );
        requestAnimationFrame(() => chatRef.current.composerRef.current?.focus());
      },
      ({ emptyCount, failedCount }) => {
        if (navRef.current.workspaceView !== 'chat') navRef.current.navigate('chat');
        const skipped = emptyCount + failedCount;
        setErrorRef.current(
          failedCount > 0 && emptyCount > 0
            ? `${skipped} opened files could not be attached (empty or unreadable).`
            : failedCount > 0
              ? failedCount === 1
                ? 'Could not read the opened file.'
                : `Could not read ${failedCount} opened files.`
              : emptyCount === 1
                ? 'Could not attach an empty file.'
                : `Could not attach ${emptyCount} empty files.`,
        );
      },
    );
    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'briand:navigate' || typeof event.data.url !== 'string') return;
      try {
        const parsed = new URL(event.data.url, window.location.origin);
        if (parsed.origin === window.location.origin) applyExternalTargetUrl(parsed, false);
      } catch {
        // Ignore malformed service worker navigation messages.
      }
    };
    navigator.serviceWorker?.addEventListener('message', onSwMessage);
    return () => {
      window.removeEventListener('popstate', applyUrlShortcuts);
      unsubscribeLaunch();
      navigator.serviceWorker?.removeEventListener('message', onSwMessage);
    };
  }, []);

  useEffect(() => {
    if (!pendingVoiceShortcutAt) return;
    const remaining = 15_000 - (Date.now() - pendingVoiceShortcutAt);
    if (remaining <= 0) {
      setPendingVoiceShortcutAt(0);
      return;
    }
    if (session.serverStatus !== null && session.status?.speechReady !== true) {
      setPendingVoiceShortcutAt(0);
      return;
    }
    if (!session.dataConnected || session.status?.speechReady !== true || chat.loadingChat) {
      const timer = window.setTimeout(() => setPendingVoiceShortcutAt(0), remaining);
      return () => window.clearTimeout(timer);
    }
    if (!voice.voice.available || voice.voice.phase !== 'idle') {
      const timer = window.setTimeout(() => setPendingVoiceShortcutAt(0), remaining);
      return () => window.clearTimeout(timer);
    }
    setPendingVoiceShortcutAt(0);
    void voice.voice.start();
  }, [
    pendingVoiceShortcutAt,
    session.dataConnected,
    session.serverStatus,
    session.status?.speechReady,
    chat.loadingChat,
    voice.voice.available,
    voice.voice.phase,
    voice.voice.start,
  ]);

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
    !!session.browser.pendingSync ||
    !!attachments.draftAttachments.length ||
    attachments.enablingAttachments ||
    !!attachments.removingAttachment;

  const prevChatBusyRef = useRef(chat.busy);
  useEffect(() => {
    const wasBusy = prevChatBusyRef.current;
    prevChatBusyRef.current = chat.busy;
    if (wasBusy && !chat.busy && session.status?.connected && session.browser.did) {
      void usage.refresh({ force: true });
    }
  }, [chat.busy, session.status?.connected, session.browser.did, usage.refresh]);

  return {
    invite,
    data,
    nav,
    session,
    usage,
    attachments,
    chat,
    voice,
    updateBlocked,
    oauthConsent: { pending: pendingOAuthConsent, dismiss: dismissOAuthConsent },
  };
}

export type WorkspaceAppState = ReturnType<typeof useWorkspaceApp>;
