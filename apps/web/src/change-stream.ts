import { backgroundApi, openChangeStream } from './background-client';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { isConfidentialMode } from './confidential/config';
import { confidentialTransport } from './confidential/transport';

/** Gateway state a view can watch: jobs, the connector queue, reviews, save receipts, apps, the module directory, or routines. */
export type ChangeTopic =
  'jobs' | 'connectors' | 'reviews' | 'receipts' | 'records' | 'apps' | 'directory' | 'routines';
/**
 * What a change carried: the jobs that changed, or the reviews now waiting. Undefined means
 * "read the endpoint": the data was too large, not in the Gateway's memory, or possibly
 * missed while the stream was down.
 */
export type ChangeDetail = { jobs?: BackgroundJob[]; reviews?: unknown[] } | undefined;
type Listener = (detail: ChangeDetail) => void;

const TOPICS: readonly ChangeTopic[] = [
  'jobs',
  'connectors',
  'reviews',
  'receipts',
  'records',
  'apps',
  'directory',
  'routines',
];
/** Only while the stream is down (visible tabs only): a cheap check for job events, and the connector queue. */
const FALLBACK_MS = { jobs: 3000, connectors: 6000 } as const;
/** The Gateway pings every 25 s; silence this long means the connection is dead. */
const STALL_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
/** A Gateway without the stream endpoint is asked again only occasionally. */
const UNSUPPORTED_RETRY_MS = 5 * 60_000;
/** Job progress arrives in bursts; views update once per burst. */
const DEBOUNCE_MS = 120;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
const waitUntilOnline = (signal: AbortSignal) => {
  if (typeof window === 'undefined' || typeof navigator === 'undefined' || navigator.onLine !== false)
    return Promise.resolve();
  return new Promise<void>(resolve => {
    const done = () => {
      window.removeEventListener('online', done);
      signal.removeEventListener('abort', done);
      resolve();
    };
    window.addEventListener('online', done, { once: true });
    signal.addEventListener('abort', done, { once: true });
  });
};

/**
 * One event stream per tab carries the Gateway's changes to views as they happen: the jobs
 * that changed and the reviews waiting arrive in the event itself; receipts, apps and the
 * connector queue are announced and read once. Nothing polls while the stream is up; while
 * it is down, a cheap check in visible tabs stands in.
 */
export interface ChangeStreamDeps {
  openStream?: (owner: string, signal: AbortSignal) => Promise<Response>;
  fetchEvents?: (path: string) => Promise<{ events: unknown[]; cursor?: number | string }>;
  debounceMs?: number;
}

function computeJobsDigest(events: readonly unknown[]): string {
  return events
    .map(item => {
      if (!item || typeof item !== 'object') return '';
      const job = item as {
        jobId?: unknown;
        id?: unknown;
        status?: unknown;
        updatedAtMs?: unknown;
        updatedAt?: unknown;
      };
      const id = String(job.jobId ?? job.id ?? '');
      const status = String(job.status ?? '');
      const updated = String(job.updatedAtMs ?? job.updatedAt ?? '');
      return `${id}:${status}:${updated}`;
    })
    .filter(Boolean)
    .sort()
    .join('|');
}

export class ChangeStream {
  private readonly listeners = new Map<ChangeTopic, Set<Listener>>();
  private readonly debounce = new Map<ChangeTopic, ReturnType<typeof setTimeout>>();
  /** Details gathered during a burst; `null` once any part of the burst said "read the endpoint". */
  private readonly gathered = new Map<ChangeTopic, ChangeDetail | null>();
  private readonly openStreamFn: (owner: string, signal: AbortSignal) => Promise<Response>;
  private readonly fetchEventsFn: (path: string) => Promise<{ events: unknown[]; cursor?: number | string }>;
  private readonly debounceMs: number;
  private owner?: string;
  private stop?: AbortController;
  private fallback?: AbortController;

  constructor(deps: ChangeStreamDeps = {}) {
    this.openStreamFn = deps.openStream ?? openChangeStream;
    this.fetchEventsFn =
      deps.fetchEvents ??
      (path =>
        isConfidentialMode()
          ? confidentialTransport.relayJson<{ jobs?: unknown[] }>('/v1/queue/jobs').then(
              data => {
                const events = Array.isArray(data.jobs) ? data.jobs : [];
                return { events, cursor: computeJobsDigest(events) };
              },
              () => ({ events: [] }),
            )
          : backgroundApi<{ events: unknown[]; cursor?: number }>(path));
    this.debounceMs = deps.debounceMs ?? DEBOUNCE_MS;
  }

  watch(owner: string, topic: ChangeTopic, listener: Listener): () => void {
    let set = this.listeners.get(topic);
    if (!set) this.listeners.set(topic, (set = new Set()));
    set.add(listener);
    if (owner !== this.owner) this.start(owner);
    return () => {
      set.delete(listener);
      if (![...this.listeners.values()].some(entries => entries.size)) this.end();
    };
  }

  private start(owner: string): void {
    this.end();
    this.owner = owner;
    this.stop = new AbortController();
    void this.run(owner, this.stop.signal);
  }

  private end(): void {
    this.stop?.abort();
    this.fallback?.abort();
    for (const timer of this.debounce.values()) clearTimeout(timer);
    this.debounce.clear();
    this.gathered.clear();
    this.stop = this.fallback = this.owner = undefined;
  }

  private emit(topic: ChangeTopic, detail?: ChangeDetail): void {
    const emitOwner = this.owner;
    if (!emitOwner) return;
    // Jobs from one burst are merged (latest state of each); other topics keep the newest detail.
    const before = this.gathered.get(topic);
    if (before === null || !detail) this.gathered.set(topic, null);
    else if (topic === 'jobs' && before?.jobs && detail.jobs) {
      const jobs = new Map(before.jobs.map(job => [job.id, job]));
      for (const job of detail.jobs) jobs.set(job.id, job);
      this.gathered.set(topic, { jobs: [...jobs.values()] });
    } else this.gathered.set(topic, detail);
    clearTimeout(this.debounce.get(topic));
    const flush = () => {
      this.debounce.delete(topic);
      if (this.owner !== emitOwner) return;
      const gathered = this.gathered.get(topic) ?? undefined;
      this.gathered.delete(topic);
      for (const listener of [...(this.listeners.get(topic) ?? [])]) listener(gathered);
    };
    // Deliver live answer text and terminal job completions immediately without debounce lag.
    const urgent =
      topic === 'jobs' &&
      Boolean(
        detail?.jobs?.some(
          job =>
            job.status === 'succeeded' ||
            job.status === 'failed' ||
            job.progress?.answerReady === true ||
            (typeof job.progress?.text === 'string' && job.progress.text.length > 0),
        ),
      );
    if (urgent) {
      flush();
      return;
    }
    this.debounce.set(topic, setTimeout(flush, this.debounceMs));
  }

  private async run(owner: string, signal: AbortSignal): Promise<void> {
    let reconnecting = false;
    for (let failures = 0; !signal.aborted; ) {
      await waitUntilOnline(signal);
      if (signal.aborted) return;
      let retryMs: number;
      try {
        const response = await this.openStreamFn(owner, signal);
        if ([404, 405, 410, 501].includes(response.status)) {
          retryMs = UNSUPPORTED_RETRY_MS;
        } else if (response.status === 429 || response.status === 503) {
          const after = Number(response.headers.get('retry-after'));
          retryMs =
            Number.isFinite(after) && after > 0
              ? Math.max(1000, Math.min(60_000, after * 1000))
              : Math.min(MAX_BACKOFF_MS, 1500 * 2 ** failures++) * (0.6 + Math.random() * 0.4);
        } else {
          if (response.ok && response.body && (await this.read(response.body, signal, reconnecting))) failures = 0;
          retryMs =
            failures === 0
              ? 1500 + Math.random() * 2500
              : Math.min(MAX_BACKOFF_MS, 1500 * 2 ** failures) * (0.6 + Math.random() * 0.4);
          failures++;
        }
      } catch {
        retryMs =
          failures === 0
            ? 1500 + Math.random() * 2500
            : Math.min(MAX_BACKOFF_MS, 1500 * 2 ** failures) * (0.6 + Math.random() * 0.4);
        failures++;
      }
      if (signal.aborted) return;
      reconnecting = true;
      this.startFallback(signal);
      await sleep(retryMs, signal);
    }
  }

  /** Reads SSE frames until the stream ends; returns whether it ever went live. */
  private async read(body: ReadableStream<Uint8Array>, signal: AbortSignal, reconnecting: boolean): Promise<boolean> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '',
      live = false;
    let stall = setTimeout(() => void reader.cancel(), STALL_MS);
    const cancel = () => void reader.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done || signal.aborted) return live;
        clearTimeout(stall);
        stall = setTimeout(() => void reader.cancel(), STALL_MS);
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const data = /^data: (.+)$/m.exec(frame)?.[1];
          if (event === 'ready') {
            // Live: stop any fallback. After a gap, re-read everything that may have been missed;
            // on first connect, views have just read, so only the cheap job and connector lists
            // are read again to cover changes made while this stream was opening.
            live = true;
            this.fallback?.abort();
            this.fallback = undefined;
            for (const topic of reconnecting ? TOPICS : (['jobs', 'connectors'] as const)) this.emit(topic);
          } else if (event === 'change' && data) {
            const { topic, ...detail } = JSON.parse(data) as {
              topic?: ChangeTopic;
              jobs?: BackgroundJob[];
              reviews?: unknown[];
            };
            if (topic && TOPICS.includes(topic))
              this.emit(topic, Array.isArray(detail.jobs) || Array.isArray(detail.reviews) ? detail : undefined);
          }
        }
      }
    } catch {
      return live;
    } finally {
      clearTimeout(stall);
      signal.removeEventListener('abort', cancel);
    }
  }

  /** Polls in visible tabs until the stream is live again. */
  private startFallback(signal: AbortSignal): void {
    if (this.fallback && !this.fallback.signal.aborted) return;
    const fallback = (this.fallback = new AbortController());
    const stopped = () => signal.aborted || fallback.signal.aborted;
    let cursor: number | string | undefined;
    /** 'changed' when job events arrived; 'unknown' without a cursor yet, or when the check failed. */
    const jobsChanged = async (): Promise<'changed' | 'unknown' | 'same'> => {
      try {
        const query = typeof cursor === 'number' ? `/events?after=${cursor}` : '/events';
        const page = await this.fetchEventsFn(query);
        const prevCursor = cursor;
        if (typeof page.cursor === 'number' || typeof page.cursor === 'string') cursor = page.cursor;
        if (prevCursor === undefined) return 'unknown';
        if (typeof page.cursor === 'string') {
          return page.cursor !== prevCursor ? 'changed' : 'same';
        }
        return page.events.length > 0 ? 'changed' : 'same';
      } catch {
        return 'unknown';
      }
    };
    for (const topic of ['jobs', 'connectors'] as const) {
      void (async () => {
        while (!stopped()) {
          await sleep(FALLBACK_MS[topic], fallback.signal);
          if (stopped() || (typeof document !== 'undefined' && document.hidden)) continue;
          if (topic === 'connectors') this.emit('connectors');
          else {
            // The jobs list is cheap to read when in doubt; reviews, receipts and apps change
            // through jobs, so they are read only when job events actually arrived.
            const jobs = await jobsChanged();
            if (stopped()) break;
            if (jobs !== 'same') this.emit('jobs');
            if (jobs === 'changed')
              for (const topic of ['reviews', 'receipts', 'records', 'apps', 'directory', 'routines'] as const)
                this.emit(topic);
          }
        }
      })();
    }
  }
}

const changes = new ChangeStream();

/**
 * Calls `listener` whenever `topic` changes for `owner`, with the changed data when the event
 * carried it, and returns an unsubscribe function. Views still load once on mount themselves.
 */
export function watchChanges(owner: string, topic: ChangeTopic, listener: Listener): () => void {
  return changes.watch(owner, topic, listener);
}

/** Merges pushed jobs into a list, keeping whichever copy of each job is newer. */
export function mergeJobs(
  current: readonly BackgroundJob[],
  incoming: readonly BackgroundJob[],
  limit = 50,
): BackgroundJob[] {
  const jobs = new Map(current.map(job => [job.id, job]));
  for (const job of incoming) {
    const known = jobs.get(job.id);
    if (!known || (job.updatedAt ?? '') >= (known.updatedAt ?? '')) jobs.set(job.id, job);
  }
  return [...jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

/**
 * Follows one job without polling: each `next()` resolves with the job's next state as the
 * stream pushes it. Call with `initialJobId` omitted before `submit()` and call `bind(job.id, job)`
 * right after so fast SSE transitions during `submit()` are captured immediately without a 20 s wait.
 * When the stream could only say "something changed" (or stays quiet for `maxWaitMs`, as a safety
 * net), it reads the job instead.
 */
export function followJob(owner: string, initialJobId?: string) {
  let targetId = initialJobId;
  const buffered = new Map<string, BackgroundJob>();
  let latest: BackgroundJob | undefined,
    stale = false,
    wake: (() => void) | undefined;
  const unwatch = watchChanges(owner, 'jobs', detail => {
    if (!detail?.jobs) {
      stale = true;
    } else if (!targetId) {
      for (const item of detail.jobs) {
        const prev = buffered.get(item.id);
        if (!prev || (item.updatedAt ?? '') >= (prev.updatedAt ?? '')) buffered.set(item.id, item);
      }
      return;
    } else {
      const job = detail.jobs.find(item => item.id === targetId);
      if (!job) return;
      latest = job;
    }
    wake?.();
  });
  return {
    bind(jobId: string, current?: BackgroundJob) {
      targetId = jobId;
      const seen = buffered.get(jobId);
      buffered.clear();
      if (
        seen &&
        (!current ||
          (seen.updatedAt ?? '') > (current.updatedAt ?? '') ||
          seen.status !== current.status ||
          seen.stage !== current.stage ||
          (seen.progress?.text ?? '') !== (current.progress?.text ?? '') ||
          (seen.progress?.steps?.length ?? 0) !== (current.progress?.steps?.length ?? 0))
      )
        latest = seen;
    },
    async next(signal: AbortSignal, read: () => Promise<BackgroundJob>, maxWaitMs = 20_000): Promise<BackgroundJob> {
      signal.throwIfAborted();
      if (!latest && !stale) {
        await new Promise<void>((resolve, reject) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', abort);
            wake = undefined;
            resolve();
          };
          const abort = () => {
            clearTimeout(timer);
            wake = undefined;
            reject(signal.reason);
          };
          const timer = setTimeout(done, maxWaitMs);
          wake = done;
          signal.addEventListener('abort', abort, { once: true });
        });
      }
      const job = latest;
      latest = undefined;
      if (job && !stale) return job;
      stale = false;
      return read();
    },
    close: unwatch,
  };
}
