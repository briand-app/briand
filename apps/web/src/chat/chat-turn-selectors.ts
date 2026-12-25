import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isRecord } from '@briand/shared/record-schema';
import type { Conversation, Message } from '../api';
import { type PendingReview, reviewRequests } from '../inbox/ReviewRequest';
import type { WorkspaceView } from '../shell/types';
import type { FailedTurnState } from './types';

function hasMessage(list: Message[], id: unknown, logicalId?: unknown): boolean {
  return list.some(message => message.id === id || (!!logicalId && message.logicalId === logicalId));
}

function projectShownMessages(
  messages: Message[],
  conversationTurns: BackgroundJob[],
  dismissedFailedJobIds: readonly string[],
  deletedMessageIds: readonly string[],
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
      hasMessage(messages, reply.id, reply.logicalId) ||
      deletedMessageIds.includes(reply.id) ||
      (typeof reply.logicalId === 'string' && deletedMessageIds.includes(reply.logicalId))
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

interface DeriveChatTurnInput {
  messages: Message[];
  jobs: BackgroundJob[];
  reviews: PendingReview[];
  conversations: Conversation[];
  selected: string | null;
  busy: boolean;
  loadingChat: boolean;
  dataSyncedForOwner: boolean;
  workspaceView: WorkspaceView;
  pendingConversationId: string | undefined;
  focusedMessageId: string | undefined;
  dismissedFailedJobIds: readonly string[];
  deletedMessageIds: readonly string[];
  failedTurn: FailedTurnState | null;
}

export function deriveChatTurnState({
  messages,
  jobs,
  reviews,
  conversations,
  selected,
  busy,
  loadingChat,
  dataSyncedForOwner,
  workspaceView,
  pendingConversationId,
  focusedMessageId,
  dismissedFailedJobIds,
  deletedMessageIds,
  failedTurn,
}: DeriveChatTurnInput) {
  const conversationTurns = jobs.filter(
    job => job.kind === 'assistant.turn' && !!selected && job.progress?.conversation?.id === selected,
  );
  const conversationWaits = conversationTurns.filter(
    job => job.status === 'waiting_permission' || job.status === 'waiting_review',
  );
  const conversationWaitReviewJobIds = new Set(conversationWaits.map(job => job.id));
  const passiveConversationReviews = !selected
    ? []
    : reviewRequests(
        reviews.filter(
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
    deletedMessageIds,
    selected,
    busy,
    failedTurn,
  );
  // What the user last asked in this chat: the "why" on a wallet approval the turn needs.
  const lastAsked = [...shownMessages]
    .reverse()
    .find(message => message.role === 'user')
    ?.content.trim();

  const canManageChatTurns = !busy && !conversationWork.length && !conversationWaits.length;
  const lastUserMessageId = [...shownMessages].reverse().find(message => message.role === 'user')?.id;
  const finalMessage = shownMessages[shownMessages.length - 1];
  const lastAssistantMessageId = finalMessage?.role === 'assistant' ? finalMessage.id : undefined;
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

  return {
    conversationWaits,
    passiveConversationReviews,
    conversationWork,
    finishedReplies,
    shownMessages,
    lastAsked,
    canManageChatTurns,
    lastUserMessageId,
    lastAssistantMessageId,
    latestSavedMessageId,
    conversationFailed,
    citedConversationMissing,
    citedMessageVisible,
    citedMessageMissing,
  };
}
