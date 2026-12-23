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
import type { InferenceResult, ToolRun } from '../inference.js';
import { sumUsage } from '../openrouter-http.js';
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

function sanitizeTracePasses(passes: readonly TurnPassTrace[]): TurnPassTrace[] {
  return passes.map(pass => ({
    ...pass,
    ...(pass.toolRuns ? { toolRuns: sanitizeTraceToolRuns(pass.toolRuns as ToolRun[]) } : {}),
    ...(pass.rounds ? { rounds: sanitizeTraceRounds(pass.rounds) } : {}),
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
          reasoningDetails: ans.reasoningDetails as AssistantTurnTrace['reasoningDetails'],
          toolRuns: sanitizeTraceToolRuns(ans.toolRuns),
          subagents: ans.subagents,
          ...(ans.rounds ? { rounds: sanitizeTraceRounds(ans.rounds) } : {}),
          ...(ans.policy ? { policy: ans.policy } : {}),
          sources: ans.sources ?? [],
        }
      : {}),
    ...(passes.length ? { passes: sanitizeTracePasses(passes) } : {}),
    ...(savesSummary ? { saves: savesSummary } : {}),
    ...(state.queuedApps?.length ? { queuedApps: state.queuedApps } : {}),
    ...(errorInfo ? { error: errorInfo } : {}),
    createdAt,
    updatedAt: new Date().toISOString(),
  };
}

export function buildPassAnswerFields(answer: InferenceResult, includePartialContent = false): PassTraceExtra {
  return {
    model: answer.model,
    finishReason: answer.finishReason,
    generationIds: answer.generationIds,
    usage: answer.usage,
    ...(answer.rounds ? { rounds: sanitizeTraceRounds(answer.rounds) } : {}),
    reasoningDetails: answer.reasoningDetails,
    toolRuns: sanitizeTraceToolRuns(answer.toolRuns),
    subagents: answer.subagents,
    ...(answer.policy ? { policy: answer.policy } : {}),
    ...(includePartialContent && answer.content ? { partialContent: answer.content.slice(0, 24_000) } : {}),
  };
}

export function buildCompactRunRecord(fullTrace: AssistantTurnTrace, written: { id: string; chunked: boolean }) {
  const sanitizedTrace: AssistantTurnTrace = {
    ...fullTrace,
    ...(fullTrace.toolRuns ? { toolRuns: sanitizeTraceToolRuns(fullTrace.toolRuns as ToolRun[]) } : {}),
    ...(fullTrace.rounds ? { rounds: sanitizeTraceRounds(fullTrace.rounds) } : {}),
    ...(fullTrace.passes ? { passes: sanitizeTracePasses(fullTrace.passes) } : {}),
  };
  const compactRun: Record<string, unknown> = written.chunked
    ? {
        schemaVersion: sanitizedTrace.schemaVersion,
        traceId: sanitizedTrace.traceId,
        kind: sanitizedTrace.kind,
        logicalId: sanitizedTrace.logicalId,
        conversationId: sanitizedTrace.conversationId,
        userMessageId: sanitizedTrace.userMessageId,
        assistantMessageId: sanitizedTrace.assistantMessageId,
        status: sanitizedTrace.status,
        model: sanitizedTrace.model,
        usage: sanitizedTrace.usage,
        durationMs: sanitizedTrace.durationMs,
        finishReason: sanitizedTrace.finishReason,
        generationIds: sanitizedTrace.generationIds,
        sources: sanitizedTrace.sources ?? [],
        chunked: true,
        createdAt: sanitizedTrace.createdAt,
        updatedAt: sanitizedTrace.updatedAt,
      }
    : { ...(sanitizedTrace as unknown as Record<string, unknown>) };
  return { ...compactRun, id: written.id };
}
