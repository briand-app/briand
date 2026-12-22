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
  const cost = typeof raw.cost === 'number' && Number.isFinite(raw.cost) && raw.cost >= 0 ? raw.cost : undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cost !== undefined ? { cost } : {}),
  };
}

export function addUsage(total: Usage, part: Usage): Usage {
  return {
    promptTokens: total.promptTokens + part.promptTokens,
    completionTokens: total.completionTokens + part.completionTokens,
    totalTokens: total.totalTokens + part.totalTokens,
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

export async function abortable<T>(operation: Promise<T>, signal: AbortSignal, mapAbort?: () => unknown): Promise<T> {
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

export interface ReadBoundedBodyOptions {
  maxBytes: number;
  missingBodyError?: () => Error;
  tooLargeError?: () => Error;
  mapAbort?: () => unknown;
}

export async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
  options: ReadBoundedBodyOptions,
): Promise<string> {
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
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      if (signal.aborted) throw options.mapAbort ? options.mapAbort() : signal.reason;
      const part = await abortable(reader.read(), signal, options.mapAbort);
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
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}

export async function readBoundedJson<T = unknown>(
  response: Response,
  signal: AbortSignal,
  options: ReadBoundedBodyOptions,
): Promise<T> {
  return JSON.parse(await readBoundedBody(response, signal, options)) as T;
}
