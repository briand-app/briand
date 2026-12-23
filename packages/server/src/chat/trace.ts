import { detectCredentialLeak, hasSecretFieldKey, scrubSecretFields } from '@briand/shared/memory';
import type { DirectoryModule } from '@briand/shared/module-directory';
import { recordTitle } from '@briand/shared/record-display';
import { isRecord } from '@briand/shared/record-schema';
import type {
  AssistantTurnTrace,
  InferenceRoundTrace,
  TraceReferencedRecord,
  TurnPassTrace,
} from '@briand/shared/traces';
import { JobExecutionError, type JobExecutionContext, JobWaitError } from '../background-job-runner.js';
import type { BackgroundWorkspace } from '../background-workspace.js';
import { errorOrigin } from '../error-origin.js';
import type { InferenceResult, ToolRun } from '../inference.js';
import { sumUsage } from '../openrouter-http.js';
import { writeTraceBestEffort } from '../trace-writer.js';
import type { BackgroundChatInput, ChatCheckpoint } from './types.js';

function sanitizeTraceToolRun(tr: ToolRun): ToolRun {
  const args = isRecord(tr.arguments) ? tr.arguments : {};
  const alreadyRedacted = args.redacted === true && Object.keys(args).length === 1;
  const isRejectedSecretOrPolicy =
    !alreadyRedacted &&
    tr.status === 'failed' &&
    ((typeof tr.error === 'string' &&
      /does not satisfy the hosted policy|authentication secrets|credential/i.test(tr.error)) ||
      hasSecretFieldKey(args) ||
      detectCredentialLeak(JSON.stringify(args)).leaked);
  const safeArgs = alreadyRedacted
    ? { redacted: true }
    : isRejectedSecretOrPolicy
      ? { redacted: true }
      : scrubSecretFields(args);
  const safeResult = isRecord(tr.result) ? scrubSecretFields(tr.result) : tr.result;
  return {
    ...tr,
    arguments: safeArgs,
    ...(tr.result !== undefined ? { result: safeResult } : {}),
  };
}

function sanitizeTraceToolRuns(toolRuns: readonly ToolRun[] | undefined): ToolRun[] {
  return (toolRuns ?? []).map(sanitizeTraceToolRun);
}

function sanitizeTraceRounds(rounds: readonly InferenceRoundTrace[] | undefined): InferenceRoundTrace[] | undefined {
  if (!rounds?.length) return undefined;
  return rounds.map(round => {
    const safeRuns = Array.isArray(round.toolRuns) ? round.toolRuns.map(sanitizeTraceToolRun) : round.toolRuns;
    const redactedIds = new Set(
      (safeRuns ?? [])
        .filter(
          tr => isRecord(tr.arguments) && tr.arguments.redacted === true && Object.keys(tr.arguments).length === 1,
        )
        .map(tr => tr.id),
    );
    const safeCalls = Array.isArray(round.toolCalls)
      ? round.toolCalls.map(call => {
          if (redactedIds.has(call.id)) return { ...call, arguments: '{"redacted":true}' };
          try {
            const parsed = JSON.parse(call.arguments);
            if (isRecord(parsed)) {
              return { ...call, arguments: JSON.stringify(scrubSecretFields(parsed)) };
            }
          } catch {
            /* fall through to string leak check */
          }
          if (detectCredentialLeak(call.arguments).leaked) {
            return { ...call, arguments: '[redacted]' };
          }
          return call;
        })
      : round.toolCalls;
    return {
      ...round,
      toolCalls: safeCalls,
      toolRuns: safeRuns,
    };
  });
}

function sanitizeTracePasses(passes: readonly TurnPassTrace[], stripSinglePassRounds = false): TurnPassTrace[] {
  return passes.map((pass, idx) => {
    const hasRounds = Boolean(pass.rounds?.length);
    const { toolRuns: _toolRuns, reasoningDetails: _reasoning, subagents: _subagents, rounds, ...rest } = pass;
    const omitRounds = stripSinglePassRounds && passes.length === 1 && idx === 0;
    if (hasRounds) {
      return {
        ...rest,
        ...(!omitRounds ? { rounds: sanitizeTraceRounds(rounds) } : {}),
      };
    }
    return {
      ...rest,
      ...(pass.reasoningDetails?.length ? { reasoningDetails: pass.reasoningDetails } : {}),
      ...(pass.toolRuns?.length ? { toolRuns: sanitizeTraceToolRuns(pass.toolRuns as ToolRun[]) } : {}),
    };
  });
}

function compactTraceRounds(rounds: readonly InferenceRoundTrace[] | undefined): InferenceRoundTrace[] | undefined {
  if (!rounds?.length) return undefined;
  return sanitizeTraceRounds(rounds)?.map(round => ({
    round: round.round,
    phase: round.phase,
    model: round.model,
    ...(round.generationId ? { generationId: round.generationId } : {}),
    finishReason: round.finishReason,
    durationMs: round.durationMs,
    usage: round.usage,
    reasoningDetails: round.reasoningDetails,
    toolCalls: [],
    toolRuns: (round.toolRuns ?? []).map(({ result: _result, ...tool }) => tool),
    subagents: [],
  }));
}

function compactTracePasses(passes: readonly TurnPassTrace[] | undefined): TurnPassTrace[] | undefined {
  if (!passes?.length) return undefined;
  return passes.map(pass => ({
    pass: pass.pass,
    startedAt: pass.startedAt,
    endedAt: pass.endedAt,
    durationMs: pass.durationMs,
    status: pass.status,
    ...(pass.waitCode ? { waitCode: pass.waitCode } : {}),
    ...(pass.model ? { model: pass.model } : {}),
    ...(pass.finishReason ? { finishReason: pass.finishReason } : {}),
    ...(pass.usage ? { usage: pass.usage } : {}),
    ...(pass.error ? { error: pass.error } : {}),
  }));
}

export type PassTraceExtra = Omit<TurnPassTrace, 'pass' | 'startedAt' | 'endedAt' | 'durationMs' | 'status'>;

/** Upserts a referenced record discovered during tool reads (preserving non-read actions, capped at 40). */
export function upsertReferencedRecord(state: ChatCheckpoint, entry: TraceReferencedRecord): void {
  const list = (state.referencedRecords ??= []);
  const existingIdx = list.findIndex(
    item => item.module === entry.module && item.path === entry.path && item.recordId === entry.recordId,
  );
  if (existingIdx >= 0) {
    const prev = list[existingIdx]!;
    const nextAction = prev.action === 'read' ? entry.action : prev.action;
    list[existingIdx] = {
      ...prev,
      ...entry,
      action: nextAction,
      ...(entry.operationId ? { operationId: entry.operationId } : {}),
    };
  } else if (list.length < 40) {
    list.push(entry);
  }
}

/** Records saved/updated/deleted/duplicate record outcomes into `state.referencedRecords` at turn end. */
export function recordSavedProvenance(state: ChatCheckpoint, dir: readonly DirectoryModule[]): void {
  for (const save of Object.values(state.saves ?? {})) {
    const res = save.outcome?.result;
    if (!isRecord(res) || !Array.isArray(res.records)) continue;
    for (const rec of res.records) {
      if (!isRecord(rec) || typeof rec.module !== 'string' || typeof rec.recordId !== 'string') continue;
      const action: TraceReferencedRecord['action'] =
        rec.status === 'deleted'
          ? 'deleted'
          : rec.status === 'duplicate'
            ? 'duplicate'
            : rec.operation === 'update'
              ? 'updated'
              : 'saved';
      const list = (state.referencedRecords ??= []);
      const existingIdx = list.findIndex(item => item.module === rec.module && item.recordId === rec.recordId);
      const candidateTitle = save.input.candidates?.find(c => c.module === rec.module && c.path === rec.path)?.data;
      const dirLabel = dir.find(d => d.bundle.definition.module === rec.module)?.bundle.label;
      const entry: TraceReferencedRecord = {
        module: rec.module,
        ...(dirLabel ? { moduleLabel: dirLabel } : {}),
        path: typeof rec.path === 'string' ? rec.path : '',
        recordId: rec.recordId,
        ...(candidateTitle && recordTitle(candidateTitle)
          ? { title: String(recordTitle(candidateTitle)).slice(0, 120) }
          : {}),
        action,
        ...(typeof rec.candidateId === 'string' && rec.candidateId ? { operationId: rec.candidateId } : {}),
      };
      if (existingIdx >= 0) list[existingIdx] = { ...list[existingIdx], ...entry };
      else if (list.length < 40) list.push(entry);
    }
  }
}

export function buildTurnTrace(params: {
  jobId: string;
  createdAt: string;
  input: BackgroundChatInput;
  state: ChatCheckpoint;
  passRecorded: boolean;
  lastPassAnswer?: InferenceResult;
  status: AssistantTurnTrace['status'];
  errorInfo?: AssistantTurnTrace['error'];
}): AssistantTurnTrace {
  const { jobId, createdAt, input, state, passRecorded, lastPassAnswer, status, errorInfo } = params;
  const passes = state.passes ?? [];
  const ans = state.answer ?? lastPassAnswer;
  const ansRounds = ans?.rounds?.length ? sanitizeTraceRounds(ans.rounds) : undefined;
  const totalUsage = sumUsage([...passes.map(p => p.usage), ...(!passRecorded && ans ? [ans.usage] : [])]);
  const generationIds = [...new Set([...passes.flatMap(p => p.generationIds ?? []), ...(ans?.generationIds ?? [])])];
  const savesEntries = Object.entries(state.saves ?? {});
  const savesSummary = savesEntries.length
    ? Object.fromEntries(
        savesEntries.map(([key, save]) => [
          key,
          {
            candidates: save.input.candidates?.length ?? 0,
            outcome: save.outcome?.result ?? (save.checkpoint ? { pending: true } : undefined),
          },
        ]),
      )
    : undefined;
  return {
    schemaVersion: 1,
    traceId: jobId,
    logicalId: jobId,
    kind: 'assistant.turn',
    conversationId: state.conversation!.id,
    ...(state.userMessage ? { userMessageId: state.userMessage.id } : {}),
    ...(state.assistantMessage ? { assistantMessageId: state.assistantMessage.id } : {}),
    status,
    ...(ans?.model ? { model: ans.model } : passes.at(-1)?.model ? { model: passes.at(-1)!.model } : {}),
    ...(totalUsage ? { usage: totalUsage } : {}),
    durationMs: Math.max(0, Date.now() - Date.parse(createdAt)),
    ...(generationIds.length ? { generationIds } : {}),
    ...(ans?.finishReason ? { finishReason: ans.finishReason } : {}),
    ...(input.timeZone ? { userTimeZone: input.timeZone } : {}),
    ...(state.systemPrompt ? { systemPrompt: state.systemPrompt } : {}),
    ...(state.recalledMemories?.length
      ? {
          recalledMemoryIds: state.recalledMemories.map(m => m.id),
          recalledMemories: state.recalledMemories,
        }
      : {}),
    ...(state.referencedRecords?.length ? { referencedRecords: state.referencedRecords } : {}),
    ...(state.appliedSteerings?.length ? { steerings: state.appliedSteerings } : {}),
    ...(state.plan ? { plan: state.plan } : {}),
    ...(state.attachments?.length ? { attachments: state.attachments } : {}),
    ...(state.steps?.length ? { steps: state.steps } : {}),
    ...(ans
      ? {
          ...(ansRounds
            ? { rounds: ansRounds }
            : {
                ...(ans.reasoningDetails.length
                  ? { reasoningDetails: ans.reasoningDetails as AssistantTurnTrace['reasoningDetails'] }
                  : {}),
                ...(ans.toolRuns.length ? { toolRuns: sanitizeTraceToolRuns(ans.toolRuns) } : {}),
              }),
          ...(ans.policy ? { policy: ans.policy } : {}),
          sources: ans.sources ?? [],
        }
      : {}),
    ...(passes.length ? { passes: sanitizeTracePasses(passes, Boolean(ansRounds)) } : {}),
    ...(savesSummary ? { saves: savesSummary } : {}),
    ...(state.queuedApps?.length ? { queuedApps: state.queuedApps } : {}),
    ...(errorInfo ? { error: errorInfo } : {}),
    createdAt,
    updatedAt: new Date().toISOString(),
  };
}

export function buildPassAnswerFields(answer: InferenceResult, includePartialContent = false): PassTraceExtra {
  const hasRounds = Boolean(answer.rounds?.length);
  return {
    model: answer.model,
    finishReason: answer.finishReason,
    generationIds: answer.generationIds,
    usage: answer.usage,
    ...(hasRounds
      ? { rounds: sanitizeTraceRounds(answer.rounds) }
      : {
          ...(answer.reasoningDetails.length ? { reasoningDetails: answer.reasoningDetails } : {}),
          ...(answer.toolRuns.length ? { toolRuns: sanitizeTraceToolRuns(answer.toolRuns) } : {}),
        }),
    ...(answer.policy ? { policy: answer.policy } : {}),
    ...(includePartialContent && answer.content ? { partialContent: answer.content.slice(0, 24_000) } : {}),
  };
}

/**
 * Produces the lean `job.result.run` payload stored in SQLite and pushed over SSE.
 * Keeps canonical `rounds` (without bulky tool results or duplicate `toolCalls`/`assistantText`)
 * and strips DWN-only payloads (`systemPrompt`, `saves`, `attachments`, nested pass copies).
 */
export function buildCompactRunRecord(fullTrace: AssistantTurnTrace, written: { id: string; chunked: boolean }) {
  if (written.chunked) {
    return {
      schemaVersion: fullTrace.schemaVersion,
      traceId: fullTrace.traceId,
      kind: fullTrace.kind,
      logicalId: fullTrace.logicalId,
      conversationId: fullTrace.conversationId,
      userMessageId: fullTrace.userMessageId,
      assistantMessageId: fullTrace.assistantMessageId,
      status: fullTrace.status,
      model: fullTrace.model,
      usage: fullTrace.usage,
      durationMs: fullTrace.durationMs,
      finishReason: fullTrace.finishReason,
      generationIds: fullTrace.generationIds,
      sources: fullTrace.sources ?? [],
      chunked: true,
      createdAt: fullTrace.createdAt,
      updatedAt: fullTrace.updatedAt,
      id: written.id,
    };
  }
  const {
    systemPrompt: _systemPrompt,
    saves: _saves,
    attachments: _attachments,
    subagents: _subagents,
    toolRuns,
    reasoningDetails,
    rounds,
    passes,
    ...rest
  } = fullTrace;
  const compactRounds = compactTraceRounds(rounds);
  const compactPasses = compactTracePasses(passes);
  return {
    ...rest,
    ...(compactRounds
      ? { rounds: compactRounds }
      : {
          ...(reasoningDetails?.length ? { reasoningDetails } : {}),
          ...(toolRuns?.length
            ? { toolRuns: sanitizeTraceToolRuns(toolRuns as ToolRun[]).map(({ result: _r, ...t }) => t) }
            : {}),
        }),
    ...(compactPasses ? { passes: compactPasses } : {}),
    id: written.id,
  };
}

export interface TurnTraceTracker {
  passRecorded(): boolean;
  lastPassAnswer(): InferenceResult | undefined;
  setLastPassAnswer(answer: InferenceResult): void;
  recordPass(status: TurnPassTrace['status'], extra?: PassTraceExtra): void;
  makeTrace(status: AssistantTurnTrace['status'], errorInfo?: AssistantTurnTrace['error']): AssistantTurnTrace;
}

export function createTurnTraceTracker(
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

/**
 * Records a turn failure or wait trace (using `cleanupCheckpoint`/`cleanupSignal` on runner
 * deadline expiry) and bounds `INFERENCE_TIMEOUT` retries without counting earlier wait/resume passes.
 */
export async function handleTurnError(
  workspace: BackgroundWorkspace,
  session: {
    owner: string;
    context: JobExecutionContext;
    state: ChatCheckpoint;
    persist: (stage: string) => void;
    trace: TurnTraceTracker;
  },
  error: unknown,
): Promise<never> {
  const { owner, context, state, persist, trace } = session;
  const errCode = typeof (error as { code?: string }).code === 'string' ? (error as { code?: string }).code : undefined;
  const isTimeout = errCode === 'INFERENCE_TIMEOUT';
  const deadlineExpired = Boolean(context.deadlineExceeded?.());
  const saveCleanupCheckpoint = (stage: string) => {
    try {
      if (deadlineExpired && context.cleanupCheckpoint) {
        context.cleanupCheckpoint(stage, state);
      } else {
        persist(stage);
      }
    } catch {
      /* Never mask the primary error if lease/checkpoint fails during cleanup. */
    }
  };
  if (isTimeout) {
    state.timeoutRetries = (state.timeoutRetries ?? 0) + 1;
  }
  if (!trace.passRecorded() && state.conversation) {
    const waitErr = error instanceof JobWaitError ? error : undefined;
    const lastAnswer = trace.lastPassAnswer();
    const status: AssistantTurnTrace['status'] =
      waitErr && (waitErr.status === 'waiting_permission' || waitErr.status === 'waiting_review')
        ? waitErr.status
        : !isTimeout && !deadlineExpired && (context.signal.aborted || errCode === 'INFERENCE_ABORTED')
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
    saveCleanupCheckpoint('error_traced');
    const traceContext: JobExecutionContext =
      deadlineExpired && context.cleanupSignal
        ? {
            ...context,
            signal: context.cleanupSignal,
            assertActive: () => (context.assertLeaseActive ? context.assertLeaseActive() : context.assertActive()),
          }
        : context;
    await writeTraceBestEffort(workspace, owner, trace.makeTrace(status, errorInfo), traceContext);
  } else if (isTimeout) {
    saveCleanupCheckpoint('timeout_counted');
  }
  if (isTimeout) {
    // Bound timeout retries to at most 1 retry per turn without counting earlier wait/resume passes.
    const canRetryOnce = (state.timeoutRetries ?? 1) <= 1;
    throw new JobExecutionError(
      'JOB_TIMED_OUT',
      'This request took too long to finish. Try asking for a smaller set of items or retry.',
      canRetryOnce,
    );
  }
  throw error;
}
