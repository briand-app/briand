import {
  CONFIDENTIAL_CHANNEL_VERSION,
  ConfidentialSecurityError,
  WORKER_EXTERNAL_MEDIA_CAPABILITY_PROTOCOL,
  WORKER_RELAY_PROTOCOL,
  type RelayToWorkerMessage,
  type WorkerToRelayMessage,
} from './confidential-contracts.js';

/**
 * Builds the `Sec-WebSocket-Protocol` list offered by a confidential worker to `ConfidentialSessionDO`.
 * Always offers `briand-worker-v1` and `briand-cap.external-media-v1`, plus `briand-instance.<id>` when set.
 * Older relays safely ignore unknown capability tokens while selecting `briand-worker-v1`.
 */
export function buildWorkerRelaySubprotocols(instanceId?: string): string[] {
  const trimmed = typeof instanceId === 'string' ? instanceId.trim() : '';
  return [
    WORKER_RELAY_PROTOCOL,
    ...(trimmed ? [`briand-instance.${trimmed}`] : []),
    WORKER_EXTERNAL_MEDIA_CAPABILITY_PROTOCOL,
  ];
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', listener: (event: unknown) => void): void;
}

export interface WebSocketConnectOptions {
  headers?: Record<string, string>;
}

export type WebSocketConstructor = new (
  url: string,
  protocolsOrOptions?: string | string[] | WebSocketConnectOptions,
) => WebSocketLike;

const WS_OPEN = 1;

export interface ConfidentialRelayClientOptions {
  /** Outbound WSS URL for `ConfidentialSessionDO` — MUST carry only opaque `sessionId`, never `ownerDid` or `PK_B`. */
  relayUrl: string;
  sessionId: string;
  /** Optional WebSocket subprotocols (WHATWG-compatible auth e.g. `briand-worker-v1, briand-instance.<id>`). */
  protocols?: string[];
  /** Optional outbound HTTP upgrade headers fallback when `protocols` is omitted. */
  headers?: Record<string, string>;
  /** Optional custom WS constructor (for unit/fault tests). */
  webSocketCtor?: WebSocketConstructor;
  /** Maximum continuous disconnection window before firing `onDisconnectTimeout`. */
  maxDisconnectMs?: number;
  /** Initial reconnect backoff (ms). */
  reconnectBaseMs?: number;
  /** Maximum reconnect backoff (ms). */
  reconnectMaxMs?: number;
  /** Keep Node's event loop alive across reconnect/disconnect timers (daemon mode inside TDX guest). */
  keepAlive?: boolean;
  /** Optional worker-initiated heartbeat ping interval (ms). Disabled when omitted or `<= 0`. */
  pingIntervalMs?: number;
  onOpen?: () => void;
  onClose?: (code: number) => void;
  onError?: () => void;
  onMessage: (message: RelayToWorkerMessage) => void | Promise<void>;
  onDisconnectTimeout?: (disconnectedForMs: number) => void;
  onRejectedMessage?: (reason: string) => void;
}

const RELAY_ALLOWED_KEYS: Record<RelayToWorkerMessage['type'], ReadonlySet<string>> = {
  worker_session_token: new Set(['type', 'v', 'sessionId', 'workerReconnectToken']),
  relay_ready: new Set([
    'type',
    'v',
    'sessionId',
    'workerProxyToken',
    'proxyBaseUrl',
    'maxSpendMicroUsd',
    'leaseExpiresAtMs',
    'braveApiKey',
    'keyLockerUrl',
    'vapidSecret',
    'externalMediaEnabled',
  ]),
  wake_start: new Set(['type', 'v', 'sessionId', 'workspaceId', 'wakeReason', 'wakeChallenge', 'relayPkB']),
  browser_hello: new Set(['type', 'v', 'sessionId', 'deviceId', 'challengeB', 'pkB', 'clientTimeMs']),
  browser_join: new Set(['type', 'v', 'sessionId', 'deviceId', 'challengeB', 'pkB', 'clientTimeMs']),
  ciphertext_frame: new Set(['type', 'v', 'sessionId', 'deviceId', 'frame']),
  device_disconnected: new Set(['type', 'v', 'sessionId', 'deviceId', 'remainingDevices']),
  session_terminated: new Set(['type', 'v', 'sessionId', 'reason']),
  error: new Set(['type', 'v', 'code']),
  ping: new Set(['type', 'v', 'ts']),
  pong: new Set(['type', 'v', 'ts']),
};

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/**
 * Validates that the outbound relay URL contains NO sensitive identifiers
 * (`ownerDid`, `did:`, `pkB`, `challenge`, `kUser`, `token`, `secret`).
 */
export function assertOpaqueRelayUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ConfidentialSecurityError('Invalid relay WebSocket URL.', 'INVALID_RELAY_URL', 400);
  }
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1';
  if (parsed.protocol !== 'wss:' && !(isLocal && parsed.protocol === 'ws:')) {
    throw new ConfidentialSecurityError(
      'Relay WebSocket must use wss:// (or loopback ws:// in tests).',
      'INSECURE_RELAY_URL',
      400,
    );
  }
  if (parsed.username || parsed.password) {
    throw new ConfidentialSecurityError('Relay URL must not embed credentials.', 'INVALID_RELAY_URL', 400);
  }
  const lower = parsed.href.toLowerCase();
  for (const forbidden of [
    'did:',
    'ownerdid',
    'pkb',
    'challenge',
    'kuser',
    'delegate',
    'api_key',
    'apikey',
    'secret',
  ]) {
    if (lower.includes(forbidden)) {
      throw new ConfidentialSecurityError(
        `Relay URL must stay opaque; forbidden parameter fragment "${forbidden}" rejected.`,
        'SENSITIVE_RELAY_URL',
        400,
      );
    }
  }
  return parsed;
}

/**
 * Outbound-only WebSocket client from the GCP Intel TDX user VM to `ConfidentialSessionDO`.
 * - Aligned verbatim with `infra/cloudflare/private-api/src/contracts.ts` (`v: 1`, strict unknown-key rejection).
 * - Opens zero listening ports; never exposes `/internal/worker/*`.
 * - Arms a continuous-disconnect watchdog so an unreachable relay triggers self-poweroff.
 */
export class ConfidentialRelayClient {
  private readonly url: URL;
  private readonly wsCtor: WebSocketConstructor;
  private readonly maxDisconnectMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private ws?: WebSocketLike;
  private closed = false;
  private connectedOnce = false;
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private disconnectTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private disconnectedAt?: number;
  /** Ephemeral per-session reconnect token kept strictly in RAM (cleared on close). */
  private workerReconnectToken?: string;
  private readonly outboxQueue: string[] = [];

  constructor(private readonly options: ConfidentialRelayClientOptions) {
    if (!options.sessionId || !/^[a-zA-Z0-9_-]{8,128}$/.test(options.sessionId)) {
      throw new ConfidentialSecurityError('Relay client requires an opaque sessionId.', 'INVALID_SESSION_ID', 400);
    }
    this.url = assertOpaqueRelayUrl(options.relayUrl);
    const ctor = options.webSocketCtor ?? (globalThis.WebSocket as unknown as WebSocketConstructor | undefined);
    if (!ctor) {
      throw new ConfidentialSecurityError('No WebSocket implementation available.', 'WS_UNAVAILABLE', 500);
    }
    this.wsCtor = ctor;
    this.maxDisconnectMs = Math.max(250, options.maxDisconnectMs ?? 90_000);
    this.reconnectBaseMs = Math.max(25, options.reconnectBaseMs ?? 250);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, options.reconnectMaxMs ?? 5_000);
  }

  connect(): void {
    if (this.closed) return;
    if (this.ws && this.ws.readyState === WS_OPEN) return;
    this.armDisconnectWatchdog();

    const baseProtocols = this.options.protocols ?? [];
    const protocols = this.workerReconnectToken
      ? [
          ...(baseProtocols.length ? baseProtocols : [WORKER_RELAY_PROTOCOL]),
          `briand-reconnect.${this.workerReconnectToken}`,
        ]
      : this.options.protocols;
    const ws = protocols?.length
      ? new this.wsCtor(this.url.href, protocols)
      : this.options.headers
        ? new this.wsCtor(this.url.href, { headers: this.options.headers })
        : new this.wsCtor(this.url.href);
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.closed || this.ws !== ws) {
        ws.close(1000, 'stale');
        return;
      }
      this.connectedOnce = true;
      this.attempt = 0;
      this.clearDisconnectWatchdog();
      this.startPingTimer(ws);
      this.flushQueue();
      this.options.onOpen?.();
    });

    ws.addEventListener('message', event => {
      if (this.closed || this.ws !== ws) return;
      const raw = (event as { data?: unknown })?.data;
      if (typeof raw !== 'string' || raw.length > 1024 * 1024) {
        this.options.onRejectedMessage?.('invalid_frame_type_or_size');
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        const value = JSON.parse(raw);
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          this.options.onRejectedMessage?.('non_object_json');
          return;
        }
        parsed = value as Record<string, unknown>;
      } catch {
        this.options.onRejectedMessage?.('invalid_json');
        return;
      }
      const type = parsed.type;
      if (
        typeof type !== 'string' ||
        parsed.v !== CONFIDENTIAL_CHANNEL_VERSION ||
        !Object.hasOwn(RELAY_ALLOWED_KEYS, type)
      ) {
        this.options.onRejectedMessage?.('disallowed_message_type_or_version');
        return;
      }
      const allowedKeys = RELAY_ALLOWED_KEYS[type as RelayToWorkerMessage['type']];
      if (!hasOnlyKeys(parsed, allowedKeys)) {
        this.options.onRejectedMessage?.('unexpected_relay_field');
        return;
      }
      if (type !== 'ping' && type !== 'pong' && type !== 'error' && parsed.sessionId !== this.options.sessionId) {
        this.options.onRejectedMessage?.('session_id_mismatch');
        return;
      }
      if (type === 'worker_session_token') {
        const tok = parsed.workerReconnectToken;
        if (typeof tok !== 'string' || !/^[a-zA-Z0-9._-]{16,256}$/.test(tok)) {
          this.options.onRejectedMessage?.('invalid_reconnect_token');
          return;
        }
        this.workerReconnectToken = tok;
      }
      if (
        type === 'relay_ready' &&
        parsed.externalMediaEnabled !== undefined &&
        typeof parsed.externalMediaEnabled !== 'boolean'
      ) {
        this.options.onRejectedMessage?.('invalid_relay_ready_external_media_flag');
        return;
      }
      void Promise.resolve(this.options.onMessage(parsed as unknown as RelayToWorkerMessage)).catch(() => {
        this.options.onRejectedMessage?.('handler_error');
      });
    });

    ws.addEventListener('close', event => {
      if (this.ws === ws) this.ws = undefined;
      this.clearPingTimer();
      if (this.closed) return;
      const rawCode = (event as { code?: unknown } | undefined)?.code;
      const code = typeof rawCode === 'number' && Number.isFinite(rawCode) ? rawCode : 0;
      this.options.onClose?.(code);
      this.armDisconnectWatchdog();
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (this.closed) return;
      this.options.onError?.();
      this.armDisconnectWatchdog();
    });
  }

  send(message: WorkerToRelayMessage): boolean {
    if (this.closed) return false;
    const serialized = JSON.stringify(message);
    if (this.ws && this.ws.readyState === WS_OPEN) {
      try {
        this.ws.send(serialized);
        return true;
      } catch {
        /* queue and reconnect */
      }
    }
    if (this.outboxQueue.length < 128) {
      this.outboxQueue.push(serialized);
    }
    return false;
  }

  isConnected(): boolean {
    return Boolean(this.ws && this.ws.readyState === WS_OPEN);
  }

  hasConnectedOnce(): boolean {
    return this.connectedOnce;
  }

  close(reason = 'shutdown'): void {
    if (this.closed) return;
    this.closed = true;
    this.workerReconnectToken = undefined;
    this.outboxQueue.length = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.clearDisconnectWatchdog();
    this.clearPingTimer();
    if (this.ws) {
      try {
        this.ws.close(1000, reason.slice(0, 64));
      } catch {
        /* ignore close errors */
      }
      this.ws = undefined;
    }
  }

  private flushQueue(): void {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return;
    while (this.outboxQueue.length > 0) {
      const next = this.outboxQueue[0];
      try {
        this.ws.send(next);
        this.outboxQueue.shift();
      } catch {
        break;
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const exp = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** Math.min(this.attempt, 6));
    const jitter = Math.floor(Math.random() * Math.min(200, Math.ceil(exp * 0.2)));
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, exp + jitter);
    if (!this.options.keepAlive) {
      this.reconnectTimer.unref?.();
    }
  }

  private armDisconnectWatchdog(): void {
    if (this.closed || this.disconnectTimer) return;
    this.disconnectedAt = Date.now();
    this.disconnectTimer = setTimeout(() => {
      this.disconnectTimer = undefined;
      if (this.closed || this.isConnected()) return;
      const elapsed = Date.now() - (this.disconnectedAt ?? Date.now());
      this.options.onDisconnectTimeout?.(elapsed);
    }, this.maxDisconnectMs);
    if (!this.options.keepAlive) {
      this.disconnectTimer.unref?.();
    }
  }

  private startPingTimer(ws: WebSocketLike): void {
    this.clearPingTimer();
    const intervalMs = this.options.pingIntervalMs ?? 0;
    if (intervalMs <= 0) return;
    this.pingTimer = setInterval(() => {
      if (this.closed || this.ws !== ws || ws.readyState !== WS_OPEN) return;
      this.send({ type: 'ping', v: CONFIDENTIAL_CHANNEL_VERSION, ts: Date.now() });
    }, intervalMs);
    if (!this.options.keepAlive) {
      this.pingTimer.unref?.();
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
  }

  private clearDisconnectWatchdog(): void {
    this.disconnectedAt = undefined;
    if (this.disconnectTimer) {
      clearTimeout(this.disconnectTimer);
      this.disconnectTimer = undefined;
    }
  }
}
