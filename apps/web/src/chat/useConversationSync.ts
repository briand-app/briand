import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { type BackgroundJob, isTerminalJob } from '@briand/shared/background-jobs';
import type { VisibleMediaReconcileCandidate } from '@briand/shared/external-media';
import { isRecord } from '@briand/shared/record-schema';
import type { Conversation, ConversationDraftIds, Message, Run } from '../api';
import { isConfidentialWorkspaceStopped, reconcileMediaOrders, type ActiveMediaOrderView } from '../background-client';
import { watchChanges } from '../change-stream';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import type { WorkspaceView } from '../shell/types';
import type { WorkspaceNavigationController } from '../shell/useWorkspaceNavigation';
import { collectConversationTraces } from '../trace-bundle';
import { createSingleFlightRunner, extractVisiblePendingMediaCandidates, hasPendingMediaOrder } from './media-helpers';

/** Loads messages and linked trace runs for one conversation from `BriandProtocol`. */
export async function loadConversation(
  conversationId: string,
  owner: string | undefined,
  jobs: readonly BackgroundJob[],
): Promise<{
  messages: Message[];
  runs: Run[];
}> {
  const messages = await browserData.messages(conversationId, owner);
  const runs = owner
    ? ((await collectConversationTraces(owner, conversationId, messages, jobs)) as unknown as Run[])
    : [];
  return { messages, runs };
}

export interface OutgoingDraftState {
  owner: string;
  conversationId: string | null;
  signature: string;
  ids: ConversationDraftIds;
}

export interface ConversationViewSnapshot {
  owner: string | undefined;
  selected: string | null;
  current: Conversation | undefined;
  busy: boolean;
  loadingChat: boolean;
  loadingData: boolean;
  dataOpen: boolean;
  workspaceView: WorkspaceView;
}

interface UseConversationSyncOptions {
  owner: string | undefined;
  selected: string | null;
  conversations: Conversation[];
  nav: Pick<
    WorkspaceNavigationController,
    | 'workspaceView'
    | 'focusedMessageId'
    | 'pendingConversationId'
    | 'conversationLink'
    | 'setWorkspaceView'
    | 'setSidebar'
    | 'setDetailsOpen'
    | 'setActiveAppPane'
    | 'setFocusedMessageId'
    | 'setPendingConversationId'
    | 'rememberConversation'
  >;
  busy: boolean;
  loadingChat: boolean;
  shownMessages: Message[];
  citedMessageVisible: boolean;
  jobsRef: RefObject<BackgroundJob[]>;
  conversationViewRef: RefObject<ConversationViewSnapshot>;
  controllerRef: RefObject<AbortController | null>;
  outgoingDraftRef: RefObject<OutgoingDraftState | undefined>;
  userScrolledRef: RefObject<boolean>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  onStopReadAloud: () => void;
  setSelected: Dispatch<SetStateAction<string | null>>;
  setMessages: Dispatch<SetStateAction<Message[]>>;
  setRuns: Dispatch<SetStateAction<Run[]>>;
  setLoadingChat: Dispatch<SetStateAction<boolean>>;
  setError: (message: string) => void;
  onResetForSelection: () => void;
}

export function useConversationSync({
  owner,
  selected,
  conversations,
  nav,
  busy,
  loadingChat,
  shownMessages,
  citedMessageVisible,
  jobsRef,
  conversationViewRef,
  controllerRef,
  outgoingDraftRef,
  userScrolledRef,
  composerRef,
  onStopReadAloud,
  setSelected,
  setMessages,
  setRuns,
  setLoadingChat,
  setError,
  onResetForSelection,
}: UseConversationSyncOptions) {
  const {
    workspaceView,
    focusedMessageId,
    pendingConversationId,
    conversationLink,
    setWorkspaceView,
    setSidebar,
    setDetailsOpen,
    setActiveAppPane,
    setFocusedMessageId,
    setPendingConversationId,
    rememberConversation,
  } = nav;
  const selectionGeneration = useRef(0);
  const refreshingConversation = useRef(false);
  const reconcileInFlightRef = useRef(false);
  const lastPassiveRefresh = useRef(0);
  const refreshConversationRef = useRef<() => Promise<void>>(async () => {});
  const [activeMediaOrders, setActiveMediaOrders] = useState<ActiveMediaOrderView[]>([]);

  const visiblePendingMediaCandidates = extractVisiblePendingMediaCandidates(shownMessages);
  const visiblePendingMediaRef = useRef<VisibleMediaReconcileCandidate[]>(visiblePendingMediaCandidates);
  visiblePendingMediaRef.current = visiblePendingMediaCandidates;
  const pendingMediaInChat = hasPendingMediaOrder(shownMessages);

  const scrolledCitationRef = useRef<string | null>(null);
  const matchedCitedMessageId =
    focusedMessageId && selected && !loadingChat && citedMessageVisible
      ? shownMessages.find(m => m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId))
          ?.id
      : undefined;

  // Scroll and move keyboard focus to a cited message once per (selected, focusedMessageId) visit,
  // avoiding re-running on every streaming delta.
  useEffect(() => {
    if (!focusedMessageId || !selected || loadingChat || workspaceView !== 'chat') {
      scrolledCitationRef.current = null;
      return;
    }
    if (!matchedCitedMessageId) return;
    const key = `${selected}:${focusedMessageId}`;
    if (scrolledCitationRef.current === key) return;
    const frame = window.requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(matchedCitedMessageId)}"]`);
      if (node) {
        scrolledCitationRef.current = key;
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.focus({ preventScroll: false });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusedMessageId, selected, loadingChat, workspaceView, matchedCitedMessageId]);

  useEffect(() => {
    const conversationId = selected;
    if (!owner || !conversationId) return;
    let stopped = false;
    const ready = () => {
      const view = conversationViewRef.current;
      const snapshot = browserData.getSnapshot();
      return (
        !stopped &&
        document.visibilityState === 'visible' &&
        snapshot.did === owner &&
        snapshot.phase === 'connected' &&
        ['active', 'expiring-soon', 'definition-outdated'].includes(snapshot.connection || '') &&
        view.owner === owner &&
        view.selected === conversationId &&
        !controllerRef.current &&
        !view.busy &&
        !view.loadingChat &&
        !view.loadingData &&
        !view.dataOpen &&
        view.workspaceView === 'chat'
      );
    };
    const refresh = async () => {
      if (!ready() || refreshingConversation.current) return;
      const generation = selectionGeneration.current;
      if (!conversationViewRef.current.current) return;
      refreshingConversation.current = true;
      try {
        const loaded = await loadConversation(conversationId, owner, jobsRef.current);
        if (!ready() || selectionGeneration.current !== generation) return;
        setMessages(loaded.messages);
        setRuns(loaded.runs);
      } catch {
        /* Retain the current view when a background read cannot finish. */
      } finally {
        refreshingConversation.current = false;
      }
    };
    refreshConversationRef.current = refresh;
    const update = () => void refresh();
    const passiveUpdate = () => {
      const nowMs = Date.now();
      if (nowMs - lastPassiveRefresh.current < 5_000) return;
      lastPassiveRefresh.current = nowMs;
      void refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') passiveUpdate();
    };
    // Re-read when the change stream says a job or media event touched this chat, and when the user comes back.
    const unwatchJobs = watchChanges(owner, 'jobs', detail => {
      const touched =
        !detail?.jobs ||
        detail.jobs.some(
          job =>
            job.kind === 'conversation.sync' ||
            job.progress?.conversation?.id === conversationId ||
            (job.kind === 'media.generate' &&
              (job.progress?.mediaProgress?.conversationId === conversationId ||
                (isRecord(job.result) && job.result.conversationId === conversationId))) ||
            (isTerminalJob(job.status) &&
              isRecord(job.result) &&
              isRecord(job.result.conversation) &&
              job.result.conversation.id === conversationId),
        );
      if (touched) update();
    });
    const unwatchMedia = watchChanges(owner, 'media', () => update());
    window.addEventListener('focus', passiveUpdate);
    window.addEventListener('online', update);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      refreshConversationRef.current = async () => {};
      unwatchJobs();
      unwatchMedia();
      window.removeEventListener('focus', passiveUpdate);
      window.removeEventListener('online', update);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [owner, selected, setMessages, setRuns, jobsRef, conversationViewRef, controllerRef]);

  // While viewing a conversation with a pending mediaOrder, reconcile on enter and gently every 15s
  // using bounded visible candidate IDs (max 20) and a single-flight ref so overlapping requests never stack.
  useEffect(() => {
    if (!owner || !selected || !pendingMediaInChat || workspaceView !== 'chat') {
      setActiveMediaOrders([]);
      return;
    }
    let cancelled = false;
    const runReconcile = createSingleFlightRunner(reconcileInFlightRef, async () => {
      if (cancelled || document.visibilityState !== 'visible' || isConfidentialWorkspaceStopped(owner)) return;
      try {
        const res = await reconcileMediaOrders({
          conversationId: selected,
          candidates: visiblePendingMediaRef.current,
        });
        if (cancelled) return;
        setActiveMediaOrders(res.orders);
        await refreshConversationRef.current();
      } catch {
        /* Best-effort reconciliation; next media/jobs event or interval will retry. */
      }
    });
    void runReconcile();
    const timer = window.setInterval(() => {
      void runReconcile();
    }, 15_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [owner, selected, pendingMediaInChat, workspaceView]);

  async function selectConversation(
    id: string | null,
    force = false,
    options?: { keepMessageFocus?: boolean; messageId?: string; historyMode?: 'push' | 'replace' },
  ) {
    conversationLink.current = null;
    const nextMessageId = options?.messageId ?? (options?.keepMessageFocus ? focusedMessageId : undefined);
    if (!options?.keepMessageFocus) {
      setFocusedMessageId(options?.messageId);
    }
    setPendingConversationId(id ?? undefined);
    rememberConversation(id, { messageId: nextMessageId, mode: options?.historyMode ?? 'push' });
    if (id && id === selected && !force) {
      setWorkspaceView('chat');
      setSidebar(false);
      return;
    }
    if (busy) controllerRef.current?.abort();
    onStopReadAloud();
    if (id !== selected) outgoingDraftRef.current = undefined;
    const generation = ++selectionGeneration.current;
    const activeOwner = browserData.getSnapshot().did;
    setWorkspaceView('chat');
    setSelected(id);
    setMessages([]);
    setRuns([]);
    setActiveMediaOrders([]);
    onResetForSelection();
    setError('');
    setSidebar(false);
    setDetailsOpen(false);
    setActiveAppPane(undefined);
    userScrolledRef.current = false;
    if (!id) {
      setLoadingChat(false);
      composerRef.current?.focus();
      return;
    }
    setLoadingChat(true);
    try {
      const loaded = await loadConversation(id, activeOwner, jobsRef.current);
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === activeOwner) {
        setMessages(loaded.messages);
        setRuns(loaded.runs);
      }
    } catch (e) {
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === activeOwner) {
        setError(errorText(e));
      }
    } finally {
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === activeOwner) {
        setLoadingChat(false);
      }
    }
  }

  const selectConversationRef = useRef(selectConversation);
  selectConversationRef.current = selectConversation;

  useEffect(() => {
    const id = pendingConversationId ?? conversationLink.current;
    if (!id || workspaceView !== 'chat' || !owner || !conversations.some(conversation => conversation.id === id)) {
      return;
    }
    conversationLink.current = null;
    if (selected === id) return;
    void selectConversationRef.current(id, false, { keepMessageFocus: true, historyMode: 'replace' });
  }, [workspaceView, owner, conversations, pendingConversationId, selected, conversationLink]);

  const bumpSelectionGeneration = useCallback(() => {
    selectionGeneration.current++;
  }, []);

  const refreshConversation = useCallback(() => refreshConversationRef.current(), []);

  return { selectionGeneration, selectConversation, refreshConversation, activeMediaOrders, bumpSelectionGeneration };
}
