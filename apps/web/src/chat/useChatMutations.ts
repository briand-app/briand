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
import { ApiError, extractEntitlementErrorDetails, type Conversation, type Message } from '../api';
import { browserData } from '../enbox';
import { errorText } from '../error-text';
import type { FeedbackModalState } from '../shell/types';
import { buildJobFailureContext, jobConversationId } from '../trace-bundle';
import { clearConversationDeletedReplyIds, recordDeletedReplyIds } from './deleted-messages';
import { clearSavedDraft } from './draft-storage';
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
  onDeletedRepliesChanged: () => void;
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
  onDeletedRepliesChanged,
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

  function persistedTailMessages(fromMessageId: string): { tail: Message[]; persisted: Message[] } {
    const idx = shownMessages.findIndex(item => item.id === fromMessageId);
    const tail = idx >= 0 ? shownMessages.slice(idx) : [];
    const persisted = tail.filter(
      item =>
        !item.id.startsWith('optimistic-') &&
        !item.id.startsWith('stream-') &&
        !item.id.startsWith('pending-') &&
        !item.id.startsWith('failed-'),
    );
    return { tail, persisted };
  }

  function recordDeletedIds(owner: string | undefined, convId: string | null, items: Message[]) {
    if (!owner || !convId) return;
    if (recordDeletedReplyIds(owner, convId, items) && browserData.getSnapshot().did === owner) {
      onDeletedRepliesChanged();
    }
  }

  async function deleteTailMessages(
    tail: Message[],
    persisted: Message[],
    owner: string | undefined,
    convId: string | null,
    generation: number,
  ) {
    const removeIds = new Set(tail.map(item => item.id));
    if (owner && convId && persisted.length) {
      await browserData.deleteMessages(
        convId,
        [...persisted].reverse().map(item => ({ id: item.id, logicalId: item.logicalId })),
        owner,
      );
      recordDeletedIds(owner, convId, persisted);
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
        ? [...messages]
        : linkedConv && owner
          ? await browserData.messages(linkedConv.id, owner).catch(() => [])
          : [];
    if (owner && browserData.getSnapshot().did !== owner) return;
    const errorMessage = job.error
      ? errorText(new ApiError(job.error.message, 500, [], job.error.code, extractEntitlementErrorDetails(job.error)))
      : 'The background operation could not finish.';
    setFeedbackModal({
      scope: linkedConv
        ? { kind: 'conversation', conversationId: linkedConv.id }
        : { kind: 'job', jobId: job.id, conversationId: null },
      rating: 'down',
      source: 'background_job_error',
      targetTraceId: job.id,
      ...(linkedConv ? { conversation: linkedConv, messages: linkedMessages } : {}),
      failure: buildJobFailureContext(job, { source: 'background-job', errorMessage }),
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
    const { tail, persisted } = persistedTailMessages(fromMessageId);
    try {
      await deleteTailMessages(tail, persisted, owner, convId, generation);
    } catch (e) {
      if (owner && convId) {
        try {
          const fresh = await browserData.messages(convId, owner);
          const remainingIds = new Set(fresh.flatMap(item => (item.logicalId ? [item.id, item.logicalId] : [item.id])));
          recordDeletedIds(
            owner,
            convId,
            persisted.filter(
              item => !remainingIds.has(item.id) && (!item.logicalId || !remainingIds.has(item.logicalId)),
            ),
          );
          if (isStillCurrent()) {
            setMessages(() => fresh);
          }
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
    void sendRef.current?.(undefined, text, attachments, options?.sendOptions);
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
      clearConversationDeletedReplyIds(owner, target.id);
      clearSavedDraft(owner, target.id);
      if (browserData.getSnapshot().did !== owner) {
        setDeleting(null);
        return;
      }
      onDeletedRepliesChanged();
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
          clearSavedDraft(owner, target.id);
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
