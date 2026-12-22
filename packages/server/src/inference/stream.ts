import { randomUUID } from 'node:crypto';
import { parseDsmlToolCalls, stripDsmlMarkup } from '@briand/shared/dsml';
import { EntitlementError } from '../entitlement-ledger.js';
import { usageOf, zeroUsage } from '../openrouter-http.js';
import {
  InferenceError,
  MAX_TOOL_CALLS_PER_STEP,
  TOOL_CALL_BUDGET,
  type Completion,
  type CompletionOptions,
  type OpenRouterOptions,
  type ProviderMessage,
  type ToolCall,
} from './types.js';

const ALWAYS_ON_REASONING_MODEL =
  /^(?:qwen\/qwen4|anthropic\/claude-(?:haiku|sonnet|opus|fable)-5\.|google\/gemini-4-|minimax\/minimax-m3|thinkingmachines\/inkling)/i;

const RETRYABLE_ERROR_CODES = new Set([
  'INFERENCE_STALLED',
  'INFERENCE_UNREACHABLE',
  'INFERENCE_STREAM_ENDED',
  'INFERENCE_EMPTY_BODY',
  'INFERENCE_INTERRUPTED',
  'INFERENCE_RATE_LIMITED',
  'INFERENCE_HTTP_500',
  'INFERENCE_HTTP_502',
  'INFERENCE_HTTP_503',
  'INFERENCE_HTTP_504',
]);

/** Read a small error response so the accounting transport can observe its
 * generation ID/usage. Error bodies are never decoded, logged or exposed here. */
async function drainErrorAccounting(response: Response, signal: AbortSignal): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  let bytes = 0;
  let rejectStop!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStop = () => reject(new Error('Error accounting read stopped.'));
  });
  const timeout = setTimeout(rejectStop, 2000);
  const abort = () => rejectStop();
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) return;
    while (bytes <= 262_144) {
      const part = await Promise.race([reader.read(), stopped]);
      if (part.done) break;
      bytes += part.value.byteLength;
    }
  } catch {
    /* Missing accounting remains unknown and can reconcile by header ID. */
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}

export async function completeWithRetry(
  clientOptions: OpenRouterOptions,
  defaultModel: string,
  messages: ProviderMessage[],
  options: CompletionOptions,
): Promise<Completion> {
  if (!clientOptions.apiKey) {
    throw new InferenceError('OpenRouter is not configured on the server.', 503, 'INFERENCE_UNCONFIGURED');
  }
  const configuredTimeoutMs = clientOptions.timeoutMs ?? 240_000;
  const effectiveTimeoutMs =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
      ? Math.max(1_000, Math.min(configuredTimeoutMs, Math.floor(options.timeoutMs)))
      : configuredTimeoutMs;
  const deadline = AbortSignal.timeout(effectiveTimeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const retryDelayMs = clientOptions.retryDelayMs ?? 1500;
  for (let attempt = 1; ; attempt++) {
    let emittedVisible = false;
    try {
      return await completeOnce(
        clientOptions,
        defaultModel,
        messages,
        {
          ...options,
          ...(options.onDelta
            ? {
                onDelta: text => {
                  emittedVisible = true;
                  options.onDelta!(text);
                },
              }
            : {}),
          ...(options.onReasoning
            ? {
                onReasoning: text => {
                  emittedVisible = true;
                  options.onReasoning!(text);
                },
              }
            : {}),
        },
        signal,
      );
    } catch (error) {
      const canRetry =
        attempt === 1 &&
        !emittedVisible &&
        !signal.aborted &&
        error instanceof InferenceError &&
        RETRYABLE_ERROR_CODES.has(error.code ?? '');
      if (!canRetry) throw error;
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, retryDelayMs);
        timer.unref?.();
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
      if (signal.aborted) throw error;
    }
  }
}

async function completeOnce(
  clientOptions: OpenRouterOptions,
  defaultModel: string,
  messages: ProviderMessage[],
  options: CompletionOptions,
  signal: AbortSignal,
): Promise<Completion> {
  const model = options.model || defaultModel;
  const useJsonObject = Boolean(options.jsonObject && !model.startsWith('anthropic/'));
  const idleTimeoutMs = clientOptions.idleTimeoutMs ?? 60_000;
  const attemptController = new AbortController();
  const onParentAbort = () => attemptController.abort(signal.reason);
  if (signal.aborted) attemptController.abort(signal.reason);
  else signal.addEventListener('abort', onParentAbort, { once: true });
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
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };
  const attemptSignal = attemptController.signal;
  const shouldDisableReasoning = Boolean(options.disableReasoning && !ALWAYS_ON_REASONING_MODEL.test(model));
  const effort = options.reasoningEffort ?? 'low';
  const exclude = options.excludeReasoning ?? false;
  const makeRequest = (reasoning: Record<string, unknown>, withJsonObject: boolean) =>
    (clientOptions.fetch ?? fetch)(`${clientOptions.baseUrl ?? 'https://openrouter.ai/api/v1'}/chat/completions`, {
      method: 'POST',
      signal: attemptSignal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientOptions.apiKey}`,
        'X-Title': 'Briand',
        'x-enbox-usage-purpose': options.purpose ?? 'answer',
      },
      body: JSON.stringify({
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: options.maxTokens,
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        reasoning,
        ...(withJsonObject ? { response_format: { type: 'json_object' } } : {}),
        ...(options.tools?.length ? { tools: options.tools, tool_choice: 'auto' } : {}),
      }),
    });

  let response: Response;
  try {
    let activeJsonObject = useJsonObject;
    let activeReasoning: Record<string, unknown> = shouldDisableReasoning ? { enabled: false } : { effort, exclude };
    armIdle();
    response = await makeRequest(activeReasoning, activeJsonObject);
    if (!response.ok && response.status === 400 && shouldDisableReasoning) {
      await drainErrorAccounting(response, attemptSignal);
      activeReasoning = { effort, exclude };
      armIdle();
      response = await makeRequest(activeReasoning, activeJsonObject);
    }
    if (!response.ok && response.status === 400 && activeReasoning.effort && activeReasoning.effort !== 'low') {
      await drainErrorAccounting(response, attemptSignal);
      activeReasoning = { effort: 'low', exclude };
      armIdle();
      response = await makeRequest(activeReasoning, activeJsonObject);
    }
    if (!response.ok && response.status === 400 && activeJsonObject) {
      await drainErrorAccounting(response, attemptSignal);
      activeJsonObject = false;
      armIdle();
      response = await makeRequest(activeReasoning, false);
    }
  } catch (error) {
    clearIdle();
    signal.removeEventListener('abort', onParentAbort);
    if (error instanceof EntitlementError) throw error;
    if (idleFired && !signal.aborted) {
      throw new InferenceError('The model connection stalled. Please try again.', 504, 'INFERENCE_STALLED');
    }
    if (signal.aborted) {
      throw new InferenceError(
        options.signal?.aborted ? 'The request was stopped.' : 'The model took too long. Please try again.',
        408,
        options.signal?.aborted ? 'INFERENCE_ABORTED' : 'INFERENCE_TIMEOUT',
      );
    }
    throw new InferenceError('Unable to reach OpenRouter. Please try again.', 502, 'INFERENCE_UNREACHABLE');
  }

  if (!response.ok) {
    clearIdle();
    // Do not forward provider bodies: they may contain request content or credentials.
    await drainErrorAccounting(response, attemptSignal);
    signal.removeEventListener('abort', onParentAbort);
    const errors: Record<number, string> = {
      401: 'The server’s OpenRouter key was rejected.',
      402: 'The server’s OpenRouter account needs credits.',
      429: 'The model is busy. Please try again shortly.',
      400: 'The configured model rejected this request.',
      404: 'The configured model is unavailable.',
    };
    const statusCodes: Record<number, string> = {
      401: 'INFERENCE_AUTH_REJECTED',
      402: 'INFERENCE_CREDITS_REQUIRED',
      429: 'INFERENCE_RATE_LIMITED',
      400: 'INFERENCE_BAD_REQUEST',
      404: 'INFERENCE_MODEL_UNAVAILABLE',
    };
    throw new InferenceError(
      errors[response.status] ?? 'OpenRouter could not complete the request. Please try again.',
      response.status === 429 ? 429 : 502,
      statusCodes[response.status] ?? `INFERENCE_HTTP_${response.status}`,
    );
  }
  if (!response.body) {
    clearIdle();
    signal.removeEventListener('abort', onParentAbort);
    throw new InferenceError('The model returned an empty response.', 502, 'INFERENCE_EMPTY_BODY');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const result: Completion = {
    content: '',
    reasoningDetails: [],
    usage: zeroUsage(),
    toolCalls: [],
    finishReason: '',
    generationId: response.headers.get('X-Generation-Id') ?? undefined,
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
      throw new InferenceError('The model returned an invalid stream. Please retry.', 502, 'INFERENCE_STREAM_INVALID');
    }
    if (chunk.error) {
      throw new InferenceError('The model stopped unexpectedly. Please retry.', 502, 'INFERENCE_PROVIDER_ERROR');
    }
    if (typeof chunk.id === 'string') result.generationId = chunk.id;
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
            'INFERENCE_OVERSIZED_TOOL_CALL',
          );
        }
        calls.set(index, call);
      }
    }
  };

  const abortRead = new Promise<never>((_resolve, reject) => {
    if (attemptSignal.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    attemptSignal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  // Prevent unhandled rejection when stream completes normally before abort.
  abortRead.catch(() => {});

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
        throw new InferenceError('The model response exceeded the size limit.', 502, 'INFERENCE_RESPONSE_TOO_LARGE');
      }
      buffer += decoder.decode(value, { stream: true });
      // Normalize complete CRLF pairs after buffering so a split CRLF is preserved.
      buffer = buffer.replace(/\r\n/g, '\n');
      let separator: number;
      while ((separator = buffer.indexOf('\n\n')) !== -1) {
        consume(buffer.slice(0, separator));
        buffer = buffer.slice(separator + 2);
      }
    }
    clearIdle();
    if (!terminal && !result.finishReason) {
      throw new InferenceError(
        'The model connection ended before its answer was complete. Please retry.',
        502,
        'INFERENCE_STREAM_ENDED',
      );
    }
    if (result.finishReason === 'error' || result.finishReason === 'content_filter') {
      throw new InferenceError(
        'The model could not finish this answer. Please try rephrasing.',
        502,
        result.finishReason === 'content_filter' ? 'INFERENCE_CONTENT_FILTER' : 'INFERENCE_PROVIDER_ERROR',
      );
    }
    result.reasoningDetails = [...details.entries()].sort(([a], [b]) => a - b).map(([, value]) => value);
    result.toolCalls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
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
      throw new InferenceError('The model returned an incomplete tool request.', 502, 'INFERENCE_INCOMPLETE_TOOL_CALL');
    }
    return result;
  } catch (error) {
    if (error instanceof EntitlementError) throw error;
    const failure =
      idleFired && !signal.aborted
        ? new InferenceError('The model connection stalled. Please try again.', 504, 'INFERENCE_STALLED')
        : signal.aborted
          ? new InferenceError(
              options.signal?.aborted ? 'The request was stopped.' : 'The model took too long. Please try again.',
              408,
              options.signal?.aborted ? 'INFERENCE_ABORTED' : 'INFERENCE_TIMEOUT',
            )
          : error instanceof InferenceError
            ? error
            : new InferenceError(
                'The model connection was interrupted. Please try again.',
                502,
                'INFERENCE_INTERRUPTED',
              );
    failure.partialCompletion = {
      ...result,
      reasoningDetails: [...details.values()],
      toolCalls: [...calls.values()],
    };
    throw failure;
  } finally {
    clearIdle();
    signal.removeEventListener('abort', onParentAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
