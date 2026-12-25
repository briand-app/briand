import type { Response } from 'express';

/** What changed for an account: jobs, the connector queue, reviews, save receipts, apps, imported directory or routines. */
export type ChangeTopic =
  'jobs' | 'connectors' | 'reviews' | 'receipts' | 'records' | 'apps' | 'directory' | 'routines';

/** Owner-scoped change listeners a store calls after it writes, naming what changed when it can (a job ID). */
export class OwnerChangeListeners {
  private readonly listeners = new Set<(owner: string, key?: string) => void>();
  add(listener: (owner: string, key?: string) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  emit(owner: string, key?: string): void {
    for (const listener of this.listeners) listener(owner, key);
  }
}

/** The data a change event carries for the changed keys (job IDs), or undefined to send a bare signal. */
export type ChangeDetail = (owner: string, keys: string[]) => Record<string, unknown> | undefined;
/** Larger changes go out as a bare signal and the tab reads the endpoint instead. */
const MAX_EVENT_BYTES = 48 * 1024;

const HEARTBEAT_MS = 25_000;
/** Re-check the session and wallet revocation every ~5 minutes of streaming. */
const REAUTHORIZE_EVERY_BEATS = 12;
const MAX_STREAMS_PER_OWNER = 8;
const MAX_STREAMS = 2_000;
/** A tab that stops reading is dropped rather than buffered without limit. */
const MAX_BUFFERED_BYTES = 256 * 1024;

interface Stream {
  owner: string;
  res: Response;
  heartbeat: ReturnType<typeof setInterval>;
}

/**
 * Pushes an account's changes to its open browser tabs, so nothing polls. Events carry the
 * changed data where it is small and already in memory (the jobs that changed, the reviews
 * waiting); otherwise they name the topic and the tab reads that one endpoint. The job
 * ledger, MCP queue and workspace lists live in this one Gateway process, so in-process
 * delivery reaches every tab.
 */
export class ChangeFeed {
  private readonly streams = new Map<string, Set<Stream>>();
  private readonly pending = new Map<string, Map<ChangeTopic, Set<string>>>();
  private count = 0;
  private closed = false;

  constructor(private readonly details: Partial<Record<ChangeTopic, ChangeDetail>> = {}) {}

  notify(owner: string, topic: ChangeTopic, key?: string): void {
    if (!this.streams.has(owner)) return;
    let topics = this.pending.get(owner);
    if (!topics) {
      topics = new Map();
      this.pending.set(owner, topics);
      // Deliver after the current (possibly transactional) write, coalescing bursts.
      queueMicrotask(() => this.flush(owner));
    }
    let keys = topics.get(topic);
    if (!keys) topics.set(topic, (keys = new Set()));
    if (key) keys.add(key);
  }

  /** Streams changes for `owner` until the client leaves, loses access, or the Gateway stops. */
  open(owner: string, res: Response, stillAuthorized: () => Promise<boolean>): boolean {
    if (this.closed || this.count >= MAX_STREAMS || res.closed || res.destroyed || res.writableEnded) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    let beats = 0;
    const heartbeat = setInterval(() => {
      this.write(stream, ': ping\n\n');
      if (++beats % REAUTHORIZE_EVERY_BEATS === 0) {
        void stillAuthorized().then(
          ok => {
            if (!ok) {
              this.remove(stream);
              res.end();
            }
          },
          () => {
            this.remove(stream);
            res.end();
          },
        );
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
    const stream: Stream = {
      owner,
      res,
      heartbeat,
    };
    let owned = this.streams.get(owner);
    if (owned && owned.size >= MAX_STREAMS_PER_OWNER) {
      const oldest = owned.values().next().value;
      if (oldest) {
        this.remove(oldest);
        oldest.res.destroy();
      }
      owned = this.streams.get(owner);
    }
    if (!owned) this.streams.set(owner, (owned = new Set()));
    owned.add(stream);
    this.count++;
    res.on('close', () => this.remove(stream));
    // Tells the tab it is live, so it re-reads anything it may have missed while disconnected.
    this.write(stream, 'event: ready\ndata: {}\n\n');
    return true;
  }

  /** Ends every stream; called when the Gateway shuts down so it can drain. */
  close(): void {
    this.closed = true;
    for (const owned of [...this.streams.values()]) {
      for (const stream of [...owned]) {
        this.remove(stream);
        stream.res.end();
      }
    }
  }

  private flush(owner: string): void {
    const topics = this.pending.get(owner);
    this.pending.delete(owner);
    const streams = this.streams.get(owner);
    if (!topics || !streams) return;
    for (const [topic, keys] of topics) {
      let detail: Record<string, unknown> | undefined;
      try {
        detail = this.details[topic]?.(owner, [...keys]);
      } catch {
        detail = undefined;
      }
      let frame = `event: change\ndata: ${JSON.stringify({ ...detail, topic })}\n\n`;
      if (frame.length > MAX_EVENT_BYTES) frame = `event: change\ndata: ${JSON.stringify({ topic })}\n\n`;
      for (const stream of [...streams]) this.write(stream, frame);
    }
  }

  private write(stream: Stream, frame: string): void {
    if (stream.res.writableEnded || stream.res.destroyed || stream.res.closed) {
      this.remove(stream);
      return;
    }
    if (stream.res.writableLength > MAX_BUFFERED_BYTES) {
      this.remove(stream);
      stream.res.destroy();
      return;
    }
    stream.res.write(frame);
  }

  private remove(stream: Stream): void {
    clearInterval(stream.heartbeat);
    const owned = this.streams.get(stream.owner);
    if (!owned?.delete(stream)) return;
    this.count--;
    if (!owned.size) this.streams.delete(stream.owner);
  }
}
