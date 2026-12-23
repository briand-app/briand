import { sanitizeAttachmentRefs } from '@briand/shared/attachments';
import type { BackgroundDataRecord, BackgroundDataResult } from '@briand/shared/background-data';
import type { JobProgressStep } from '@briand/shared/background-jobs';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { isRecord } from '@briand/shared/record-schema';
import type { AssistantTurnTrace, TurnPassTrace } from '@briand/shared/traces';
import {
  JobExecutionError,
  type JobExecutionContext,
  type JobOutcome,
  JobWaitError,
} from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import type { CaptureRunOptions } from '../capture/index.js';
import { errorOrigin } from '../error-origin.js';
import type { InferenceEvent, InferenceProvider, InferenceResult } from '../inference.js';
import { formatApprovedPlanUserMessage } from '../inference/prompts.js';
import { isGuardedInference } from '../policy.js';
import { isDirectRecordRequest, isExplicitSaveRequest, isExplicitUpdateRequest } from '../record-requests.js';
import { writeTrace, writeTraceBestEffort } from '../trace-writer.js';
import { draftTurnPlan, isCompoundMultiStepRequest, TURN_PLAN_WAIT_CODE } from '../turn-plan.js';
import { withUsageScope } from '../usage-meter.js';
import { analyzeTurnAttachments, buildAttachmentCatalog, withAttachmentNote } from './attachments.js';
import {
  ensureConversation,
  nextAnswerCreatedAt,
  touchConversation,
  writeAssistantReplyIfNeeded,
  writeUserMessage,
} from './conversation.js';
import { combinedWait, parentRecordRequiredResult } from './directory.js';
import { isSimpleGeneralTurn, needsDeepReasoning, needsLiveWebLookup, validateBackgroundChat } from './intent.js';
import { captureTurnMemories, recallTurnMemories } from './memories.js';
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

interface TurnTraceTracker {
  passRecorded(): boolean;
  lastPassAnswer(): InferenceResult | undefined;
  setLastPassAnswer(answer: InferenceResult): void;
  recordPass(status: TurnPassTrace['status'], extra?: PassTraceExtra): void;
  makeTrace(status: AssistantTurnTrace['status'], errorInfo?: AssistantTurnTrace['error']): AssistantTurnTrace;
}

interface TurnSession {
  owner: string;
  input: BackgroundChatInput;
  createdAt: string;
  isQuickCapture: boolean;
  context: JobExecutionContext;
  state: ChatCheckpoint;
  prefetched: PrefetchedState;
  persist: (stage: string) => void;
  noteStep: ChatStepNotifier;
  ensureUserMessage: () => Promise<StoredChatRecord>;
  trace: TurnTraceTracker;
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

function createTurnTraceTracker(
  jobId: string,
  createdAt: string,
  input: BackgroundChatInput,
  state: ChatCheckpoint,
): TurnTraceTracker {
  const passStartedAt = new Date().toISOString();
  const passStartMs = Date.now();
  let passRecorded = false;
  let lastPassAnswer: InferenceResult | undefined;
  return {
    passRecorded: () => passRecorded,
    lastPassAnswer: () => lastPassAnswer,
    setLastPassAnswer: answer => {
      lastPassAnswer = answer;
    },
    recordPass: (status, extra = {}) => {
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
    },
    makeTrace: (status, errorInfo) =>
      buildTurnTrace({ jobId, createdAt, input, state, passRecorded, lastPassAnswer, status, errorInfo }),
  };
}

function createInferenceEventHandler(
  session: TurnSession,
  getResolvedDirectory: () => readonly DirectoryModule[] | undefined,
): (event: InferenceEvent) => void {
  const { context, state, persist, noteStep } = session;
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

function buildConversationMessages(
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
      const base = rawContent || (sanitizeAttachmentRefs(record.data.attachments).length ? '(Attached files)' : '');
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

function createSteeringPoller(session: TurnSession) {
  return () => {
    const incoming = session.context.consumeSteerings?.() ?? [];
    if (!incoming.length) return [];
    const appliedAt = new Date().toISOString();
    const list = (session.state.appliedSteerings ??= []);
    for (const item of incoming) {
      list.push({ id: item.id, text: item.text, createdAt: item.createdAt, appliedAt });
      session.noteStep(
        `steer-${item.id}`,
        `Applied guidance: ${item.text.slice(0, 80)}`,
        'completed',
        'applying_steering',
      );
    }
    return incoming.map(item => item.text);
  };
}

async function handleTurnError(workspace: BackgroundWorkspace, session: TurnSession, error: unknown): Promise<never> {
  const { owner, context, state, persist, trace } = session;
  if (!trace.passRecorded() && state.conversation) {
    const waitErr = error instanceof JobWaitError ? error : undefined;
    const errCode =
      typeof (error as { code?: string }).code === 'string' ? (error as { code?: string }).code : undefined;
    const isTimeout = errCode === 'INFERENCE_TIMEOUT';
    const lastAnswer = trace.lastPassAnswer();
    const status: AssistantTurnTrace['status'] =
      waitErr && (waitErr.status === 'waiting_permission' || waitErr.status === 'waiting_review')
        ? waitErr.status
        : !isTimeout && (context.signal.aborted || errCode === 'INFERENCE_ABORTED')
          ? 'cancelled'
          : errCode === 'INFERENCE_POLICY_BLOCKED' || lastAnswer?.policy?.blocked
            ? 'blocked'
            : 'failed';
    const errorInfo = waitErr
      ? undefined
      : {
          ...(errCode ? { code: errCode } : {}),
          message: error instanceof Error ? error.message.slice(0, 500) : 'Assistant turn failed.',
          ...(errorOrigin(error) ? { at: errorOrigin(error) } : {}),
        };
    trace.recordPass(status, {
      ...(waitErr ? { waitCode: waitErr.code } : {}),
      ...(lastAnswer ? buildPassAnswerFields(lastAnswer, true) : {}),
      ...(errorInfo ? { error: errorInfo } : {}),
    });
    persist('error_traced');
    await writeTraceBestEffort(workspace, owner, trace.makeTrace(status, errorInfo), context);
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

/** All context selection, tools and final writes survive the browser request. */
export class BackgroundChatService {
  constructor(
    private readonly workspace: BackgroundWorkspace,
    private readonly options: BackgroundChatServiceOptions = {},
  ) {}

  private async ensureAttachments(session: TurnSession): Promise<void> {
    const { input, state, context, persist, noteStep } = session;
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

  private async maybePauseForPlanPreview(inference: InferenceProvider, session: TurnSession): Promise<void> {
    const { input, isQuickCapture, state, context, ensureUserMessage, noteStep } = session;
    const shouldPreview =
      !state.plan &&
      !state.resumedFromWait &&
      !Object.keys(state.saves ?? {}).length &&
      (input.planPreview === 'always' ||
        (input.planPreview === 'auto' &&
          isCompoundMultiStepRequest(input.text, {
            hasAttachments: state.attachments!.length > 0,
            quickCapture: isQuickCapture,
            voiceMode: Boolean(input.voiceMode),
            voiceDump: Boolean(input.voiceDump),
          })));
    if (!shouldPreview) return;
    await ensureUserMessage();
    noteStep('plan', 'Drafting execution plan', 'running', 'planning_turn');
    state.plan = await draftTurnPlan(inference, input.text, {
      signal: context.signal,
      timeZone: input.timeZone,
      hasAttachments: state.attachments!.length > 0,
    });
    noteStep('plan', 'Plan ready for review', 'completed', 'plan_preview');
    throw new JobWaitError('waiting_review', TURN_PLAN_WAIT_CODE, 'Review or edit this plan before Briand starts.', {
      planPreview: state.plan,
    });
  }

  private createSaveRecordsFn(session: TurnSession): ChatSaveRecordsFn {
    const { input, context, state, prefetched, persist, noteStep } = session;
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
      try {
        task.outcome = await this.workspace.capture.run(task.input, captureContext, {
          directRequest: runOpts?.directRequest ?? (isExplicitSaveRequest(input.text) || explicitUpdate),
          ...(runOpts?.requireReview ? { requireReview: true } : {}),
          ...(prefetchedOpt ? { prefetched: prefetchedOpt } : {}),
          ...(runOpts?.preVetted ? { preVetted: true } : {}),
        });
      } catch (error) {
        if (!(error instanceof JobWaitError) && !runOpts?.preserveOnError && state.saves) {
          delete state.saves[key];
          persist('answering');
        }
        throw error;
      }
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

  private async resumePendingSaves(session: TurnSession, saveRecords: ChatSaveRecordsFn): Promise<void> {
    const { owner, state, prefetched, context, persist } = session;
    const waits: JobWaitError[] = [];
    for (const [key, save] of Object.entries(state.saves ?? {})) {
      if (save.outcome) continue;
      try {
        await saveRecords(key, save.input.candidates, {
          ...(key.startsWith('proposal-initial') ? { directRequest: false, requireReview: true } : {}),
          preserveOnError: true,
        });
      } catch (error) {
        if (error instanceof JobWaitError) {
          waits.push(error);
          continue;
        }
        if (error instanceof JobExecutionError && error.code === 'PARENT_RECORD_REQUIRED') {
          const dir = prefetched.directory ?? (await this.workspace.capture.directory(owner, context));
          prefetched.directory = dir;
          const candidatePaths = [...new Set((save.input.candidates ?? []).map(c => c.path).filter(Boolean))];
          save.outcome = {
            result: parentRecordRequiredResult(dir, save.input.candidates?.[0]?.module, candidatePaths, error.message),
          };
          persist('requested_records_saved');
          continue;
        }
        throw error;
      }
    }
    if (waits.length) {
      const dir = prefetched.directory ?? (await this.workspace.capture.directory(owner, context));
      prefetched.directory = dir;
      throw combinedWait(waits, dir);
    }
  }

  private async loadInferenceContext(session: TurnSession, isNewConversation: boolean) {
    const { owner, input, isQuickCapture, context, state, prefetched, noteStep, ensureUserMessage } = session;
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
    const [[allMessages, memoryRows, purgeRows, accessStatus]] = await Promise.all([
      Promise.all([
        skipMessageScan
          ? Promise.resolve<BackgroundDataRecord[]>([])
          : this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'message', context),
        skipMemoryScan
          ? Promise.resolve<BackgroundDataRecord[]>([])
          : this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'memory', context),
        skipMemoryScan
          ? Promise.resolve<BackgroundDataRecord[]>([])
          : this.workspace.capture.records(owner, BRIAND_PROTOCOL_URI, 'purge', context),
        prefetched.status
          ? Promise.resolve<BackgroundDataResult | undefined>(prefetched.status)
          : this.workspace.data(owner, { operation: 'status' }, context).catch(err => {
              if (err instanceof JobWaitError) throw err;
              return undefined;
            }),
      ]),
      ensureUserMessage(),
    ]);
    if (!skipMemoryScan || !skipMessageScan) {
      noteStep('context', 'Context ready', 'completed', 'message_saved');
    }
    if (!skipMemoryScan) prefetched.purgeRows = purgeRows;
    if (accessStatus) prefetched.status = accessStatus;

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

    return {
      skipMemoryScan,
      recalled,
      knownAttachments,
      conversationAttachments,
      hasHistoryAppBuilds: history.some(row => Array.isArray(row.data.appBuildJobIds)),
      getRecentModules,
      messages: buildConversationMessages(
        history,
        input,
        isQuickCapture,
        state.attachments,
        state.appliedSteerings,
        state.plan,
      ),
    };
  }

  private createTurnContext(
    session: TurnSession,
    inference: InferenceProvider,
    saveRecords: ChatSaveRecordsFn,
    loaded: Pick<ChatTurnContext, 'hasHistoryAppBuilds' | 'knownAttachments' | 'getRecentModules'>,
  ): { turnCtx: ChatTurnContext; getResolvedDirectory: () => readonly DirectoryModule[] | undefined } {
    const { owner, input, isQuickCapture, context, state, prefetched, persist, noteStep } = session;
    let directoryPromise: Promise<DirectoryModule[]> | undefined;
    let resolvedDirectory: DirectoryModule[] | undefined;
    const fetchDirectory = () =>
      Promise.resolve(this.workspace.capture.directory(owner, context)).then(items => {
        resolvedDirectory = items;
        prefetched.directory = items;
        // Update cached promise only on success so a transient refresh failure never poisons an existing directory.
        directoryPromise = Promise.resolve(items);
        return items;
      });
    const getDirectory = () => {
      if (!directoryPromise) {
        const pending = fetchDirectory();
        directoryPromise = pending;
        pending.catch(() => {
          if (directoryPromise === pending) directoryPromise = undefined;
        });
      }
      return directoryPromise;
    };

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
      hasHistoryAppBuilds: loaded.hasHistoryAppBuilds,
      knownAttachments: loaded.knownAttachments,
      waits: [],
      correctionsAsked: 0,
      priorQueuedAppBuildIds: new Set<string>(),
      persist,
      noteStep,
      saveRecords,
      getDirectory,
      getAccessStatus,
      getRecentModules: loaded.getRecentModules,
      recordReferenced: entry => upsertReferencedRecord(state, entry),
    };
    return { turnCtx, getResolvedDirectory: () => resolvedDirectory };
  }

  private async runInferencePass(
    session: TurnSession,
    inference: InferenceProvider,
    isNewConversation: boolean,
    saveRecords: ChatSaveRecordsFn,
  ): Promise<void> {
    const { owner, input, isQuickCapture, context, state, prefetched, persist, noteStep, trace } = session;
    const loaded = await this.loadInferenceContext(session, isNewConversation);
    const { turnCtx, getResolvedDirectory } = this.createTurnContext(session, inference, saveRecords, loaded);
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
        loaded.skipMemoryScan &&
        !needsLiveWebLookup(input.text) &&
        !needsDeepReasoning(input.text));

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
        pollSteering: createSteeringPoller(session),
        ...(disableReasoning ? { disableReasoning: true } : {}),
        recordResults: freshSaved as NonNullable<Parameters<typeof inference.run>[0]['recordResults']>,
        messages: loaded.messages,
        memories: loaded.recalled,
        ...(loaded.conversationAttachments.length ? { attachments: loaded.conversationAttachments } : {}),
        tools,
        signal: context.signal,
        onEvent: createInferenceEventHandler(session, getResolvedDirectory),
      })
      .catch(async error => {
        const partial = (error as { partialResult?: InferenceResult })?.partialResult;
        if (partial) {
          trace.setLastPassAnswer(partial);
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
          throw combinedWait(turnCtx.waits, await turnCtx.getDirectory());
        }
        throw error;
      });

    trace.setLastPassAnswer(answer);
    if (answer.systemPrompt) state.systemPrompt = answer.systemPrompt;
    if (turnCtx.waits.length) {
      await reconcilePendingAppBuilds(turnCtx, { endOfPass: false, attachOnly: true });
      state.draft = {
        content: answer.content.slice(0, 24_000),
        ...(answer.sources?.length ? { sources: answer.sources } : {}),
      };
      state.resumedFromWait = true;
      state.partialText = undefined;
      const wait = combinedWait(turnCtx.waits, await turnCtx.getDirectory());
      const waitStatus = wait.status === 'waiting_permission' ? 'waiting_permission' : 'waiting_review';
      trace.recordPass(waitStatus, { waitCode: wait.code, ...buildPassAnswerFields(answer, true) });
      persist('answering');
      await writeTraceBestEffort(this.workspace, owner, trace.makeTrace(waitStatus), context);
      throw wait;
    }

    await reconcilePendingAppBuilds(turnCtx, { endOfPass: true });
    if (finishing && !answer.sources?.length && state.draft?.sources?.length) {
      answer.sources = state.draft.sources;
    }
    state.answer = answer;
    // Keep the verified answer in progress.text and mark answerReady so the
    // browser renders text and starts Voice Mode TTS immediately while DWN writes finish.
    state.partialText = answer.content.slice(0, 64_000);
    state.answerReady = true;
    trace.recordPass('completed', buildPassAnswerFields(answer));
    if (state.steps?.some(step => step.id === 'compose')) {
      noteStep('compose', 'Response ready', 'completed', 'answer_generated');
    }
    state.answerCreatedAt = nextAnswerCreatedAt(state);
    persist('answer_generated');
  }

  private async finalizeTurnOutcome(session: TurnSession): Promise<JobOutcome> {
    const { owner, input, state, prefetched, context, trace } = session;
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
          context,
        });
      } catch {
        /* Best-effort post-turn memory capture must never fail or block a completed reply. */
      }
      state.postTurnMemoryDone = true;
    }

    if (!trace.passRecorded() && state.answer) {
      trace.recordPass('completed', buildPassAnswerFields(state.answer));
    }
    recordSavedProvenance(state, prefetched.directory ?? []);

    const fullTrace = trace.makeTrace('completed');
    const written = await writeTrace(this.workspace, owner, fullTrace, context);
    const attachmentText = state
      .attachments!.filter(ref => ref.analysis?.status === 'ready')
      .map(ref => ref.analysis?.text ?? '')
      .join('\n');
    const shouldRunPassiveCapture =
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
      const session: TurnSession = {
        owner,
        input,
        createdAt,
        isQuickCapture: false,
        context,
        state,
        prefetched: {},
        persist,
        noteStep,
        ensureUserMessage: () =>
          state.userMessage
            ? Promise.resolve(state.userMessage)
            : writeUserMessage({ workspace: this.workspace, input, createdAt, state, context, persist }),
        trace: createTurnTraceTracker(context.lease.job.id, createdAt, input, state),
      };
      try {
        const isNewConversation = await ensureConversation({
          workspace: this.workspace,
          owner,
          input,
          createdAt,
          state,
          context,
          noteStep,
        });
        await this.ensureAttachments(session);
        session.isQuickCapture = input.quickCapture === true || (!input.text.trim() && state.attachments!.length > 0);

        const needsImmediateUserWrite =
          Object.keys(state.saves ?? {}).length > 0 || Boolean(state.answer) || Boolean(state.plan);
        if (!state.userMessage && needsImmediateUserWrite) {
          await session.ensureUserMessage();
        }

        await this.maybePauseForPlanPreview(inference, session);

        const saveRecords = this.createSaveRecordsFn(session);
        await this.resumePendingSaves(session, saveRecords);

        if (!state.answer) {
          await this.runInferencePass(session, inference, isNewConversation, saveRecords);
        }

        await session.ensureUserMessage();
        const latestParentRecord = await writeAssistantReplyIfNeeded({
          workspace: this.workspace,
          owner,
          state,
          context,
          persist,
        });
        await touchConversation({ workspace: this.workspace, owner, state, context, latestParentRecord });
        persist('conversation_updated');

        return await this.finalizeTurnOutcome(session);
      } catch (error) {
        return handleTurnError(this.workspace, session, error);
      }
    });
  }
}
