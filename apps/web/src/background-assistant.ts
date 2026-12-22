import { followJob } from './change-stream';
import { browserBackground, describeBackgroundStage } from './background-client';
import { browserData } from './enbox-client';
import { browserAttachments } from './attachment-store';
import { cancelJob } from './job-access';
import { isTerminalJob } from '@briand/shared/background-jobs';
import { sanitizeAttachmentRefs, type AttachmentRef } from '@briand/shared/attachments';
import { ApiError, type Conversation, type ConversationDraftIds, type Message, type Run } from './api';
import { errorText } from './error-text';
import { retrySignInNow } from './inference-auth';
import type { PendingAttachment } from './attachment-analysis';
import { turnStep } from './job-progress';
import { getActiveAppModelVariant } from './app-ab';
import { isModuleAuthoringEnabled } from './module-authoring';

export interface AssistantTurnInput {
  conversationId?: string | null;
  conversation?: Conversation;
  history?: Message[];
  attachments?: PendingAttachment[];
  savedAttachments?: AttachmentRef[];
  logicalIds?: ConversationDraftIds;
  message: string;
  coordinate: boolean;
  voiceMode?: boolean;
  quickCapture?: boolean;
  voiceDump?: boolean;
  signal: AbortSignal;
  onEvent: (event: Record<string, unknown>) => void;
}
export interface AssistantTurnResult {
  conversation: Conversation;
  message: Message;
  run: Run;
  pendingSync: boolean;
}

/** This adapter only submits and observes. Detaching this tab never owns or
 * cancels the cloud execution; explicit cancellation lives in Activity. */
export async function runBackgroundAssistant(input: AssistantTurnInput): Promise<AssistantTurnResult | undefined> {
  const owner = browserData.getSnapshot().did;
  if (!owner) throw new Error('Connect your wallet first.');
  input.signal.throwIfAborted();
  input.onEvent({ type: 'status', status: 'Checking your Briand workspace…', steps: [] });
  let lastStage: string | undefined;
  const stopWatchingStage = browserBackground.subscribe(() => {
    const snap = browserBackground.getSnapshot();
    if (snap.phase === 'connecting' && snap.stage !== lastStage) {
      lastStage = snap.stage;
      input.onEvent({ type: 'status', status: describeBackgroundStage(snap.stage).title, steps: [] });
    }
  });
  try {
    await browserBackground.ensureReady();
  } finally {
    stopWatchingStage();
  }
  input.signal.throwIfAborted();
  const attachments: AttachmentRef[] = [];
  const seenAttachmentIds = new Set<string>();
  const pushAttachment = (ref: AttachmentRef) => {
    for (const cleaned of sanitizeAttachmentRefs([ref]).map(({ pendingSync: _pending, ...saved }) => saved)) {
      if (seenAttachmentIds.has(cleaned.recordId)) continue;
      seenAttachmentIds.add(cleaned.recordId);
      attachments.push(cleaned);
    }
  };
  for (const saved of input.savedAttachments ?? []) pushAttachment(saved);
  if (input.attachments?.length) {
    input.onEvent({ type: 'status', status: 'Uploading files…', steps: [] });
  }
  for (const draft of input.attachments ?? []) {
    try {
      const ref =
        draft.ref ??
        (await browserAttachments.saveDraft(owner, draft.uploadId, draft.file, {
          signal: input.signal,
          onProgress: progress => input.onEvent({ type: 'attachment-progress', uploadId: draft.uploadId, ...progress }),
        }));
      pushAttachment(ref);
      input.onEvent({ type: 'attachment-progress', uploadId: draft.uploadId, stage: 'saved', ref });
    } catch (error) {
      input.onEvent({ type: 'attachment-progress', uploadId: draft.uploadId, error: errorText(error) });
      throw error;
    }
  }
  if (input.attachments?.length) {
    input.onEvent({ type: 'status', status: 'Syncing uploads…', steps: [] });
    const synced = await browserData.flushPending(owner);
    if (synced.remaining) throw new Error('Your files are still syncing to your Enbox Node. Try again in a moment.');
  }
  if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  input.signal.throwIfAborted();
  const requestId = input.logicalIds?.userMessage ?? crypto.randomUUID();
  const conversationKey = input.conversation?.logicalId ?? input.logicalIds?.conversation ?? crypto.randomUUID();
  input.onEvent({ type: 'status', status: 'Sending to Briand…', steps: [] });
  const appModelVariant = getActiveAppModelVariant();
  const allowModuleAuthoring = isModuleAuthoringEnabled();
  let job = await browserBackground.submit(
    'assistant.turn',
    {
      text: input.message,
      conversationKey,
      ...(timeZone() ? { timeZone: timeZone() } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(appModelVariant ? { appModelVariant } : {}),
      ...(allowModuleAuthoring ? { allowModuleAuthoring: true } : {}),
      ...(input.voiceMode ? { voiceMode: true } : {}),
      ...(input.quickCapture ? { quickCapture: true } : {}),
      ...(input.voiceDump ? { voiceDump: true } : {}),
      planPreview: 'auto',
    },
    requestId,
  );
  if (input.signal.aborted) {
    void cancelJob(job.id).catch(() => {});
    input.signal.throwIfAborted();
  }
  input.onEvent({ type: 'accepted', job });
  input.onEvent({
    type: 'user-message',
    message: {
      id: `pending-${job.id}`,
      logicalId: `${job.id}-user`,
      role: 'user',
      content: input.message,
      createdAt: job.createdAt,
      attachments,
    },
  });
  input.onEvent({
    type: 'status',
    status: turnStep(job),
    steps: job.progress?.steps ?? [],
    ...(job.progress?.steerings?.length ? { steerings: job.progress.steerings } : {}),
  });
  input.onEvent({
    type: 'activity',
    activity: {
      id: job.id,
      label: turnStep(job),
      status: job.status === 'queued' ? 'pending' : 'running',
      detail: 'Updates live as Briand works.',
    },
  });
  let conversationId: string | undefined;
  let userMessageId: string | undefined;
  let displayed = '';
  let answerReadyEmitted = false;
  const emittedSteps = new Set<string>();
  // The job's progress (including the reply as it is written) arrives over the change stream.
  const follow = followJob(owner, job.id);
  try {
    while (true) {
      input.signal.throwIfAborted();
      if (browserData.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      const progress = job.progress;
      if (job.status === 'running' || job.status === 'queued') {
        const statusLabel = turnStep(job);
        input.onEvent({
          type: 'status',
          status: statusLabel,
          steps: progress?.steps ?? [],
          ...(progress?.steerings?.length ? { steerings: progress.steerings } : {}),
        });
        for (const step of progress?.steps ?? []) {
          const signature = `${step.id}:${step.status}:${step.label}`;
          if (!emittedSteps.has(signature)) {
            emittedSteps.add(signature);
            input.onEvent({
              type: 'activity',
              activity: {
                id: `${job.id}:${step.id}`,
                label: step.label,
                status: step.status,
                ...(step.detail ? { detail: step.detail } : {}),
              },
            });
          }
        }
        if (!progress?.steps?.length) {
          input.onEvent({
            type: 'activity',
            activity: {
              id: job.id,
              label: statusLabel,
              status: job.status === 'queued' ? 'pending' : 'running',
              detail: 'Updates live as Briand works.',
            },
          });
        }
      }
      if (
        progress?.conversation &&
        typeof progress.conversation.id === 'string' &&
        typeof progress.conversation.title === 'string' &&
        progress.conversation.id !== conversationId
      ) {
        conversationId = progress.conversation.id;
        input.onEvent({ type: 'conversation', conversation: progress.conversation });
      }
      if (progress?.userMessage && progress.userMessage.id !== userMessageId) {
        userMessageId = String(progress.userMessage.id);
        input.onEvent({ type: 'user-message', message: progress.userMessage });
      }
      if (progress?.text && progress.text.startsWith(displayed) && progress.text.length > displayed.length) {
        input.onEvent({ type: 'delta', content: progress.text.slice(displayed.length) });
        displayed = progress.text;
      }
      if (progress?.answerReady && !answerReadyEmitted && typeof progress.text === 'string' && progress.text.trim()) {
        answerReadyEmitted = true;
        input.onEvent({ type: 'answer-ready', content: progress.text });
      }
      if (job.status === 'succeeded') {
        const result = job.result as {
          conversation: Conversation;
          userMessage: Message;
          assistantMessage: Message;
          run?: Run;
        };
        input.onEvent({ type: 'conversation', conversation: result.conversation });
        if (result.userMessage.id !== userMessageId)
          input.onEvent({ type: 'user-message', message: result.userMessage });
        const run: Run = result.run ?? { id: job.id, status: 'completed', createdAt: job.createdAt };
        input.onEvent({ type: 'done', message: result.assistantMessage, run });
        return { conversation: result.conversation, message: result.assistantMessage, run, pendingSync: false };
      }
      // Never auto-open the wallet modal before showing inline results or explanation.
      // Waiting jobs render inline in chat with Briand's draft results plus the explicit
      // ReviewRequest or JobAccessPrompt action card; the wallet opens only on user click.
      if (
        job.status === 'waiting_permission' ||
        job.status === 'waiting_review' ||
        job.status === 'waiting_configuration'
      ) {
        input.onEvent({
          type: 'activity',
          activity: {
            id: job.id,
            label:
              job.status === 'waiting_permission'
                ? 'Wallet permission needed'
                : job.status === 'waiting_review'
                  ? 'Review needed'
                  : 'Service setup needed',
            status: 'pending',
            detail: job.error?.message,
          },
        });
        return undefined;
      }
      if (isTerminalJob(job.status)) {
        throw new ApiError(
          job.error?.message ?? 'This request was cancelled.',
          job.status === 'failed' ? 500 : 499,
          [],
          job.error?.code,
        );
      }
      const current = job;
      try {
        job = await follow.next(input.signal, () => browserBackground.job(current.id));
      } catch {
        input.signal.throwIfAborted();
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 1500);
            input.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(input.signal.reason);
              },
              { once: true },
            );
          });
          retrySignInNow();
          job = await browserBackground.job(current.id);
        } catch {
          input.signal.throwIfAborted();
          input.onEvent({
            type: 'activity',
            activity: {
              id: job.id,
              label: 'Work continues in the background',
              status: 'running',
              detail: 'Check Inbox to see the result once it finishes.',
            },
          });
          return undefined;
        }
      }
    }
  } finally {
    follow.close();
  }
}

/** The zone this browser keeps its clock in, so that a time the owner mentions is read as theirs. */
function timeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}
