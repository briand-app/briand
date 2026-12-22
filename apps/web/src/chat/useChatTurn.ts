import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject, type UIEvent } from 'react';
import { type AttachmentRef, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import {
  type BackgroundJob,
  isTerminalJob,
  type JobProgressStep,
  type JobSteeringNote,
} from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { FeedbackRecord } from '@briand/shared/traces';
import {
  type Activity,
  ApiError,
  type Conversation,
  type ConversationDraftIds,
  type Message,
  type ProtocolAction,
  type Run,
} from '../api';
import { applyAttachmentProgress } from './AttachmentComposer';
import { runBackgroundAssistant } from '../background-assistant';
import { steerJob } from '../background-client';
import { watchChanges } from '../change-stream';
import { browserConversationCrdt } from '../conversation-crdt';
import { browserData } from '../enbox-client';
import { errorCodeOf, errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import { cancelJob } from '../job-access';
import { reviewRequests } from '../inbox/ReviewRequest';
import type { FeedbackModalState } from '../shell/types';
import type { WorkspaceDataController } from '../shell/useWorkspaceData';
import type { WorkspaceNavigationController } from '../shell/useWorkspaceNavigation';
import type { WorkspaceSessionController } from '../shell/useWorkspaceSession';
import { collectConversationTraces, jobConversationId } from '../trace-bundle';
import type { ChatSendFn, ChatSendOptions, FailedTurnState, PendingAppIdea, VoiceTurnCallbacks } from './types';
import type { ChatAttachmentsController } from './useChatAttachments';

function hasMessage(list: Message[], id: unknown, logicalId?: unknown): boolean {
  return list.some(message => message.id === id || (!!logicalId && message.logicalId === logicalId));
}

function projectShownMessages(
  messages: Message[],
  conversationTurns: BackgroundJob[],
  dismissedFailedJobIds: readonly string[],
  selected: string | null,
  busy: boolean,
  failedTurn: FailedTurnState | null,
): { finishedReplies: Message[]; shownMessages: Message[] } {
  const finishedReplies = conversationTurns.flatMap(job => {
    const result = job.status === 'succeeded' && isRecord(job.result) ? job.result : undefined;
    const reply = isRecord(result?.assistantMessage) ? (result.assistantMessage as unknown as Message) : undefined;
    const asked = isRecord(result?.userMessage) ? (result.userMessage as unknown as Message) : undefined;
    if (
      !reply ||
      typeof reply.id !== 'string' ||
      typeof reply.content !== 'string' ||
      hasMessage(messages, reply.id, reply.logicalId)
    ) {
      return [];
    }
    // Only next to the message it answers, so a finished turn never resurfaces in a chat that no longer shows it.
    return hasMessage(messages, asked?.id, `${job.id}-user`) || hasMessage(messages, `pending-${job.id}`)
      ? [reply]
      : [];
  });
  const baseShown = finishedReplies.length ? [...messages, ...finishedReplies] : messages;
  const pendingTurnUsers = conversationTurns.flatMap(job => {
    if (
      !['queued', 'running', 'waiting_permission', 'waiting_review', 'failed', 'waiting_configuration'].includes(
        job.status,
      )
    ) {
      return [];
    }
    if (dismissedFailedJobIds.includes(job.id)) return [];
    const userMessage = job.progress?.userMessage;
    if (!isRecord(userMessage) || typeof userMessage.id !== 'string' || typeof userMessage.content !== 'string') {
      return [];
    }
    if (hasMessage(baseShown, userMessage.id, userMessage.logicalId)) return [];
    return [
      {
        ...(userMessage as unknown as Message),
        id: userMessage.id,
        logicalId: typeof userMessage.logicalId === 'string' ? userMessage.logicalId : `${job.id}-user`,
        conversationId: selected ?? undefined,
        role: 'user' as const,
        content: userMessage.content,
        createdAt: typeof userMessage.createdAt === 'string' ? userMessage.createdAt : job.createdAt,
      },
    ];
  });
  const withPendingUsers = pendingTurnUsers.length ? [...baseShown, ...pendingTurnUsers] : baseShown;
  const shownMessages =
    !busy &&
    failedTurn &&
    failedTurn.conversationId === (selected ?? null) &&
    !hasMessage(withPendingUsers, failedTurn.messageId, failedTurn.logicalId)
      ? [
          ...withPendingUsers,
          {
            id: failedTurn.messageId ?? `failed-${failedTurn.logicalId ?? failedTurn.createdAt}`,
            ...(failedTurn.logicalId ? { logicalId: failedTurn.logicalId } : {}),
            ...(selected ? { conversationId: selected } : {}),
            role: 'user' as const,
            content: failedTurn.text,
            createdAt: failedTurn.createdAt,
            ...(failedTurn.attachments?.length ? { attachments: failedTurn.attachments } : {}),
          },
        ]
      : withPendingUsers;
  return { finishedReplies, shownMessages };
}

export interface ChatTurnBridge {
  onStopReadAloud: () => void;
  isVoiceModeOpen: () => boolean;
}

export interface UseChatTurnOptions {
  session: Pick<
    WorkspaceSessionController,
    | 'browser'
    | 'status'
    | 'needsRenewal'
    | 'setError'
    | 'setErrorCode'
    | 'setAppError'
    | 'clearAppError'
    | 'startConnection'
  >;
  data: Pick<
    WorkspaceDataController,
    | 'loadingData'
    | 'dataSyncedForOwner'
    | 'conversations'
    | 'setConversations'
    | 'backgroundWork'
    | 'pendingReviews'
    | 'refreshData'
  >;
  nav: Pick<
    WorkspaceNavigationController,
    | 'workspaceView'
    | 'dataOpen'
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
  attachments: Pick<
    ChatAttachmentsController,
    | 'draftAttachments'
    | 'setDraftAttachments'
    | 'attachmentsAllowed'
    | 'enablingAttachments'
    | 'removingAttachment'
    | 'setShareBanner'
  >;
  bridgeRef: RefObject<ChatTurnBridge | null>;
}

export type ChatTurnController = ReturnType<typeof useChatTurn>;

export function useChatTurn({ session, data, nav, attachments, bridgeRef }: UseChatTurnOptions) {
  const { browser, status, needsRenewal, setError, setErrorCode, setAppError, clearAppError, startConnection } =
    session;
  const {
    loadingData,
    dataSyncedForOwner,
    conversations,
    setConversations,
    backgroundWork,
    pendingReviews,
    refreshData,
  } = data;
  const {
    workspaceView,
    dataOpen,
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
  const {
    draftAttachments,
    setDraftAttachments,
    attachmentsAllowed,
    enablingAttachments,
    removingAttachment,
    setShareBanner,
  } = attachments;
  const [selected, setSelected] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [feedbacks, setFeedbacks] = useState<Array<FeedbackRecord & { id?: string }>>([]);
  const [feedbackModal, setFeedbackModal] = useState<FeedbackModalState | null>(null);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [loadingChat, setLoadingChat] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [steerBusy, setSteerBusy] = useState(false);
  const [turnStatus, setTurnStatus] = useState('Thinking');
  const [turnSteps, setTurnSteps] = useState<JobProgressStep[]>([]);
  const [turnSteerings, setTurnSteerings] = useState<JobSteeringNote[]>([]);
  const [turnStartedAt, setTurnStartedAt] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [dismissedFailedJobIds, setDismissedFailedJobIds] = useState<string[]>([]);
  const [failedTurn, setFailedTurn] = useState<FailedTurnState | null>(null);
  const [pendingAppIdea, setPendingAppIdea] = useState<PendingAppIdea | null>(null);
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingError, setDeletingError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [showScroll, setShowScroll] = useState(false);

  const controller = useRef<AbortController | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const userStopped = useRef(false);
  const outgoingDraft = useRef<
    | {
        owner: string;
        conversationId: string | null;
        signature: string;
        ids: ConversationDraftIds;
      }
    | undefined
  >(undefined);
  const messageEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftFromDictationRef = useRef(false);
  const selectionGeneration = useRef(0);
  const userScrolledRef = useRef(false);
  const refreshingConversation = useRef(false);
  const jobsRef = useRef(backgroundWork.jobs);
  jobsRef.current = backgroundWork.jobs;

  const current = conversations.find(c => c.id === selected);
  const conversationView = useRef({
    owner: browser.did,
    selected,
    current,
    busy,
    loadingChat,
    loadingData,
    dataOpen,
    workspaceView,
  });
  conversationView.current = {
    owner: browser.did,
    selected,
    current,
    busy,
    loadingChat,
    loadingData,
    dataOpen,
    workspaceView,
  };

  const conversationTurns = backgroundWork.jobs.filter(
    job => job.kind === 'assistant.turn' && !!selected && job.progress?.conversation?.id === selected,
  );
  const conversationWaits = conversationTurns.filter(
    job => job.status === 'waiting_permission' || job.status === 'waiting_review',
  );
  const conversationWaitReviewJobIds = new Set(conversationWaits.map(job => job.id));
  const passiveConversationReviews = !selected
    ? []
    : reviewRequests(
        pendingReviews.reviews.filter(
          review =>
            review.candidate.evidence?.conversationId === selected && !conversationWaitReviewJobIds.has(review.jobId),
        ),
      );
  // A turn that waited on the owner and is running again is not followed by a send, so the chat shows it
  // from the job itself: at work while it runs, and its reply the moment it finishes. The wallet's copy of
  // the conversation can arrive later; until it does the reply would otherwise be missing.
  const conversationWork = conversationTurns.filter(job => job.status === 'queued' || job.status === 'running');
  const { finishedReplies, shownMessages } = projectShownMessages(
    messages,
    conversationTurns,
    dismissedFailedJobIds,
    selected,
    busy,
    failedTurn,
  );
  // What the user last asked in this chat: the "why" on a wallet approval the turn needs.
  const lastAsked = [...messages]
    .reverse()
    .find(message => message.role === 'user')
    ?.content.trim();

  const canManageChatTurns = !busy && !conversationWork.length && !conversationWaits.length;
  const lastUserMessageId = [...shownMessages].reverse().find(message => message.role === 'user')?.id;
  const lastAssistantMessageId = [...shownMessages].reverse().find(message => message.role === 'assistant')?.id;
  const latestSavedMessageId = [...shownMessages]
    .reverse()
    .find(
      message =>
        message.role === 'assistant' &&
        (Array.isArray(message.savedReceipts) && message.savedReceipts.length > 0
          ? message.savedReceipts.some(r => r && r.status === 'saved')
          : Array.isArray(message.savedModules) && message.savedModules.length > 0),
    )?.id;
  const latestAssistantAt = [...shownMessages].reverse().find(message => message.role === 'assistant')?.createdAt ?? '';
  const conversationFailed =
    !failedTurn && !busy
      ? conversationTurns.find(
          job =>
            !dismissedFailedJobIds.includes(job.id) &&
            (job.status === 'failed' || job.status === 'waiting_configuration') &&
            job.createdAt >= latestAssistantAt,
        )
      : undefined;

  const citedConversationMissing = Boolean(
    workspaceView === 'chat' &&
      dataSyncedForOwner &&
      pendingConversationId &&
      !conversations.some(c => c.id === pendingConversationId),
  );
  const citedMessageVisible = Boolean(
    focusedMessageId &&
      shownMessages.some(m => m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId)),
  );
  const citedMessageMissing = Boolean(
    workspaceView === 'chat' &&
      dataSyncedForOwner &&
      !loadingChat &&
      selected &&
      focusedMessageId &&
      !citedMessageVisible,
  );

  // Auto-scroll to bottom when messages or live turn activity grows unless the user scrolled away.
  useEffect(() => {
    if (messages.length && !userScrolledRef.current) {
      messageEndRef.current?.scrollIntoView({ behavior: busy ? 'instant' : 'smooth' });
    }
  }, [messages, activities, busy, conversationWork.length, finishedReplies.length]);

  useEffect(() => {
    const el = composerRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
    }
  }, [draft]);

  useEffect(() => () => controller.current?.abort(), []);

  // Scroll and move keyboard focus to a cited message once CRDT projection finishes.
  useEffect(() => {
    if (!focusedMessageId || !selected || loadingChat || !citedMessageVisible) return;
    const match = shownMessages.find(
      m => m.id === focusedMessageId || (Boolean(m.logicalId) && m.logicalId === focusedMessageId),
    );
    if (!match) return;
    const frame = window.requestAnimationFrame(() => {
      const node = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(match.id)}"]`);
      if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        node.focus({ preventScroll: false });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusedMessageId, selected, loadingChat, citedMessageVisible, shownMessages]);

  const trackingStart = busy ? turnStartedAt : null;
  useEffect(() => {
    if (!trackingStart) {
      setElapsedSec(0);
      return;
    }
    const update = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - trackingStart) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [trackingStart]);

  const lastPassiveRefresh = useRef(0);
  useEffect(() => {
    const owner = browser.did;
    const conversationId = selected;
    if (!owner || !conversationId) return;
    let stopped = false;
    const ready = () => {
      const view = conversationView.current;
      const snapshot = browserData.getSnapshot();
      return (
        !stopped &&
        document.visibilityState === 'visible' &&
        snapshot.did === owner &&
        snapshot.phase === 'connected' &&
        ['active', 'expiring-soon', 'definition-outdated'].includes(snapshot.connection || '') &&
        view.owner === owner &&
        view.selected === conversationId &&
        !controller.current &&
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
      const currentConversation = conversationView.current.current;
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
          outgoingDraft.current = undefined;
          setConversations(previous => previous.filter(item => item.id !== conversationId));
          setSelected(null);
          setMessages([]);
          setRuns([]);
          setFeedbacks([]);
          setActivities([]);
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
  }, [browser.did, selected, setConversations]);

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
    if (busy) controller.current?.abort();
    bridgeRef.current?.onStopReadAloud();
    if (id !== selected) outgoingDraft.current = undefined;
    const generation = ++selectionGeneration.current;
    const owner = browserData.getSnapshot().did;
    setWorkspaceView('chat');
    setSelected(id);
    setMessages([]);
    setRuns([]);
    setFeedbacks([]);
    setFeedbackModal(null);
    setActivities([]);
    setTurnSteps([]);
    setTurnStatus('Thinking');
    setFailedTurn(null);
    setEditingMessageId(null);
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
        browserData.messages(id, owner),
        typeof browserData.feedbacks === 'function'
          ? browserData.feedbacks(id, owner).catch(() => [])
          : Promise.resolve([]),
      ]);
      const r = owner ? ((await collectConversationTraces(owner, id, m, jobsRef.current)) as unknown as Run[]) : [];
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === owner) {
        setMessages(m);
        setRuns(r);
        setFeedbacks(fbList);
      }
    } catch (e) {
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === owner) {
        setError(errorText(e));
      }
    } finally {
      if (selectionGeneration.current === generation && browserData.getSnapshot().did === owner) {
        setLoadingChat(false);
      }
    }
  }

  const selectConversationRef = useRef(selectConversation);
  selectConversationRef.current = selectConversation;

  useEffect(() => {
    const id = pendingConversationId ?? conversationLink.current;
    if (
      !id ||
      workspaceView !== 'chat' ||
      !browser.did ||
      !conversations.some(conversation => conversation.id === id)
    ) {
      return;
    }
    conversationLink.current = null;
    if (selected === id) return;
    void selectConversationRef.current(id, false, { keepMessageFocus: true, historyMode: 'replace' });
  }, [workspaceView, browser.did, conversations, pendingConversationId, selected, conversationLink]);

  const send: ChatSendFn = async (
    event?: FormEvent,
    customMessage?: string,
    preservedAttachments?: AttachmentRef[],
    voiceHooks?: VoiceTurnCallbacks & { voiceMode?: boolean },
    options?: ChatSendOptions,
  ) => {
    event?.preventDefault();
    const rawDraft = customMessage !== undefined ? customMessage : draft;
    const carriedAttachments =
      customMessage !== undefined && !options?.fromDictation && !options?.quickCapture
        ? sanitizeAttachmentRefs(preservedAttachments)
        : [];
    const sendingDrafts =
      customMessage === undefined || options?.fromDictation || options?.quickCapture ? draftAttachments : [];
    const isQuickCapture =
      options?.quickCapture === true || (!rawDraft.trim() && sendingDrafts.length > 0 && !voiceHooks?.voiceMode);
    const isVoiceDump = Boolean(
      options?.fromDictation || (customMessage === undefined && draftFromDictationRef.current),
    );
    if (customMessage === undefined) draftFromDictationRef.current = false;
    setShareBanner('');
    if (
      (!rawDraft.trim() && !sendingDrafts.length && !carriedAttachments.length) ||
      busy ||
      loadingChat ||
      enablingAttachments ||
      removingAttachment
    ) {
      if (voiceHooks) voiceHooks.onError('Briand is still busy — try again in a moment.');
      return;
    }
    if (!status?.connected || needsRenewal) {
      if (voiceHooks) voiceHooks.onError('Connect your wallet before using voice mode.');
      void startConnection();
      return;
    }
    if (sendingDrafts.length && !attachmentsAllowed) {
      setError('Enable attachment access before sending files.');
      return;
    }
    const typedDraft = rawDraft;
    const content = rawDraft.trim();
    const turnOwner = browserData.getSnapshot().did;
    if (!turnOwner) {
      if (voiceHooks) voiceHooks.onError('Connect your wallet before using voice mode.');
      return;
    }
    const turnGeneration = selectionGeneration.current;
    const isCurrentTurn = () =>
      selectionGeneration.current === turnGeneration && browserData.getSnapshot().did === turnOwner;
    let id = selected;
    const signature = JSON.stringify([
      content,
      sendingDrafts.map(item => item.uploadId),
      carriedAttachments.map(item => item.recordId),
    ]);
    if (
      !outgoingDraft.current ||
      outgoingDraft.current.owner !== turnOwner ||
      outgoingDraft.current.conversationId !== id ||
      outgoingDraft.current.signature !== signature
    ) {
      outgoingDraft.current = {
        owner: turnOwner,
        conversationId: id,
        signature,
        ids: {
          conversation: crypto.randomUUID(),
          userMessage: crypto.randomUUID(),
          assistantMessage: crypto.randomUUID(),
        },
      };
    }
    const logicalIds = outgoingDraft.current.ids;
    const optimisticUserId = `optimistic-${logicalIds.userMessage}`;
    const optimisticCreatedAt = new Date().toISOString();
    let submittedUserMessageId: string | undefined;
    let submittedUserLogicalId: string | undefined = logicalIds.userMessage;
    let submittedAttachments: Message['attachments'] | undefined = carriedAttachments.length
      ? carriedAttachments
      : undefined;
    const placeholder = `stream-${crypto.randomUUID()}`;
    activeJobIdRef.current = null;
    userStopped.current = false;
    setStopping(false);
    setBusy(true);
    clearAppError();
    setFailedTurn(null);
    setEditingMessageId(null);
    setActivities([]);
    setTurnStatus(sendingDrafts.length ? 'Uploading files…' : 'Connecting to workspace…');
    setTurnSteps([]);
    setTurnSteerings([]);
    setTurnStartedAt(Date.now());
    userScrolledRef.current = false;
    setMessages(previous => [
      ...previous.filter(
        message =>
          message.id !== optimisticUserId && message.id !== placeholder && message.logicalId !== logicalIds.userMessage,
      ),
      {
        id: optimisticUserId,
        logicalId: logicalIds.userMessage,
        ...(id ? { conversationId: id } : {}),
        role: 'user',
        content,
        createdAt: new Date().toISOString(),
        ...(carriedAttachments.length ? { attachments: carriedAttachments } : {}),
      },
      {
        id: placeholder,
        ...(id ? { conversationId: id } : {}),
        role: 'assistant',
        content: '',
        createdAt: new Date().toISOString(),
      },
    ]);
    if (customMessage === undefined && !sendingDrafts.length) {
      setDraft(currentDraft => (currentDraft === typedDraft ? '' : currentDraft));
    }
    const abort = new AbortController();
    controller.current = abort;
    retrySignInNow();
    try {
      let voiceWaitInfo: { kind: 'permission' | 'review' | 'configuration'; detail?: string } | undefined;
      const reply = await runBackgroundAssistant({
        logicalIds,
        conversationId: id,
        conversation: current,
        history: messages,
        attachments: sendingDrafts.map(({ uploadId, file, ref }) => ({ uploadId, file, ref })),
        ...(carriedAttachments.length ? { savedAttachments: carriedAttachments } : {}),
        message: content,
        coordinate: false,
        ...(voiceHooks?.voiceMode ? { voiceMode: true } : {}),
        ...(isQuickCapture ? { quickCapture: true } : {}),
        ...(isVoiceDump ? { voiceDump: true } : {}),
        signal: abort.signal,
        onEvent: streamEvent => {
          if (browserData.getSnapshot().did !== turnOwner) {
            abort.abort();
            return;
          }
          const sameView = isCurrentTurn();
          if (streamEvent.type === 'accepted' && isRecord(streamEvent.job) && typeof streamEvent.job.id === 'string') {
            if (controller.current === abort) activeJobIdRef.current = streamEvent.job.id;
          }
          if (streamEvent.type === 'status' && sameView) {
            if (typeof streamEvent.status === 'string') {
              setTurnStatus(streamEvent.status);
              voiceHooks?.onStatus(streamEvent.status);
            }
            if (Array.isArray(streamEvent.steps)) setTurnSteps(streamEvent.steps as JobProgressStep[]);
            if (Array.isArray(streamEvent.steerings)) setTurnSteerings(streamEvent.steerings as JobSteeringNote[]);
          }
          if (streamEvent.type === 'conversation') {
            const conversation = streamEvent.conversation as Conversation;
            id = conversation.id;
            if (outgoingDraft.current?.ids === logicalIds) outgoingDraft.current.conversationId = id;
            setConversations(previous => [
              { ...previous.find(item => item.id === id), ...conversation },
              ...previous.filter(item => item.id !== id),
            ]);
            if (sameView) {
              setSelected(id);
              rememberConversation(id);
            }
          }
          if (streamEvent.type === 'attachment-progress' && sameView) {
            setDraftAttachments(previous =>
              applyAttachmentProgress(
                previous,
                streamEvent as unknown as Parameters<typeof applyAttachmentProgress>[1],
              ),
            );
          }
          if (streamEvent.type === 'user-message-updated' && sameView) {
            setMessages(previous =>
              previous.map(message =>
                message.id === (streamEvent.message as Message).id ? (streamEvent.message as Message) : message,
              ),
            );
          }
          if (streamEvent.type === 'user-message') {
            const realUser = streamEvent.message as Message;
            submittedUserMessageId = realUser.id;
            submittedUserLogicalId = realUser.logicalId ?? submittedUserLogicalId;
            submittedAttachments = realUser.attachments;
            if (outgoingDraft.current?.ids === logicalIds) outgoingDraft.current = undefined;
            if (sameView) {
              setMessages(previous => [
                ...previous.filter(
                  message =>
                    message.id !== realUser.id &&
                    message.id !== optimisticUserId &&
                    message.id !== placeholder &&
                    (!message.logicalId ||
                      (message.logicalId !== realUser.logicalId && message.logicalId !== logicalIds.userMessage)),
                ),
                realUser,
                previous.find(message => message.id === placeholder) ?? {
                  id: placeholder,
                  role: 'assistant',
                  content: '',
                  createdAt: new Date().toISOString(),
                },
              ]);
              if (customMessage === undefined || options?.fromDictation || options?.quickCapture) {
                setDraft(currentDraft => (currentDraft === typedDraft ? '' : currentDraft));
                setDraftAttachments([]);
              }
            }
          }
          if (streamEvent.type === 'delta' && sameView) {
            const deltaText = String(streamEvent.content || '');
            if (deltaText) voiceHooks?.onDelta(deltaText);
            setMessages(previous =>
              previous.map(message =>
                message.id === placeholder ? { ...message, content: message.content + deltaText } : message,
              ),
            );
          }
          if (streamEvent.type === 'answer-ready' && sameView) {
            voiceHooks?.onAnswerReady?.(String(streamEvent.content || ''));
          }
          if (streamEvent.type === 'reasoning' && sameView) {
            setMessages(previous =>
              previous.map(message =>
                message.id === placeholder
                  ? { ...message, reasoning: (message.reasoning || '') + String(streamEvent.content || '') }
                  : message,
              ),
            );
          }
          if (streamEvent.type === 'activity' && sameView) {
            const incoming = streamEvent.activity as Activity;
            if (incoming.label === 'Wallet permission needed') {
              voiceWaitInfo = { kind: 'permission', detail: incoming.detail };
            } else if (incoming.label === 'Review needed') {
              voiceWaitInfo = { kind: 'review', detail: incoming.detail };
            } else if (incoming.label === 'Service setup needed') {
              voiceWaitInfo = { kind: 'configuration', detail: incoming.detail };
            }
            setActivities(previous => {
              if (incoming.id) {
                const idx = previous.findIndex(item => item.id === incoming.id);
                if (idx >= 0) return previous.map((item, i) => (i === idx ? incoming : item));
              }
              return [...previous, incoming];
            });
          }
          if (streamEvent.type === 'action' && sameView) {
            setMessages(previous =>
              previous.map(message =>
                message.id === placeholder
                  ? {
                      ...message,
                      actions: [...(message.actions || []), streamEvent.action as unknown as ProtocolAction],
                    }
                  : message,
              ),
            );
          }
          if (streamEvent.type === 'done' && sameView) {
            const finalMessage = streamEvent.message as Message;
            setMessages(previous => previous.map(message => (message.id === placeholder ? finalMessage : message)));
            setRuns(previous => [...previous, streamEvent.run as Run]);
            voiceHooks?.onDone(finalMessage.content || '');
          }
        },
      });
      if (!reply && isCurrentTurn()) {
        // When a turn pauses on a wait, the job's own progress carries the vetted draft text
        // alongside its inline ReviewRequest or JobAccessPrompt card so nothing is duplicated.
        setMessages(previous =>
          previous.filter(message => message.id !== placeholder || (!voiceWaitInfo && message.content)),
        );
        backgroundWork.reload();
        void pendingReviews.refresh();
        if (voiceHooks) {
          if (voiceWaitInfo) {
            voiceHooks.onWaiting(voiceWaitInfo.kind, voiceWaitInfo.detail);
          } else {
            voiceHooks.onError('Lost live connection — Briand is still working in the background.');
          }
        }
      }
    } catch (err) {
      if (!isCurrentTurn()) return;
      const stoppedByUser = userStopped.current || abort.signal.reason === 'user-stop';
      if (stoppedByUser) {
        clearAppError();
        setFailedTurn({
          text: content,
          messageId: submittedUserMessageId ?? optimisticUserId,
          logicalId: submittedUserLogicalId,
          createdAt: optimisticCreatedAt,
          conversationId: id ?? null,
          reason: 'stopped',
          ...(submittedAttachments?.length ? { attachments: submittedAttachments } : {}),
        });
        backgroundWork.reload();
      } else {
        const failureMessage = abort.signal.aborted
          ? 'Disconnected from live updates. Briand is still working in the background — check Inbox to follow or cancel.'
          : errorText(err);
        const failureCode = abort.signal.aborted ? undefined : errorCodeOf(err);
        setError(failureMessage);
        setErrorCode(failureCode);
        voiceHooks?.onError(failureMessage);
        setFailedTurn({
          text: content,
          messageId: submittedUserMessageId ?? optimisticUserId,
          logicalId: submittedUserLogicalId,
          ...(activeJobIdRef.current ? { jobId: activeJobIdRef.current } : {}),
          createdAt: optimisticCreatedAt,
          conversationId: id ?? null,
          reason: 'failed',
          error: failureMessage,
          errorCode: failureCode,
          ...(submittedAttachments?.length ? { attachments: submittedAttachments } : {}),
        });
      }
      if (id) {
        try {
          const restored = await browserData.messages(id, turnOwner);
          if (isCurrentTurn()) setMessages(restored);
        } catch {
          if (isCurrentTurn()) setMessages(previous => previous.filter(message => message.id !== placeholder));
        }
      } else {
        setMessages(previous =>
          previous.filter(message => message.id !== placeholder && message.id !== optimisticUserId),
        );
      }
    } finally {
      if (controller.current === abort) {
        activeJobIdRef.current = null;
        userStopped.current = false;
        setStopping(false);
        setBusy(false);
        setTurnStartedAt(null);
        controller.current = null;
      }
      void refreshData().catch(err => {
        if (browserData.getSnapshot().did === turnOwner) setAppError(err);
      });
      if (
        !voiceHooks &&
        !bridgeRef.current?.isVoiceModeOpen() &&
        isCurrentTurn() &&
        conversationView.current.workspaceView === 'chat'
      ) {
        composerRef.current?.focus();
      }
    }
  };

  async function stopTurn() {
    const targetJobId = activeJobIdRef.current ?? conversationWork[0]?.id ?? null;
    userStopped.current = true;
    setStopping(true);
    setTurnStatus('Stopping…');
    controller.current?.abort('user-stop');
    if (targetJobId) {
      try {
        await cancelJob(targetJobId);
        backgroundWork.reload();
      } catch {
        /* Job may already be finished or cancelled. */
      }
    }
    if (!busy) {
      setStopping(false);
      const latestUser = [...shownMessages].reverse().find(message => message.role === 'user');
      if (latestUser) {
        setFailedTurn({
          text: latestUser.content,
          messageId: latestUser.id,
          logicalId: latestUser.logicalId,
          createdAt: latestUser.createdAt,
          conversationId: selected ?? null,
          reason: 'stopped',
          ...(latestUser.attachments?.length ? { attachments: latestUser.attachments } : {}),
        });
      }
    }
  }

  async function sendSteering() {
    const targetJobId = activeJobIdRef.current ?? conversationWork[0]?.id;
    const text = draft.trim();
    if (!targetJobId || !text || steerBusy) return;
    setSteerBusy(true);
    try {
      const res = await steerJob(targetJobId, text);
      setDraft(currentDraft => (currentDraft.trim() === text ? '' : currentDraft));
      setTurnSteerings(res.job.progress?.steerings ?? []);
      backgroundWork.reload();
    } catch (problem) {
      setAppError(problem);
    } finally {
      setSteerBusy(false);
    }
  }

  async function deleteTailMessages(fromMessageId: string) {
    const owner = browserData.getSnapshot().did;
    const convId = selected;
    const idx = shownMessages.findIndex(item => item.id === fromMessageId);
    const tail = idx >= 0 ? shownMessages.slice(idx) : [];
    const removeIds = new Set(tail.map(item => item.id));
    if (owner && convId) {
      const persisted = tail.filter(
        item =>
          !item.id.startsWith('optimistic-') &&
          !item.id.startsWith('stream-') &&
          !item.id.startsWith('pending-') &&
          !item.id.startsWith('failed-'),
      );
      if (persisted.length) {
        await browserData.deleteMessages(
          convId,
          persisted.map(item => ({ id: item.id, logicalId: item.logicalId })),
          owner,
        );
      }
    }
    setMessages(previous => previous.filter(item => !removeIds.has(item.id)));
  }

  async function reportJobFailure(job: BackgroundJob) {
    const convId = jobConversationId(job);
    const linkedConv = convId ? conversations.find(c => c.id === convId) : undefined;
    const owner = browserData.getSnapshot().did;
    const linkedMessages =
      linkedConv && linkedConv.id === selected
        ? messages
        : linkedConv && owner
          ? await browserData.messages(linkedConv.id, owner).catch(() => [])
          : [];
    const errorMessage = job.error
      ? errorText(new ApiError(job.error.message, 500, [], job.error.code))
      : 'The background operation could not finish.';
    setFeedbackModal({
      rating: 'down',
      targetTraceId: job.id,
      ...(linkedConv ? { conversation: linkedConv, messages: linkedMessages } : {}),
      failure: {
        source: 'background-job',
        title: job.title,
        jobId: job.id,
        jobKind: job.kind,
        jobStatus: job.status,
        jobStage: job.stage,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        ...(job.error?.code ? { errorCode: job.error.code } : {}),
        errorMessage,
        ...(job.progress?.steps?.length ? { steps: job.progress.steps } : {}),
        occurredAt: job.completedAt || job.updatedAt,
      },
    });
  }

  async function resubmitEdited(targetMsg: Message, rawNext: string, fallbackAttachments?: AttachmentRef[]) {
    const nextText = rawNext.trim();
    const keptAttachments = sanitizeAttachmentRefs(
      targetMsg.attachments?.length ? targetMsg.attachments : fallbackAttachments,
    );
    if ((!nextText && !keptAttachments.length) || busy) return;
    if (conversationFailed) {
      setDismissedFailedJobIds(previous =>
        previous.includes(conversationFailed.id) ? previous : [...previous, conversationFailed.id],
      );
    }
    setEditingMessageId(null);
    setFailedTurn(null);
    clearAppError();
    try {
      await deleteTailMessages(targetMsg.id);
    } catch (e) {
      setError(errorText(e));
      return;
    }
    void send(undefined, nextText, keptAttachments);
  }

  async function regenerateLast() {
    if (busy || conversationWork.length || conversationWaits.length) return;
    const lastAssistantIdx = shownMessages.findLastIndex(message => message.role === 'assistant');
    if (lastAssistantIdx < 0) return;
    const precedingUser = [...shownMessages.slice(0, lastAssistantIdx)]
      .reverse()
      .find(message => message.role === 'user');
    if (!precedingUser) return;
    setFailedTurn(null);
    try {
      await deleteTailMessages(precedingUser.id);
    } catch (e) {
      setError(errorText(e));
      return;
    }
    void send(undefined, precedingUser.content, precedingUser.attachments);
  }

  async function deleteConversation() {
    if (!deleting || deletingBusy) return;
    const target = deleting;
    const owner = browserData.getSnapshot().did;
    if (!owner) return;
    setDeletingBusy(true);
    setDeletingError('');
    try {
      await browserData.deleteConversation(target.id, owner);
      if (browserData.getSnapshot().did !== owner) {
        setDeleting(null);
        return;
      }
      setConversations(prev => prev.filter(c => c.id !== target.id));
      if (conversationView.current.selected === target.id) void selectConversation(null);
      setDeleting(null);
      setDeletingError('');
    } catch (e) {
      if (browserData.getSnapshot().did !== owner) {
        setDeleting(null);
        return;
      }
      const message = errorText(e);
      let stillExists = true;
      try {
        const fresh = await browserData.conversations(owner);
        if (browserData.getSnapshot().did === owner && !fresh.some(c => c.id === target.id)) {
          stillExists = false;
          setConversations(fresh);
          if (conversationView.current.selected === target.id) void selectConversation(null);
          setDeleting(null);
          setDeletingError('');
          setError(message);
        }
      } catch {
        /* Keep modal open with inline error if refreshing conversations also failed. */
      }
      if (stillExists && browserData.getSnapshot().did === owner) {
        setDeletingError(message);
      }
    } finally {
      setDeletingBusy(false);
    }
  }

  async function renameConversation(e: FormEvent) {
    e.preventDefault();
    if (!selected || !newTitle.trim()) return;
    const target = selected;
    const owner = browserData.getSnapshot().did;
    if (!owner) return;
    try {
      const result = await browserData.renameConversation(target, newTitle.trim(), owner);
      if (browserData.getSnapshot().did !== owner) return;
      setConversations(prev => prev.map(c => (c.id === target ? result : c)));
      setRenaming(false);
    } catch (e) {
      if (browserData.getSnapshot().did === owner) setError(errorText(e));
    }
  }

  // A click anywhere in the chat pane puts the cursor in the composer, unless it hit a
  // control or ended a text selection. Touch devices are skipped: a tap would open the keyboard.
  const focusComposerFromPane = useCallback((event: { target: EventTarget | null }) => {
    const target = event.target instanceof Element ? event.target : null;
    if (
      !target ||
      target.closest(
        'a, button, input, textarea, select, summary, label, iframe, [role="button"], [role="dialog"], [contenteditable="true"]',
      )
    ) {
      return;
    }
    if (window.getSelection()?.toString() || !window.matchMedia('(pointer: fine)').matches) return;
    if (composerRef.current && !composerRef.current.disabled) composerRef.current.focus({ preventScroll: true });
  }, []);

  const handleChatScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const away = el.scrollHeight - el.scrollTop - el.clientHeight > 120;
    userScrolledRef.current = away;
    setShowScroll(away);
  }, []);

  const scrollToBottom = useCallback(() => {
    userScrolledRef.current = false;
    messageEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  const appendSharedDraft = useCallback((text: string) => {
    setDraft(prev => (prev.trim() ? `${prev.trim()}\n${text}` : text));
  }, []);

  const bumpSelectionGeneration = useCallback(() => {
    selectionGeneration.current++;
  }, []);

  const clearSelectedChat = useCallback(() => {
    setSelected(null);
    setMessages([]);
  }, []);

  const clearForNewAccount = useCallback(() => {
    setSelected(null);
    setMessages([]);
    setRuns([]);
    setFeedbacks([]);
    setActivities([]);
  }, []);

  const resetForOwnerSwitch = useCallback(
    (hadPreviousOwner: boolean) => {
      selectionGeneration.current++;
      controller.current?.abort();
      outgoingDraft.current = undefined;
      clearForNewAccount();
      setDismissedFailedJobIds([]);
      setFailedTurn(null);
      if (hadPreviousOwner) {
        setPendingAppIdea(null);
        setDraft('');
      }
      setRenaming(false);
      setDeleting(null);
      setDeletingBusy(false);
      setDeletingError('');
      setLoadingChat(false);
    },
    [clearForNewAccount],
  );

  const clearOnDisconnect = useCallback(() => {
    clearForNewAccount();
    setDismissedFailedJobIds([]);
    setFailedTurn(null);
    setPendingAppIdea(null);
    setDraft('');
  }, [clearForNewAccount]);

  return {
    selected,
    current,
    messages,
    setMessages,
    runs,
    feedbacks,
    setFeedbacks,
    feedbackModal,
    setFeedbackModal,
    activities,
    draft,
    setDraft,
    draftRef,
    draftFromDictationRef,
    busy,
    loadingChat,
    stopping,
    steerBusy,
    turnStatus,
    turnSteps,
    turnSteerings,
    elapsedSec,
    editingMessageId,
    setEditingMessageId,
    editingDraft,
    setEditingDraft,
    failedTurn,
    setFailedTurn,
    pendingAppIdea,
    setPendingAppIdea,
    deleting,
    setDeleting,
    deletingBusy,
    deletingError,
    setDeletingError,
    renaming,
    setRenaming,
    newTitle,
    setNewTitle,
    showScroll,
    messageEndRef,
    composerRef,
    activeJobIdRef,
    shownMessages,
    conversationWaits,
    passiveConversationReviews,
    conversationWork,
    conversationFailed,
    lastAsked,
    canManageChatTurns,
    lastUserMessageId,
    lastAssistantMessageId,
    latestSavedMessageId,
    citedConversationMissing,
    citedMessageMissing,
    selectConversation,
    send,
    stopTurn,
    sendSteering,
    reportJobFailure,
    resubmitEdited,
    regenerateLast,
    deleteConversation,
    renameConversation,
    focusComposerFromPane,
    handleChatScroll,
    scrollToBottom,
    appendSharedDraft,
    bumpSelectionGeneration,
    clearSelectedChat,
    clearForNewAccount,
    resetForOwnerSwitch,
    clearOnDisconnect,
  };
}
