import { AsyncLocalStorage } from 'node:async_hooks';
import { isRecord } from '@briand/shared/record-schema';
import type { UsageUpdate } from '@briand/shared/usage';
import { abortable, readBoundedJson } from './openrouter-http.js';
import { usdToMicros } from './usage-ledger.js';

export type UsagePurpose = 'answer' | 'specialist' | 'safety' | 'memory' | 'web-search' | 'media' | 'speech';
export interface UsageScope {
  accountId: string;
  operationId: string;
  purpose: UsagePurpose;
}

const scopes = new AsyncLocalStorage<UsageScope>();
export const currentUsageScope = (): Readonly<UsageScope> | undefined => scopes.getStore();
export function withUsageScope<T>(scope: UsageScope, operation: () => T): T {
  if (!scope.accountId || !scope.operationId)
    throw new Error('An authenticated account and operation are required for usage tracking.');
  return scopes.run({ ...scope }, operation);
}

type Status = 'completed' | 'failed' | 'cancelled' | 'unknown';
export type { UsageUpdate };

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
  listUnpricedGenerations?(limit?: number): { id: string; generationId: string }[];
}

export interface UsageMeterOptions {
  ledger: UsageLedgerSink;
  apiKey: string;
  fetch?: typeof fetch;
  now?: () => number;
  reconcileIntervalMs?: number;
  reconcileTimeoutMs?: number;
  closeTimeoutMs?: number;
  onDiagnostic?: (code: string) => void;
  beforeDispatch?: (
    scope: UsageScope,
  ) => { apiKey?: string; release?: () => void } | void | Promise<{ apiKey?: string; release?: () => void } | void>;
  onAttemptSettled?: (scope: UsageScope) => void;
}

const PURPOSES = new Set<UsagePurpose>(['answer', 'specialist', 'safety', 'memory', 'web-search', 'media', 'speech']);
const MAX_FRAME_BYTES = 262_144;
const MAX_JSON_BYTES = 20 * 1024 * 1024;
const generation = (v: unknown) =>
  typeof v === 'string' && v.length <= 256 && /^gen-[0-9A-Za-z_-]+$/.test(v) ? v : undefined;
const count = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const finiteNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** One row per real HTTP dispatch. Provider calls remain usable with their
 * normal parsers; this bounded observer records only accounting metadata. */
export class UsageMeter {
  private readonly baseFetch: typeof fetch;
  private readonly now: () => number;
  private readonly active = new Set<{ done: Promise<void>; stop: () => void }>();
  private readonly costRetries = new Map<string, { attempts: number; nextAt: number }>();
  private timer?: ReturnType<typeof setInterval>;
  private speechCostTimer?: ReturnType<typeof setTimeout>;
  private reconciling?: Promise<void>;
  private reconcileAbort?: AbortController;
  private closed = false;
  private acceptingObservations = true;

  constructor(private readonly options: UsageMeterOptions) {
    this.baseFetch = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private write(operation: () => void) {
    if (!this.acceptingObservations) return;
    try {
      operation();
    } catch {
      try {
        this.options.onDiagnostic?.('usage-ledger-write-failed');
      } catch {}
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
    const supplied = headers.get('x-enbox-usage-purpose') as UsagePurpose | null;
    const purpose = supplied && PURPOSES.has(supplied) ? supplied : scope.purpose;
    headers.delete('x-enbox-usage-purpose');
    headers.delete('x-enbox-usage-stage');

    let requestedModel = 'unknown';
    let streaming = false;
    if (typeof init?.body === 'string') {
      try {
        const req = JSON.parse(init.body);
        if (typeof req.model === 'string') requestedModel = req.model.slice(0, 200);
        streaming = req.stream === true;
      } catch {}
    }

    const userSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    userSignal?.throwIfAborted();

    let releaseDispatch: (() => void) | undefined;
    const releaseOnce = () => {
      const fn = releaseDispatch;
      releaseDispatch = undefined;
      try {
        fn?.();
      } catch {}
    };
    if (this.options.beforeDispatch) {
      const override = await this.options.beforeDispatch(scope);
      if (override?.apiKey) headers.set('Authorization', `Bearer ${override.apiKey}`);
      if (override?.release) releaseDispatch = override.release;
    }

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

    let finished = false;
    let dispatchSettled = false;
    let sawUsage = false;
    let sawError = false;
    let sawTerminal = false;
    let binaryAudio = false;
    let httpStatus: number | undefined;
    let firstGeneration: string | undefined;
    let generationConflict = false;
    let lastMetadata = '';
    let flush = () => {};
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let bodyCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;

    const release = () => {
      if (finished && dispatchSettled) {
        this.active.delete(state);
        resolveDone();
      }
    };
    const finish = (status: Status) => {
      if (finished) return release();
      finished = true;
      signal.removeEventListener('abort', onAbort);
      const finalStatus: Status =
        generationConflict || (status === 'completed' && !sawUsage && !(binaryAudio && firstGeneration))
          ? 'unknown'
          : status;
      this.write(() =>
        this.options.ledger.finish(id, {
          status: finalStatus,
          ...(httpStatus ? { httpStatus } : {}),
          receivedAt: new Date(this.now()).toISOString(),
        }),
      );
      releaseOnce();
      if (this.timer && !this.closed && binaryAudio && firstGeneration && !this.speechCostTimer) {
        this.speechCostTimer = setTimeout(() => {
          this.speechCostTimer = undefined;
          void this.reconcileOnce();
        }, 2_000);
        this.speechCostTimer.unref();
      }
      try {
        this.options.onAttemptSettled?.(scope);
      } catch {}
      release();
    };
    const onAbort = () => {
      flush();
      finish(userSignal?.aborted ? 'cancelled' : 'unknown');
      void reader?.cancel().catch(() => {});
      try {
        bodyCtrl?.error(signal.reason);
      } catch {}
    };
    const state = {
      done,
      stop: () => {
        controller.abort();
        void reader?.cancel().catch(() => {});
        finish('unknown');
      },
    };
    this.active.add(state);
    signal.addEventListener('abort', onAbort, { once: true });

    const identify = (value: unknown) => {
      const next = generation(value);
      if (!next) return undefined;
      if (firstGeneration && firstGeneration !== next) {
        generationConflict = true;
        return undefined;
      }
      return (firstGeneration = next);
    };

    const observe = (raw: string) => {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return;
      }
      if (!isRecord(body)) return;
      if (body.error) sawError = true;
      const update: UsageUpdate = {};
      const observedId = identify(body.id);
      if (observedId) update.generationId = observedId;
      if (typeof body.model === 'string') update.actualModel = body.model.slice(0, 200);
      if (isRecord(body.usage)) {
        sawUsage = true;
        const inputTokens = count(body.usage.prompt_tokens) ?? count(body.usage.input_tokens);
        const outputTokens = count(body.usage.completion_tokens) ?? count(body.usage.output_tokens);
        const costMicros = usdToMicros(body.usage.cost);
        if (inputTokens !== undefined) update.inputTokens = inputTokens;
        if (outputTokens !== undefined) update.outputTokens = outputTokens;
        if (costMicros !== null) update.costMicros = costMicros;
      }
      const choice = Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0] : undefined;
      if (choice?.finish_reason === 'error' || choice?.finish_reason === 'content_filter') sawError = true;
      const fp = JSON.stringify(update);
      if (fp === '{}' || fp === lastMetadata) return;
      lastMetadata = fp;
      this.write(() => this.options.ledger.update(id, { ...update, receivedAt: new Date(this.now()).toISOString() }));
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
      dispatchSettled = true;
      release();
      if (!response.ok) sawError = true;
      if (!response.body) {
        finish(sawError ? 'failed' : 'unknown');
        return response;
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      let discarding = false;
      let jsonBytes = 0;
      let jsonOversized = false;
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      binaryAudio = response.ok && contentType.startsWith('audio/');
      const sse =
        !binaryAudio &&
        (contentType.includes('text/event-stream') || (response.ok && !contentType.includes('json') && streaming));

      const consumeFrame = (frame: string) => {
        const data = frame
          .split('\n')
          .filter(l => l.startsWith('data:'))
          .map(l => l.slice(5).trimStart())
          .join('\n');
        if (data === '[DONE]') sawTerminal = true;
        else if (data) observe(data);
      };
      const feed = (bytes: Uint8Array | undefined, final = false) => {
        if (binaryAudio) return;
        const decoded = decoder.decode(bytes, { stream: !final });
        if (!sse) {
          jsonBytes += bytes?.byteLength ?? 0;
          if (!jsonOversized && jsonBytes <= MAX_JSON_BYTES) pending += decoded;
          else if (!jsonOversized) (jsonOversized = true), (pending = '');
          if (final && !jsonOversized && pending.trim()) observe(pending);
          return;
        }
        for (let offset = 0; offset < decoded.length; offset += 16_384) {
          pending = (pending + decoded.slice(offset, offset + 16_384)).replace(/\r\n/g, '\n');
          let sep: number;
          while ((sep = pending.indexOf('\n\n')) >= 0) {
            const frame = pending.slice(0, sep);
            pending = pending.slice(sep + 2);
            if (!discarding && frame.length <= MAX_FRAME_BYTES) consumeFrame(frame);
            discarding = false;
          }
          if (pending.length > MAX_FRAME_BYTES) (discarding = true), (pending = pending.slice(-2));
        }
        if (final && pending.trim() && !discarding) consumeFrame(pending);
        if (final) pending = '';
      };
      flush = () => feed(undefined, true);
      const unlock = () => {
        try {
          reader?.releaseLock();
        } catch {}
      };

      const observed = new ReadableStream<Uint8Array>({
        start: ctrl => {
          bodyCtrl = ctrl;
        },
        pull: async ctrl => {
          try {
            const part = await reader!.read();
            feed(part.value, part.done);
            if (part.done) {
              finish(sawError ? 'failed' : sse && !sawTerminal ? 'unknown' : 'completed');
              ctrl.close();
              unlock();
            } else ctrl.enqueue(part.value);
          } catch (error) {
            flush();
            finish(userSignal?.aborted ? 'cancelled' : 'failed');
            try {
              ctrl.error(error);
            } catch {}
            unlock();
          }
        },
        cancel: async reason => {
          flush();
          finish(
            userSignal?.aborted ? 'cancelled' : sawError ? 'failed' : sawTerminal && sawUsage ? 'completed' : 'unknown',
          );
          await reader?.cancel(reason).catch(() => {});
          unlock();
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
    this.timer = setInterval(() => void this.reconcileOnce(), this.options.reconcileIntervalMs ?? 30_000);
    this.timer.unref();
    void this.reconcileOnce();
  }

  /** Fetches OpenRouter generation cost for binary TTS / cancelled responses lacking inline cost. */
  reconcileOnce(): Promise<void> {
    if (this.closed || !this.options.apiKey || !this.options.ledger.listUnpricedGenerations) return Promise.resolve();
    if (this.reconciling) return this.reconciling;
    const run = (async () => {
      const nowMs = this.now();
      let pending: { id: string; generationId: string }[];
      try {
        pending = this.options.ledger.listUnpricedGenerations!(25);
      } catch {
        return;
      }
      for (const item of pending) {
        if (this.closed) break;
        const retry = this.costRetries.get(item.id);
        if (retry && (retry.attempts >= 10 || nowMs < retry.nextAt)) continue;
        if (!generation(item.generationId)) {
          this.costRetries.set(item.id, { attempts: 10, nextAt: Infinity });
          continue;
        }
        const ctrl = new AbortController();
        this.reconcileAbort = ctrl;
        const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(this.options.reconcileTimeoutMs ?? 10_000)]);
        try {
          const response = await abortable(
            this.baseFetch(`https://openrouter.ai/api/v1/generation?id=${encodeURIComponent(item.generationId)}`, {
              method: 'GET',
              redirect: 'error',
              headers: { Authorization: `Bearer ${this.options.apiKey}` },
              signal,
            }),
            signal,
          );
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error(`http-${response.status}`);
          }
          const body = await readBoundedJson<unknown>(response, signal, { maxBytes: MAX_FRAME_BYTES });
          const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
          const costMicros = data?.id === item.generationId ? usdToMicros(data.total_cost) : null;
          if (!data || costMicros === null) throw new Error('cost-pending');
          const genTime = finiteNum(data.generation_time);
          const latency = finiteNum(data.latency);
          const hasReason = [data.finish_reason, data.native_finish_reason].some(
            r => typeof r === 'string' && r.trim(),
          );
          const isSpeech =
            ['tts', 'stt', 'speech', 'audio'].includes(String(data.api_type)) ||
            item.generationId.startsWith('gen-tts-');
          const settled =
            (genTime !== undefined && genTime >= 0 && (hasReason || data.cancelled === true || isSpeech)) ||
            (isSpeech && latency !== undefined && latency >= 0 && costMicros > 0);
          if (!settled) throw new Error('generation-pending');
          const inputTokens = count(data.native_tokens_prompt);
          const outputTokens = count(data.native_tokens_completion);
          this.write(() =>
            this.options.ledger.update(item.id, {
              generationId: item.generationId,
              costMicros,
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(typeof data.model === 'string' ? { actualModel: data.model.slice(0, 200) } : {}),
              provider: 'openrouter',
              receivedAt: new Date(this.now()).toISOString(),
            }),
          );
          this.costRetries.delete(item.id);
        } catch {
          if (this.closed) break;
          const attempts = (retry?.attempts ?? 0) + 1;
          this.costRetries.set(item.id, {
            attempts,
            nextAt: this.now() + Math.min(3_600_000, 5_000 * 2 ** Math.min(attempts, 10)),
          });
        } finally {
          if (this.reconcileAbort === ctrl) this.reconcileAbort = undefined;
        }
      }
    })();
    return (this.reconciling = run.finally(() => {
      this.reconciling = undefined;
    }));
  }

  async drain() {
    await Promise.allSettled([...this.active].map(item => item.done));
    if (this.reconciling) await this.reconciling;
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.speechCostTimer);
    this.timer = this.speechCostTimer = undefined;
    this.reconcileAbort?.abort();
    for (const item of [...this.active]) item.stop();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.drain(),
        new Promise<void>(resolve => {
          timeout = setTimeout(() => {
            try {
              this.options.onDiagnostic?.('usage-drain-timeout');
            } catch {}
            resolve();
          }, this.options.closeTimeoutMs ?? 1000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
      this.acceptingObservations = false;
      this.active.clear();
    }
  }
}
