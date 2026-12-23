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

const isRedactedArgs = (args: unknown): boolean =>
  isRecord(args) && args.redacted === true && Object.keys(args).length === 1;

function sanitizeTraceToolRun(tr: ToolRun): ToolRun {
  const args = isRecord(tr.arguments) ? tr.arguments : {};
  const redacted =
    isRedactedArgs(args) ||
    (tr.status === 'failed' &&
      ((typeof tr.error === 'string' &&
        /does not satisfy the hosted policy|authentication secrets|credential/i.test(tr.error)) ||
        hasSecretFieldKey(args) ||
        detectCredentialLeak(JSON.stringify(args)).leaked));
  return {
    ...tr,
    arguments: redacted ? { redacted: true } : scrubSecretFields(args),
    ...(tr.result !== undefined ? { result: isRecord(tr.result) ? scrubSecretFields(tr.result) : tr.result } : {}),
  };
}

const present = (obj: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && v !== '' && (!Array.isArray(v) || v.length > 0)),
  );

const pickKeys = (obj: object, keys: string): Record<string, unknown> =>
  present(Object.fromEntries(keys.split(' ').map(k => [k, (obj as Record<string, unknown>)[k]])));

const omitKeys = (obj: object, keys: string): Record<string, unknown> => {
  const drop = new Set(keys.split(' '));
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !drop.has(k)));
};

function sanitizeTraceRounds(rounds: readonly InferenceRoundTrace[] | undefined): InferenceRoundTrace[] | undefined {
  if (!rounds?.length) return undefined;
  return rounds.map(round => {
    const safeRuns = Array.isArray(round.toolRuns) ? round.toolRuns.map(sanitizeTraceToolRun) : round.toolRuns;
    const redactedIds = new Set((safeRuns ?? []).filter(tr => isRedactedArgs(tr.arguments)).map(tr => tr.id));
    const safeCalls = Array.isArray(round.toolCalls)
      ? round.toolCalls.map(call => {
          if (redactedIds.has(call.id)) return { ...call, arguments: '{"redacted":true}' };
          try {
            const parsed = JSON.parse(call.arguments);
            if (isRecord(parsed)) return { ...call, arguments: JSON.stringify(scrubSecretFields(parsed)) };
          } catch {
            /* fall through to string leak check */
          }
          return detectCredentialLeak(call.arguments).leaked ? { ...call, arguments: '[redacted]' } : call;
        })
      : round.toolCalls;
    return { ...round, toolCalls: safeCalls, toolRuns: safeRuns };
  });
}

function executionPayload(
  src: { rounds?: readonly InferenceRoundTrace[]; reasoningDetails?: unknown[]; toolRuns?: readonly ToolRun[] },
  opts?: { omitRounds?: boolean; rounds?: InferenceRoundTrace[]; compact?: boolean },
) {
  const rawRounds = opts?.rounds ?? (src.rounds?.length ? sanitizeTraceRounds(src.rounds) : undefined);
  if (rawRounds) {
    if (opts?.omitRounds) return {};
    return {
      rounds: opts?.compact
        ? rawRounds.map(({ assistantText: _a, toolCalls: _c, toolRuns, subagents: _s, ...keep }) => ({
            ...keep,
            toolCalls: [],
            toolRuns: (toolRuns ?? []).map(({ result: _r, ...tool }) => tool),
            subagents: [],
          }))
        : rawRounds,
    };
  }
  const runs = src.toolRuns?.length ? src.toolRuns.map(sanitizeTraceToolRun) : undefined;
  return present({
    reasoningDetails: src.reasoningDetails,
    toolRuns: runs && opts?.compact ? runs.map(({ result: _r, ...t }) => t) : runs,
  });
}

function sanitizeTracePasses(passes: readonly TurnPassTrace[], stripSinglePassRounds = false): TurnPassTrace[] {
  return passes.map((pass, idx) => ({
    ...(omitKeys(pass, 'toolRuns reasoningDetails subagents rounds') as unknown as TurnPassTrace),
    ...executionPayload(
      { rounds: pass.rounds, reasoningDetails: pass.reasoningDetails, toolRuns: pass.toolRuns as ToolRun[] },
      { omitRounds: stripSinglePassRounds && passes.length === 1 && idx === 0 },
    ),
  }));
}

const COMPACT_PASS_KEYS = 'pass startedAt endedAt durationMs status waitCode model finishReason usage error';

function compactTracePasses(passes: readonly TurnPassTrace[] | undefined): TurnPassTrace[] | undefined {
  return passes?.length ? passes.map(p => pickKeys(p, COMPACT_PASS_KEYS) as unknown as TurnPassTrace) : undefined;
}

export type PassTraceExtra = Omit<TurnPassTrace, 'pass' | 'startedAt' | 'endedAt' | 'durationMs' | 'status'>;

/** Upserts a referenced record discovered during tool reads (preserving non-read actions, capped at 40). */
export function upsertReferencedRecord(state: ChatCheckpoint, entry: TraceReferencedRecord): void {
  const list = (state.referencedRecords ??= []);
  const idx = list.findIndex(
    item => item.module === entry.module && item.path === entry.path && item.recordId === entry.recordId,
  );
  if (idx >= 0) {
    const prev = list[idx]!;
    list[idx] = { ...prev, ...entry, action: prev.action === 'read' ? entry.action : prev.action };
  } else if (list.length < 40) {
    list.push(entry);
  }
}

/** Records saved/updated/deleted/duplicate record outcomes into `state.referencedRecords` at turn end. */
export function recordSavedProvenance(state: ChatCheckpoint, dir: readonly DirectoryModule[]): void {
  const list = (state.referencedRecords ??= []);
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
      const title = recordTitle(save.input.candidates?.find(c => c.module === rec.module && c.path === rec.path)?.data);
      const entry: TraceReferencedRecord = {
        module: rec.module,
        path: typeof rec.path === 'string' ? rec.path : '',
        recordId: rec.recordId,
        action,
        ...present({
          moduleLabel: dir.find(d => d.bundle.definition.module === rec.module)?.bundle.label,
          title: title ? String(title).slice(0, 120) : undefined,
          operationId: typeof rec.candidateId === 'string' ? rec.candidateId : undefined,
        }),
      };
      const idx = list.findIndex(item => item.module === rec.module && item.recordId === rec.recordId);
      if (idx >= 0) list[idx] = { ...list[idx], ...entry };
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
  const saves = savesEntries.length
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
    status,
    durationMs: Math.max(0, Date.now() - Date.parse(createdAt)),
    ...present({
      userMessageId: state.userMessage?.id,
      assistantMessageId: state.assistantMessage?.id,
      model: ans?.model ?? passes.at(-1)?.model,
      usage: totalUsage,
      generationIds,
      finishReason: ans?.finishReason,
      userTimeZone: input.timeZone,
      systemPrompt: state.systemPrompt,
      recalledMemoryIds: state.recalledMemories?.map(m => m.id),
      recalledMemories: state.recalledMemories,
      referencedRecords: state.referencedRecords,
      steerings: state.appliedSteerings,
      plan: state.plan,
      attachments: state.attachments,
      steps: state.steps,
      policy: ans?.policy,
      passes: passes.length ? sanitizeTracePasses(passes, Boolean(ansRounds)) : undefined,
      saves,
      queuedApps: state.queuedApps,
      error: errorInfo,
    }),
    ...(ans ? { ...executionPayload(ans, { rounds: ansRounds }), sources: ans.sources ?? [] } : {}),
    createdAt,
    updatedAt: new Date().toISOString(),
  } as AssistantTurnTrace;
}

export function buildPassAnswerFields(answer: InferenceResult, includePartialContent = false): PassTraceExtra {
  return {
    ...pickKeys(answer, 'model finishReason generationIds usage policy'),
    ...executionPayload(answer),
    ...(includePartialContent && answer.content ? { partialContent: answer.content.slice(0, 24_000) } : {}),
  } as PassTraceExtra;
}

/**
 * Produces the lean `job.result.run` payload stored in SQLite and pushed over SSE.
 * Keeps canonical `rounds` (without bulky tool results or duplicate `toolCalls`/`assistantText`)
 * and strips DWN-only payloads (`systemPrompt`, `saves`, `attachments`, nested pass copies).
 */
export function buildCompactRunRecord(fullTrace: AssistantTurnTrace, written: { id: string; chunked: boolean }) {
  if (written.chunked) {
    return {
      ...pickKeys(
        fullTrace,
        'schemaVersion traceId kind logicalId conversationId userMessageId assistantMessageId status model usage durationMs finishReason generationIds createdAt updatedAt',
      ),
      sources: fullTrace.sources ?? [],
      chunked: true,
      id: written.id,
    };
  }
  const compactPasses = compactTracePasses(fullTrace.passes);
  return {
    ...omitKeys(fullTrace, 'systemPrompt saves attachments subagents toolRuns reasoningDetails rounds passes'),
    ...executionPayload(
      {
        rounds: fullTrace.rounds,
        reasoningDetails: fullTrace.reasoningDetails,
        toolRuns: fullTrace.toolRuns as ToolRun[] | undefined,
      },
      { compact: true },
    ),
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
  {
    owner,
    context,
    state,
    persist,
    trace,
  }: {
    owner: string;
    context: JobExecutionContext;
    state: ChatCheckpoint;
    persist: (stage: string) => void;
    trace: TurnTraceTracker;
  },
  error: unknown,
): Promise<never> {
  const errCode = typeof (error as { code?: string }).code === 'string' ? (error as { code: string }).code : undefined;
  const isTimeout = errCode === 'INFERENCE_TIMEOUT';
  const deadlineExpired = Boolean(context.deadlineExceeded?.());
  const saveCleanup = (stage: string) => {
    try {
      if (deadlineExpired && context.cleanupCheckpoint) context.cleanupCheckpoint(stage, state);
      else persist(stage);
    } catch {
      /* Never mask the primary error if lease/checkpoint fails during cleanup. */
    }
  };
  if (isTimeout) state.timeoutRetries = (state.timeoutRetries ?? 0) + 1;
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
          message: error instanceof Error ? error.message.slice(0, 500) : 'Assistant turn failed.',
          ...present({ code: errCode, at: errorOrigin(error) }),
        };
    trace.recordPass(
      status,
      present({
        waitCode: waitErr?.code,
        ...(lastAnswer ? buildPassAnswerFields(lastAnswer, true) : {}),
        error: errorInfo,
      }) as PassTraceExtra,
    );
    saveCleanup('error_traced');
    const traceContext: JobExecutionContext =
      deadlineExpired && context.cleanupSignal
        ? {
            ...context,
            signal: context.cleanupSignal,
            assertActive: () => (context.assertLeaseActive ?? context.assertActive)(),
          }
        : context;
    await writeTraceBestEffort(workspace, owner, trace.makeTrace(status, errorInfo), traceContext);
  } else if (isTimeout) {
    saveCleanup('timeout_counted');
  }
  if (isTimeout) {
    throw new JobExecutionError(
      'JOB_TIMED_OUT',
      'This request took too long to finish. Try asking for a smaller set of items or retry.',
      (state.timeoutRetries ?? 1) <= 1,
    );
  }
  throw error;
}
