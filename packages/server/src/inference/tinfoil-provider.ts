import { randomUUID } from 'node:crypto';
import type { ValidateFunction } from 'ajv';
import { parseDsmlToolCalls, stripDsmlMarkup, visibleBeforeDsml } from '@briand/shared/dsml';
import { computeTinfoilMicroUsd } from '@briand/shared/tinfoil-pricing';
import type { InferenceRoundTrace } from '@briand/shared/traces';
import { isRetryableSandboxStartupError } from '../code-sandbox.js';
import { EntitlementError } from '../http-error.js';
import { addUsage, usageOf, zeroUsage } from '../http-utils.js';
import { buildInitialMessages, validateInputMessages } from './context.js';
import { buildRunSystemPrompt, CONTEXT_BOUNDARY } from './prompts.js';
import {
  executeRoundToolCalls,
  isResearchTool,
  registerExternalTools,
  sanitizeToolCallArgs,
  type RoundToolState,
} from './tool-execution.js';
import {
  isSafeguardModel,
  resolveReasoningEffort,
  type TinfoilReasoningEffort,
  type TinfoilTrustDisclosure,
} from './tinfoil-config.js';
import {
  TinfoilEhbpError,
  TinfoilEhbpTransport,
  USER_ABORT_HOLD_MICRO_USD,
  maybeThrowTinfoilEntitlementError,
  redactTinfoilError,
  type TinfoilEhbpTransportOptions,
} from './tinfoil-ehbp.js';
import {
  ACT_CALL_RESERVE,
  ACT_ROUNDS,
  InferenceError,
  MAX_TOOL_CALLS_PER_STEP,
  MAX_TOTAL_ROUNDS,
  RESEARCH_ROUNDS,
  TOOL_CALL_BUDGET,
  type Completion,
  type FunctionToolDefinition,
  type GenerationRequest,
  type GenerationResult,
  type InferenceProvider,
  type InferenceRequest,
  type InferenceResult,
  type ModelRouting,
  type ProviderMessage,
  type ToolCall,
} from './types.js';

export interface TinfoilEhbpProviderOptions extends TinfoilEhbpTransportOptions {
  readonly timeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

/**
 * Confidential inference provider backed exclusively by a verified `TinfoilEhbpTransport`
 * (`tinfoil@2.1.0` over EHBP through the Cloudflare blind proxy).
 *
 * - Scopes prompt caching to the transport's ephemeral per-session secret and disables
 *   provider-hosted tools inside every EHBP body.
 * - Omits provider `generationIds` from results and strips raw provider diagnostics.
 * - Fails closed with ZERO fallback to OpenRouter under any condition.
 */
export class TinfoilEhbpProvider implements InferenceProvider {
  readonly confidential = true as const;
  readonly model: string;
  readonly models: Readonly<ModelRouting>;
  readonly trustDisclosure: TinfoilTrustDisclosure;
  private readonly timeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly compiledToolSchemas = new WeakMap<object, ValidateFunction>();

  constructor(
    public readonly transport: TinfoilEhbpTransport,
    options?: { timeoutMs?: number; idleTimeoutMs?: number },
  ) {
    this.model = transport.models.chat;
    this.models = Object.freeze({
      chat: transport.models.chat,
      catalog: transport.models.catalog,
      appPlanning: transport.models.appPlanning,
      appCode: transport.models.appCode,
      webSearch: transport.models.webSearch,
    });
    this.trustDisclosure = transport.trustDisclosure;
    this.timeoutMs = options?.timeoutMs ?? 240_000;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? 60_000;
  }

  /** Creates a verified transport and returns a ready `TinfoilEhbpProvider`. */
  static async create(options: TinfoilEhbpProviderOptions): Promise<TinfoilEhbpProvider> {
    const transport = await TinfoilEhbpTransport.create(options);
    return new TinfoilEhbpProvider(transport, {
      timeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
    });
  }

  /** Explicitly documents and gates live `/v1/realtime` WebSockets over the blind proxy. */
  assertRealtimeWebSocketAllowed(): never {
    return this.transport.assertRealtimeWebSocketAllowed();
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  async run(input: InferenceRequest): Promise<InferenceResult> {
    const started = Date.now();
    validateInputMessages(input);
    const turnTimeoutMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.max(1_000, Math.min(300_000, Math.floor(input.timeoutMs)))
        : this.timeoutMs;
    const deadline = AbortSignal.timeout(turnTimeoutMs);
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    const softResearchDeadlineMs = started + Math.floor(turnTimeoutMs * 0.55);
    const softFinalDeadlineMs = started + Math.floor(turnTimeoutMs * 0.78);
    const abortError = () =>
      input.signal?.aborted
        ? new InferenceError('The request was stopped.', 408, 'INFERENCE_ABORTED')
        : new InferenceError('Verified confidential inference took too long.', 408, 'INFERENCE_TIMEOUT');
    const emit = input.onEvent ?? (() => {});
    const externalTools = registerExternalTools(input.tools, this.compiledToolSchemas);
    const requestedModel =
      input.modelOverride || (input.execution === 'app-planning' ? this.models.appPlanning : this.models.chat);
    const runModel = this.assertAllowedModelAsInferenceError(requestedModel);
    const fullSystemPrompt = buildRunSystemPrompt(input, new Set(externalTools.keys()));
    const messages = buildInitialMessages(input, fullSystemPrompt);
    const state: RoundToolState = {
      toolCallsUsed: 0,
      actCalls: 0,
      toolResultBytes: 0,
      usage: zeroUsage(),
      sources: [],
      toolRuns: [],
      messages,
    };
    const reasoningDetails: unknown[] = [];
    let content = '';
    let stepText = '';
    let finishReason = 'stop';
    const systemPrompt = typeof messages[0]?.content === 'string' ? messages[0].content : undefined;
    const rounds: InferenceRoundTrace[] = [];
    let currentRound:
      | {
          round: number;
          phase: 'research' | 'act' | 'final';
          startedAt: number;
          toolStartIdx: number;
          completion?: Completion;
        }
      | undefined;

    const recordRoundTrace = (roundCompletion: Completion) => {
      if (!currentRound) return;
      const roundRuns = state.toolRuns.slice(currentRound.toolStartIdx);
      const runsById = new Map(roundRuns.map(run => [run.id, run]));
      rounds.push({
        round: currentRound.round,
        phase: currentRound.phase,
        model: runModel,
        // Intentionally omit `generationId` on confidential inference traces.
        finishReason: roundCompletion.finishReason,
        durationMs: Date.now() - currentRound.startedAt,
        usage: roundCompletion.usage,
        reasoningDetails: roundCompletion.reasoningDetails,
        ...(roundCompletion.content ? { assistantText: roundCompletion.content } : {}),
        toolCalls: roundCompletion.toolCalls.map(call => {
          const run = runsById.get(call.id);
          return {
            id: call.id,
            name: call.function.name,
            arguments: run ? JSON.stringify(run.arguments) : sanitizeToolCallArgs(call.function.arguments),
          };
        }),
        toolRuns: roundRuns,
      });
      currentRound = undefined;
    };
    const flushRound = () => {
      if (currentRound?.completion) recordRoundTrace(currentRound.completion);
    };

    try {
      let nudged = false;
      let acting = false;
      let finalNudged = false;
      const actTools = [...externalTools.values()].filter(({ tool }) => !isResearchTool(tool.definition.function.name));

      for (let round = 0; round < MAX_TOTAL_ROUNDS; round++) {
        if (input.pollSteering) {
          for (const rawNote of input.pollSteering()) {
            const note = typeof rawNote === 'string' ? rawNote.trim() : '';
            if (!note) continue;
            messages.push({
              role: 'user',
              content: `[Mid-turn steering from the user — apply immediately to your remaining steps and reply]: ${note}`,
            });
            emit({ type: 'steering', text: note });
          }
        }
        const now = Date.now();
        const researchTimeExpired = round > 0 && now >= softResearchDeadlineMs;
        const finalTimeExpired = round > 0 && now >= softFinalDeadlineMs;
        const canResearch =
          input.research !== false &&
          round < RESEARCH_ROUNDS &&
          state.toolCallsUsed < TOOL_CALL_BUDGET &&
          !nudged &&
          !researchTimeExpired;
        const canAct =
          !canResearch &&
          !nudged &&
          actTools.length > 0 &&
          round < RESEARCH_ROUNDS + ACT_ROUNDS &&
          state.actCalls < ACT_CALL_RESERVE &&
          !finalTimeExpired;
        const canUseTools = canResearch || canAct;
        const phase: 'research' | 'act' | 'final' = canResearch ? 'research' : canAct ? 'act' : 'final';
        if (canAct && !canResearch && !acting && input.research !== false && state.toolCallsUsed > 0) {
          acting = true;
          messages.push({
            role: 'user',
            content: researchTimeExpired
              ? 'Time for looking things up is nearly up. Stop searching now: if my request asked you to save, track or build something from what you found, do it now with the tools still available; otherwise reply now using what you already found.'
              : 'You have used your steps for looking things up. If my request asked you to save, track or build something from what you found, do it now with the tools still available. Otherwise reply now.',
          });
        } else if (!canUseTools && finalTimeExpired && !finalNudged && state.toolCallsUsed + state.actCalls > 0) {
          finalNudged = true;
          messages.push({
            role: 'user',
            content:
              'Time for tool calls is up. Reply to my request now using only the findings already gathered above.',
          });
        }
        const definitions = canResearch
          ? [...externalTools.values()].map(({ tool }) => tool.definition)
          : canAct
            ? actTools.map(({ tool }) => tool.definition)
            : [];
        if (input.execution === 'app-planning') content = '';
        const separator = content ? '\n\n' : '';
        let raw = '';
        let shown = 0;
        currentRound = {
          round,
          phase,
          startedAt: Date.now(),
          toolStartIdx: state.toolRuns.length,
        };
        const completion = await this.completeStreamingOnce(messages, {
          model: runModel,
          tools: definitions,
          maxTokens: input.execution === 'app-planning' ? 32768 : 8192,
          reasoningEffort: input.disableReasoning
            ? resolveReasoningEffort(runModel, 'none')
            : input.reasoningEffort
              ? resolveReasoningEffort(runModel, input.reasoningEffort)
              : undefined,
          isolateCache: input.isolateCache,
          signal,
          callerSignal: input.signal,
          onDelta: delta => {
            raw += delta;
            const visible = visibleBeforeDsml(raw);
            if (visible.length > shown) {
              emit({ type: 'delta', content: (shown ? '' : separator) + visible.slice(shown) });
              shown = visible.length;
              stepText = separator + visible;
            }
          },
          onReasoning: text => emit({ type: 'reasoning', content: text }),
        });
        currentRound.completion = completion;
        stepText = '';
        if (completion.content.trim()) content += separator + completion.content;
        state.usage = addUsage(state.usage, completion.usage);
        reasoningDetails.push(...completion.reasoningDetails);
        finishReason = completion.finishReason;
        if (!completion.toolCalls.length) {
          flushRound();
          if (!content.trim() && state.toolCallsUsed + state.actCalls > 0 && !nudged && round < MAX_TOTAL_ROUNDS - 1) {
            nudged = true;
            messages.push({ role: 'user', content: 'Reply to my last message now, using the tool results above.' });
            continue;
          }
          break;
        }
        if (!canUseTools) {
          flushRound();
          throw new InferenceError('The assistant exceeded its tool limit. Please try a more focused request.');
        }
        messages.push({
          role: 'assistant',
          content: completion.content || null,
          tool_calls: completion.toolCalls,
          ...(completion.reasoningDetails.length ? { reasoning_details: completion.reasoningDetails } : {}),
        });
        await executeRoundToolCalls({
          toolCalls: completion.toolCalls,
          canResearch,
          externalTools,
          state,
          signal,
          callerSignal: input.signal,
          emit,
          abortError,
          flushRound,
        });
        flushRound();
      }
      if (!content.trim()) throw new InferenceError('The model returned no answer. Please try again.');
      return {
        content,
        reasoningDetails,
        usage: state.usage,
        model: runModel,
        durationMs: Date.now() - started,
        generationIds: [], // Confidential mode never surfaces provider generation IDs.
        finishReason,
        toolRuns: state.toolRuns,
        sources: state.sources,
        rounds,
        ...(systemPrompt ? { systemPrompt } : {}),
      };
    } catch (error) {
      if (error instanceof EntitlementError) throw error;
      const failure =
        deadline.aborted && !input.signal?.aborted
          ? new InferenceError('Verified confidential inference took too long.', 408, 'INFERENCE_TIMEOUT')
          : error instanceof InferenceError
            ? error
            : error instanceof TinfoilEhbpError
              ? new InferenceError(error.message, error.status, error.code)
              : isRetryableSandboxStartupError(error)
                ? new InferenceError(error.message, error.status, error.code, true)
                : new InferenceError(
                    'Verified confidential inference could not complete this turn.',
                    503,
                    'TINFOIL_PROVIDER_ERROR',
                  );
      if (error instanceof InferenceError && error.partialCompletion) {
        state.usage = addUsage(state.usage, error.partialCompletion.usage);
        reasoningDetails.push(...error.partialCompletion.reasoningDetails);
        finishReason = error.partialCompletion.finishReason;
        if (currentRound) recordRoundTrace(error.partialCompletion);
      } else {
        flushRound();
      }
      failure.partialResult = {
        content: content + stepText,
        reasoningDetails,
        usage: state.usage,
        model: runModel,
        durationMs: Date.now() - started,
        generationIds: [],
        finishReason,
        toolRuns: state.toolRuns,
        sources: [],
        rounds,
        ...(systemPrompt ? { systemPrompt } : {}),
      };
      throw failure;
    }
  }

  /** Bounded non-tool generation over EHBP (coding, capture JSON, memory extraction). */
  async generate(input: GenerationRequest): Promise<GenerationResult> {
    if (typeof input.system !== 'string' || typeof input.prompt !== 'string') {
      throw new InferenceError('Generation instructions and source data must be text.', 400);
    }
    const requestedModel =
      input.modelOverride ||
      (input.purpose === 'app-code'
        ? this.transport.models.coding
        : input.purpose === 'capture'
          ? this.models.catalog
          : this.models.chat);
    const model = this.assertAllowedModelAsInferenceError(requestedModel);
    const maxTokens =
      input.purpose === 'app-code'
        ? Math.min(input.maxTokens ?? 48000, 65536)
        : input.purpose === 'capture'
          ? Math.min(input.maxTokens ?? 4096, 8192)
          : Math.min(input.maxTokens ?? 2048, 4096);
    const deadline = AbortSignal.timeout(
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs)
        ? Math.max(1_000, Math.min(this.timeoutMs, Math.floor(input.timeoutMs)))
        : this.timeoutMs,
    );
    const signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
    const useJsonObject =
      (input.purpose === 'app-code' || input.purpose === 'capture' || input.purpose === 'memory') &&
      !isSafeguardModel(model);
    const shouldDisableReasoning =
      !input.reasoningEffort &&
      (input.purpose === 'app-code' || input.purpose === 'capture' || input.purpose === 'memory');
    const completion = await this.completeStreamingOnce(
      [
        { role: 'system', content: input.system + '\n' + CONTEXT_BOUNDARY },
        { role: 'user', content: input.prompt },
      ],
      {
        model,
        maxTokens,
        jsonObject: useJsonObject,
        reasoningEffort: shouldDisableReasoning
          ? resolveReasoningEffort(model, 'none')
          : input.reasoningEffort
            ? resolveReasoningEffort(model, input.reasoningEffort)
            : undefined,
        isolateCache: input.isolateCache,
        signal,
        callerSignal: input.signal,
      },
    );
    return {
      content: completion.content,
      reasoningDetails: completion.reasoningDetails,
      usage: completion.usage,
      finishReason: completion.finishReason,
      model,
    };
  }

  private assertAllowedModelAsInferenceError(model: string): string {
    try {
      return this.transport.assertModelAllowed(model);
    } catch (error) {
      const redacted = redactTinfoilError(error);
      throw new InferenceError(redacted.message, redacted.status, redacted.code);
    }
  }

  /**
   * Single-attempt streaming completion over EHBP (the underlying `tinfoil` transport may
   * recover once from an RFC 9457 422 HPKE key-config rotation before re-sealing).
   * The provider itself never retries attestation, endpoint, policy, HTTP 4xx/5xx, or
   * interrupted streams — zero plaintext retry and zero fallback to OpenRouter.
   */
  private async completeStreamingOnce(
    messages: ProviderMessage[],
    options: {
      model: string;
      maxTokens: number;
      tools?: FunctionToolDefinition[];
      jsonObject?: boolean;
      reasoningEffort?: TinfoilReasoningEffort;
      isolateCache?: boolean;
      signal: AbortSignal;
      callerSignal?: AbortSignal;
      onDelta?: (text: string) => void;
      onReasoning?: (text: string) => void;
    },
  ): Promise<Completion> {
    const attemptController = new AbortController();
    const onParentAbort = () => attemptController.abort(options.signal.reason);
    if (options.signal.aborted) attemptController.abort(options.signal.reason);
    else options.signal.addEventListener('abort', onParentAbort, { once: true });

    let idleFired = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const clearIdle = () => {
      if (idleTimer !== undefined) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };
    const armIdle = () => {
      clearIdle();
      idleTimer = setTimeout(() => {
        idleFired = true;
        attemptController.abort();
      }, this.idleTimeoutMs);
      idleTimer.unref?.();
    };

    const body: Record<string, unknown> = {
      model: options.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: options.maxTokens,
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      ...(options.jsonObject ? { response_format: { type: 'json_object' } } : {}),
      ...(options.tools?.length ? { tools: options.tools, tool_choice: 'auto' } : {}),
    };

    let response: Response;
    try {
      armIdle();
      response = await this.transport.postJson('/v1/chat/completions', body, {
        signal: attemptController.signal,
        userSignal: options.callerSignal ?? null,
        accept: 'text/event-stream',
        ...(options.isolateCache ? { isolateCache: true } : {}),
      });
    } catch (error) {
      clearIdle();
      options.signal.removeEventListener('abort', onParentAbort);
      if (error instanceof EntitlementError) throw error;
      if (idleFired && !options.signal.aborted) {
        throw new InferenceError('The confidential inference stream stalled.', 504, 'TINFOIL_TIMEOUT');
      }
      const redacted = redactTinfoilError(error, options.signal);
      throw new InferenceError(redacted.message, redacted.status, redacted.code);
    }

    if (!response.ok) {
      clearIdle();
      options.signal.removeEventListener('abort', onParentAbort);
      await maybeThrowTinfoilEntitlementError(response);
      // Cancel body immediately without decoding or logging provider error text.
      await response.body?.cancel().catch(() => {});
      throw new InferenceError(
        'Verified confidential inference could not complete this request.',
        response.status === 429 ? 429 : 502,
        response.status === 429 ? 'INFERENCE_RATE_LIMITED' : 'TINFOIL_PROVIDER_ERROR',
      );
    }
    if (!response.body) {
      clearIdle();
      options.signal.removeEventListener('abort', onParentAbort);
      await this.transport.settleResponse?.(response, { model: options.model, actualMicroUsd: 0, failed: true });
      throw new InferenceError(
        'The confidential inference stream ended before completion.',
        502,
        'TINFOIL_STREAM_INTERRUPTED',
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const result: Completion = {
      content: '',
      reasoningDetails: [],
      usage: zeroUsage(),
      toolCalls: [],
      finishReason: '',
    };
    const details = new Map<number, Record<string, unknown>>();
    const calls = new Map<number, ToolCall>();
    let buffer = '';
    let bytes = 0;
    let terminal = false;

    const consume = (event: string) => {
      const data = event
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (!data) return;
      if (data === '[DONE]') {
        terminal = true;
        return;
      }
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        throw new InferenceError(
          'Verified confidential inference returned an invalid stream.',
          502,
          'TINFOIL_STREAM_INTERRUPTED',
        );
      }
      if (chunk.error) {
        throw new InferenceError(
          'Verified confidential inference could not complete this request.',
          502,
          'TINFOIL_PROVIDER_ERROR',
        );
      }
      // Intentionally ignore `chunk.id` so provider generation IDs never leak into traces/logs.
      if (chunk.usage) result.usage = usageOf(chunk.usage);
      const choice = chunk.choices?.[0];
      if (!choice) return;
      if (typeof choice.finish_reason === 'string') result.finishReason = choice.finish_reason;
      const delta = choice.delta ?? {};
      if (typeof delta.content === 'string') {
        result.content += delta.content;
        options.onDelta?.(delta.content);
      }
      if (Array.isArray(delta.reasoning_details)) {
        for (const part of delta.reasoning_details) {
          if (!part || typeof part !== 'object') continue;
          const index = typeof part.index === 'number' ? part.index : 0;
          const previous = details.get(index) ?? {};
          const next = { ...previous, ...part };
          for (const field of ['text', 'summary', 'data', 'signature']) {
            if (typeof part[field] === 'string' && typeof previous[field] === 'string') {
              next[field] = previous[field] + part[field];
            }
          }
          details.set(index, next);
          const visible = part.text ?? part.summary;
          if (typeof visible === 'string') options.onReasoning?.(visible);
        }
      } else if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        const previous = details.get(-1) ?? { type: 'reasoning.text', text: '' };
        previous.text = String(previous.text) + delta.reasoning_content;
        details.set(-1, previous);
        options.onReasoning?.(delta.reasoning_content);
      } else if (typeof delta.reasoning === 'string' && delta.reasoning) {
        const previous = details.get(-1) ?? { type: 'reasoning.text', text: '' };
        previous.text = String(previous.text) + delta.reasoning;
        details.set(-1, previous);
        options.onReasoning?.(delta.reasoning);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const part of delta.tool_calls) {
          const index = typeof part.index === 'number' ? part.index : 0;
          const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (typeof part.id === 'string') call.id += part.id;
          if (typeof part.function?.name === 'string') call.function.name += part.function.name;
          if (typeof part.function?.arguments === 'string') call.function.arguments += part.function.arguments;
          if (call.function.arguments.length > 32_000 || calls.size > MAX_TOOL_CALLS_PER_STEP) {
            throw new InferenceError(
              'The assistant returned an oversized tool request.',
              502,
              'TINFOIL_PROVIDER_ERROR',
            );
          }
          calls.set(index, call);
        }
      }
    };

    const abortRead = new Promise<never>((_resolve, reject) => {
      if (attemptController.signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      attemptController.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
    abortRead.catch(() => {});

    let settledOk = false;
    try {
      while (!terminal) {
        armIdle();
        const { done, value } = await Promise.race([reader.read(), abortRead]);
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) consume(buffer);
          break;
        }
        bytes += value.length;
        if (bytes > 4_000_000) {
          throw new InferenceError('The model response exceeded the size limit.', 502, 'TINFOIL_PROVIDER_ERROR');
        }
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        let sep: number;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          consume(buffer.slice(0, sep));
          buffer = buffer.slice(sep + 2);
        }
      }
      clearIdle();
      if (!terminal && !result.finishReason) {
        throw new InferenceError(
          'The confidential inference stream ended before completion.',
          502,
          'TINFOIL_STREAM_INTERRUPTED',
        );
      }
      if (result.finishReason === 'error' || result.finishReason === 'content_filter') {
        throw new InferenceError(
          'Verified confidential inference could not complete this request.',
          502,
          result.finishReason === 'content_filter' ? 'INFERENCE_CONTENT_FILTER' : 'TINFOIL_PROVIDER_ERROR',
        );
      }
      result.reasoningDetails = [...details.entries()].sort(([a], [b]) => a - b).map(([, v]) => v);
      result.toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, c]) => c);
      if (result.content && /<[｜|]\s*DSML\s*[｜|]/i.test(result.content)) {
        if (options.tools?.length && result.toolCalls.length === 0) {
          const dsml = parseDsmlToolCalls(result.content);
          if (dsml && dsml.toolCalls.length > 0) {
            result.toolCalls = dsml.toolCalls.slice(0, TOOL_CALL_BUDGET).map((tc, idx) => ({
              id: `dsml-call-${idx + 1}-${randomUUID().slice(0, 8)}`,
              type: 'function',
              function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
            }));
          }
        }
        result.content = stripDsmlMarkup(result.content);
      }
      if (result.toolCalls.some(call => !call.id || !call.function.name)) {
        throw new InferenceError('The model returned an incomplete tool request.', 502, 'TINFOIL_PROVIDER_ERROR');
      }
      settledOk = true;
      return result;
    } catch (error) {
      let failure: InferenceError;
      if (idleFired && !options.signal.aborted) {
        failure = new InferenceError('The confidential inference stream stalled.', 504, 'TINFOIL_TIMEOUT');
      } else if (options.signal.aborted) {
        failure = new InferenceError('The request was stopped.', 408, 'TINFOIL_ABORTED');
      } else if (error instanceof InferenceError) {
        failure = error;
      } else {
        const redacted = redactTinfoilError(error, options.signal);
        failure = new InferenceError(
          redacted.code === 'TINFOIL_PROVIDER_ERROR'
            ? 'The confidential inference stream ended before completion.'
            : redacted.message,
          redacted.status,
          redacted.code === 'TINFOIL_PROVIDER_ERROR' ? 'TINFOIL_STREAM_INTERRUPTED' : redacted.code,
        );
      }
      failure.partialCompletion = {
        ...result,
        reasoningDetails: [...details.values()],
        toolCalls: [...calls.values()],
      };
      throw failure;
    } finally {
      clearIdle();
      options.signal.removeEventListener('abort', onParentAbort);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      let settleOpts: Parameters<TinfoilEhbpTransport['settleResponse']>[1] = {
        model: options.model,
        usage: result.usage,
        failed: !settledOk,
      };
      if (!settledOk && options.callerSignal?.aborted) {
        const outChars =
          result.content.length +
          [...details.values()].reduce(
            (n, d) =>
              n + (typeof d.text === 'string' ? d.text.length : typeof d.summary === 'string' ? d.summary.length : 0),
            0,
          ) +
          [...calls.values()].reduce((n, c) => n + c.function.name.length + c.function.arguments.length, 0);
        const inChars = messages.reduce((n, m) => n + (m.content?.length ?? 0), 0);
        const usage =
          result.usage.promptTokens > 0 || result.usage.completionTokens > 0
            ? result.usage
            : { promptTokens: Math.ceil(inChars / 4), completionTokens: Math.ceil(outChars / 4) };
        const est = computeTinfoilMicroUsd(options.model, usage);
        settleOpts = { model: options.model, actualMicroUsd: est || USER_ABORT_HOLD_MICRO_USD, failed: false };
      }
      await this.transport.settleResponse?.(response, settleOpts);
    }
  }
}
