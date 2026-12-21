import { AsyncLocalStorage } from 'node:async_hooks';
import { isLosslessNumber, parse as parseLossless } from 'lossless-json';

export type UsagePurpose = 'answer' | 'specialist' | 'safety' | 'memory' | 'web-search' | 'media' | 'speech';
export interface UsageScope {
  accountId: string;
  operationId: string;
  purpose: UsagePurpose;
}
const scopes = new AsyncLocalStorage<UsageScope>();
export function currentUsageScope(): Readonly<UsageScope> | undefined {
  return scopes.getStore();
}
export function withUsageScope<T>(scope: UsageScope, operation: () => T): T {
  if (!scope.accountId || !scope.operationId)
    throw new Error('An authenticated account and operation are required for usage tracking.');
  return scopes.run({ ...scope }, operation);
}
type Status = 'completed' | 'failed' | 'cancelled' | 'unknown';
export interface UsageUpdate {
  generationId?: string;
  actualModel?: string;
  provider?: string;
  usage?: unknown;
  providerStats?: unknown;
  reportedCostDecimal?: string;
  receivedAt?: string;
  httpStatus?: number;
}
export interface UsageLedgerSink {
  begin(input: {
    accountId: string;
    operationId: string;
    purpose: string;
    requestedModel: string;
    streaming: boolean;
    startedAt?: string;
  }): string;
  update(id: string, value: UsageUpdate): void;
  finish(id: string, value: UsageUpdate & { status: Status }): void;
  listPendingReconciliation(
    limit?: number,
    now?: string,
  ): {
    id: string;
    generationId: string;
    startedAt: string;
    reconcileAttempts: number;
    accountId: string;
    operationId: string;
  }[];
  markReconciled(id: string, update: UsageUpdate): void;
  deferReconciliation(id: string, nextAttemptAt: string | null, errorCode: string): void;
}
export interface UsageMeterOptions {
  ledger: UsageLedgerSink;
  apiKey: string;
  fetch?: typeof fetch;
  now?: () => number;
  reconcileIntervalMs?: number;
  reconcileTimeoutMs?: number;
  closeTimeoutMs?: number;
  /** Static diagnostic codes only; never receives request or response content. */
  onDiagnostic?: (code: string) => void;
  /** Optional pre-dispatch hook: enforce entitlements or supply a per-account OpenRouter sub-key. */
  beforeDispatch?: (
    scope: UsageScope,
  ) => { apiKey?: string; release?: () => void } | void | Promise<{ apiKey?: string; release?: () => void } | void>;
  /** Called after an attempt settles in the ledger. */
  onAttemptSettled?: (scope: UsageScope) => void;
}
const purposes = new Set<UsagePurpose>(['answer', 'specialist', 'safety', 'memory', 'web-search', 'media', 'speech']);
const MAX_FRAME_BYTES = 262_144;
const MAX_JSON_BYTES = 1_048_576;
const numeric = (value: unknown): number | undefined => {
  const number = isLosslessNumber(value) ? Number(value.value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(number) ? number : undefined;
};
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && !isLosslessNumber(value);
const generation = (value: unknown) =>
  typeof value === 'string' && value.length <= 256 && /^gen-[0-9A-Za-z_-]+$/.test(value) ? value : undefined;
function decimal(value: unknown): string | undefined {
  const text = isLosslessNumber(value) ? value.value : typeof value === 'string' ? value : undefined;
  return text &&
    text.length <= 128 &&
    /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/.test(text) &&
    Number.isFinite(Number(text))
    ? text
    : undefined;
}
/** Keep reported numerical details, not prompt-like provider extension fields. */
export function projectUsage(value: unknown): unknown {
  let nodes = 0;
  const visit = (item: unknown, key: string, depth: number): unknown => {
    if (++nodes > 400 || depth > 7) return undefined;
    if (item === null || typeof item === 'boolean') return item;
    if (/cost|discount|credits/.test(key)) {
      const exact = decimal(item);
      if (exact !== undefined) return exact;
    }
    const number = numeric(item);
    if (number !== undefined) return number;
    if (Array.isArray(item))
      return item
        .slice(0, 32)
        .map(child => visit(child, key, depth + 1))
        .filter(child => child !== undefined);
    if (!record(item)) return undefined;
    const result: Record<string, unknown> = Object.create(null);
    for (const [name, child] of Object.entries(item).slice(0, 100))
      if (/^[a-z][a-z0-9_]{0,80}$/i.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name)) {
        const projected = visit(child, name, depth + 1);
        if (projected !== undefined) result[name] = projected;
      }
    return result;
  };
  return record(value) ? visit(value, 'usage', 0) : undefined;
}
function statsOf(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const key of [
    'id',
    'model',
    'provider_name',
    'provider',
    'created_at',
    'api_type',
    'finish_reason',
    'native_finish_reason',
    'web_search_engine',
    'service_tier',
    'data_region',
    'request_id',
    'upstream_id',
  ]) {
    if (typeof value[key] === 'string' && (value[key] as string).length <= 256) result[key] = value[key];
  }
  for (const [key, item] of Object.entries(value))
    if (
      /^(?:native_tokens_|tokens_|num_|latency$|generation_time$|moderation_latency$|created$|cancelled$|is_byok$|streamed$|cache_discount$|total_cost$|upstream_inference_cost$|usage$)/.test(
        key,
      )
    ) {
      if (item === null || typeof item === 'boolean') result[key] = item;
      else if (/cost|discount|^usage$/.test(key) && decimal(item) !== undefined) result[key] = decimal(item);
      else if (numeric(item) !== undefined) result[key] = numeric(item);
    }
  return result;
}
type AttemptState = { id: string; done: Promise<void>; stop: () => void };
async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    throw signal.reason;
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** One row per real HTTP dispatch. Provider calls remain usable with their
 * normal parsers; this bounded observer records only accounting metadata. */
export class UsageMeter {
  private readonly baseFetch: typeof fetch;
  private readonly now: () => number;
  private active = new Set<AttemptState>();
  private timer?: ReturnType<typeof setInterval>;
  private speechReconcileTimer?: ReturnType<typeof setTimeout>;
  private reconciling?: Promise<void>;
  private reconcileAbort?: AbortController;
  private closed = false;
  private acceptingObservations = true;
  constructor(private readonly options: UsageMeterOptions) {
    this.baseFetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }
  private diagnostic(code: string) {
    try {
      this.options.onDiagnostic?.(code);
    } catch {}
  }
  private write(operation: () => void) {
    if (!this.acceptingObservations) return;
    try {
      operation();
    } catch {
      this.diagnostic('usage-ledger-write-failed');
    }
  }
  readonly fetch: typeof fetch = async (input, init) => {
    if (this.closed) throw new Error('Usage tracking is closed.');
    const scope = scopes.getStore() ?? {
      accountId: 'system:unscoped',
      operationId: `unscoped-${this.now()}`,
      purpose: 'safety' as UsagePurpose,
    };
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const suppliedPurpose = headers.get('x-enbox-usage-purpose') as UsagePurpose | null;
    const purpose = suppliedPurpose && purposes.has(suppliedPurpose) ? suppliedPurpose : scope.purpose;
    const stage = headers.get('x-enbox-usage-stage');
    headers.delete('x-enbox-usage-purpose');
    headers.delete('x-enbox-usage-stage');
    let requestedModel = 'unknown',
      streaming = false;
    if (typeof init?.body === 'string')
      try {
        const request = JSON.parse(init.body);
        if (typeof request.model === 'string') requestedModel = request.model.slice(0, 200);
        streaming = request.stream === true;
      } catch {}
    const userSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    userSignal?.throwIfAborted();
    let releaseDispatch: (() => void) | undefined;
    const releaseOnce = () => {
      if (!releaseDispatch) return;
      const fn = releaseDispatch;
      releaseDispatch = undefined;
      try {
        fn();
      } catch {}
    };
    if (this.options.beforeDispatch) {
      const dispatchOverride = await this.options.beforeDispatch(scope);
      if (dispatchOverride?.apiKey) headers.set('Authorization', `Bearer ${dispatchOverride.apiKey}`);
      if (dispatchOverride?.release) releaseDispatch = dispatchOverride.release;
    }
    // Unlike subsequent observation writes, this must succeed before networking.
    let id: string;
    try {
      id = this.options.ledger.begin({
        accountId: scope.accountId,
        operationId: scope.operationId,
        purpose,
        requestedModel,
        streaming,
        startedAt: new Date(this.now()).toISOString(),
      });
    } catch (error) {
      releaseOnce();
      throw error;
    }
    const controller = new AbortController();
    const signal = userSignal ? AbortSignal.any([userSignal, controller.signal]) : controller.signal;
    let resolveDone!: () => void;
    const done = new Promise<void>(resolve => {
      resolveDone = resolve;
    });
    let finished = false,
      dispatchSettled = false,
      sawUsage = false,
      sawError = false,
      sawTerminal = false,
      binaryAudio = false,
      httpStatus: number | undefined,
      finalStatus: Status | undefined;
    let firstGeneration: string | undefined,
      generationConflict = false;
    let flushObservation = () => {};
    let bodyReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let lastMetadata = '';
    const state: AttemptState = {
      id,
      done,
      stop: () => {
        controller.abort();
        void bodyReader?.cancel().catch(() => {});
        finish('unknown');
      },
    };
    const release = () => {
      if (finished && dispatchSettled) {
        this.active.delete(state);
        resolveDone();
      }
    };
    const finish = (status: Status) => {
      if (finished) {
        release();
        return;
      }
      finished = true;
      signal.removeEventListener('abort', onAbort);
      finalStatus =
        generationConflict || (status === 'completed' && !sawUsage && !(binaryAudio && firstGeneration))
          ? 'unknown'
          : status;
      this.write(() =>
        this.options.ledger.finish(id, {
          status: finalStatus!,
          ...(httpStatus ? { httpStatus } : {}),
          receivedAt: new Date(this.now()).toISOString(),
        }),
      );
      releaseOnce();
      if (this.timer && !this.closed && binaryAudio && firstGeneration && !this.speechReconcileTimer) {
        this.speechReconcileTimer = setTimeout(() => {
          this.speechReconcileTimer = undefined;
          void this.reconcileOnce();
        }, 2_000);
        this.speechReconcileTimer.unref();
      }
      try {
        this.options.onAttemptSettled?.(scope);
      } catch {}
      release();
    };
    const onAbort = () => {
      flushObservation();
      finish(userSignal?.aborted ? 'cancelled' : 'unknown');
      void bodyReader?.cancel().catch(() => {});
      try {
        bodyController?.error(signal.reason);
      } catch {}
    };
    this.active.add(state);
    signal.addEventListener('abort', onAbort, { once: true });
    const identify = (value: unknown) => {
      const next = generation(value);
      if (!next) return undefined;
      if (firstGeneration && firstGeneration !== next) {
        generationConflict = true;
        this.write(() => this.options.ledger.update(id, { providerStats: { generation_id_conflict: true } }));
        return undefined;
      }
      firstGeneration = next;
      return next;
    };
    if (stage && /^(?:input|context|tool|tool-result|output|memory)$/.test(stage))
      this.write(() => this.options.ledger.update(id, { providerStats: { safety_stage: stage } }));
    const observe = (raw: string) => {
      let body: unknown;
      try {
        body = parseLossless(raw);
      } catch {
        return;
      }
      if (!record(body)) return;
      if (body.error) sawError = true;
      const update: UsageUpdate = {};
      const observedId = identify(body.id);
      if (observedId) update.generationId = observedId;
      if (typeof body.model === 'string') update.actualModel = body.model.slice(0, 200);
      if (record(body.usage)) {
        sawUsage = true;
        update.usage = projectUsage(body.usage);
        const exact = decimal(body.usage.cost);
        if (exact !== undefined) update.reportedCostDecimal = exact;
      }
      const stats: Record<string, unknown> = {};
      const created = numeric(body.created);
      if (created !== undefined) stats.created = created;
      if (typeof body.provider === 'string') stats.provider_name = body.provider.slice(0, 200);
      for (const key of [
        'provider_name',
        'system_fingerprint',
        'service_tier',
        'created_at',
        'request_id',
        'data_region',
      ])
        if (typeof body[key] === 'string') stats[key] = (body[key] as string).slice(0, 200);
      const choice = Array.isArray(body.choices) && record(body.choices[0]) ? body.choices[0] : undefined;
      if (choice && typeof choice.finish_reason === 'string') {
        stats.finish_reason = choice.finish_reason.slice(0, 80);
        if (choice.finish_reason === 'error' || choice.finish_reason === 'content_filter') sawError = true;
      }
      if (Object.keys(stats).length) update.providerStats = stats;
      const fingerprint = JSON.stringify(update);
      if (fingerprint === '{}' || fingerprint === lastMetadata) return;
      lastMetadata = fingerprint;
      this.write(() => this.options.ledger.update(id, { ...update, receivedAt: new Date(this.now()).toISOString() }));
      if (finished && observedId)
        this.write(() => this.options.ledger.finish(id, { status: finalStatus ?? 'unknown' }));
    };
    try {
      const response = await this.baseFetch(input, { ...init, headers, signal });
      httpStatus = response.status;
      const headerId = identify(response.headers.get('x-generation-id'));
      this.write(() =>
        this.options.ledger.update(id, {
          httpStatus,
          provider: 'openrouter',
          ...(headerId ? { generationId: headerId } : {}),
        }),
      );
      if (finished && headerId) this.write(() => this.options.ledger.finish(id, { status: finalStatus ?? 'unknown' }));
      dispatchSettled = true;
      release();
      if (!response.ok) sawError = true;
      if (!response.body) {
        finish(sawError ? 'failed' : 'unknown');
        return response;
      }
      bodyReader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '',
        discardingFrame = false,
        jsonBytes = 0,
        jsonOversized = false,
        jsonHead = '',
        jsonTail = '';
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      binaryAudio = response.ok && contentType.startsWith('audio/');
      const sse =
        !binaryAudio &&
        (contentType.includes('text/event-stream') || (response.ok && !contentType.includes('json') && streaming));
      const consumeFrame = (frame: string) => {
        const data = frame
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
          .join('\n');
        if (data === '[DONE]') {
          sawTerminal = true;
          return;
        }
        if (data) observe(data);
      };
      const observeOversizedJson = () => {
        const parts: string[] = [];
        for (const key of ['id', 'model', 'provider', 'provider_name'] as const) {
          const m =
            new RegExp(`"${key}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`).exec(jsonHead) ||
            new RegExp(`"${key}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`).exec(jsonTail);
          if (m) parts.push(`${JSON.stringify(key)}:${m[1]}`);
        }
        const finishMatch = /"finish_reason"\s*:\s*("(?:\\.|[^"\\])*")/.exec(jsonTail);
        if (finishMatch) parts.push(`"choices":[{"finish_reason":${finishMatch[1]}}]`);
        const usageIndex = jsonTail.lastIndexOf('"usage"');
        if (usageIndex >= 0) {
          const braceStart = jsonTail.indexOf('{', usageIndex);
          if (braceStart >= 0) {
            let depth = 0,
              inStr = false,
              esc = false,
              end = -1;
            for (let i = braceStart; i < jsonTail.length; i++) {
              const ch = jsonTail[i];
              if (inStr) {
                if (esc) esc = false;
                else if (ch === '\\') esc = true;
                else if (ch === '"') inStr = false;
              } else if (ch === '"') inStr = true;
              else if (ch === '{') depth++;
              else if (ch === '}' && --depth === 0) {
                end = i;
                break;
              }
            }
            if (end > braceStart) parts.push(`"usage":${jsonTail.slice(braceStart, end + 1)}`);
          }
        }
        if (parts.length) observe(`{${parts.join(',')}}`);
      };
      const feed = (bytes: Uint8Array | undefined, final = false) => {
        if (binaryAudio) return;
        const decoded = decoder.decode(bytes, { stream: !final });
        if (!sse) {
          jsonBytes += bytes?.byteLength ?? 0;
          if (!jsonOversized && jsonBytes <= MAX_JSON_BYTES) {
            pending += decoded;
          } else {
            if (!jsonOversized) {
              jsonOversized = true;
              jsonHead = pending.slice(0, 4096);
              jsonTail = pending.slice(-16_384);
              pending = '';
            }
            if (decoded) {
              if (jsonHead.length < 4096) jsonHead += decoded.slice(0, 4096 - jsonHead.length);
              const combined = jsonTail + decoded;
              jsonTail = combined.length > 16_384 ? combined.slice(-16_384) : combined;
            }
          }
          if (final) {
            if (jsonOversized) observeOversizedJson();
            else if (pending.trim()) observe(pending);
          }
          return;
        }
        // Process small slices so one huge provider chunk cannot create an
        // unbounded observation buffer. Oversized content frames are skipped.
        for (let offset = 0; offset < decoded.length; offset += 16_384) {
          pending += decoded.slice(offset, offset + 16_384);
          pending = pending.replace(/\r\n/g, '\n');
          let separator: number;
          while ((separator = pending.indexOf('\n\n')) >= 0) {
            const frame = pending.slice(0, separator);
            pending = pending.slice(separator + 2);
            if (!discardingFrame && frame.length <= MAX_FRAME_BYTES) consumeFrame(frame);
            discardingFrame = false;
          }
          if (pending.length > MAX_FRAME_BYTES) {
            discardingFrame = true;
            pending = pending.slice(-2);
          }
        }
        if (final && pending.trim() && !discardingFrame) consumeFrame(pending);
        if (final) pending = '';
      };
      flushObservation = () => feed(undefined, true);
      const observed = new ReadableStream<Uint8Array>({
        start(value) {
          bodyController = value;
        },
        pull: async value => {
          try {
            const part = await bodyReader!.read();
            feed(part.value, part.done);
            if (part.done) {
              finish(sawError ? 'failed' : sse && !sawTerminal ? 'unknown' : 'completed');
              value.close();
              bodyReader?.releaseLock();
            } else value.enqueue(part.value);
          } catch (error) {
            flushObservation();
            finish(userSignal?.aborted ? 'cancelled' : 'failed');
            try {
              value.error(error);
            } catch {}
            try {
              bodyReader?.releaseLock();
            } catch {}
          }
        },
        cancel: async reason => {
          flushObservation();
          finish(
            userSignal?.aborted ? 'cancelled' : sawError ? 'failed' : sawTerminal && sawUsage ? 'completed' : 'unknown',
          );
          await bodyReader?.cancel(reason).catch(() => {});
          try {
            bodyReader?.releaseLock();
          } catch {}
        },
      });
      if (signal.aborted) onAbort();
      return new Response(observed, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      dispatchSettled = true;
      finish(userSignal?.aborted ? 'cancelled' : 'failed');
      throw error;
    }
  };
  start() {
    if (this.closed || this.timer) return;
    this.timer = setInterval(() => {
      void this.reconcileOnce();
    }, this.options.reconcileIntervalMs ?? 30_000);
    this.timer.unref();
    void this.reconcileOnce();
  }
  reconcileOnce(): Promise<void> {
    if (this.closed || !this.options.apiKey) return Promise.resolve();
    if (this.reconciling) return this.reconciling;
    const run = (async () => {
      let pending: ReturnType<UsageLedgerSink['listPendingReconciliation']>;
      try {
        pending = this.options.ledger.listPendingReconciliation(25, new Date(this.now()).toISOString());
      } catch {
        this.diagnostic('usage-reconciliation-read-failed');
        return;
      }
      for (const item of pending) {
        if (this.closed) break;
        const controller = new AbortController();
        this.reconcileAbort = controller;
        const signal = AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(this.options.reconcileTimeoutMs ?? 10_000),
        ]);
        try {
          if (!generation(item.generationId)) {
            this.options.ledger.deferReconciliation(item.id, null, 'invalid-generation-id');
            continue;
          }
          const response = await abortable(
            this.baseFetch('https://openrouter.ai/api/v1/generation?id=' + encodeURIComponent(item.generationId), {
              method: 'GET',
              redirect: 'error',
              headers: { Authorization: `Bearer ${this.options.apiKey}` },
              signal,
            }),
            signal,
          );
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error('http-' + response.status);
          }
          if (!response.body) throw new Error('empty-body');
          const reader = response.body.getReader();
          const chunks: string[] = [];
          const decoder = new TextDecoder();
          let size = 0;
          try {
            while (true) {
              const part = await abortable(reader.read(), signal);
              size += part.value?.byteLength ?? 0;
              if (size > MAX_FRAME_BYTES) throw new Error('metadata-too-large');
              chunks.push(decoder.decode(part.value, { stream: !part.done }));
              if (part.done) break;
            }
          } finally {
            void reader.cancel().catch(() => {});
            try {
              reader.releaseLock();
            } catch {}
          }
          const body = parseLossless(chunks.join(''));
          if (!record(body) || !record(body.data) || body.data.id !== item.generationId)
            throw new Error('invalid-metadata');
          const data = body.data;
          const cost = decimal(data.total_cost);
          if (cost === undefined) throw new Error('cost-pending');
          const terminalReason = [data.finish_reason, data.native_finish_reason].some(
            reason => typeof reason === 'string' && !!reason.trim(),
          );
          const generationTime = numeric(data.generation_time);
          const latency = numeric(data.latency);
          const cancelledSettled = data.cancelled === true && generationTime !== undefined && generationTime >= 0;
          const isSpeechApi =
            data.api_type === 'tts' ||
            data.api_type === 'stt' ||
            data.api_type === 'speech' ||
            data.api_type === 'audio' ||
            item.generationId.startsWith('gen-tts-');
          const speechSettled =
            isSpeechApi &&
            ((generationTime !== undefined && generationTime >= 0) ||
              (latency !== undefined && latency >= 0 && Number(cost) > 0));
          const standardSettled =
            (terminalReason || cancelledSettled) && generationTime !== undefined && generationTime >= 0;
          if (!standardSettled && !speechSettled) throw new Error('generation-pending');
          const usage: Record<string, unknown> = {};
          for (const [target, key] of [
            ['prompt_tokens', 'native_tokens_prompt'],
            ['completion_tokens', 'native_tokens_completion'],
          ] as const) {
            const amount = numeric(data[key]);
            if (amount !== undefined) usage[target] = amount;
          }
          if (numeric(data.native_tokens_cached) !== undefined)
            usage.prompt_tokens_details = { cached_tokens: numeric(data.native_tokens_cached) };
          if (numeric(data.native_tokens_reasoning) !== undefined)
            usage.completion_tokens_details = { reasoning_tokens: numeric(data.native_tokens_reasoning) };
          this.options.ledger.markReconciled(item.id, {
            generationId: item.generationId,
            reportedCostDecimal: cost,
            providerStats: statsOf(data),
            ...(Object.keys(usage).length ? { usage } : {}),
            ...(typeof data.model === 'string' ? { actualModel: data.model.slice(0, 200) } : {}),
            provider: 'openrouter',
            receivedAt: new Date(this.now()).toISOString(),
          });
        } catch (error) {
          if (this.closed) break;
          const code =
            error instanceof Error &&
            /^(?:http-\d{3}|empty-body|metadata-too-large|invalid-metadata|cost-pending|generation-pending)$/.test(
              error.message,
            )
              ? error.message
              : 'reconciliation-unavailable';
          const attempts = item.reconcileAttempts + 1;
          this.write(() =>
            this.options.ledger.deferReconciliation(
              item.id,
              attempts >= 10
                ? null
                : new Date(this.now() + Math.min(3_600_000, 5000 * 2 ** Math.min(attempts, 10))).toISOString(),
              code,
            ),
          );
        } finally {
          if (this.reconcileAbort === controller) this.reconcileAbort = undefined;
        }
      }
    })();
    this.reconciling = run.finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }
  async drain() {
    await Promise.allSettled([...this.active].map(item => item.done));
    if (this.reconciling) await this.reconciling;
  }
  async close() {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.speechReconcileTimer) clearTimeout(this.speechReconcileTimer);
    this.speechReconcileTimer = undefined;
    this.reconcileAbort?.abort();
    for (const item of [...this.active]) item.stop();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.drain(),
        new Promise<void>(resolve => {
          timeout = setTimeout(() => {
            this.diagnostic('usage-drain-timeout');
            resolve();
          }, this.options.closeTimeoutMs ?? 1000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
      this.acceptingObservations = false;
      this.active.clear();
    }
  }
}
