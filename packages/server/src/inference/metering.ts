import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';

export type MeteringTaskCategory = 'interactive' | 'routine' | 'dream' | 'safety';

const ALLOWED_CATEGORIES: ReadonlySet<string> = new Set(['interactive', 'routine', 'dream', 'safety']);

export interface MeteringContextInput {
  /** Stable opaque task identifier sent as `X-Briand-Task-Id`. Generated if omitted. */
  taskId?: string;
  /** Billing/admission category sent as `X-Briand-Task-Category`. */
  category: MeteringTaskCategory;
  /**
   * When true, marks the operation as a single-call request (`X-Briand-Task-Done: 1` and
   * `taskDone: true` on settle) so no separate `POST /v1/metering/task-release` is required.
   * Defaults to `false` (multi-round task releasing its `admittedTasks` slot on completion).
   */
  singleCall?: boolean;
}

export interface ActiveMeteringContext {
  readonly taskId: string;
  readonly category: MeteringTaskCategory;
  readonly singleCall: boolean;
  dispatchedCalls: number;
  readonly releasers: Set<(taskId: string) => Promise<void>>;
}

const meteringContextStorage = new AsyncLocalStorage<ActiveMeteringContext>();

export function isValidMeteringCategory(value: unknown): value is MeteringTaskCategory {
  return typeof value === 'string' && ALLOWED_CATEGORIES.has(value);
}

/** Matches `briand-internal` blind-proxy `TASK_ID_PATTERN` strictly. */
export const METERING_TASK_ID_PATTERN = /^[A-Za-z0-9._:-]{1,96}$/;

export function sanitizeMeteringTaskId(raw?: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return `task-${randomUUID()}`;
  }
  if (METERING_TASK_ID_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  return `task-${hash}`;
}

export function getMeteringContext(): ActiveMeteringContext | undefined {
  return meteringContextStorage.getStore();
}

/**
 * Runs `fn` inside an `AsyncLocalStorage`-backed Tinfoil metering context carrying
 * `{ taskId, category, singleCall }`. For multi-round contexts (`singleCall: false`),
 * releases the `admittedTasks[taskId]` slot in `finally` whenever at least one
 * Tinfoil call was dispatched under this context.
 */
export async function runWithMeteringContext<T>(input: MeteringContextInput, fn: () => Promise<T> | T): Promise<T> {
  const category: MeteringTaskCategory = isValidMeteringCategory(input.category) ? input.category : 'interactive';
  const ctx: ActiveMeteringContext = {
    taskId: sanitizeMeteringTaskId(input.taskId),
    category,
    singleCall: input.singleCall === true,
    dispatchedCalls: 0,
    releasers: new Set(),
  };
  return meteringContextStorage.run(ctx, async () => {
    try {
      return await fn();
    } finally {
      if (!ctx.singleCall && ctx.dispatchedCalls > 0 && ctx.releasers.size > 0) {
        await Promise.allSettled([...ctx.releasers].map(async release => release(ctx.taskId)));
      }
    }
  });
}

/**
 * Reuses an already active metering context if present; otherwise opens a new one.
 * Useful for shared helpers (like connector search or speech wrappers) that may be
 * called either inside a parent task or directly from a standalone route.
 */
export async function ensureMeteringContext<T>(input: MeteringContextInput, fn: () => Promise<T> | T): Promise<T> {
  if (meteringContextStorage.getStore()) {
    return await fn();
  }
  return runWithMeteringContext(input, fn);
}

/**
 * Estimates prompt character length in TDX RAM for aborted-stream cost estimation.
 * Maps inline base64 media parts to bounded token-equivalent char estimates so large
 * binary payloads do not inflate text-token estimates.
 */
export function estimatePromptCharsFromMessages(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as { content?: unknown }).content;
    if (typeof content === 'string') {
      total += content.length;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === 'string') {
          total += rec.text.length;
        } else if (rec.type === 'image_url') {
          total += 4_000;
        } else if (rec.type === 'video_url') {
          total += 16_000;
        }
      }
    }
    const toolCalls = (msg as { tool_calls?: unknown }).tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const tc of toolCalls) {
        if (!tc || typeof tc !== 'object') continue;
        const fn = (tc as { function?: { name?: unknown; arguments?: unknown } }).function;
        if (typeof fn?.name === 'string') total += fn.name.length;
        if (typeof fn?.arguments === 'string') total += fn.arguments.length;
      }
    }
  }
  return total;
}
