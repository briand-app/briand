import type { BackgroundDataRecord } from '@briand/shared/background-data';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { isRecord } from '@briand/shared/record-schema';
import { JobExecutionError, type JobExecutionContext } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { formatApprovedPlanUserMessage } from '../inference/prompts.js';
import { sanitizeAssistantAttachmentRefs, withAttachmentNote } from './attachments.js';
import type { BackgroundChatInput, ChatCheckpoint, ChatStepNotifier, StoredChatRecord } from './types.js';

const CONVERSATION_DELETED_DURING_REPLY = 'This conversation was deleted while the reply was running.';

/** Builds the chronological conversation message list for inference, appending any approved plan and steering notes. */
export function buildConversationMessages(
  history: readonly BackgroundDataRecord[],
  input: BackgroundChatInput,
  isQuickCapture: boolean,
  attachments: ChatCheckpoint['attachments'],
  appliedSteerings?: ChatCheckpoint['appliedSteerings'],
  approvedPlan?: ChatCheckpoint['plan'],
) {
  const planMessage = formatApprovedPlanUserMessage(approvedPlan);
  const baseUserContent = withAttachmentNote(
    input.text ||
      (isQuickCapture
        ? 'Extract structured items from the attached file(s) and stage a Save card in the right collection(s) with low-confidence fields highlighted.'
        : 'Please review the attached files.'),
    attachments,
  );
  const steeringBlock = appliedSteerings?.length
    ? '\n\n' +
      appliedSteerings
        .map(item => `[Mid-turn steering from the user — apply to your remaining steps and reply]: ${item.text}`)
        .join('\n')
    : '';
  const finalUserContent = steeringBlock
    ? steeringBlock.length >= 32_000
      ? steeringBlock.slice(-32_000)
      : `${baseUserContent.slice(0, Math.max(0, 32_000 - steeringBlock.length))}${steeringBlock}`
    : baseUserContent;
  return [
    ...history.map(record => {
      const rawContent = String(record.data.content || '');
      const base =
        rawContent || (sanitizeAssistantAttachmentRefs(record.data.attachments).length ? '(Attached files)' : '');
      return {
        role: record.data.role as 'user' | 'assistant',
        content: withAttachmentNote(base, record.data.attachments),
      };
    }),
    ...(planMessage ? [{ role: 'user' as const, content: planMessage }] : []),
    {
      role: 'user' as const,
      content: finalUserContent,
    },
  ];
}

/** Ensures the assistant message timestamp sorts strictly after the user message timestamp. */
export function nextAnswerCreatedAt(state: ChatCheckpoint): string {
  return new Date(Math.max(Date.now(), Date.parse(String(state.userMessage!.data.createdAt)) + 1)).toISOString();
}

async function writeChatRecord(
  workspace: BackgroundWorkspace,
  context: JobExecutionContext,
  path: string,
  data: Record<string, unknown>,
  suffix: string,
): Promise<StoredChatRecord> {
  const result = await workspace.data(
    context.lease.ownerDid,
    {
      operation: 'commit',
      module: BRIAND_PROTOCOL_URI,
      path,
      operationId: `${context.lease.job.id}:${suffix}`,
      data,
    },
    context,
  );
  if (!result.committed || !result.recordId) {
    throw new JobExecutionError('CHAT_WRITE_UNCONFIRMED', 'The conversation write is not yet confirmed.');
  }
  return { id: result.recordId, data };
}

async function queryConversationOrThrow(
  workspace: BackgroundWorkspace,
  owner: string,
  conversationId: string,
  context: JobExecutionContext,
  goneMessage: string,
): Promise<BackgroundDataRecord> {
  const queried = await workspace.data(
    owner,
    { operation: 'query', module: BRIAND_PROTOCOL_URI, path: 'conversation', recordId: conversationId },
    context,
  );
  const record = queried.records?.[0];
  if (!record) {
    throw new JobExecutionError('CONVERSATION_GONE', goneMessage, false);
  }
  return record;
}

function collectAssistantReplyMetadata(state: ChatCheckpoint) {
  const savedModules = new Set<string>();
  const savedReceipts: Array<{
    operationId: string;
    module: string;
    path?: string;
    operation?: 'create' | 'update' | 'delete';
    status: 'saved' | 'duplicate' | 'deleted';
  }> = [];
  const seenOperationIds = new Set<string>();
  for (const save of Object.values(state.saves ?? {})) {
    const result = save.outcome?.result;
    if (!isRecord(result) || !Array.isArray(result.records)) continue;
    for (const record of result.records) {
      if (
        isRecord(record) &&
        typeof record.module === 'string' &&
        (record.status === 'saved' || record.status === 'duplicate' || record.status === 'deleted')
      ) {
        savedModules.add(record.module);
        if (
          typeof record.candidateId === 'string' &&
          record.candidateId &&
          !seenOperationIds.has(record.candidateId) &&
          savedReceipts.length < 50
        ) {
          seenOperationIds.add(record.candidateId);
          const operation =
            record.operation === 'create' || record.operation === 'update' || record.operation === 'delete'
              ? record.operation
              : record.status === 'deleted'
                ? 'delete'
                : undefined;
          savedReceipts.push({
            operationId: record.candidateId,
            module: record.module,
            ...(typeof record.path === 'string' ? { path: record.path } : {}),
            ...(operation ? { operation } : {}),
            status: record.status,
          });
        }
      }
    }
  }
  const builds = [
    ...new Set(
      (state.queuedApps ?? [])
        .map(job => (job.kind === 'apps.publish' ? job.buildJobId : job.jobId))
        .filter((id): id is string => !!id),
    ),
  ];
  const publications = (state.queuedApps ?? [])
    .filter(job => job.kind === 'apps.publish' && !job.buildJobId)
    .map(job => job.jobId);
  const assistantAttachments = sanitizeAssistantAttachmentRefs([
    ...(state.derivedAttachments ?? []).map(item => item.ref),
    ...(state.generatedAttachments ?? []),
  ]);
  return { savedModules, savedReceipts, builds, publications, assistantAttachments };
}

/** Resolves or creates the conversation record for this turn; returns true when newly created. */
export async function ensureConversation(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  input: BackgroundChatInput;
  createdAt: string;
  state: ChatCheckpoint;
  context: JobExecutionContext;
  noteStep: ChatStepNotifier;
}): Promise<boolean> {
  const { workspace, owner, input, createdAt, state, context, noteStep } = params;
  if (state.conversation) return false;
  noteStep('prepare', 'Preparing request', 'running', 'preparing');
  let existing: BackgroundDataRecord | undefined;
  if (input.conversationId) {
    existing = await queryConversationOrThrow(
      workspace,
      owner,
      input.conversationId,
      context,
      'This conversation was deleted or is no longer available.',
    );
  } else {
    const conversations = await workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'conversation', context);
    const matches = conversations.filter(record => record.data.logicalId === input.conversationKey);
    if (matches.length > 1) {
      throw new JobExecutionError('CONVERSATION_CONFLICT', 'This conversation has conflicting identities.', false);
    }
    existing = matches[0];
  }
  state.conversation = existing
    ? { id: existing.id, data: existing.data }
    : await writeChatRecord(
        workspace,
        context,
        'conversation',
        {
          logicalId: input.conversationKey,
          title: input.text.trim().slice(0, 70) || 'Shared files',
          createdAt,
          updatedAt: createdAt,
        },
        'conversation',
      );
  noteStep('prepare', 'Preparing request', 'completed', 'conversation_saved');
  return !existing;
}

/** Persists the user's message record and checkpoints `state.userMessage`. */
export function writeUserMessage(params: {
  workspace: BackgroundWorkspace;
  input: BackgroundChatInput;
  createdAt: string;
  state: ChatCheckpoint;
  context: JobExecutionContext;
  persist: (stage: string) => void;
}): Promise<StoredChatRecord> {
  const { workspace, input, createdAt, state, context, persist } = params;
  state.userCreatedAt ??= new Date().toISOString();
  persist('user_message_prepared');
  return writeChatRecord(
    workspace,
    context,
    'message',
    {
      logicalId: `${context.lease.job.id}-user`,
      conversationId: state.conversation!.id,
      role: 'user',
      content: input.text,
      createdAt: state.userCreatedAt,
      submittedAt: createdAt,
      ...(state.attachments!.length ? { attachments: state.attachments } : {}),
    },
    'user-message',
  ).then(written => {
    state.userMessage = written;
    persist('message_saved');
    return written;
  });
}

/** Writes the assistant reply after confirming the parent conversation still exists. */
export async function writeAssistantReplyIfNeeded(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  state: ChatCheckpoint;
  context: JobExecutionContext;
  persist: (stage: string) => void;
}): Promise<BackgroundDataRecord | undefined> {
  const { workspace, owner, state, context, persist } = params;
  if (state.assistantMessage) return undefined;
  // Re-read parent existence after inference so deletion is never undone.
  const latestParent = await queryConversationOrThrow(
    workspace,
    owner,
    state.conversation!.id,
    context,
    CONVERSATION_DELETED_DURING_REPLY,
  );
  state.answerCreatedAt ??= nextAnswerCreatedAt(state);
  persist('reply_prepared');
  const { savedModules, savedReceipts, builds, publications, assistantAttachments } =
    collectAssistantReplyMetadata(state);
  state.assistantMessage = await writeChatRecord(
    workspace,
    context,
    'message',
    {
      logicalId: `${context.lease.job.id}-assistant`,
      conversationId: state.conversation!.id,
      replyTo: state.userMessage!.data.logicalId ?? state.userMessage!.id,
      role: 'assistant',
      content: state.answer!.content,
      sources: state.answer!.sources ?? [],
      ...(assistantAttachments.length ? { attachments: assistantAttachments } : {}),
      ...(savedModules.size ? { savedModules: [...savedModules] } : {}),
      ...(savedReceipts.length ? { savedReceipts } : {}),
      ...(builds.length ? { appBuildJobIds: builds } : {}),
      ...(publications.length ? { appPublishJobIds: publications } : {}),
      createdAt: state.answerCreatedAt,
      runId: context.lease.job.id,
    },
    'assistant-message',
  );
  persist('reply_saved');
  return latestParent;
}

/** Advances the conversation's `updatedAt` while preserving any concurrent browser rename. */
export async function touchConversation(params: {
  workspace: BackgroundWorkspace;
  owner: string;
  state: ChatCheckpoint;
  context: JobExecutionContext;
  latestParentRecord: BackgroundDataRecord | undefined;
}): Promise<void> {
  const { workspace, owner, state, context, latestParentRecord } = params;
  for (let attempt = 0; attempt < 3; attempt++) {
    const latest =
      attempt === 0 && latestParentRecord
        ? latestParentRecord
        : await queryConversationOrThrow(
            workspace,
            owner,
            state.conversation!.id,
            context,
            CONVERSATION_DELETED_DURING_REPLY,
          );
    state.conversation = { id: latest.id, data: latest.data };
    const previous = Date.parse(String(latest.data.updatedAt ?? ''));
    const updatedAt = new Date(
      Math.max(Number.isFinite(previous) ? previous : 0, Date.parse(String(state.assistantMessage!.data.createdAt))),
    ).toISOString();
    if (latest.data.updatedAt === updatedAt) break;
    try {
      const data = { ...latest.data, updatedAt };
      await workspace.data(
        owner,
        {
          operation: 'commit',
          module: BRIAND_PROTOCOL_URI,
          path: 'conversation',
          recordId: latest.id,
          expectedDataCid: latest.dataCid,
          operationId: `${context.lease.job.id}:touch:${latest.dataCid}`,
          data,
        },
        context,
      );
      state.conversation.data = data;
      break;
    } catch (error) {
      if ((error as { code?: string }).code !== 'BACKGROUND_RECORD_CONFLICT') throw error;
    }
  }
}
