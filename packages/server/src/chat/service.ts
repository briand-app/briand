import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import type { JobProgressStep } from '@briand/shared/background-jobs';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { type DirectoryModule, moduleParentSetup } from '@briand/shared/module-directory';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { isRecord } from '@briand/shared/record-schema';
import type { AssistantTurnTrace, TurnPassTrace } from '@briand/shared/traces';
import {
  JobExecutionError,
  type JobExecutionContext,
  type JobOutcome,
  JobWaitError,
} from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { CaptureRunOptions } from '../capture-service.js';
import { errorOrigin } from '../error-origin.js';
import type { InferenceEvent, InferenceProvider, InferenceResult } from '../inference.js';
import { isGuardedInference } from '../policy.js';
import {
  isDirectRecordRequest,
  isExplicitSaveRequest,
  isExplicitUpdateRequest,
  watchlistCandidates,
} from '../record-requests.js';
import { writeTrace, writeTraceBestEffort } from '../trace-writer.js';
import { draftTurnPlan, isCompoundMultiStepRequest, TURN_PLAN_WAIT_CODE } from '../turn-plan.js';
import { withUsageScope } from '../usage-meter.js';
import {
  analyzeTurnAttachments,
  buildAttachmentCatalog,
  MAX_ASSISTANT_ATTACHMENTS,
  withAttachmentNote,
} from './attachments.js';
import { runDirectWatchlistCapture } from './direct-watchlist.js';
import { boundParentSetup, combinedWait } from './directory.js';
import { isSimpleGeneralTurn, needsDeepReasoning, needsLiveWebLookup, validateBackgroundChat } from './intent.js';
import { captureTurnMemories, recallTurnMemories } from './memories.js';
import { replayModuleProposal } from './module-proposal-replay.js';
import { reconcilePendingAppBuilds } from './pending-builds.js';
import { buildResumeContext } from './resume.js';
import { buildChatTools, chatToolLabel } from './tools/index.js';
import {
  buildCompactRunRecord,
  buildPassAnswerFields,
  buildTurnTrace,
  type PassTraceExtra,
  recordSavedProvenance,
  upsertReferencedRecord,
} from './trace.js';
import type {
  BackgroundChatInput,
  BackgroundChatServiceOptions,
  ChatCheckpoint,
  ChatSaveRecordsFn,
  ChatStepNotifier,
  ChatTurnContext,
  StoredChatRecord,
} from './types.js';

interface PrefetchedState {
  purgeRows?: BackgroundDataRecord[];
  directory?: DirectoryModule[];
  status?: BackgroundDataResult;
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
  const assistantAttachments = sanitizeAttachmentRefs([
    ...(state.derivedAttachments ?? []).map(item => item.ref),
    ...(state.generatedAttachments ?? []),
  ]).slice(0, MAX_ASSISTANT_ATTACHMENTS);
  return { savedModules, savedReceipts, builds, publications, assistantAttachments };
}

function createStepNotifier(
  state: ChatCheckpoint,
  context: JobExecutionContext,
  persist: (stage: string) => void,
): ChatStepNotifier {
  return (id, label, status, stage = context.lease.job.stage || 'answering', detail) => {
    const steps = [...(state.steps ?? [])];
    const entry: JobProgressStep = {
      id,
      label: label.slice(0, 120),
      status,
      ...(detail ? { detail: detail.slice(0, 160) } : {}),
    };
    const idx = steps.findIndex(item => item.id === id);
    if (idx >= 0) steps[idx] = entry;
    else steps.push(entry);
    state.steps = steps.slice(-12);
    if (status === 'running') state.activity = entry.label;
    persist(stage);
  };
}

function createInferenceEventHandler(params: {
  context: JobExecutionContext;
  state: ChatCheckpoint;
  persist: (stage: string) => void;
  noteStep: ChatStepNotifier;
  getResolvedDirectory: () => readonly DirectoryModule[] | undefined;
}): (event: InferenceEvent) => void {
  const { context, state, persist, noteStep, getResolvedDirectory } = params;
  let lastProgress = 0;
  return event => {
    context.assertActive();
    if (event.type === 'steering') {
      state.activity = 'Applying your guidance';
      persist('applying_steering');
    } else if (event.type === 'tool') {
      noteStep(
        `tool-${event.tool.id}`,
        chatToolLabel(event.tool, getResolvedDirectory()),
        event.tool.status === 'running' ? 'running' : event.tool.status === 'failed' ? 'failed' : 'completed',
        'answering',
      );
      if (event.tool.status !== 'running') {
        state.activity = 'Analyzing results';
        persist('answering');
      }
    } else if (event.type === 'agent') {
      const role = ['analyst', 'reviewer', 'planner'].includes(event.agent.role) ? event.agent.role : 'specialist';
      noteStep(
        `agent-${event.agent.id}`,
        `Running ${role} analysis`,
        event.agent.status === 'running' ? 'running' : event.agent.status === 'failed' ? 'failed' : 'completed',
        'answering',
      );
    } else if (event.type === 'policy') {
      noteStep(
        `policy-${event.stage}`,
        'Running safety checks',
        event.status === 'blocked' ? 'failed' : event.status,
        'answering',
      );
    } else if (event.type === 'reasoning') {
      if (!state.partialText && Date.now() - lastProgress > 600) {
        lastProgress = Date.now();
        state.activity = 'Reasoning';
        persist('answering');
      }
    } else if (event.type === 'delta') {
      const first = !state.partialText;
      state.partialText = ((state.partialText ?? '') + event.content).slice(0, 64_000);
      if (first) {
        lastProgress = Date.now();
        noteStep('compose', 'Generating response', 'running', 'answering');
      } else if (Date.now() - lastProgress > 400) {
        lastProgress = Date.now();
        persist('answering');
      }
    }
  };
}

/** All context selection, tools and final writes survive the browser request. */
export class BackgroundChatService {
  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: BackgroundChatServiceOptions = {},
  ) {}

  private async write(
    context: JobExecutionContext,
    path: string,
    data: Record<string, unknown>,
    suffix: string,
  ): Promise<StoredChatRecord> {
    const result = await this.workspace.data(
      context.lease.ownerDid,
      {
        operation: 'commit',
        module: ASSISTANT_PROTOCOL_URI,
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

  private async ensureConversation(
    owner: string,
    input: BackgroundChatInput,
    createdAt: string,
    state: ChatCheckpoint,
    context: JobExecutionContext,
    noteStep: ChatStepNotifier,
  ): Promise<boolean> {
    if (state.conversation) return false;
    noteStep('prepare', 'Preparing request', 'running', 'preparing');
    let existing: BackgroundDataRecord | undefined;
    if (input.conversationId) {
      const queried = await this.workspace.data(
        owner,
        { operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'conversation', recordId: input.conversationId },
        context,
      );
      existing = queried.records?.[0];
      if (!existing) {
        throw new JobExecutionError(
          'CONVERSATION_GONE',
          'This conversation was deleted or is no longer available.',
          false,
        );
      }
    } else {
      const conversations = await this.workspace.capture.records(
        owner,
        ASSISTANT_PROTOCOL_URI,
        'conversation',
        context,
      );
      const matches = conversations.filter(record => record.data.logicalId === input.conversationKey);
      if (matches.length > 1) {
        throw new JobExecutionError('CONVERSATION_CONFLICT', 'This conversation has conflicting identities.', false);
      }
      existing = matches[0];
    }
    state.conversation = existing
      ? { id: existing.id, data: existing.data }
      : await this.write(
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

  private async ensureAttachments(
    input: BackgroundChatInput,
    state: ChatCheckpoint,
    context: JobExecutionContext,
    persist: (stage: string) => void,
    noteStep: ChatStepNotifier,
  ): Promise<void> {
    if (state.attachments) return;
    if (input.attachments?.length) {
      noteStep('attachments', 'Reviewing attached files', 'running', 'attachments_analyzed');
    }
    const outcome = await analyzeTurnAttachments({
      workspace: this.workspace,
      attachmentAnalyzer: this.options.attachmentAnalyzer,
      input,
      context,
    });
    state.attachments = outcome.attachments;
    if (outcome.derivedAttachments.length) state.derivedAttachments = outcome.derivedAttachments;
    if (input.attachments?.length) {
      noteStep('attachments', 'Reviewed attached files', 'completed', 'attachments_analyzed');
    } else {
      persist('attachments_analyzed');
    }
  }

  private createSaveRecordsFn(params: {
    input: BackgroundChatInput;
    context: JobExecutionContext;
    state: ChatCheckpoint;
    prefetched: PrefetchedState;
    persist: (stage: string) => void;
    noteStep: ChatStepNotifier;
  }): ChatSaveRecordsFn {
    const { input, context, state, prefetched, persist, noteStep } = params;
    return async (key, candidates, runOpts) => {
      const task = ((state.saves ??= {})[key] ??= {
        input: {
          source: 'site',
          sourceId: state.userMessage!.id,
          conversationId: state.conversation!.id,
          messageId: state.userMessage!.id,
          text: input.text,
          ...(input.timeZone ? { timeZone: input.timeZone } : {}),
          ...(candidates ? { candidates } : {}),
        },
      });
      if (task.outcome) {
        const isParentSetupOutcome =
          isRecord(task.outcome.result) && task.outcome.result.status === 'parent_setup_required';
        const laterSaveSucceeded =
          isParentSetupOutcome &&
          Object.entries(state.saves ?? {}).some(
            ([otherKey, other]) =>
              otherKey !== key &&
              isRecord(other.outcome?.result) &&
              Array.isArray(other.outcome.result.records) &&
              other.outcome.result.records.some(r => isRecord(r) && r.status === 'saved'),
          );
        if (!laterSaveSucceeded) return task.outcome;
        delete task.outcome;
        delete task.checkpoint;
      }
      noteStep(`save-${key}`, 'Saving records', 'running', 'saving_requested_records');
      // The capture has its own checkpoint, but shares the parent's live
      // lease. Heartbeats must extend the deadline sent to the worker too.
      const captureContext: JobExecutionContext = {
        ...context,
        savingRecords: true,
        lease: {
          ...context.lease,
          checkpoint: task.checkpoint,
          get expiresAt() {
            return context.lease.expiresAt;
          },
        },
        checkpoint: (_stage, value) => {
          task.checkpoint = value;
          persist('saving_requested_records');
        },
      };
      const explicitUpdate = Boolean(
        task.input.candidates?.some(c => c.operation === 'update') && isExplicitUpdateRequest(input.text),
      );
      const prefetchedOpt: CaptureRunOptions['prefetched'] =
        prefetched.directory || prefetched.purgeRows || prefetched.status
          ? {
              ...(prefetched.directory ? { directory: prefetched.directory } : {}),
              ...(prefetched.purgeRows ? { purgeRows: prefetched.purgeRows } : {}),
              ...(prefetched.status ? { status: prefetched.status } : {}),
            }
          : undefined;
      task.outcome = await this.workspace.capture.run(task.input, captureContext, {
        directRequest: runOpts?.directRequest ?? (isExplicitSaveRequest(input.text) || explicitUpdate),
        ...(runOpts?.requireReview ? { requireReview: true } : {}),
        ...(prefetchedOpt ? { prefetched: prefetchedOpt } : {}),
        ...(runOpts?.preVetted ? { preVetted: true } : {}),
      });
      if (task.outcome.followups) {
        task.outcome.followups = task.outcome.followups.map(job => ({
          ...job,
          idempotencyKey: `${job.idempotencyKey}:${key.slice(0, 40)}`,
        }));
      }
      noteStep(`save-${key}`, 'Saved records', 'completed', 'requested_records_saved');
      return task.outcome;
    };
  }

  private async resumePendingSaves(
    owner: string,
    state: ChatCheckpoint,
    prefetched: PrefetchedState,
    context: JobExecutionContext,
    saveRecords: ChatSaveRecordsFn,
    persist: (stage: string) => void,
  ): Promise<void> {
    for (const [key, save] of Object.entries(state.saves ?? {})) {
      if (save.outcome) continue;
      try {
        await saveRecords(
          key,
          save.input.candidates,
          key.startsWith('proposal-initial') ? { directRequest: false, requireReview: true } : undefined,
        );
      } catch (error) {
        if (error instanceof JobExecutionError && error.code === 'PARENT_RECORD_REQUIRED') {
          const dir = prefetched.directory ?? (await this.workspace.capture.directory(owner, context));
          prefetched.directory = dir;
          const targetModule = save.input.candidates?.[0]?.module;
          const collection = targetModule
            ? dir.find(entry => entry.bundle.definition.module === targetModule)
            : undefined;
          const candidatePaths = [...new Set((save.input.candidates ?? []).map(c => c.path).filter(Boolean))];
          const parentSetup = collection
            ? boundParentSetup(
                moduleParentSetup(
                  collection.bundle,
                  dir.map(entry => entry.bundle),
                ),
                candidatePaths,
                6_000,
              )
            : undefined;
          save.outcome = {
            result: {
              status: 'parent_setup_required',
              code: 'PARENT_RECORD_REQUIRED',
              message: error.message,
              ...(parentSetup?.requirements.length ? { parentSetup } : {}),
            },
          };
          persist('requested_records_saved');
          continue;
        }
        throw error;
      }
    }
  }

  private async writeAssistantReplyIfNeeded(
    owner: string,
    state: ChatCheckpoint,
    context: JobExecutionContext,
    persist: (stage: string) => void,
  ): Promise<BackgroundDataRecord | undefined> {
    if (state.assistantMessage) return undefined;
    // Re-read parent existence after inference so deletion is never undone.
    const parent = await this.workspace.data(
      owner,
      { operation: 'query', module: ASSISTANT_PROTOCOL_URI, path: 'conversation', recordId: state.conversation!.id },
      context,
    );
    if (!parent.records?.length) {
      throw new JobExecutionError(
        'CONVERSATION_GONE',
        'This conversation was deleted while the reply was running.',
        false,
      );
    }
    state.answerCreatedAt ??= new Date(
      Math.max(Date.now(), Date.parse(String(state.userMessage!.data.createdAt)) + 1),
    ).toISOString();
    persist('reply_prepared');
    const { savedModules, savedReceipts, builds, publications, assistantAttachments } =
      collectAssistantReplyMetadata(state);
    state.assistantMessage = await this.write(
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
    return parent.records[0];
  }

  private async touchConversation(
    owner: string,
    state: ChatCheckpoint,
    context: JobExecutionContext,
    latestParentRecord: BackgroundDataRecord | undefined,
  ): Promise<void> {
    // Read the current title before touching activity metadata so a browser
    // rename during inference is preserved. Reuse the fresh parent query on attempt 0.
    for (let attempt = 0; attempt < 3; attempt++) {
      const latest: BackgroundDataRecord | undefined =
        attempt === 0 && latestParentRecord
          ? latestParentRecord
          : (
              await this.workspace.data(
                owner,
                {
                  operation: 'query',
                  module: ASSISTANT_PROTOCOL_URI,
                  path: 'conversation',
                  recordId: state.conversation!.id,
                },
                context,
              )
            ).records?.[0];
      if (!latest) {
        throw new JobExecutionError(
          'CONVERSATION_GONE',
          'This conversation was deleted while the reply was running.',
          false,
        );
      }
      state.conversation = { id: latest.id, data: latest.data };
      const previous = Date.parse(String(latest.data.updatedAt ?? ''));
      const updatedAt = new Date(
        Math.max(Number.isFinite(previous) ? previous : 0, Date.parse(String(state.assistantMessage!.data.createdAt))),
      ).toISOString();
      if (latest.data.updatedAt === updatedAt) break;
      try {
        const data = { ...latest.data, updatedAt };
        await this.workspace.data(
          owner,
          {
            operation: 'commit',
            module: ASSISTANT_PROTOCOL_URI,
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

  private async runInferencePass(params: {
    inference: InferenceProvider;
    owner: string;
    input: BackgroundChatInput;
    isQuickCapture: boolean;
    isNewConversation: boolean;
    context: JobExecutionContext;
    state: ChatCheckpoint;
    prefetched: PrefetchedState;
    persist: (stage: string) => void;
    noteStep: ChatStepNotifier;
    ensureUserMessage: () => Promise<StoredChatRecord>;
    saveRecords: ChatSaveRecordsFn;
    setLastPassAnswer: (ans: InferenceResult) => void;
    recordPass: (status: TurnPassTrace['status'], extra?: PassTraceExtra) => void;
    makeTrace: (status: AssistantTurnTrace['status'], errorInfo?: AssistantTurnTrace['error']) => AssistantTurnTrace;
  }): Promise<void> {
    const {
      inference,
      owner,
      input,
      isQuickCapture,
      isNewConversation,
      context,
      state,
      prefetched,
      persist,
      noteStep,
      ensureUserMessage,
      saveRecords,
      setLastPassAnswer,
      recordPass,
      makeTrace,
    } = params;

    const skipMemoryScan =
      !state.attachments!.length &&
      !Object.keys(state.saves ?? {}).length &&
      !isDirectRecordRequest(input.text) &&
      isSimpleGeneralTurn(input.text);
    const skipMessageScan = isNewConversation;
    if (!skipMemoryScan || !skipMessageScan) {
      noteStep(
        'context',
        skipMemoryScan ? 'Loading conversation' : 'Gathering context and memories',
        'running',
        'message_saved',
      );
    }
    const [[allMessages, memoryRows, purgeRows]] = await Promise.all([
      Promise.all([
        skipMessageScan
          ? Promise.resolve<BackgroundDataRecord[]>([])
          : this.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'message', context),
        skipMemoryScan
          ? Promise.resolve<BackgroundDataRecord[]>([])
          : this.workspace.capture.records(owner, ASSISTANT_PROTOCOL_URI, 'memory', context),
        skipMemoryScan
          ? Promise.resolve<BackgroundDataRecord[]>([])
          : this.workspace.capture.records(owner, DATA_PROTOCOL_URI, 'purge', context),
      ]),
      ensureUserMessage(),
    ]);
    if (!skipMemoryScan || !skipMessageScan) {
      noteStep('context', 'Context ready', 'completed', 'message_saved');
    }
    if (!skipMemoryScan) prefetched.purgeRows = purgeRows;

    const { recalledMemories, recalled } = await recallTurnMemories({
      workspace: this.workspace,
      semanticIndex: this.options.semanticIndex,
      owner,
      query: input.text,
      memoryRows,
      purgeRows,
      signal: context.signal,
    });
    state.recalledMemories = recalledMemories;

    const history = allMessages
      .filter(
        record =>
          record.data.conversationId === state.conversation!.id &&
          record.id !== state.userMessage!.id &&
          ['user', 'assistant'].includes(String(record.data.role)),
      )
      .sort((a, b) => String(a.data.createdAt).localeCompare(String(b.data.createdAt)) || a.id.localeCompare(b.id))
      .slice(-39);
    state.recentContext = history.slice(-4).map(record => ({
      role: record.data.role as 'user' | 'assistant',
      content: withAttachmentNote(String(record.data.content || ''), record.data.attachments, 2000),
    }));

    const { knownAttachments, conversationAttachments } = buildAttachmentCatalog({ history, state });

    const lastSave = history.findLast(
      record =>
        record.data.role === 'assistant' && Array.isArray(record.data.savedModules) && record.data.savedModules.length,
    );
    const historyRecentModules = Array.isArray(lastSave?.data.savedModules)
      ? lastSave.data.savedModules.filter((module): module is string => typeof module === 'string')
      : [];
    let recentModulesPromise: Promise<string[]> | undefined;
    const getRecentModules = (): Promise<string[]> => {
      if (historyRecentModules.length) return Promise.resolve(historyRecentModules);
      if (recentModulesPromise) return recentModulesPromise;
      if (typeof this.workspace.capture.receipts !== 'function') return Promise.resolve([]);
      recentModulesPromise = this.workspace.capture
        .receipts(owner)
        .then(receipts => {
          const conversationReceipts = receipts.filter(
            receipt =>
              !receipt.undoneAt &&
              receipt.evidence?.conversationId === state.conversation!.id &&
              typeof receipt.module === 'string',
          );
          return conversationReceipts.length ? [...new Set(conversationReceipts.map(receipt => receipt.module))] : [];
        })
        .catch(() => []);
      return recentModulesPromise;
    };

    const messages = [
      ...history.map(record => {
        const rawContent = String(record.data.content || '');
        const base = rawContent || (sanitizeAttachmentRefs(record.data.attachments).length ? '(Attached files)' : '');
        return {
          role: record.data.role as 'user' | 'assistant',
          content: withAttachmentNote(base, record.data.attachments),
        };
      }),
      {
        role: 'user' as const,
        content: withAttachmentNote(
          input.text ||
            (isQuickCapture
              ? 'Extract structured items from the attached file(s) and stage a Save card in the right collection(s) with low-confidence fields highlighted.'
              : 'Please review the attached files.'),
          state.attachments,
        ),
      },
    ];

    let directoryPromise: Promise<DirectoryModule[]> | undefined;
    let resolvedDirectory: DirectoryModule[] | undefined;
    const refreshDirectory = () =>
      (directoryPromise = Promise.resolve(this.workspace.capture.directory(owner, context)).then(items => {
        resolvedDirectory = items;
        prefetched.directory = items;
        return items;
      }));
    const getDirectory = () => (directoryPromise ??= refreshDirectory());

    let accessStatusPromise: Promise<BackgroundDataResult> | undefined = prefetched.status
      ? Promise.resolve(prefetched.status)
      : undefined;
    const getAccessStatus = () =>
      (accessStatusPromise ??= this.workspace.data(owner, { operation: 'status' }, context).then(status => {
        prefetched.status = status;
        return status;
      }));

    // Every save in a turn runs; the turn then waits once for all of them (see combinedWait).
    const turnCtx: ChatTurnContext = {
      workspace: this.workspace,
      options: this.options,
      owner,
      input,
      isQuickCapture,
      context,
      state,
      inTurnPreVetted: isGuardedInference(inference),
      hasHistoryAppBuilds: history.some(row => Array.isArray(row.data.appBuildJobIds)),
      knownAttachments,
      waits: [],
      correctionsAsked: 0,
      priorQueuedAppBuildIds: new Set<string>(),
      persist,
      noteStep,
      saveRecords,
      getDirectory,
      refreshDirectory,
      getAccessStatus,
      getRecentModules,
      recordReferenced: entry => upsertReferencedRecord(state, entry),
    };

    const tools = buildChatTools(turnCtx);

    state.partialText = '';
    state.activity = 'Thinking';
    persist('answering');

    // Reconcile deferred app builds whose saves settled before Pass 2, then snapshot queued IDs
    // so duplicate suppression blocks reworded Pass-2 echoes without blocking distinct new apps.
    await reconcilePendingAppBuilds(turnCtx, { endOfPass: false });
    turnCtx.priorQueuedAppBuildIds = new Set(
      (state.pendingAppBuilds ?? []).filter(item => item.status === 'queued' && item.jobId).map(item => item.id),
    );

    const freshSaved = Object.values(state.saves ?? {}).flatMap(
      save => (save.outcome?.result as { records?: unknown[] })?.records ?? [],
    );
    const { finishing, resumeContext } = buildResumeContext({
      workspace: this.workspace,
      owner,
      input,
      state,
      freshSaved,
    });
    const disableReasoning =
      finishing ||
      (!state.attachments!.length &&
        !freshSaved.length &&
        skipMemoryScan &&
        !needsLiveWebLookup(input.text) &&
        !needsDeepReasoning(input.text));

    const pollSteering = () => {
      const incoming = context.consumeSteerings?.() ?? [];
      if (!incoming.length) return [];
      const appliedAt = new Date().toISOString();
      const list = (state.appliedSteerings ??= []);
      for (const item of incoming) {
        list.push({ id: item.id, text: item.text, createdAt: item.createdAt, appliedAt });
        noteStep(`steer-${item.id}`, `Applied guidance: ${item.text.slice(0, 80)}`, 'completed', 'applying_steering');
      }
      return incoming.map(item => item.text);
    };

    const answer = await inference
      .run({
        execution: 'background',
        ...(finishing ? { research: false } : {}),
        ...(resumeContext ? { resumeContext } : {}),
        ...(prefetched.status?.modules ? { authorizedModules: prefetched.status.modules } : {}),
        ...(input.timeZone ? { userTimeZone: input.timeZone } : {}),
        ...(input.voiceMode ? { voiceMode: true } : {}),
        ...(isQuickCapture ? { quickCapture: true } : {}),
        ...(input.voiceDump ? { voiceDump: true } : {}),
        ...(state.plan?.status === 'approved' ? { approvedPlan: state.plan } : {}),
        pollSteering,
        ...(disableReasoning ? { disableReasoning: true } : {}),
        recordResults: freshSaved as NonNullable<Parameters<typeof inference.run>[0]['recordResults']>,
        messages,
        memories: recalled,
        ...(conversationAttachments.length ? { attachments: conversationAttachments } : {}),
        tools,
        signal: context.signal,
        onEvent: createInferenceEventHandler({
          context,
          state,
          persist,
          noteStep,
          getResolvedDirectory: () => resolvedDirectory,
        }),
      })
      .catch(async error => {
        const partial = (error as { partialResult?: InferenceResult })?.partialResult;
        if (partial) {
          setLastPassAnswer(partial);
          if (partial.systemPrompt) state.systemPrompt = partial.systemPrompt;
        }
        const isTimeout = (error as { code?: string })?.code === 'INFERENCE_TIMEOUT';
        const hasReviewWait = turnCtx.waits.some(wait => wait.status === 'waiting_review');
        // Never mask a hard turn timeout as a blank wallet permission prompt when no
        // proposed records or draft findings were staged for the user to inspect.
        if (turnCtx.waits.length && (!isTimeout || hasReviewWait)) {
          await reconcilePendingAppBuilds(turnCtx, { endOfPass: false, attachOnly: true });
          state.resumedFromWait = true;
          persist('answering');
          throw combinedWait(turnCtx.waits, await getDirectory());
        }
        throw error;
      });

    setLastPassAnswer(answer);
    if (answer.systemPrompt) state.systemPrompt = answer.systemPrompt;
    if (turnCtx.waits.length) {
      // Attach any saves created later in this pass to pending app builds before waiting.
      await reconcilePendingAppBuilds(turnCtx, { endOfPass: false, attachOnly: true });
      state.draft = {
        content: answer.content.slice(0, 24_000),
        ...(answer.sources?.length ? { sources: answer.sources } : {}),
      };
      state.resumedFromWait = true;
      state.partialText = undefined;
      const wait = combinedWait(turnCtx.waits, await getDirectory());
      const waitStatus = wait.status === 'waiting_permission' ? 'waiting_permission' : 'waiting_review';
      recordPass(waitStatus, { waitCode: wait.code, ...buildPassAnswerFields(answer, true) });
      persist('answering');
      await writeTraceBestEffort(this.workspace, owner, makeTrace(waitStatus), context);
      throw wait;
    }

    // Reconcile any end-of-pass deferred app builds (e.g. app_build called before an auto-save in the same pass).
    await reconcilePendingAppBuilds(turnCtx, { endOfPass: true });
    if (finishing && !answer.sources?.length && state.draft?.sources?.length) {
      answer.sources = state.draft.sources;
    }
    state.answer = answer;
    // Keep the verified answer in progress.text and mark answerReady so the
    // browser renders text and starts Voice Mode TTS immediately while DWN writes finish.
    state.partialText = answer.content.slice(0, 64_000);
    state.answerReady = true;
    recordPass('completed', buildPassAnswerFields(answer));
    if (state.steps?.some(step => step.id === 'compose')) {
      noteStep('compose', 'Response ready', 'completed', 'answer_generated');
    }
    state.answerCreatedAt = new Date(
      Math.max(Date.now(), Date.parse(String(state.userMessage!.data.createdAt)) + 1),
    ).toISOString();
    persist('answer_generated');
  }

  async run(raw: unknown, context: JobExecutionContext): Promise<JobOutcome> {
    const input = validateBackgroundChat(raw);
    const inference = this.workspace.inference;
    if (!inference) {
      throw new JobExecutionError('INFERENCE_UNAVAILABLE', 'Background inference is not configured.', false);
    }
    const owner = context.lease.ownerDid;
    const createdAt = context.lease.job.createdAt;
    const state: ChatCheckpoint = isRecord(context.lease.checkpoint) ? context.lease.checkpoint : {};
    const persist = (stage: string) => context.checkpoint(stage, state);
    const noteStep = createStepNotifier(state, context, persist);

    return withUsageScope({ accountId: owner, operationId: context.lease.job.id, purpose: 'answer' }, async () => {
      const passStartedAt = new Date().toISOString();
      const passStartMs = Date.now();
      let passRecorded = false;
      let lastPassAnswer: InferenceResult | undefined;

      const makeTrace = (status: AssistantTurnTrace['status'], errorInfo?: AssistantTurnTrace['error']) =>
        buildTurnTrace({
          jobId: context.lease.job.id,
          createdAt,
          input,
          state,
          passRecorded,
          lastPassAnswer,
          status,
          errorInfo,
        });
      const recordPass = (status: TurnPassTrace['status'], extra: PassTraceExtra = {}) => {
        if (passRecorded) return;
        passRecorded = true;
        (state.passes ??= []).push({
          pass: (state.passes?.length ?? 0) + 1,
          startedAt: passStartedAt,
          endedAt: new Date().toISOString(),
          durationMs: Math.max(0, Date.now() - passStartMs),
          status,
          ...extra,
        });
      };

      try {
        const isNewConversation = await this.ensureConversation(owner, input, createdAt, state, context, noteStep);
        await this.ensureAttachments(input, state, context, persist, noteStep);

        const isQuickCapture = input.quickCapture === true || (!input.text.trim() && state.attachments!.length > 0);
        const directWatchlistTickers =
          !state.directCaptureDone && !isQuickCapture ? watchlistCandidates(input.text) : undefined;
        const needsImmediateUserWrite =
          Boolean(directWatchlistTickers) ||
          Object.keys(state.saves ?? {}).length > 0 ||
          Boolean(state.moduleProposal) ||
          Boolean(state.answer) ||
          Boolean(state.plan);

        const startUserMessageWrite = (): Promise<StoredChatRecord> => {
          state.userCreatedAt ??= new Date().toISOString();
          persist('user_message_prepared');
          return this.write(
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
        };
        const ensureUserMessage = () =>
          state.userMessage ? Promise.resolve(state.userMessage) : startUserMessageWrite();
        if (!state.userMessage && needsImmediateUserWrite) {
          await startUserMessageWrite();
        }

        if (
          !state.plan &&
          !state.resumedFromWait &&
          !state.directCaptureDone &&
          !Object.keys(state.saves ?? {}).length &&
          (input.planPreview === 'always' ||
            (input.planPreview === 'auto' &&
              isCompoundMultiStepRequest(input.text, {
                hasAttachments: state.attachments!.length > 0,
                quickCapture: isQuickCapture,
                voiceMode: Boolean(input.voiceMode),
                voiceDump: Boolean(input.voiceDump),
              })))
        ) {
          if (!state.userMessage) await startUserMessageWrite();
          noteStep('plan', 'Drafting execution plan', 'running', 'planning_turn');
          state.plan = await draftTurnPlan(inference, input.text, {
            signal: context.signal,
            timeZone: input.timeZone,
            hasAttachments: state.attachments!.length > 0,
          });
          noteStep('plan', 'Plan ready for review', 'completed', 'plan_preview');
          throw new JobWaitError(
            'waiting_review',
            TURN_PLAN_WAIT_CODE,
            'Review or edit this plan before Briand starts.',
            { planPreview: state.plan },
          );
        }

        const prefetched: PrefetchedState = {};
        const saveRecords = this.createSaveRecordsFn({ input, context, state, prefetched, persist, noteStep });

        if (!state.directCaptureDone && directWatchlistTickers) {
          await runDirectWatchlistCapture({
            workspace: this.workspace,
            owner,
            input,
            context,
            state,
            directWatchlistTickers,
            saveRecords,
            persist,
            setPrefetchedStatus: status => {
              prefetched.status = status;
            },
          });
        }

        await this.resumePendingSaves(owner, state, prefetched, context, saveRecords, persist);

        await replayModuleProposal({
          workspace: this.workspace,
          owner,
          input,
          context,
          state,
          persist,
          noteStep,
          ensureUserMessage,
          saveRecords,
          refreshDirectory: async () => {
            const refreshed = await this.workspace.capture.directory(owner, context);
            prefetched.directory = refreshed;
            return refreshed;
          },
        });

        if (!state.answer) {
          await this.runInferencePass({
            inference,
            owner,
            input,
            isQuickCapture,
            isNewConversation,
            context,
            state,
            prefetched,
            persist,
            noteStep,
            ensureUserMessage,
            saveRecords,
            setLastPassAnswer: ans => {
              lastPassAnswer = ans;
            },
            recordPass,
            makeTrace,
          });
        }

        if (!state.userMessage) {
          await startUserMessageWrite();
        }
        const latestParentRecord = await this.writeAssistantReplyIfNeeded(owner, state, context, persist);
        await this.touchConversation(owner, state, context, latestParentRecord);
        persist('conversation_updated');

        if (!state.postTurnMemoryDone && state.userMessage && state.assistantMessage) {
          try {
            await captureTurnMemories({
              workspace: this.workspace,
              safety: this.options.safety,
              owner,
              conversationId: state.conversation!.id,
              userMessageId: state.userMessage.id,
              assistantMessageId: state.assistantMessage.id,
              userText: input.text,
              assistantText: String(state.assistantMessage.data.content ?? ''),
              directCaptureDone: Boolean(state.directCaptureDone),
              context,
            });
          } catch {
            /* Best-effort post-turn memory capture must never fail or block a completed reply. */
          }
          state.postTurnMemoryDone = true;
        }

        if (!passRecorded && state.answer) {
          recordPass('completed', buildPassAnswerFields(state.answer));
        }
        recordSavedProvenance(state, prefetched.directory ?? []);

        const fullTrace = makeTrace('completed');
        const written = await writeTrace(this.workspace, owner, fullTrace, context);
        const attachmentText = state
          .attachments!.filter(ref => ref.analysis?.status === 'ready')
          .map(ref => ref.analysis?.text ?? '')
          .join('\n');
        const shouldRunPassiveCapture =
          !state.directCaptureDone &&
          !Object.keys(state.saves ?? {}).length &&
          !input.quickCapture &&
          (Boolean(attachmentText) || !isSimpleGeneralTurn(input.text));

        return {
          result: {
            conversation: { ...state.conversation!.data, id: state.conversation!.id },
            userMessage: { ...state.userMessage!.data, id: state.userMessage!.id },
            assistantMessage: { ...state.assistantMessage!.data, id: state.assistantMessage!.id },
            run: buildCompactRunRecord(fullTrace, written),
            appJobs: state.queuedApps ?? [],
          },
          followups: [
            ...Object.values(state.saves ?? {}).flatMap(save => save.outcome?.followups ?? []),
            // Skip passive extraction on chitchat / general-knowledge turns and on turns that already saved records.
            ...(shouldRunPassiveCapture
              ? [
                  {
                    kind: 'capture.records' as const,
                    title: 'Organize conversation data',
                    idempotencyKey: `capture:${state.userMessage!.id}`,
                    input: {
                      source: attachmentText ? 'attachment' : 'site',
                      sourceId: state.userMessage!.id,
                      conversationId: state.conversation!.id,
                      messageId: state.userMessage!.id,
                      ...(input.timeZone ? { timeZone: input.timeZone } : {}),
                      ...(state.recentContext?.length ? { recentContext: state.recentContext } : {}),
                      text: `${input.text}${attachmentText ? `\n\nUser-owned uploaded document observations:\n${attachmentText}` : ''}`.slice(
                        0,
                        64_000,
                      ),
                    },
                  },
                ]
              : []),
          ],
        };
      } catch (error) {
        if (!passRecorded && state.conversation) {
          const waitErr = error instanceof JobWaitError ? error : undefined;
          const errCode =
            typeof (error as { code?: string }).code === 'string' ? (error as { code?: string }).code : undefined;
          const isTimeout = errCode === 'INFERENCE_TIMEOUT';
          const status: AssistantTurnTrace['status'] =
            waitErr && (waitErr.status === 'waiting_permission' || waitErr.status === 'waiting_review')
              ? waitErr.status
              : !isTimeout && (context.signal.aborted || errCode === 'INFERENCE_ABORTED')
                ? 'cancelled'
                : errCode === 'INFERENCE_POLICY_BLOCKED' || lastPassAnswer?.policy?.blocked
                  ? 'blocked'
                  : 'failed';
          const errorInfo = waitErr
            ? undefined
            : {
                ...(errCode ? { code: errCode } : {}),
                message: error instanceof Error ? error.message.slice(0, 500) : 'Assistant turn failed.',
                ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
              };
          recordPass(status, {
            ...(waitErr ? { waitCode: waitErr.code } : {}),
            ...(lastPassAnswer ? buildPassAnswerFields(lastPassAnswer, true) : {}),
            ...(errorInfo ? { error: errorInfo } : {}),
          });
          persist('error_traced');
          await writeTraceBestEffort(this.workspace, owner, makeTrace(status, errorInfo), context);
        }
        if ((error as { code?: string })?.code === 'INFERENCE_TIMEOUT') {
          // Bound timeout retries to at most 1 retry instead of 4× full-duration retries.
          const canRetryOnce = context.lease.job.attempts < 2;
          throw new JobExecutionError(
            'JOB_TIMED_OUT',
            'This request took too long to finish. Try asking for a smaller set of items or retry.',
            canRetryOnce,
          );
        }
        throw error;
      }
    });
  }
}
