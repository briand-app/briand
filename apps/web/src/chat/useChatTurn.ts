import { useCallback, useEffect, useRef, useState, type FormEvent, type RefObject, type UIEvent } from 'react';
import { type AttachmentRef, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { JobProgressStep, JobSteeringNote } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { FeedbackRecord } from '@briand/shared/traces';
import type { Activity, Conversation, Message, Run } from '../api';
import { runBackgroundAssistant } from '../background-assistant';
import { steerJob } from '../background-client';
import { browserData } from '../enbox-client';
import { errorCodeOf, errorText } from '../error-text';
import { retrySignInNow } from '../inference-auth';
import { cancelJob } from '../job-access';
import type { FeedbackModalState } from '../shell/types';
import type { WorkspaceDataController } from '../shell/useWorkspaceData';
import type { WorkspaceNavigationController } from '../shell/useWorkspaceNavigation';
import type { WorkspaceSessionController } from '../shell/useWorkspaceSession';
import { applyAttachmentProgress } from './AttachmentComposer';
import { deriveChatTurnState } from './chat-turn-selectors';
import type { ChatSendFn, ChatSendOptions, FailedTurnState, PendingAppIdea, VoiceTurnCallbacks } from './types';
import type { ChatAttachmentsController } from './useChatAttachments';
import { useChatMutations } from './useChatMutations';
import { type ConversationViewSnapshot, type OutgoingDraftState, useConversationSync } from './useConversationSync';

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
    | 'renewBrowser'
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
  const {
    browser,
    status,
    needsRenewal,
    setError,
    setErrorCode,
    setAppError,
    clearAppError,
    startConnection,
    renewBrowser,
  } = session;
  const {
    loadingData,
    dataSyncedForOwner,
    conversations,
    setConversations,
    backgroundWork,
    pendingReviews,
    refreshData,
  } = data;
  const { workspaceView, dataOpen, focusedMessageId, pendingConversationId, rememberConversation } = nav;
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
  const [dismissedFailedJobIds, setDismissedFailedJobIds] = useState<string[]>([]);
  const [failedTurn, setFailedTurn] = useState<FailedTurnState | null>(null);
  const [pendingAppIdea, setPendingAppIdea] = useState<PendingAppIdea | null>(null);
  const [showScroll, setShowScroll] = useState(false);

  const controller = useRef<AbortController | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const userStopped = useRef(false);
  const steerGenRef = useRef(0);
  const outgoingDraft = useRef<OutgoingDraftState | undefined>(undefined);
  const messageEndRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const draftFromDictationRef = useRef(false);
  const userScrolledRef = useRef(false);
  const jobsRef = useRef(backgroundWork.jobs);
  jobsRef.current = backgroundWork.jobs;
  const sendRef = useRef<ChatSendFn | null>(null);
  const clearEditingRef = useRef<() => void>(() => {});

  const current = conversations.find(c => c.id === selected);
  const conversationView = useRef<ConversationViewSnapshot>({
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

  const { finishedReplies, citedMessageVisible, ...derived } = deriveChatTurnState({
    messages,
    jobs: backgroundWork.jobs,
    reviews: pendingReviews.reviews,
    conversations,
    selected,
    busy,
    loadingChat,
    dataSyncedForOwner,
    workspaceView,
    pendingConversationId,
    focusedMessageId,
    dismissedFailedJobIds,
    failedTurn,
  });
  const { conversationWaits, conversationWork, shownMessages, conversationFailed } = derived;

  const clearForNewAccount = useCallback(() => {
    setSelected(null);
    setMessages([]);
    setRuns([]);
    setFeedbacks([]);
    setFeedbackModal(null);
    setActivities([]);
    setTurnSteps([]);
    setTurnSteerings([]);
    setTurnStatus('Thinking');
  }, []);

  const sync = useConversationSync({
    owner: browser.did,
    selected,
    conversations,
    setConversations,
    nav,
    busy,
    loadingChat,
    shownMessages,
    citedMessageVisible,
    jobsRef,
    conversationViewRef: conversationView,
    controllerRef: controller,
    outgoingDraftRef: outgoingDraft,
    userScrolledRef,
    composerRef,
    onStopReadAloud: () => bridgeRef.current?.onStopReadAloud(),
    setSelected,
    setMessages,
    setRuns,
    setFeedbacks,
    setLoadingChat,
    setError,
    onResetForSelection: () => {
      setFeedbackModal(null);
      setActivities([]);
      setTurnSteps([]);
      setTurnSteerings([]);
      setTurnStatus('Thinking');
      setFailedTurn(null);
      clearEditingRef.current();
    },
    onDeletedSelected: clearForNewAccount,
  });

  const { resetMutationState, ...mutations } = useChatMutations({
    selected,
    messages,
    shownMessages,
    conversations,
    setConversations,
    setMessages,
    setFeedbackModal,
    setDismissedFailedJobIds,
    setFailedTurn,
    busy,
    conversationWorkCount: conversationWork.length,
    conversationWaitsCount: conversationWaits.length,
    conversationFailed,
    conversationViewRef: conversationView,
    selectionGenerationRef: sync.selectionGeneration,
    selectConversation: sync.selectConversation,
    sendRef,
    setError,
    clearAppError,
  });
  clearEditingRef.current = () => {
    mutations.setEditingMessageId(null);
    mutations.setEditingDraft('');
  };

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
      customMessage === undefined || options?.fromDictation || options?.quickCapture || options?.retryDraftAttachments
        ? draftAttachments
        : [];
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
      if (needsRenewal) {
        const trimmed = rawDraft.trim();
        void renewBrowser(
          trimmed
            ? { said: trimmed, purpose: 'Renew your Enbox Wallet access to send this message.' }
            : { purpose: 'Renew your Enbox Wallet access to send this message.' },
        );
      } else {
        void startConnection();
      }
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
    const turnGeneration = sync.selectionGeneration.current;
    const isCurrentTurn = () =>
      sync.selectionGeneration.current === turnGeneration && browserData.getSnapshot().did === turnOwner;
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
    let draftsClearedByAccept = false;
    const savedDraftRefsById = new Map<string, AttachmentRef>();
    for (const d of sendingDrafts) {
      if (d.ref) savedDraftRefsById.set(d.ref.recordId, d.ref);
    }
    const placeholder = `stream-${crypto.randomUUID()}`;
    activeJobIdRef.current = null;
    userStopped.current = false;
    setStopping(false);
    setBusy(true);
    clearAppError();
    setFailedTurn(null);
    mutations.setEditingMessageId(null);
    mutations.setEditingDraft('');
    if (focusedMessageId) {
      nav.setFocusedMessageId(undefined);
      if (id) rememberConversation(id, { mode: 'replace' });
    }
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
        attachments: sendingDrafts.map(({ uploadId, file, ref }) => ({ uploadId, file, ref })),
        ...(carriedAttachments.length ? { savedAttachments: carriedAttachments } : {}),
        message: content,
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
            const progressEvent = streamEvent as unknown as Parameters<typeof applyAttachmentProgress>[1];
            if (progressEvent.stage === 'saved' && progressEvent.ref) {
              savedDraftRefsById.set(progressEvent.ref.recordId, progressEvent.ref);
            }
            setDraftAttachments(previous => applyAttachmentProgress(previous, progressEvent));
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
              if (
                customMessage === undefined ||
                options?.fromDictation ||
                options?.quickCapture ||
                options?.retryDraftAttachments
              ) {
                setDraft(currentDraft => (currentDraft === typedDraft ? '' : currentDraft));
                setDraftAttachments([]);
                draftsClearedByAccept = true;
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
          if (streamEvent.type === 'done' && sameView) {
            const finalMessage = streamEvent.message as Message;
            setMessages(previous => previous.map(message => (message.id === placeholder ? finalMessage : message)));
            setRuns(previous => [...previous, streamEvent.run as Run]);
            voiceHooks?.onDone(finalMessage.content || '');
          }
        },
      });
      if (!reply && isCurrentTurn()) {
        // Always remove the ephemeral streaming placeholder when the turn yields without a final reply:
        // waiting turns render via WaitingTurnItem, and background work/completion renders via
        // conversationWork / finishedReplies so SSE drops after partial text never leave a duplicate bubble.
        setMessages(previous => previous.filter(message => message.id !== placeholder));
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
      const mergedFailureAttachments = submittedAttachments?.length
        ? submittedAttachments
        : savedDraftRefsById.size
          ? [...savedDraftRefsById.values()]
          : undefined;
      const keepDraftAttachments = sendingDrafts.length > 0 && !draftsClearedByAccept;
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
          ...(mergedFailureAttachments?.length ? { attachments: mergedFailureAttachments } : {}),
          ...(keepDraftAttachments ? { hasDraftAttachments: true } : {}),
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
          ...(mergedFailureAttachments?.length ? { attachments: mergedFailureAttachments } : {}),
          ...(keepDraftAttachments ? { hasDraftAttachments: true } : {}),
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
  sendRef.current = send;

  async function stopTurn() {
    const owner = browserData.getSnapshot().did;
    const gen = sync.selectionGeneration.current;
    const convId = selected;
    const wasBusy = busy;
    const targetJobId = activeJobIdRef.current ?? conversationWork[0]?.id ?? null;
    userStopped.current = true;
    setStopping(true);
    setTurnStatus('Stopping…');
    controller.current?.abort('user-stop');
    if (targetJobId) {
      try {
        await cancelJob(targetJobId);
        if (browserData.getSnapshot().did === owner) backgroundWork.reload();
      } catch {
        /* Job may already be finished or cancelled. */
      }
    }
    if (browserData.getSnapshot().did !== owner || sync.selectionGeneration.current !== gen) return;
    if (!wasBusy) {
      setStopping(false);
      const latestUser = [...shownMessages].reverse().find(message => message.role === 'user');
      if (latestUser) {
        setFailedTurn({
          text: latestUser.content,
          messageId: latestUser.id,
          logicalId: latestUser.logicalId,
          createdAt: latestUser.createdAt,
          conversationId: convId ?? null,
          reason: 'stopped',
          ...(latestUser.attachments?.length ? { attachments: latestUser.attachments } : {}),
        });
      }
    }
  }

  async function sendSteering() {
    const owner = browserData.getSnapshot().did;
    const gen = sync.selectionGeneration.current;
    const targetJobId = activeJobIdRef.current ?? conversationWork[0]?.id;
    const text = draft.trim();
    if (!owner || !targetJobId || !text || steerBusy) return;
    const steerGen = ++steerGenRef.current;
    const isStillCurrent = () => browserData.getSnapshot().did === owner && sync.selectionGeneration.current === gen;
    setSteerBusy(true);
    try {
      const res = await steerJob(targetJobId, text);
      if (!isStillCurrent()) return;
      setDraft(currentDraft => (currentDraft.trim() === text ? '' : currentDraft));
      setTurnSteerings(res.job.progress?.steerings ?? []);
      backgroundWork.reload();
    } catch (problem) {
      if (isStillCurrent()) setAppError(problem);
    } finally {
      if (steerGenRef.current === steerGen) setSteerBusy(false);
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

  const clearSelectedChat = useCallback(() => {
    setSelected(null);
    setMessages([]);
  }, []);

  const resetChatState = useCallback(
    (clearDraftAndIdeas: boolean) => {
      sync.bumpSelectionGeneration();
      controller.current?.abort();
      controller.current = null;
      activeJobIdRef.current = null;
      userStopped.current = false;
      outgoingDraft.current = undefined;
      clearForNewAccount();
      setDismissedFailedJobIds([]);
      setFailedTurn(null);
      setBusy(false);
      setStopping(false);
      setSteerBusy(false);
      setTurnStartedAt(null);
      if (clearDraftAndIdeas) {
        setPendingAppIdea(null);
        setDraft('');
      }
      resetMutationState();
      setLoadingChat(false);
    },
    [clearForNewAccount, resetMutationState, sync.bumpSelectionGeneration],
  );

  const resetForOwnerSwitch = useCallback(
    (hadPreviousOwner: boolean) => {
      resetChatState(hadPreviousOwner);
    },
    [resetChatState],
  );

  const clearOnDisconnect = useCallback(() => {
    resetChatState(true);
  }, [resetChatState]);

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
    failedTurn,
    setFailedTurn,
    pendingAppIdea,
    setPendingAppIdea,
    showScroll,
    messageEndRef,
    composerRef,
    activeJobIdRef,
    ...derived,
    ...mutations,
    selectConversation: sync.selectConversation,
    send,
    stopTurn,
    sendSteering,
    focusComposerFromPane,
    handleChatScroll,
    scrollToBottom,
    appendSharedDraft,
    bumpSelectionGeneration: sync.bumpSelectionGeneration,
    clearSelectedChat,
    clearForNewAccount,
    resetForOwnerSwitch,
    clearOnDisconnect,
  };
}
