import Ajv, { type ValidateFunction } from 'ajv';
import { detectCredentialLeak, hasSecretFieldKey, scrubSecretFields } from '@briand/shared/memory';
import { isRecord } from '@briand/shared/record-schema';
import { MAX_WEB_SOURCES, sanitizeWebSources, webSourceIdentity, type WebSource } from '@briand/shared/web-sources';
import { isRetryableSandboxStartupError } from '../code-sandbox.js';
import { EntitlementError } from '../http-error.js';
import { addUsage } from '../http-utils.js';
import type { WorkerSandboxSecurityError } from '../worker-sandbox.js';
import {
  ACT_CALL_RESERVE,
  InferenceError,
  InferenceToolError,
  TOOL_CALL_BUDGET,
  TOOL_RESULT_BYTES_BUDGET,
  type InferenceEvent,
  type InferenceTool,
  type ProviderMessage,
  type ToolCall,
  type ToolRun,
  type Usage,
} from './types.js';

/** Pure read-only evidence tools that can safely run concurrently within a single round. */
const PARALLEL_READ_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'geocode_places',
  'module_directory',
  'module_records',
  'files_search',
  'notebook_read',
  'routines_list',
  'apps_list',
]);
const MAX_PARALLEL_READ_TOOLS = 4;

export interface RegisteredTool {
  tool: InferenceTool;
  validate: ValidateFunction;
}

export interface RoundToolState {
  toolCallsUsed: number;
  actCalls: number;
  toolResultBytes: number;
  usage: Usage;
  sources: WebSource[];
  toolRuns: ToolRun[];
  messages: ProviderMessage[];
}

export function isResearchTool(name: string): boolean {
  return name.startsWith('web_');
}

export function sanitizeToolCallArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (isRecord(parsed)) return JSON.stringify(scrubSecretFields(parsed));
  } catch {
    /* fall through to string leak check */
  }
  return detectCredentialLeak(raw).leaked ? '[redacted]' : raw;
}

function getToolValidator(cache: WeakMap<object, ValidateFunction>, parameters: unknown): ValidateFunction {
  if (parameters && typeof parameters === 'object') {
    const cached = cache.get(parameters);
    if (cached) return cached;
  }
  const engine = new Ajv({
    allErrors: true,
    strict: false,
    coerceTypes: false,
    removeAdditional: false,
    useDefaults: false,
  });
  const validate = engine.compile(parameters as Record<string, unknown>);
  if ((validate as ValidateFunction & { $async?: boolean }).$async) throw new Error('Async tools are unsupported.');
  if (parameters && typeof parameters === 'object') {
    cache.set(parameters, validate);
  }
  return validate;
}

export function registerExternalTools(
  tools: readonly InferenceTool[] | undefined,
  validatorCache: WeakMap<object, ValidateFunction>,
): Map<string, RegisteredTool> {
  const externalTools = new Map<string, RegisteredTool>();
  for (const tool of tools ?? []) {
    const name = tool.definition.function.name;
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name) || externalTools.has(name) || externalTools.size >= 24) {
      throw new InferenceError('The server tool configuration is invalid.', 500);
    }
    try {
      const validate = getToolValidator(validatorCache, tool.definition.function.parameters);
      externalTools.set(name, { tool, validate });
    } catch {
      throw new InferenceError('The server tool schema is invalid.', 500);
    }
  }
  return externalTools;
}

type PreparedToolCall =
  | { kind: 'immediate'; call: ToolCall; result: string }
  | {
      kind: 'tool';
      call: ToolCall;
      registered: RegisteredTool;
      rawToolArgs: Record<string, unknown>;
      toolRun: ToolRun;
    };

type ExecutedToolCall =
  | { ok: true; output: Awaited<ReturnType<InferenceTool['execute']>>; toolStart: number }
  | { ok: false; error: unknown; toolStart: number };

/**
 * Pure read-only evidence tools run concurrently in bounded batches (preserving deterministic
 * result/source order); mutating and stateful tools remain strictly sequential.
 */
export async function executeRoundToolCalls(options: {
  toolCalls: readonly ToolCall[];
  canResearch: boolean;
  externalTools: ReadonlyMap<string, RegisteredTool>;
  state: RoundToolState;
  signal: AbortSignal;
  callerSignal?: AbortSignal;
  emit: (event: InferenceEvent) => void;
  abortError: () => InferenceError;
  flushRound: () => void;
}): Promise<void> {
  const { toolCalls, canResearch, externalTools, state, signal, callerSignal, emit, abortError, flushRound } = options;

  const prepareToolCall = (call: ToolCall): PreparedToolCall => {
    let args: unknown;
    try {
      args = JSON.parse(call.function.arguments);
    } catch {
      /* rejected below */
    }
    if (!canResearch && isResearchTool(call.function.name)) {
      return {
        kind: 'immediate',
        call,
        result: 'Looking things up is finished for this request. Act on what you already found, or reply.',
      };
    }
    if (canResearch ? ++state.toolCallsUsed > TOOL_CALL_BUDGET : ++state.actCalls > ACT_CALL_RESERVE) {
      return {
        kind: 'immediate',
        call,
        result: 'The tool budget is exhausted. Give a final answer using the results already available.',
      };
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return {
        kind: 'immediate',
        call,
        result: 'Invalid tool arguments. Supply a JSON object matching the tool schema.',
      };
    }
    const registered = externalTools.get(call.function.name);
    if (!registered) {
      return {
        kind: 'immediate',
        call,
        result: 'That tool is not available. Use only the tools supplied in this request.',
      };
    }
    const argBytes = Buffer.byteLength(call.function.arguments, 'utf8');
    if (state.toolResultBytes + argBytes > TOOL_RESULT_BYTES_BUDGET) {
      return {
        kind: 'immediate',
        call,
        result: 'The tool context budget is exhausted. Give a final answer using the results already available.',
      };
    }
    state.toolResultBytes += argBytes;
    const rawToolArgs = args as Record<string, unknown>;
    const toolRun: ToolRun = {
      id: call.id,
      name: call.function.name,
      arguments: scrubSecretFields(rawToolArgs),
      status: 'running',
    };
    state.toolRuns.push(toolRun);
    emit({ type: 'tool', tool: { ...toolRun } });
    return { kind: 'tool', call, registered, rawToolArgs, toolRun };
  };

  const executeToolCall = async (item: Extract<PreparedToolCall, { kind: 'tool' }>): Promise<ExecutedToolCall> => {
    const toolStart = Date.now();
    try {
      signal.throwIfAborted();
      if (!item.registered.validate(item.rawToolArgs)) {
        throw new InferenceToolError(
          'The arguments do not match this tool’s schema. Check required fields and remove unsupported fields.',
        );
      }
      const output = await item.registered.tool.execute(item.rawToolArgs, { signal, callId: item.call.id });
      signal.throwIfAborted();
      return { ok: true, output, toolStart };
    } catch (error) {
      return { ok: false, error, toolStart };
    }
  };

  const finalizeToolOutput = (
    call: ToolCall,
    toolRun: ToolRun,
    output: Awaited<ReturnType<InferenceTool['execute']>>,
    toolStart: number,
  ): string => {
    if (output.usage) {
      state.usage = addUsage(state.usage, output.usage);
      toolRun.usage = output.usage;
    }
    let toolResult = output.result;
    let nextSources: WebSource[] | undefined;
    // Only a successful, policy-approved server web_search or web_fetch
    // result can establish citation provenance. Model/browser metadata
    // and other tool names cannot populate this list.
    if (
      (call.function.name === 'web_search' || call.function.name === 'web_fetch') &&
      toolResult &&
      typeof toolResult === 'object' &&
      !Array.isArray(toolResult) &&
      (toolResult as { status?: unknown }).status === 'ok'
    ) {
      const incoming = sanitizeWebSources((toolResult as { sources?: unknown }).sources);
      nextSources = [...state.sources];
      const returned: WebSource[] = [];
      for (const source of incoming) {
        const position = nextSources.findIndex(
          existing => webSourceIdentity(existing.url) === webSourceIdentity(source.url),
        );
        if (position >= 0) {
          const normalized = { ...source, id: nextSources[position].id };
          nextSources[position] = normalized;
          returned.push(normalized);
        } else if (nextSources.length < MAX_WEB_SOURCES) {
          const normalized = { ...source, id: `web-${nextSources.length + 1}` };
          nextSources.push(normalized);
          returned.push(normalized);
        }
      }
      toolResult = {
        ...toolResult,
        sources: returned,
        ...(returned.length < incoming.length ? { sourceLimitReached: true } : {}),
      };
    }
    const serialized = JSON.stringify(toolResult);
    const resultBytes = serialized === undefined ? Infinity : Buffer.byteLength(serialized, 'utf8');
    if (resultBytes > 64_000 || state.toolResultBytes + resultBytes > TOOL_RESULT_BYTES_BUDGET) {
      throw new InferenceToolError('The tool result is too large. Request fewer records or fields.');
    }
    state.toolResultBytes += resultBytes;
    const parsedResult = JSON.parse(serialized);
    Object.assign(toolRun, {
      status: 'completed',
      result: isRecord(parsedResult) ? scrubSecretFields(parsedResult) : parsedResult,
      durationMs: Date.now() - toolStart,
    });
    if (nextSources) state.sources = nextSources;
    return serialized;
  };

  const isSafetyOrCredentialRejection = (error: unknown, rawArgs: Record<string, unknown>): boolean => {
    const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : '';
    if (
      [
        'CREDENTIAL_BLOCKED',
        'POLICY_BLOCKED',
        'INFERENCE_POLICY_BLOCKED',
        'CAPTURE_POLICY_BLOCKED',
        'SAFETY_BLOCKED',
      ].includes(code)
    ) {
      return true;
    }
    if (error instanceof InferenceToolError && /does not satisfy the hosted policy/i.test(error.message)) {
      return true;
    }
    if (hasSecretFieldKey(rawArgs) || detectCredentialLeak(JSON.stringify(rawArgs)).leaked) {
      return true;
    }
    return false;
  };

  const settleToolCall = (
    item: Extract<PreparedToolCall, { kind: 'tool' }>,
    outcome: ExecutedToolCall,
  ): {
    content: string;
    entitlementError?: EntitlementError;
    retryableStartupError?: WorkerSandboxSecurityError;
    aborted?: boolean;
  } => {
    const failTool = (error: unknown) => {
      const errCode = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : '';
      const retryableStartupError = !signal.aborted && isRetryableSandboxStartupError(error) ? error : undefined;
      const message =
        error instanceof InferenceToolError
          ? error.message
          : retryableStartupError
            ? retryableStartupError.message
            : errCode === 'CREDENTIAL_BLOCKED'
              ? 'Authentication secrets cannot be saved or sent via tools.'
              : signal.aborted
                ? callerSignal?.aborted
                  ? 'The request was stopped.'
                  : 'The model took too long. Please try again.'
                : 'The tool could not complete this request. Please try again.';
      const redactedArgs = isSafetyOrCredentialRejection(error, item.rawToolArgs) ? { redacted: true } : undefined;
      Object.assign(item.toolRun, {
        status: 'failed',
        error: message,
        durationMs: Date.now() - outcome.toolStart,
        ...(redactedArgs ? { arguments: redactedArgs } : {}),
      });
      emit({ type: 'tool', tool: { ...item.toolRun } });
      return {
        content: JSON.stringify({ error: message }),
        ...(error instanceof EntitlementError ? { entitlementError: error } : {}),
        ...(retryableStartupError ? { retryableStartupError } : {}),
        ...(signal.aborted ? { aborted: true } : {}),
      };
    };
    if (!outcome.ok) return failTool(outcome.error);
    try {
      const result = finalizeToolOutput(item.call, item.toolRun, outcome.output, outcome.toolStart);
      emit({ type: 'tool', tool: { ...item.toolRun } });
      return { content: result };
    } catch (error) {
      return failTool(error);
    }
  };

  for (let callIdx = 0; callIdx < toolCalls.length; ) {
    const currentCall = toolCalls[callIdx]!;
    if (PARALLEL_READ_TOOLS.has(currentCall.function.name)) {
      const batchCalls: ToolCall[] = [];
      while (
        callIdx < toolCalls.length &&
        batchCalls.length < MAX_PARALLEL_READ_TOOLS &&
        PARALLEL_READ_TOOLS.has(toolCalls[callIdx]!.function.name)
      ) {
        batchCalls.push(toolCalls[callIdx++]!);
      }
      const prepared = batchCalls.map(prepareToolCall);
      const executed = await Promise.all(
        prepared.map(item => (item.kind === 'tool' ? executeToolCall(item) : undefined)),
      );
      let entitlementFailure: EntitlementError | undefined;
      let retryableStartupFailure: WorkerSandboxSecurityError | undefined;
      let aborted = false;
      for (let i = 0; i < prepared.length; i++) {
        const item = prepared[i]!;
        if (item.kind === 'immediate') {
          state.messages.push({ role: 'tool', tool_call_id: item.call.id, content: item.result });
          continue;
        }
        const settled = settleToolCall(item, executed[i]!);
        if (settled.entitlementError) entitlementFailure ??= settled.entitlementError;
        if (settled.retryableStartupError) retryableStartupFailure ??= settled.retryableStartupError;
        if (settled.aborted) aborted = true;
        state.messages.push({ role: 'tool', tool_call_id: item.call.id, content: settled.content });
      }
      if (entitlementFailure) {
        flushRound();
        throw entitlementFailure;
      }
      if (aborted || signal.aborted) {
        flushRound();
        throw abortError();
      }
      if (retryableStartupFailure) {
        flushRound();
        throw retryableStartupFailure;
      }
      continue;
    }
    const prepared = prepareToolCall(toolCalls[callIdx++]!);
    if (prepared.kind === 'immediate') {
      state.messages.push({ role: 'tool', tool_call_id: prepared.call.id, content: prepared.result });
      continue;
    }
    const settled = settleToolCall(prepared, await executeToolCall(prepared));
    if (settled.entitlementError) {
      flushRound();
      throw settled.entitlementError;
    }
    if (settled.aborted) {
      flushRound();
      throw abortError();
    }
    if (settled.retryableStartupError) {
      flushRound();
      throw settled.retryableStartupError;
    }
    state.messages.push({ role: 'tool', tool_call_id: prepared.call.id, content: settled.content });
  }
}
