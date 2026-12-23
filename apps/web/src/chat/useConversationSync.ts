import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { type BackgroundJob, isTerminalJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { FeedbackRecord } from '@briand/shared/traces';
import type { Conversation, ConversationDraftIds, Message, Run } from '../api';
import { watchChanges } from '../change-stream';
import { browserConversationCrdt } from '../conversation-crdt';
import { browserData } from '../enbox-client';
import { errorText } from '../error-text';
import type { WorkspaceView } from '../shell/types';
import type { WorkspaceNavigationController } from '../shell/useWorkspaceNavigation';
import { collectConversationTraces } from '../trace-bundle';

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
  setConversations: Dispatch<SetStateAction<Conversation[]>>;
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
  setFeedbacks: Dispatch<SetStateAction<Array<FeedbackRecord & { id?: string }>>>;
  setLoadingChat: Dispatch<SetStateAction<boolean>>;
  setError: (message: string) => void;
  onResetForSelection: () => void;
  onDeletedSelected: () => void;
}

export function useConversationSync({
  owner,
  selected,
  conversations,
  setConversations,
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
  setFeedbacks,
  setLoadingChat,
  setError,
  onResetForSelection,
  onDeletedSelected,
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
  const lastPassiveRefresh = useRef(0);
  const onDeletedSelectedRef = useRef(onDeletedSelected);
  onDeletedSelectedRef.current = onDeletedSelected;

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
      const currentConversation = conversationViewRef.current.current;
      if (!currentConversation) return;
      refreshingConversation.current = true;
      try {
        const [loadedMessages, fbList] = await Promise.all([
          browserData.messages(conversationId, owner),
          typeof browserData.feedbacks === 'function'
            ? browserData.feedbacks(conversationId, owner).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (!ready() || selectionGeneration.current !== generation) return;
        const view = await browserConversationCrdt.project(owner, currentConversation, loadedMessages);
        const loadedRuns = (await collectConversationTraces(
          owner,
          conversationId,
          view.messages,
          jobsRef.current,
        )) as unknown as Run[];
        if (!ready() || selectionGeneration.current !== generation) return;
        if (view.deleted) {
          selectionGeneration.current++;
          outgoingDraftRef.current = undefined;
          setConversations(previous => previous.filter(item => item.id !== conversationId));
          onDeletedSelectedRef.current();
        } else {
          setMessages(view.messages);
          setRuns(loadedRuns);
          setFeedbacks(fbList);
          setConversations(previous =>
            previous.map(item => (item.id === conversationId ? { ...item, ...view.conversation } : item)),
          );
        }
      } catch {
        /* Retain the current view when a background read cannot finish. */
      } finally {
        refreshingConversation.current = false;
      }
    };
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
    // No timer: re-read when the change stream says a job touched this chat (a turn from
    // another tab, or a chat mirrored from a connected AI), and when the user comes back.
    const unwatch = watchChanges(owner, 'jobs', detail => {
      const touched =
        !detail?.jobs ||
        detail.jobs.some(
          job =>
            job.kind === 'conversation.sync' ||
            job.progress?.conversation?.id === conversationId ||
            (isTerminalJob(job.status) &&
              isRecord(job.result) &&
              isRecord(job.result.conversation) &&
              job.result.conversation.id === conversationId),
        );
      if (touched) update();
    });
    window.addEventListener('focus', passiveUpdate);
    window.addEventListener('online', update);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      unwatch();
      window.removeEventListener('focus', passiveUpdate);
      window.removeEventListener('online', update);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [
    owner,
    selected,
    setConversations,
    setMessages,
    setRuns,
    setFeedbacks,
    jobsRef,
    conversationViewRef,
    controllerRef,
    outgoingDraftRef,
  ]);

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
    setFeedbacks([]);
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
      const [m, fbList] = await Promise.all([
        browserData.messages(id, activeOwner),
        typeof browserData.feedbacks === 'function'
          ? browserData.feedbacks(id, activeOwner).catch(() => [])
          : Promise.resolve([]),
      ]);
      const r = activeOwner
        ? ((await collectConversationTraces(activeOwner, id, m, jobsRef.current)) as unknown as Run[])
        : [];
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === activeOwner) {
        setMessages(m);
        setRuns(r);
        setFeedbacks(fbList);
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

  return { selectionGeneration, selectConversation, bumpSelectionGeneration };
}
