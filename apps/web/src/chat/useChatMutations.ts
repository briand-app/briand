import {
  useCallback,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type RefObject,
  type SetStateAction,
} from 'react';
import { type AttachmentRef, sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { ApiError, type Conversation, type Message } from '../api';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import type { FeedbackModalState } from '../shell/types';
import { jobConversationId } from '../trace-bundle';
import type { ChatSendFn, ChatSendOptions, FailedTurnState } from './types';
import type { ConversationViewSnapshot } from './useConversationSync';

interface UseChatMutationsOptions {
  selected: string | null;
  messages: Message[];
  shownMessages: Message[];
  conversations: Conversation[];
  setConversations: Dispatch<SetStateAction<Conversation[]>>;
  setMessages: Dispatch<SetStateAction<Message[]>>;
  setFeedbackModal: Dispatch<SetStateAction<FeedbackModalState | null>>;
  setDismissedFailedJobIds: Dispatch<SetStateAction<string[]>>;
  setFailedTurn: Dispatch<SetStateAction<FailedTurnState | null>>;
  busy: boolean;
  conversationWorkCount: number;
  conversationWaitsCount: number;
  conversationFailed: BackgroundJob | undefined;
  conversationViewRef: RefObject<ConversationViewSnapshot>;
  selectionGenerationRef: RefObject<number>;
  selectConversation: (id: string | null) => Promise<void>;
  sendRef: RefObject<ChatSendFn | null>;
  setError: (message: string) => void;
  clearAppError: () => void;
}

export function useChatMutations({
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
  conversationWorkCount,
  conversationWaitsCount,
  conversationFailed,
  conversationViewRef,
  selectionGenerationRef,
  selectConversation,
  sendRef,
  setError,
  clearAppError,
}: UseChatMutationsOptions) {
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingDraft, setEditingDraft] = useState('');
  const [deleting, setDeleting] = useState<Conversation | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [deletingError, setDeletingError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const tailMutationRef = useRef<symbol | null>(null);

  async function deleteTailMessages(
    fromMessageId: string,
    owner: string | undefined,
    convId: string | null,
    generation: number,
  ) {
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
          [...persisted].reverse().map(item => ({ id: item.id, logicalId: item.logicalId })),
          owner,
        );
      }
    }
    if (
      browserData.getSnapshot().did === owner &&
      conversationViewRef.current.selected === convId &&
      selectionGenerationRef.current === generation
    ) {
      setMessages(previous => previous.filter(item => !removeIds.has(item.id)));
    }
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
    if (owner && browserData.getSnapshot().did !== owner) return;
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

  async function rerunFromTail(
    fromMessageId: string,
    text: string,
    attachments?: AttachmentRef[],
    options?: {
      label: string;
      beforeDelete?: () => void;
      afterDelete?: () => void;
      sendOptions?: ChatSendOptions;
    },
  ) {
    const owner = browserData.getSnapshot().did;
    const convId = selected;
    const generation = selectionGenerationRef.current;
    const isStillCurrent = () =>
      browserData.getSnapshot().did === owner &&
      conversationViewRef.current.selected === convId &&
      selectionGenerationRef.current === generation;
    const token = Symbol(options?.label ?? 'rerun');
    tailMutationRef.current = token;
    setFailedTurn(null);
    options?.beforeDelete?.();
    try {
      await deleteTailMessages(fromMessageId, owner, convId, generation);
    } catch (e) {
      if (owner && convId) {
        try {
          const fresh = await browserData.messages(convId, owner);
          if (isStillCurrent()) setMessages(() => fresh);
        } catch {
          /* Keep currently displayed messages when reloading the remaining tail also fails. */
        }
      }
      if (isStillCurrent()) setError(errorText(e));
      return;
    } finally {
      if (tailMutationRef.current === token) tailMutationRef.current = null;
    }
    if (!isStillCurrent()) return;
    options?.afterDelete?.();
    void sendRef.current?.(undefined, text, attachments, undefined, options?.sendOptions);
  }

  async function resubmitEdited(
    targetMsg: Message,
    rawNext: string,
    fallbackAttachments?: AttachmentRef[],
    sendOptions?: ChatSendOptions,
  ) {
    const nextText = rawNext.trim();
    const keptAttachments = sanitizeAttachmentRefs(
      targetMsg.attachments?.length ? targetMsg.attachments : fallbackAttachments,
    );
    if (
      (!nextText && !keptAttachments.length && !sendOptions?.retryDraftAttachments) ||
      busy ||
      tailMutationRef.current
    )
      return;
    await rerunFromTail(targetMsg.id, nextText, keptAttachments, {
      label: 'resubmit',
      beforeDelete: () => {
        clearAppError();
      },
      afterDelete: () => {
        if (conversationFailed) {
          setDismissedFailedJobIds(previous =>
            previous.includes(conversationFailed.id) ? previous : [...previous, conversationFailed.id],
          );
        }
        setEditingMessageId(null);
        setEditingDraft('');
      },
      sendOptions,
    });
  }

  async function regenerateLast() {
    if (busy || conversationWorkCount || conversationWaitsCount || tailMutationRef.current) return;
    const lastAssistantIdx = shownMessages.length - 1;
    if (lastAssistantIdx < 0 || shownMessages[lastAssistantIdx]?.role !== 'assistant') return;
    const precedingUser = [...shownMessages.slice(0, lastAssistantIdx)]
      .reverse()
      .find(message => message.role === 'user');
    if (!precedingUser) return;
    await rerunFromTail(precedingUser.id, precedingUser.content, precedingUser.attachments, { label: 'regenerate' });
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
      if (conversationViewRef.current.selected === target.id) void selectConversation(null);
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
          if (conversationViewRef.current.selected === target.id) void selectConversation(null);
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

  const resetMutationState = useCallback(() => {
    tailMutationRef.current = null;
    setEditingMessageId(null);
    setEditingDraft('');
    setRenaming(false);
    setNewTitle('');
    setDeleting(null);
    setDeletingBusy(false);
    setDeletingError('');
  }, []);

  return {
    editingMessageId,
    setEditingMessageId,
    editingDraft,
    setEditingDraft,
    deleting,
    setDeleting,
    deletingBusy,
    deletingError,
    setDeletingError,
    renaming,
    setRenaming,
    newTitle,
    setNewTitle,
    reportJobFailure,
    resubmitEdited,
    regenerateLast,
    deleteConversation,
    renameConversation,
    resetMutationState,
  };
}
