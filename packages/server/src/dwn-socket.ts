import { createHash, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

/**
 * DWN requests over a WebSocket.
 *
 * A DWN server answers `dwn.processMessage` on a socket as well as over HTTP: one JSON-RPC text frame out, one
 * back, matched by id (@enbox/dwn-clients `WebSocketDwnRpcClient.processMessage` and @enbox/dwn-server
 * `SocketConnection.message`). A socket carries JSON only, so it suits every request that has no record data in
 * either direction: queries, deletes, configuration. Writes and reads, which carry the record itself, stay on
 * HTTP. Requests on a socket skip the HTTP connection and the server's per-address HTTP limit; the per-account
 * limit applies to both (see `dwn-pacing.ts`).
 *
 * This is request and response only. Subscriptions are deliberately not offered: background work is bounded
 * operations, and a worker is suspended when idle.
 */

export interface Address {
  address: string;
  family: 4 | 6;
}

/** The socket could not carry the request (not connected, closed, or silent). The request can go over HTTP instead. */
export class SocketUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SocketUnavailable';
  }
}

export interface JsonRpcAnswer {
  result?: any;
  error?: { code: number; message?: string; data?: any };
}

export interface DwnSocketOptions {
  /** How long the connection may take to open. */
  connectTimeoutMs?: number;
  /** How long one request may go unanswered, unless the request says otherwise. */
  responseTimeoutMs?: number;
  /** How long a socket with nothing under way stays open. A suspended worker must not be holding one. */
  idleMs?: number;
  /** The largest frame accepted from the DWN. */
  maxFrameBytes?: number;
  /** How long sockets to a DWN are left alone after one could not be opened or went silent. */
  coolOffMs?: number;
}

const DEFAULTS = {
  connectTimeoutMs: 5000,
  responseTimeoutMs: 30_000,
  idleMs: 20_000,
  maxFrameBytes: 8 * 1024 * 1024,
  coolOffMs: 30_000,
};

const MAX_RESTING_ENTRIES = 256;

interface Pending {
  resolve: (answer: JsonRpcAnswer) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  release: () => void;
}

/** One open connection to one DWN. */
export class DwnSocket {
  private readonly pending = new Map<string, Pending>();
  private idle: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  private constructor(
    private readonly socket: WebSocket,
    private readonly options: Required<DwnSocketOptions>,
    private readonly onClose: () => void,
  ) {
    socket.on('message', (data, isBinary) => {
      if (!isBinary) this.receive(data.toString());
    });
    socket.on('close', () => this.shut('The DWN closed the socket.'));
    socket.on('error', () => this.shut('The socket to the DWN failed.'));
    this.rest();
  }

  /**
   * Opens a socket to `url` at exactly `address`: the name was resolved and checked by the caller, and must not be
   * resolved again here, or a second answer could point somewhere the first check would have refused.
   */
  static connect(
    url: URL,
    address: Address,
    headers: Record<string, string>,
    options: DwnSocketOptions,
    onClose: () => void,
    signal?: AbortSignal,
  ): Promise<DwnSocket> {
    const settings = { ...DEFAULTS, ...options };
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SocketUnavailable('The socket was closed.'));
        return;
      }
      let socket: WebSocket;
      try {
        socket = new WebSocket(url, {
          headers,
          handshakeTimeout: settings.connectTimeoutMs,
          followRedirects: false,
          perMessageDeflate: false,
          maxPayload: settings.maxFrameBytes,
          lookup: (_host: string, lookupOptions: { all?: boolean } | undefined, callback: (...args: any[]) => void) => {
            if (typeof lookupOptions === 'object' && lookupOptions?.all) callback(null, [address]);
            else callback(null, address.address, address.family);
          },
        } as WebSocket.ClientOptions);
      } catch (error) {
        reject(new SocketUnavailable(error instanceof Error ? error.message : 'The socket could not be opened.'));
        return;
      }
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', fail);
        socket.removeAllListeners();
        socket.on('error', () => {});
        socket.terminate();
        reject(new SocketUnavailable('The socket to the DWN could not be opened.'));
      };
      signal?.addEventListener('abort', fail, { once: true });
      socket.once('error', fail);
      socket.once('unexpected-response', fail);
      socket.once('open', () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', fail);
        socket.removeListener('error', fail);
        socket.removeListener('unexpected-response', fail);
        resolve(new DwnSocket(socket, settings, onClose));
      });
    });
  }

  get usable(): boolean {
    return !this.closed && this.socket.readyState === WebSocket.OPEN;
  }

  /** Sends one JSON-RPC request and resolves with its answer. Rejects with `SocketUnavailable` when the socket cannot carry it. */
  request(
    method: string,
    params: unknown,
    limits: { signal?: AbortSignal | null; timeoutMs?: number } = {},
  ): Promise<JsonRpcAnswer> {
    return new Promise((resolve, reject) => {
      if (!this.usable) {
        reject(new SocketUnavailable('The socket to the DWN is not open.'));
        return;
      }
      const { signal } = limits;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error('The request was cancelled.'));
        return;
      }
      const id = randomUUID();
      const abandon = () => {
        const waiting = this.pending.get(id);
        if (!waiting) return;
        this.settle(id);
        reject(signal!.reason ?? new Error('The request was cancelled.'));
      };
      const timer = setTimeout(
        () => {
          // A socket that swallowed a request is not to be trusted with the next one.
          this.shut('The DWN did not answer on the socket in time.');
        },
        Math.min(Math.max(limits.timeoutMs ?? this.options.responseTimeoutMs, 1000), 300_000),
      );
      this.pending.set(id, { resolve, reject, timer, release: () => signal?.removeEventListener('abort', abandon) });
      signal?.addEventListener('abort', abandon, { once: true });
      if (this.idle) {
        clearTimeout(this.idle);
        this.idle = undefined;
      }
      this.socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }), error => {
        if (error) this.shut('The request could not be written to the socket.');
      });
    });
  }

  close(): void {
    this.shut('The socket was closed.');
  }

  private receive(text: string): void {
    let frame: any;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!frame || typeof frame.id !== 'string') return;
    const waiting = this.pending.get(frame.id);
    if (!waiting) return;
    this.settle(frame.id);
    if (frame.result === undefined && frame.error === undefined)
      waiting.reject(new Error('The DWN returned an invalid RPC response.'));
    else waiting.resolve({ result: frame.result, error: frame.error });
  }

  /** Forgets a request that has its answer (or no longer wants one) and starts the idle clock when none remain. */
  private settle(id: string): void {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    waiting.release();
    this.pending.delete(id);
    if (!this.pending.size) this.rest();
  }

  private rest(): void {
    if (this.closed) return;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.shut('The socket was idle.'), this.options.idleMs);
    // An idle socket must never be what keeps the process alive.
    this.idle.unref?.();
  }

  private shut(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.idle) clearTimeout(this.idle);
    for (const [, waiting] of this.pending) {
      clearTimeout(waiting.timer);
      waiting.release();
      waiting.reject(new SocketUnavailable(reason));
    }
    this.pending.clear();
    this.socket.removeAllListeners();
    this.socket.on('error', () => {});
    try {
      this.socket.terminate();
    } catch {
      /* Already gone. */
    }
    this.onClose();
  }
}

/** The open sockets of this process, one per DWN endpoint (and per credential presented to it). */
export class DwnSockets {
  private readonly open = new Map<string, DwnSocket>();
  private readonly opening = new Map<
    string,
    { promise: Promise<DwnSocket | undefined>; controller: AbortController }
  >();
  private readonly restingUntil = new Map<string, number>();
  private generation = 0;
  constructor(private readonly options: DwnSocketOptions = {}) {}

  private markResting(key: string): void {
    const now = Date.now();
    this.restingUntil.delete(key);
    if (this.restingUntil.size >= MAX_RESTING_ENTRIES) {
      for (const [k, until] of this.restingUntil) {
        if (until <= now) this.restingUntil.delete(k);
      }
      while (this.restingUntil.size >= MAX_RESTING_ENTRIES) {
        const oldest = this.restingUntil.keys().next().value;
        if (oldest === undefined) break;
        this.restingUntil.delete(oldest);
      }
    }
    this.restingUntil.set(key, now + (this.options.coolOffMs ?? DEFAULTS.coolOffMs));
  }

  /**
   * A socket to the endpoint, opened if there is none. Undefined when one cannot be had right now: the endpoint is
   * resting after a failure, or the connection could not be made. The caller then uses HTTP.
   *
   * `locate` resolves and checks the endpoint's address; it runs only when a connection is actually opened.
   */
  async get(
    endpoint: URL,
    locate: () => Promise<Address>,
    headers: Record<string, string> = {},
  ): Promise<DwnSocket | undefined> {
    const { url, key } = this.place(endpoint, headers);
    const ready = this.open.get(key);
    if (ready?.usable) return ready;
    const restingUntil = this.restingUntil.get(key);
    if (restingUntil !== undefined) {
      if (restingUntil > Date.now()) return undefined;
      this.restingUntil.delete(key);
    }
    let pending = this.opening.get(key);
    if (!pending) {
      const gen = this.generation;
      const controller = new AbortController();
      const promise = (async () => {
        try {
          const address = await locate();
          if (controller.signal.aborted || this.generation !== gen) return undefined;
          const socket = await DwnSocket.connect(
            url,
            address,
            headers,
            this.options,
            () => {
              if (this.open.get(key) === socket) this.open.delete(key);
            },
            controller.signal,
          );
          if (controller.signal.aborted || this.generation !== gen) {
            socket.close();
            return undefined;
          }
          this.open.set(key, socket);
          return socket;
        } catch {
          if (!controller.signal.aborted && this.generation === gen) {
            this.markResting(key);
          }
          return undefined;
        } finally {
          if (this.opening.get(key)?.controller === controller) {
            this.opening.delete(key);
          }
        }
      })();
      pending = { promise, controller };
      this.opening.set(key, pending);
    }
    return pending.promise;
  }

  /** A request on this endpoint's socket went unanswered or the socket dropped: use HTTP for a while. */
  rest(endpoint: URL, headers: Record<string, string> = {}): void {
    this.markResting(this.place(endpoint, headers).key);
  }

  /** The socket address of an endpoint, and the pool's name for it with the credential presented. */
  private place(endpoint: URL, headers: Record<string, string>): { url: URL; key: string } {
    const url = new URL(endpoint.href);
    url.protocol = endpoint.protocol === 'http:' ? 'ws:' : 'wss:';
    url.search = '';
    url.hash = '';
    return {
      url,
      key: `${url.href}\0${createHash('sha256')
        .update(JSON.stringify(Object.entries(headers).sort()))
        .digest('hex')}`,
    };
  }

  get size(): number {
    return this.open.size;
  }

  get restingSize(): number {
    return this.restingUntil.size;
  }

  /** Closes every open and in-flight socket. Called before a worker is suspended and when the process ends. */
  closeAll(): void {
    this.generation++;
    for (const entry of [...this.opening.values()]) entry.controller.abort();
    this.opening.clear();
    for (const socket of [...this.open.values()]) socket.close();
    this.open.clear();
  }
}
