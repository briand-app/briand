import { Worker } from 'node:worker_threads';
import type { JsonSchema } from '@briand/shared/record-schema';

export interface SchemaValidationResult {
  valid: boolean;
  errors: { instancePath: string; keyword: string; params: Record<string, any>; message?: string }[];
}

interface ValidationTask {
  id: number;
  schema: JsonSchema;
  schemas: Record<string, JsonSchema>;
  value: unknown;
  validateOnly: boolean;
  resolve: (result: SchemaValidationResult) => void;
  reject: (error: Error) => void;
  scaleTimer?: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  worker: Worker;
  ready: boolean;
  busy: boolean;
  destroyed: boolean;
  task?: ValidationTask;
  bootTimer?: ReturnType<typeof setTimeout>;
  taskTimer?: ReturnType<typeof setTimeout>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const MAX_WORKERS = 4;
const MAX_QUEUE = 64;
const BOOT_TIMEOUT_MS = 10_000;
const VALIDATE_TIMEOUT_MS = 1_500;
const SCALE_UP_DELAY_MS = 250;
const IDLE_TTL_MS = 60_000;

const slots = new Set<WorkerSlot>();
const queue: ValidationTask[] = [];
let nextTaskId = 1;

function clearTaskScaleTimer(task: ValidationTask): void {
  if (task.scaleTimer) {
    clearTimeout(task.scaleTimer);
    task.scaleTimer = undefined;
  }
}

function armIdleTimer(slot: WorkerSlot): void {
  if (slot.idleTimer) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = undefined;
    if (!slot.busy && !slot.destroyed) destroySlot(slot);
  }, IDLE_TTL_MS);
  slot.idleTimer.unref?.();
}

function destroySlot(slot: WorkerSlot, err?: Error): void {
  if (slot.destroyed) return;
  slot.destroyed = true;
  if (slot.bootTimer) {
    clearTimeout(slot.bootTimer);
    slot.bootTimer = undefined;
  }
  if (slot.taskTimer) {
    clearTimeout(slot.taskTimer);
    slot.taskTimer = undefined;
  }
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }
  slots.delete(slot);

  const wasReady = slot.ready;
  const task = slot.task;
  slot.task = undefined;
  slot.busy = false;
  void slot.worker.terminate().catch(() => {});

  if (task) {
    task.reject(err ?? Object.assign(new Error('Schema validation stopped before completion.'), { status: 400 }));
  }
  if (queue.length > 0) {
    if (!wasReady && slots.size === 0 && err) {
      const head = queue.shift()!;
      clearTaskScaleTimer(head);
      head.reject(err);
    }
    if (queue.length > 0) dispatch();
  }
}

function assignTask(slot: WorkerSlot, task: ValidationTask): void {
  clearTaskScaleTimer(task);
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }
  slot.busy = true;
  slot.task = task;
  slot.worker.ref();
  slot.taskTimer = setTimeout(() => {
    destroySlot(
      slot,
      Object.assign(
        new Error('This schema exceeded the validation time limit. Simplify its patterns or constraints.'),
        { status: 400 },
      ),
    );
  }, VALIDATE_TIMEOUT_MS);
  try {
    slot.worker.postMessage({
      id: task.id,
      schema: task.schema,
      schemas: task.schemas,
      value: task.value,
      validateOnly: task.validateOnly,
    });
  } catch (error) {
    clearTimeout(slot.taskTimer);
    slot.taskTimer = undefined;
    slot.task = undefined;
    slot.busy = false;
    task.reject(
      Object.assign(
        new Error(
          error instanceof Error && error.message
            ? `Invalid or unsupported schema payload: ${error.message}`
            : 'Invalid or unsupported schema payload.',
        ),
        { status: 400 },
      ),
    );
  }
}

function spawnWorker(): void {
  const worker = new Worker(new URL('./schema-worker.cjs', import.meta.url), {
    resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 2 },
  });
  const slot: WorkerSlot = {
    worker,
    ready: false,
    busy: false,
    destroyed: false,
  };
  slots.add(slot);

  slot.bootTimer = setTimeout(() => {
    destroySlot(
      slot,
      Object.assign(new Error('Schema validation worker did not start in time. Please retry.'), { status: 503 }),
    );
  }, BOOT_TIMEOUT_MS);

  worker.on('message', (msg: any) => {
    if (slot.destroyed) return;
    if (msg?.type === 'ready') {
      if (slot.bootTimer) {
        clearTimeout(slot.bootTimer);
        slot.bootTimer = undefined;
      }
      slot.ready = true;
      dispatch();
      if (!slot.busy && !slot.destroyed) {
        slot.worker.unref();
        armIdleTimer(slot);
      }
      return;
    }
    if (msg?.type === 'result') {
      const task = slot.task;
      if (!task || msg.id !== task.id) return;
      if (slot.taskTimer) {
        clearTimeout(slot.taskTimer);
        slot.taskTimer = undefined;
      }
      slot.task = undefined;
      slot.busy = false;
      // Settle the completed task BEFORE dispatching queued work so a synchronous
      // postMessage/DataCloneError on the next task can never swallow this resolution.
      if (msg.failure) {
        task.reject(Object.assign(new Error('Invalid or unsupported JSON Schema: ' + msg.failure), { status: 400 }));
      } else {
        task.resolve({ valid: Boolean(msg.valid), errors: Array.isArray(msg.errors) ? msg.errors : [] });
      }
      dispatch();
      if (!slot.busy && !slot.destroyed) {
        slot.worker.unref();
        armIdleTimer(slot);
      }
    }
  });

  worker.on('error', () => {
    destroySlot(
      slot,
      Object.assign(new Error('This schema exceeded the validation resource limits.'), { status: 400 }),
    );
  });

  worker.on('exit', () => {
    destroySlot(slot, Object.assign(new Error('Schema validation stopped before completion.'), { status: 400 }));
  });
}

function dispatch(): void {
  while (queue.length > 0) {
    const idleSlot = [...slots].find(slot => slot.ready && !slot.busy && !slot.destroyed);
    if (!idleSlot) break;
    const task = queue.shift()!;
    assignTask(idleSlot, task);
  }
  if (queue.length > 0) {
    if (slots.size === 0) {
      spawnWorker();
    } else if (slots.size < MAX_WORKERS) {
      const head = queue[0];
      if (!head.scaleTimer) {
        head.scaleTimer = setTimeout(() => {
          head.scaleTimer = undefined;
          if (queue.length > 0 && slots.size < MAX_WORKERS) spawnWorker();
        }, SCALE_UP_DELAY_MS);
        head.scaleTimer.unref?.();
      }
    }
  }
}

/** Untrusted regexes and schema compilation run in a warm worker pool off the HTTP event loop. */
export function validateImportedSchema(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>,
  value?: unknown,
  validateOnly = false,
): Promise<SchemaValidationResult> {
  if (queue.length >= MAX_QUEUE) {
    return Promise.reject(Object.assign(new Error('Schema validation is busy. Please retry.'), { status: 503 }));
  }
  return new Promise<SchemaValidationResult>((resolve, reject) => {
    queue.push({ id: nextTaskId++, schema, schemas, value, validateOnly, resolve, reject });
    dispatch();
  });
}
