import type { BackgroundJob, BackgroundJobKind } from '@briand/shared/background-jobs';
import { errorOrigin } from './error-origin.js';
import type { EntitlementErrorMeta } from './http-error.js';
import { BackgroundJobLedger, JobLeaseLostError, type EnqueueJob, type JobLease } from './background-jobs.js';

export class JobWaitError extends Error {
  constructor(
    readonly status: 'waiting_permission' | 'waiting_review' | 'waiting_configuration',
    readonly code: string,
    message: string,
    readonly result?: unknown,
  ) {
    super(message);
  }
}
export class JobExecutionError extends Error {
  readonly autoRetry?: boolean;
  readonly status?: number;
  readonly delayMs?: number;
  readonly maxAttempts?: number;
  readonly entitlement?: EntitlementErrorMeta;
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = true,
    options?: {
      autoRetry?: boolean;
      status?: number;
      delayMs?: number;
      maxAttempts?: number;
      entitlement?: EntitlementErrorMeta;
    },
  ) {
    super(message);
    this.autoRetry = options?.autoRetry;
    this.status = options?.status;
    this.delayMs = options?.delayMs;
    this.maxAttempts = options?.maxAttempts;
    this.entitlement = options?.entitlement;
  }
}
export interface JobExecutionContext {
  readonly lease: JobLease;
  readonly signal: AbortSignal;
  /** Epoch ms when the runner's per-kind execution deadline aborts this attempt. */
  readonly deadlineAt?: number;
  /** True when this attempt aborted due to the runner's execution deadline (not user cancellation or lease loss). */
  readonly deadlineExceeded?: () => boolean;
  /** Signal that aborts only on lease loss, explicit cancellation, or shutdown (stays live after deadline expiry for bounded cleanup). */
  readonly cleanupSignal?: AbortSignal;
  /** Verifies that the job lease is still held without throwing on execution-deadline expiry. */
  readonly assertLeaseActive?: () => void;
  /** Persists a final cleanup checkpoint while the lease is still held after execution-deadline expiry. */
  readonly cleanupCheckpoint?: (stage: string, value: unknown) => void;
  /** Atomically drains pending mid-flight steering notes attached to this job. */
  readonly consumeSteerings?: () => Array<{ id: string; text: string; createdAt: string }>;
  /** A save may first need to read the existing record for deduplication. */
  readonly savingRecords?: boolean;
  assertActive(): void;
  checkpoint(stage: string, value: unknown): void;
}
export interface JobOutcome {
  result: unknown;
  followups?: Omit<EnqueueJob, 'ownerDid'>[];
}
export type BackgroundJobHandler = (input: unknown, context: JobExecutionContext) => Promise<JobOutcome>;
export interface JobDiagnosticEvent {
  code: string;
  jobId?: string;
  kind?: BackgroundJobKind;
  stage?: string;
  status?: number;
  at?: string;
  workerAt?: string;
  transport?: string[];
}

/** App builds can run for minutes, so they have their own lane: chats and saves never wait behind them. */
const APP_JOB_KINDS: readonly BackgroundJobKind[] = ['apps.build'];
/** External media renders (video generation/delivery) run on a dedicated concurrency-2 lane (12m timeout). */
const MEDIA_JOB_KINDS: readonly BackgroundJobKind[] = ['media.generate'];
/** Memory dreaming runs in its own lowest-priority lane (global concurrency 1) so it never blocks interactive work. */
const DREAM_JOB_KINDS: readonly BackgroundJobKind[] = ['memory.dream'];
/** Proactive routines & watches run in a dedicated single-concurrency lane. */
const ROUTINE_JOB_KINDS: readonly BackgroundJobKind[] = ['routine.run'];
type RunnerLane = 'main' | 'passive' | 'app-build' | 'media' | 'dream' | 'routine';

const DEFAULT_JOB_TIMEOUT_MS = 3 * 60_000;
const KIND_TIMEOUT_MS: Partial<Record<BackgroundJobKind, number>> = {
  'assistant.turn': 5 * 60_000,
  'capture.records': 4 * 60_000,
  'apps.build': 12 * 60_000,
  'media.generate': 12 * 60_000,
  'memory.propose': 2 * 60_000,
  'memory.dream': 6 * 60_000,
  'routine.run': 3 * 60_000,
};

/** Runs bounded concurrent jobs across accounts in dedicated lanes (interactive/main, passive, app builds, dream, and routines),
 * with at most one active job per owner in the main lane. Jobs mostly wait on the network, so
 * the limits guard upstream providers rather than this process's CPU.
 * The browser request lifetime is deliberately absent from this executor. */
export class BackgroundJobRunner {
  private timer?: ReturnType<typeof setInterval>;
  private readonly handlers = new Map<BackgroundJobKind, BackgroundJobHandler>();
  private readonly active = new Map<
    string,
    { controller: AbortController; promise: Promise<void>; lane: RunnerLane }
  >();
  private stopped = false;
  private ticking = false;
  private readonly leaseMs: number;
  private readonly concurrency: number;
  private readonly appConcurrency: number;
  private readonly mediaConcurrency: number;
  private readonly timeoutListeners = new Set<
    (info: { ownerDid: string; jobId: string; kind: BackgroundJobKind; input: unknown }) => void
  >();
  constructor(
    readonly ledger: BackgroundJobLedger,
    private readonly options: {
      leaseMs?: number;
      concurrency?: number;
      appConcurrency?: number;
      mediaConcurrency?: number;
      pollMs?: number;
      kindTimeoutMs?: Partial<Record<BackgroundJobKind, number>>;
      jobTimeoutMs?: (job: BackgroundJob, input: unknown) => number | undefined;
      onDiagnostic?: (event: JobDiagnosticEvent) => void;
    } = {},
  ) {
    this.leaseMs = options.leaseMs ?? 30_000;
    this.concurrency = options.concurrency ?? 6;
    this.appConcurrency = options.appConcurrency ?? 2;
    this.mediaConcurrency = options.mediaConcurrency ?? 2;
    if (this.leaseMs < 1000 || this.leaseMs > 300_000 || !Number.isInteger(this.leaseMs))
      throw new Error('Invalid job lease duration.');
    for (const limit of [this.concurrency, this.appConcurrency, this.mediaConcurrency]) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw new Error('Invalid job concurrency.');
    }
  }
  onJobTimedOut(
    listener: (info: { ownerDid: string; jobId: string; kind: BackgroundJobKind; input: unknown }) => void,
  ): () => void {
    this.timeoutListeners.add(listener);
    return () => {
      this.timeoutListeners.delete(listener);
    };
  }
  register(kind: BackgroundJobKind, handler: BackgroundJobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }
  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.tick(), this.options.pollMs ?? 1000);
    this.timer.unref();
    this.tick();
  }
  tick(): void {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      try {
        this.ledger.enqueueDueSchedules();
      } catch {
        this.options.onDiagnostic?.({ code: 'BACKGROUND_SCHEDULES_UNAVAILABLE' });
      }
      const kinds = [...this.handlers.keys()];
      const mainKinds = kinds.filter(
        kind =>
          !APP_JOB_KINDS.includes(kind) &&
          !MEDIA_JOB_KINDS.includes(kind) &&
          !DREAM_JOB_KINDS.includes(kind) &&
          !ROUTINE_JOB_KINDS.includes(kind),
      );
      const interactiveKinds = mainKinds.filter(kind => kind === 'assistant.turn');
      const passiveKinds = mainKinds.filter(kind => kind !== 'assistant.turn');
      const buildAppKinds = kinds.filter(kind => APP_JOB_KINDS.includes(kind));
      const mediaKinds = kinds.filter(kind => MEDIA_JOB_KINDS.includes(kind));
      const dreamKinds = kinds.filter(kind => DREAM_JOB_KINDS.includes(kind));
      const routineKinds = kinds.filter(kind => ROUTINE_JOB_KINDS.includes(kind));
      try {
        this.fill(interactiveKinds, this.concurrency, 'main', interactiveKinds);
        this.fill(passiveKinds, Math.max(2, Math.floor(this.concurrency / 2)), 'passive', passiveKinds);
      } catch {
        this.options.onDiagnostic?.({ code: 'BACKGROUND_QUEUE_UNAVAILABLE' });
      }
      try {
        this.fill(buildAppKinds, this.appConcurrency, 'app-build', buildAppKinds);
      } catch {
        this.options.onDiagnostic?.({ code: 'BACKGROUND_APP_BUILD_QUEUE_UNAVAILABLE' });
      }
      try {
        this.fill(mediaKinds, this.mediaConcurrency, 'media', mediaKinds, this.mediaConcurrency);
      } catch {
        this.options.onDiagnostic?.({ code: 'BACKGROUND_MEDIA_QUEUE_UNAVAILABLE' });
      }
      try {
        this.fill(dreamKinds, 1, 'dream', dreamKinds);
      } catch {
        this.options.onDiagnostic?.({ code: 'BACKGROUND_DREAM_QUEUE_UNAVAILABLE' });
      }
      try {
        this.fill(routineKinds, 1, 'routine', routineKinds);
      } catch {
        this.options.onDiagnostic?.({ code: 'BACKGROUND_ROUTINE_QUEUE_UNAVAILABLE' });
      }
    } finally {
      this.ticking = false;
    }
  }
  /** Starts jobs of one lane until its limit is reached or nothing is due. */
  private fill(
    kinds: BackgroundJobKind[],
    limit: number,
    lane: RunnerLane,
    conflictKinds: BackgroundJobKind[] = kinds,
    maxPerOwner = 1,
  ): void {
    if (!kinds.length) return;
    while ([...this.active.values()].filter(job => job.lane === lane).length < limit) {
      const lease = this.ledger.claim(this.leaseMs, kinds, [...this.active.keys()], conflictKinds, maxPerOwner);
      if (!lease) return;
      const controller = new AbortController();
      // Defer execution until registered in active, even for synchronous handlers.
      const promise = Promise.resolve()
        .then(() => this.execute(lease, controller))
        .finally(() => {
          this.active.delete(lease.job.id);
          if (!this.stopped) this.tick();
        });
      this.active.set(lease.job.id, { controller, promise, lane });
    }
  }
  private async execute(lease: JobLease, controller: AbortController): Promise<void> {
    const heartbeat = setInterval(
      () => {
        try {
          this.ledger.heartbeat(lease, this.leaseMs);
        } catch {
          controller.abort(new JobLeaseLostError());
        }
      },
      Math.max(250, Math.floor(this.leaseMs / 3)),
    );
    heartbeat.unref();
    const timeoutMs =
      this.options.jobTimeoutMs?.(lease.job, lease.input) ??
      this.options.kindTimeoutMs?.[lease.job.kind] ??
      KIND_TIMEOUT_MS[lease.job.kind] ??
      DEFAULT_JOB_TIMEOUT_MS;
    const deadlineAt = Date.now() + timeoutMs;
    const deadlineSignal = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([controller.signal, deadlineSignal]);
    const context: JobExecutionContext = {
      lease,
      signal,
      deadlineAt,
      deadlineExceeded: () => deadlineSignal.aborted && !controller.signal.aborted,
      cleanupSignal: controller.signal,
      assertLeaseActive: () => {
        controller.signal.throwIfAborted();
        this.ledger.assertLease(lease);
      },
      cleanupCheckpoint: (stage, value) => {
        controller.signal.throwIfAborted();
        this.ledger.assertLease(lease);
        this.ledger.checkpoint(lease, stage, value);
      },
      consumeSteerings: () => {
        context.assertActive();
        return this.ledger.consumeSteerings(lease);
      },
      assertActive: () => {
        signal.throwIfAborted();
        this.ledger.assertLease(lease);
      },
      checkpoint: (stage, value) => {
        context.assertActive();
        this.ledger.checkpoint(lease, stage, value);
      },
    };
    try {
      context.assertActive();
      const outcome = await this.handlers.get(lease.job.kind)!(lease.input, context);
      this.ledger.complete(lease, outcome.result, outcome.followups);
    } catch (error) {
      try {
        this.ledger.assertLease(lease);
        if (this.stopped) this.ledger.requeueInterrupted(lease);
        else if (error instanceof JobWaitError) {
          this.ledger.wait(lease, error.status, { code: error.code, message: error.message }, error.result);
          // The reason a job stopped to wait for its owner, as a code: the job's own record of it is sealed.
          const waiting = error.result as { reviewIds?: unknown[]; issues?: unknown[] } | undefined;
          console.log(
            JSON.stringify({
              event: 'job_waiting',
              kind: lease.job.kind,
              status: error.status,
              code: error.code,
              ...(Array.isArray(waiting?.reviewIds) ? { reviews: waiting.reviewIds.length } : {}),
              ...(Array.isArray(waiting?.issues) ? { issues: waiting.issues.length } : {}),
            }),
          );
        } else {
          // Unknown errors can include provider text or personal records. Expose only
          // application-owned messages, never arbitrary exception strings.
          const timedOut = deadlineSignal.aborted && !controller.signal.aborted;
          const safe =
            error instanceof JobExecutionError
              ? {
                  code: error.code,
                  message: error.message,
                  ...(error.entitlement ?? {}),
                }
              : timedOut
                ? {
                    code: 'JOB_TIMED_OUT',
                    message: 'The background operation took too long. It will retry when possible.',
                  }
                : {
                    code: 'EXECUTION_FAILED',
                    message: 'The background operation could not finish. It will retry when possible.',
                  };
          this.ledger.fail(lease, safe, {
            retryable: !(error instanceof JobExecutionError) || error.retryable,
            ...(error instanceof JobExecutionError && error.autoRetry !== undefined
              ? { autoRetry: error.autoRetry }
              : {}),
            ...(error instanceof JobExecutionError && error.delayMs !== undefined ? { delayMs: error.delayMs } : {}),
            ...(error instanceof JobExecutionError && error.maxAttempts !== undefined
              ? { maxAttempts: error.maxAttempts }
              : {}),
          });
          if (timedOut) {
            for (const listener of this.timeoutListeners) {
              try {
                listener({
                  ownerDid: lease.ownerDid,
                  jobId: lease.job.id,
                  kind: lease.job.kind,
                  input: lease.input,
                });
              } catch {
                /* ignore timeout listener error */
              }
            }
          }
          const failure = describeFailure(error);
          console.warn(
            JSON.stringify({ event: 'job_attempt_failed', kind: lease.job.kind, stage: lease.job.stage, ...failure }),
          );
          this.options.onDiagnostic?.({
            ...failure,
            code: failure.code || safe.code,
            jobId: lease.job.id,
            kind: lease.job.kind,
            stage: lease.job.stage,
          });
        }
      } catch (failure) {
        if (!(failure instanceof JobLeaseLostError))
          this.options.onDiagnostic?.({ code: 'BACKGROUND_RESULT_UNAVAILABLE', jobId: lease.job.id });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
  /** Cancellation invalidates the durable claim before signalling execution. */
  cancel(owner: string, jobId: string) {
    const job = this.ledger.cancel(owner, jobId);
    this.active.get(jobId)?.controller.abort(new JobLeaseLostError());
    return job;
  }
  async close(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    for (const active of this.active.values()) active.controller.abort(new Error('Background executor stopping.'));
    await Promise.allSettled([...this.active.values()].map(value => value.promise));
  }
}

/** What can be said in a log about a failure without repeating its text: codes, a status, and where it was thrown. */
export function describeFailure(error: unknown): {
  code: string;
  status?: number;
  at?: string;
  workerAt?: string;
  transport?: string[];
} {
  const detail = error as { code?: unknown; status?: unknown; workerAt?: unknown; transport?: unknown } | undefined;
  const at = errorOrigin(error);
  return {
    code:
      error instanceof JobExecutionError
        ? error.code
        : String(detail?.code ?? (error instanceof Error ? error.name : 'unknown')),
    ...(typeof detail?.status === 'number' ? { status: detail.status } : {}),
    ...(at ? { at } : {}),
    ...(typeof detail?.workerAt === 'string' ? { workerAt: detail.workerAt } : {}),
    ...(Array.isArray(detail?.transport) && detail.transport.length ? { transport: detail.transport as string[] } : {}),
  };
}
