import type { TraceUsage } from '@briand/shared/traces';

export type Usage = TraceUsage;

export const finite = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

export const zeroUsage = (): Usage => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });

export function usageOf(value: unknown): Usage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return zeroUsage();
  const raw = value as Record<string, unknown>;
  const promptTokens = finite(raw.prompt_tokens);
  const completionTokens = finite(raw.completion_tokens);
  const totalTokens = finite(raw.total_tokens) || promptTokens + completionTokens;
  const promptDetails =
    raw.prompt_tokens_details &&
    typeof raw.prompt_tokens_details === 'object' &&
    !Array.isArray(raw.prompt_tokens_details)
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : undefined;
  const validNonNegInt = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const cachedCandidates = [promptDetails?.cached_tokens, raw.cached_tokens, raw.prompt_cache_hit_tokens]
    .map(validNonNegInt)
    .filter((v): v is number => v !== undefined);
  const rawCached = cachedCandidates.find(v => v > 0) ?? cachedCandidates[0];
  const cachedPromptTokens = rawCached !== undefined ? Math.min(rawCached, Math.floor(promptTokens)) : undefined;
  const cost = typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0 ? raw.cost : undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

export function addUsage(total: Usage, part: Usage): Usage {
  return {
    promptTokens: total.promptTokens + part.promptTokens,
    completionTokens: total.completionTokens + part.completionTokens,
    totalTokens: total.totalTokens + part.totalTokens,
    ...(total.cachedPromptTokens !== undefined || part.cachedPromptTokens !== undefined
      ? { cachedPromptTokens: (total.cachedPromptTokens ?? 0) + (part.cachedPromptTokens ?? 0) }
      : {}),
    ...(total.cost !== undefined || part.cost !== undefined ? { cost: (total.cost ?? 0) + (part.cost ?? 0) } : {}),
  };
}

export function sumUsage(items: readonly (Usage | undefined)[]): Usage | undefined {
  let total: Usage | undefined;
  for (const part of items) {
    if (!part) continue;
    total = total ? addUsage(total, part) : { ...part };
  }
  return total;
}

export async function abortable<T>(operation: Promise<T>, signal?: AbortSignal, mapAbort?: () => unknown): Promise<T> {
  if (!signal) return operation;
  const reason = () => (mapAbort ? mapAbort() : signal.reason);
  if (signal.aborted) {
    void operation.catch(() => {});
    throw reason();
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(reason());
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** Bounds a binary ReadableStream by byte count and AbortSignal, cancelling upstream on overflow or abort. */
export function boundedStream(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  maxBytes: number,
  mapError: (err: unknown) => Error,
): ReadableStream<Uint8Array> {
  let total = 0;
  const out = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) controller.error(mapError(new Error('Stream exceeded size limit.')));
      else controller.enqueue(chunk);
    },
  });
  const abortCtrl = new AbortController();
  const onAbort = () => abortCtrl.abort(mapError(signal.reason));
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  source
    .pipeTo(out.writable, { signal: abortCtrl.signal, preventAbort: true })
    .catch(err => out.writable.abort(mapError(err)).catch(() => {}))
    .finally(() => signal.removeEventListener('abort', onAbort));
  return out.readable;
}

export interface ReadBoundedBodyOptions {
  maxBytes: number;
  missingBodyError?: () => Error;
  tooLargeError?: () => Error;
  mapAbort?: () => unknown;
}

function isReadBoundedBodyOptions(value: unknown): value is ReadBoundedBodyOptions {
  return Boolean(value && typeof value === 'object' && 'maxBytes' in value);
}

export function readBoundedBody(response: Response, options: ReadBoundedBodyOptions): Promise<string>;
export function readBoundedBody(
  response: Response,
  signal: AbortSignal | undefined,
  options: ReadBoundedBodyOptions,
): Promise<string>;
export async function readBoundedBody(
  response: Response,
  signalOrOptions: AbortSignal | ReadBoundedBodyOptions | undefined,
  maybeOptions?: ReadBoundedBodyOptions,
): Promise<string> {
  const signal = isReadBoundedBodyOptions(signalOrOptions) ? undefined : signalOrOptions;
  const options = isReadBoundedBodyOptions(signalOrOptions) ? signalOrOptions : maybeOptions!;
  if (!response.body) throw options.missingBodyError?.() ?? new Error('Missing response body.');
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
    void response.body.cancel().catch(() => {});
    throw options.tooLargeError?.() ?? new Error('Response exceeded size limit.');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw options.mapAbort ? options.mapAbort() : signal.reason;
      const part = signal ? await abortable(reader.read(), signal, options.mapAbort) : await reader.read();
      if (part.done) {
        text += decoder.decode();
        break;
      }
      bytes += part.value.byteLength;
      if (bytes > options.maxBytes) {
        throw options.tooLargeError?.() ?? new Error('Response exceeded size limit.');
      }
      text += decoder.decode(part.value, { stream: true });
    }
    return text;
  } finally {
    signal?.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}

export function readBoundedJson<T = unknown>(response: Response, options: ReadBoundedBodyOptions): Promise<T>;
export function readBoundedJson<T = unknown>(
  response: Response,
  signal: AbortSignal | undefined,
  options: ReadBoundedBodyOptions,
): Promise<T>;
export async function readBoundedJson<T = unknown>(
  response: Response,
  signalOrOptions: AbortSignal | ReadBoundedBodyOptions | undefined,
  maybeOptions?: ReadBoundedBodyOptions,
): Promise<T> {
  const text = isReadBoundedBodyOptions(signalOrOptions)
    ? await readBoundedBody(response, signalOrOptions)
    : await readBoundedBody(response, signalOrOptions, maybeOptions!);
  return JSON.parse(text) as T;
}
