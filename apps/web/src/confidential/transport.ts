import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import {
  assertConfidentialUrlAllowed,
  getConfidentialApiOrigin,
  getExpectedReleaseChannel,
  isConfidentialMode,
  isPrivateRelayHttpPath,
} from './config';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  MAX_RPC_REASSEMBLED_BYTES,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  RPC_CHUNK_PLAINTEXT_BYTES,
  createConfidentialChannel,
  decryptQueueEnvelope,
  encryptQueueEnvelope,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  type AttestationEvidenceBundle,
  type ConfidentialChannel,
  type ConfidentialChannelBinding,
  type ConfidentialChannelFrame,
  type EncryptedQueueEnvelope,
  type SealedWorkerCredentialsEnvelope,
  type WorkspaceUserKeyRecord,
} from './contracts';
import { markCollectionSharedWithStandard, setKnownStandardGrantedModules } from './vault';
import { verificationStore, verifyWorkerAttestation } from './verifier';

export interface EncryptedRpcResponse {
  requestId: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bodyBase64?: string;
}

export interface ConfidentialSessionInitResult {
  ready: boolean;
  modules: string[];
  standardSharedModules?: string[];
  keyLockerOptOut?: boolean;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: any) => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: (event: any) => void): void;
}

export interface ConfidentialTransportDeps {
  fetch?: typeof fetch;
  createWebSocket?: (url: string, protocols?: string | string[]) => WebSocketLike;
  getAuthHeaders?: () => Record<string, string>;
  pingIntervalMs?: number;
  resumeRetryDelayMs?: number;
}

const WS_OPEN = 1;
const HANDSHAKE_TIMEOUT_MS = 150_000;
const RPC_TIMEOUT_MS = 180_000;
const WS_PING_INTERVAL_MS = 25_000;
const RESUME_RETRY_DELAY_MS = 1_500;
const DEFAULT_LEASE_TTL_MS = 10 * 60_000;
const KEY_LOCKER_STORAGE_PREFIX = 'briand:private:key-locker-opt-out:v1:';
const ACTIVE_SESSION_STORAGE_PREFIX = 'briand:private:active-session:v1:';
const OPAQUE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,96}$/;
const LIVE_SESSION_STATES = new Set(['allocating', 'worker_connected', 'active']);
const DEAD_SESSION_STATES = new Set(['terminated', 'draining']);

interface SavedConfidentialSession {
  sessionId: string;
  browserWsUrl: string;
  leaseExpiresAtMs: number;
}

class SessionFatalHandshakeError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'SessionFatalHandshakeError';
  }
}

class HandshakeWsClosedError extends Error {
  constructor(message = 'Private workspace connection closed before verification completed.') {
    super(message);
    this.name = 'HandshakeWsClosedError';
  }
}

export function readSavedConfidentialSession(ownerDid: string): SavedConfidentialSession | undefined {
  if (!ownerDid) return undefined;
  try {
    if (typeof localStorage === 'undefined') return undefined;
    const raw = localStorage.getItem(ACTIVE_SESSION_STORAGE_PREFIX + ownerDid);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<SavedConfidentialSession>;
    if (
      typeof parsed?.sessionId !== 'string' ||
      !parsed.sessionId ||
      typeof parsed.browserWsUrl !== 'string' ||
      !Number.isFinite(parsed.leaseExpiresAtMs) ||
      (parsed.leaseExpiresAtMs as number) <= Date.now()
    ) {
      localStorage.removeItem(ACTIVE_SESSION_STORAGE_PREFIX + ownerDid);
      return undefined;
    }
    return {
      sessionId: parsed.sessionId,
      browserWsUrl: parsed.browserWsUrl,
      leaseExpiresAtMs: parsed.leaseExpiresAtMs as number,
    };
  } catch {
    return undefined;
  }
}

function writeSavedConfidentialSession(ownerDid: string, session: SavedConfidentialSession): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ACTIVE_SESSION_STORAGE_PREFIX + ownerDid, JSON.stringify(session));
    }
  } catch {
    /* ignore storage restrictions */
  }
}

const VM_FAULT_ATTESTATION_CODES: ReadonlySet<string> = new Set([
  'BUILD_FINGERPRINT_MISMATCH',
  'INSECURE_BOOT_MODE',
  'TRUST_ROOTS_MISMATCH',
  'INVALID_MANIFEST',
  'MANIFEST_POLICY_WEAK',
  'MANIFEST_KEY_UNTRUSTED',
  'MANIFEST_SIGNATURE_INVALID',
  'MANIFEST_QUORUM_NOT_MET',
  'MANIFEST_EXPIRED',
  'ROLE_MISMATCH',
  'GCP_PZID_REJECTED',
  'MR_TD_MISMATCH',
  'MR_CONFIG_ID_MISMATCH',
  'MR_OWNER_MISMATCH',
  'RT_MR_MISMATCH',
  'INVALID_CCEL',
  'CCEL_MISSING',
  'INVALID_QUOTE',
  'QUOTE_HASH_MISMATCH',
  'QUOTE_VERIFICATION_FAILED',
  'TD_DEBUG_ENABLED',
  'TD_MIGRATABLE_REJECTED',
  'TD_ATTRIBUTES_RESERVED_NONZERO',
  'TCB_STATUS_REJECTED',
  'UNSUPPORTED_TEE',
  'EXPIRED_COLLATERAL',
  'INVALID_COLLATERAL',
  'INVALID_CRL',
]);

export function isVmFaultAttestationCode(code: string | undefined): boolean {
  if (!code) return false;
  if (VM_FAULT_ATTESTATION_CODES.has(code)) return true;
  return code.startsWith('CCEL_') && code !== 'CCEL_POLICY_INVALID';
}

export function clearSavedConfidentialSession(ownerDid?: string): void {
  if (!ownerDid) return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(ACTIVE_SESSION_STORAGE_PREFIX + ownerDid);
    }
  } catch {
    /* ignore storage restrictions */
  }
}

function acquireScreenWakeLock(): () => void {
  let released = false;
  let sentinel: { release(): Promise<void> } | undefined;
  let acquiring = false;

  const requestLock = () => {
    if (released || acquiring || sentinel) return;
    if (typeof navigator === 'undefined') return;
    const wakeLock = (
      navigator as unknown as {
        wakeLock?: { request?: (type: 'screen') => Promise<{ release(): Promise<void> }> };
      }
    ).wakeLock;
    if (typeof wakeLock?.request !== 'function') return;
    acquiring = true;
    void wakeLock
      .request('screen')
      .then(s => {
        if (released) {
          void s.release().catch(() => {});
          return;
        }
        sentinel = s;
      })
      .catch(() => {
        /* Wake lock is best-effort and may be unsupported or denied. */
      })
      .finally(() => {
        acquiring = false;
      });
  };

  const onVisibilityChange = () => {
    if (released) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      sentinel = undefined;
      requestLock();
    }
  };

  requestLock();
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return () => {
    if (released) return;
    released = true;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    const active = sentinel;
    sentinel = undefined;
    if (active) {
      void active.release().catch(() => {});
    }
  };
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  return reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitUntilDocumentVisible(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      document.removeEventListener('visibilitychange', onVisibility);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pageshow', onPageShow);
      }
    };
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal!));
    };
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') {
        cleanup();
        resolve();
      }
    };
    const onPageShow = () => {
      if (document.visibilityState !== 'hidden') {
        cleanup();
        resolve();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    document.addEventListener('visibilitychange', onVisibility);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pageshow', onPageShow);
    }
  });
}

function startWsPingKeepalive(ws: WebSocketLike, intervalMs: number): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {};
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || ws.readyState !== WS_OPEN) {
      stop();
      return;
    }
    try {
      ws.send(JSON.stringify({ type: 'ping', v: CONFIDENTIAL_CHANNEL_VERSION, ts: Date.now() }));
    } catch {
      /* close listener handles dropped socket */
    }
  }, intervalMs);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    ws.removeEventListener('close', stop);
  };
  ws.addEventListener('close', stop, { once: true });
  return stop;
}

function extractBearerJwt(headers: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') continue;
    const match = /^Bearer\s+([A-Za-z0-9._-]+)$/.exec(value.trim());
    if (match?.[1] && match[1].length >= 16) return match[1];
  }
  return undefined;
}

function readJwtOpaqueClaim(jwt: string | undefined, claim: 'workspace' | 'deviceId'): string | undefined {
  if (!jwt) return undefined;
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const json = new TextDecoder().decode(fromBase64Url(parts[1]));
    const payload = JSON.parse(json) as Record<string, unknown>;
    const value = payload[claim];
    if (typeof value === 'string' && OPAQUE_ID_PATTERN.test(value)) {
      return value;
    }
  } catch {
    /* ignore non-JWT or malformed token payload */
  }
  return undefined;
}

/**
 * Resolves an opaque workspace ID matching `private-api`'s `OPAQUE_ID_PATTERN`
 * (`/^[a-zA-Z0-9_-]{8,96}$/`): prefers `claims.workspace` from the active gateway JWT,
 * otherwise matches `private-api`'s exact derivation (`ws_` + SHA-256(`briand-private-workspace-v1:` + ownerDid)[:32]).
 */
export async function resolveOpaqueWorkspaceId(
  ownerOrWorkspace: string,
  authHeaders: Record<string, string> = {},
): Promise<string> {
  const fromJwt = readJwtOpaqueClaim(extractBearerJwt(authHeaders), 'workspace');
  if (fromJwt) return fromJwt;
  if (OPAQUE_ID_PATTERN.test(ownerOrWorkspace)) return ownerOrWorkspace;
  const digest = await sha256Hex(`briand-private-workspace-v1:${ownerOrWorkspace}`);
  return `ws_${digest.slice(0, 32)}`;
}

const keyLockerOptOutState = new Map<string, boolean>();
const keyLockerListeners = new Set<() => void>();

function notifyKeyLocker(): void {
  for (const listener of keyLockerListeners) listener();
}

export function readStoredKeyLockerOptOut(ownerDid?: string): boolean {
  if (!ownerDid) return false;
  if (keyLockerOptOutState.has(ownerDid)) return keyLockerOptOutState.get(ownerDid)!;
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY_LOCKER_STORAGE_PREFIX + ownerDid) : null;
    const value = raw === '1';
    keyLockerOptOutState.set(ownerDid, value);
    return value;
  } catch {
    return false;
  }
}

export function writeStoredKeyLockerOptOut(ownerDid: string, optOut: boolean): void {
  keyLockerOptOutState.set(ownerDid, optOut);
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(KEY_LOCKER_STORAGE_PREFIX + ownerDid, optOut ? '1' : '0');
    }
  } catch {
    /* keep in-memory state if storage is restricted */
  }
  notifyKeyLocker();
}

export function subscribeKeyLockerOptOut(listener: () => void): () => void {
  keyLockerListeners.add(listener);
  return () => {
    keyLockerListeners.delete(listener);
  };
}

function buildWsUrl(apiOrigin: string, browserWsUrl: string): string {
  const base = apiOrigin || (typeof window !== 'undefined' ? window.location.origin : 'https://private-api.briand.app');
  const url = new URL(browserWsUrl, base);
  url.protocol = url.protocol === 'http:' ? 'ws:' : url.protocol === 'https:' ? 'wss:' : url.protocol;
  return url.toString();
}

function getOrCreateDeviceId(): string {
  const key = 'briand:private:device-id:v1';
  try {
    const existing = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
    if (existing && /^[A-Za-z0-9._-]{8,64}$/.test(existing)) return existing;
    const id = `dev-${crypto.randomUUID()}`;
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, id);
    return id;
  } catch {
    return `dev-${crypto.randomUUID()}`;
  }
}

function bytesFromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const utf8Encoder = new TextEncoder();

function generateTabId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function splitStringByUtf8Bytes(input: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let start = 0;
  let bytes = 0;
  for (let i = 0; i < input.length; ) {
    const code = input.codePointAt(i)!;
    const charLen = code > 0xffff ? 2 : 1;
    const charBytes = code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    if (bytes > 0 && bytes + charBytes > maxBytes) {
      chunks.push(input.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += charBytes;
    i += charLen;
  }
  if (start < input.length) chunks.push(input.slice(start));
  return chunks;
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

/**
 * Manages the verified mutually authenticated channel between `private.briand.app`
 * and the user's dedicated GCP Intel TDX VM over Cloudflare's RAM-only WebSocket relay.
 * Zero plaintext user content, delegates, or `K_user` keys ever leave this class unencrypted.
 */
export class ConfidentialTransport {
  private owner?: string;
  private sessionId?: string;
  private deviceId = getOrCreateDeviceId();
  private readonly tabId = generateTabId();
  private connectionId = '';
  private ws?: WebSocketLike;
  private stopPing?: () => void;
  private cleanupPageHide?: () => void;
  private channel?: ConfidentialChannel;
  private verifiedBinding?: ConfidentialChannelBinding;
  private verifiedPkW?: string;
  private authorizedModules: string[] = [];
  private pausedCheckpoints: Array<Record<string, unknown>> = [];
  private connecting?: { owner: string; promise: Promise<ConfidentialSessionInitResult> };
  private reconcileInFlight = new Map<string, Promise<void>>();
  private pendingRpcs = new Map<
    string,
    {
      resolve: (res: EncryptedRpcResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private responseChunks = new Map<
    string,
    {
      totalChunks: number;
      parts: Array<string | undefined>;
      receivedCount: number;
      totalBytes: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private eventListeners = new Set<(event: { topic: string; detail?: unknown }) => void>();
  private closeListeners = new Set<(owner?: string) => void>();
  private pausedCheckpointListeners = new Set<(items: Array<Record<string, unknown>>) => void>();
  private authHeadersProvider: () => Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: (url: string, protocols?: string | string[]) => WebSocketLike;
  private readonly pingIntervalMs: number;
  private readonly resumeRetryDelayMs: number;
  private recvQueue: Promise<void> = Promise.resolve();
  private sendChain: Promise<void> = Promise.resolve();
  private attemptGen = 0;
  private activeHandshakeAbort?: AbortController;

  constructor(deps: ConfidentialTransportDeps = {}) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.wsFactory =
      deps.createWebSocket ??
      ((url, protocols) =>
        (protocols ? new WebSocket(url, protocols) : new WebSocket(url)) as unknown as WebSocketLike);
    this.authHeadersProvider = deps.getAuthHeaders ?? (() => ({}));
    this.pingIntervalMs = deps.pingIntervalMs ?? WS_PING_INTERVAL_MS;
    this.resumeRetryDelayMs = deps.resumeRetryDelayMs ?? RESUME_RETRY_DELAY_MS;
  }

  setAuthHeadersProvider(provider: () => Record<string, string>): void {
    this.authHeadersProvider = provider;
  }

  isSessionOpen(ownerDid?: string): boolean {
    if (!this.channel || !this.ws || this.ws.readyState !== WS_OPEN) return false;
    if (ownerDid && this.owner !== ownerDid) return false;
    return true;
  }

  getActiveSessionId(): string | undefined {
    return this.sessionId;
  }

  getAuthorizedModules(): readonly string[] {
    return [...this.authorizedModules];
  }

  getTabId(): string {
    return this.tabId;
  }

  getPausedCheckpoints(): readonly Record<string, unknown>[] {
    return [...this.pausedCheckpoints];
  }

  subscribePausedCheckpoints(listener: (items: Array<Record<string, unknown>>) => void): () => void {
    this.pausedCheckpointListeners.add(listener);
    return () => {
      this.pausedCheckpointListeners.delete(listener);
    };
  }

  clearPausedCheckpoints(): void {
    if (this.pausedCheckpoints.length === 0) return;
    this.pausedCheckpoints = [];
    for (const listener of this.pausedCheckpointListeners) listener([]);
  }

  async acknowledgeInterruptedCheckpoints(ownerDid: string, items: readonly Record<string, unknown>[]): Promise<void> {
    const jobIds = [
      ...new Set(
        items
          .filter(item => {
            const state =
              typeof item.state === 'string'
                ? item.state
                : typeof item.status === 'string'
                  ? item.status
                  : typeof item.outcome === 'string'
                    ? item.outcome
                    : '';
            return state === 'safe_to_retry';
          })
          .map(item => (typeof item.jobId === 'string' ? item.jobId : ''))
          .filter(id => /^[a-zA-Z0-9_-]{8,96}$/.test(id)),
      ),
    ];
    if (jobIds.length > 0) {
      await Promise.allSettled(
        jobIds.map(jobId =>
          this.relayFetch(`/v1/queue/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }, ownerDid),
        ),
      );
    }
    this.clearPausedCheckpoints();
  }

  subscribeEvents(listener: (event: { topic: string; detail?: unknown }) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  subscribeClose(listener: (owner?: string) => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  private notifyClose(owner?: string): void {
    for (const listener of this.closeListeners) listener(owner);
  }

  private sealAndSend(
    ws: WebSocketLike,
    channel: ConfidentialChannel,
    sessionId: string,
    deviceId: string,
    frameType: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const task = this.sendChain.then(async () => {
      if (this.ws !== ws || this.channel !== channel || ws.readyState !== WS_OPEN) {
        throw new Error('Private workspace channel is not connected.');
      }
      const frame = await channel.sealFrame(frameType, payload);
      if (this.ws !== ws || this.channel !== channel || ws.readyState !== WS_OPEN) {
        throw new Error('Private workspace channel is not connected.');
      }
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId,
          deviceId,
          frame,
        }),
      );
    });
    this.sendChain = task.catch(() => {});
    return task;
  }

  private activeConnectionId(): string {
    const baseDeviceId = readJwtOpaqueClaim(extractBearerJwt(this.authHeadersProvider()), 'deviceId') ?? this.deviceId;
    return `${baseDeviceId}_${this.tabId}`;
  }

  private relayUrl(relayPath: string): string {
    const normalized = relayPath.startsWith('/') ? relayPath : `/${relayPath}`;
    const resolved =
      normalized.startsWith('/v1/') || normalized === '/healthz' || normalized === '/robots.txt'
        ? normalized
        : `/api${normalized}`;
    return `${getConfidentialApiOrigin()}${resolved}`;
  }

  async relayFetch(apiPath: string, init: RequestInit = {}, expectedOwner?: string): Promise<Response> {
    const url = this.relayUrl(apiPath);
    const method = (init.method ?? 'GET').toUpperCase();
    assertConfidentialUrlAllowed(url, method);
    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const isV1 = normalizedPath.startsWith('/v1/');
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(this.authHeadersProvider())) {
      if (isV1 && key.toLowerCase() === 'x-enbox-owner') continue;
      if (!headers.has(key)) headers.set(key, value);
    }
    if (isV1) {
      headers.delete('X-Enbox-Owner');
    } else if (expectedOwner) {
      headers.set('X-Enbox-Owner', expectedOwner);
    }
    return this.fetchImpl(url, {
      credentials: getConfidentialApiOrigin() ? 'omit' : 'same-origin',
      ...init,
      headers,
    });
  }

  async relayJson<T>(apiPath: string, init: RequestInit = {}, expectedOwner?: string): Promise<T> {
    const headers = new Headers(init.headers);
    if (!headers.has('Content-Type') && init.body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await this.relayFetch(apiPath, { ...init, headers }, expectedOwner);
    const body = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
    if (!response.ok) {
      const err = new Error(body.error || `Confidential relay request failed (${response.status}).`) as Error & {
        status?: number;
        code?: string;
      };
      err.status = response.status;
      if (body.code) err.code = body.code;
      throw err;
    }
    return body as T;
  }

  /**
   * Allocates/wakes a dedicated TDX VM, executes offline WASM quote verification +
   * pinned manifest + clock sanity check, establishes the bound mutually authenticated
   * channel, and silently HPKE-seals `{ delegatedDwnSession, userKey }` to verified `pkW`.
   */
  async ensureSession(
    ownerDid: string,
    getCredentialsToSeal: () => Promise<{
      delegatedDwnSession: Record<string, unknown>;
      userKey: WorkspaceUserKeyRecord;
      grantGeneration: number;
      delegateDid?: string;
    }>,
    options?: { forceNew?: boolean },
  ): Promise<ConfidentialSessionInitResult> {
    if (!ownerDid) throw new Error('Connect your wallet first.');
    if (!options?.forceNew && this.isSessionOpen(ownerDid)) {
      return { ready: true, modules: [...this.authorizedModules] };
    }
    if (this.connecting?.owner === ownerDid && !options?.forceNew) {
      return this.connecting.promise;
    }

    if (this.owner && this.owner !== ownerDid) {
      this.clearPausedCheckpoints();
      this.close();
    } else if (options?.forceNew) {
      clearSavedConfidentialSession(ownerDid);
      this.close();
    }

    const promise = this.establishSession(ownerDid, getCredentialsToSeal, Boolean(options?.forceNew));
    this.connecting = { owner: ownerDid, promise };
    try {
      return await promise;
    } finally {
      if (this.connecting?.promise === promise) this.connecting = undefined;
    }
  }

  /**
   * Refreshes delegated DWN grants on the EXISTING open verified channel without tearing down
   * or reallocating the live TDX VM.
   */
  async refreshSessionGrants(
    ownerDid: string,
    getCredentialsToSeal: () => Promise<{
      delegatedDwnSession: Record<string, unknown>;
      userKey: WorkspaceUserKeyRecord;
      grantGeneration: number;
      delegateDid?: string;
    }>,
  ): Promise<ConfidentialSessionInitResult> {
    if (!this.isSessionOpen(ownerDid) || !this.verifiedBinding || !this.verifiedPkW) {
      throw new Error('Private workspace channel is not connected.');
    }
    const creds = await getCredentialsToSeal();
    const rawScopeProtocols = (creds.delegatedDwnSession as { scopeProtocols?: unknown })?.scopeProtocols;
    const allowedProtocols =
      Array.isArray(rawScopeProtocols) &&
      rawScopeProtocols.length > 0 &&
      rawScopeProtocols.every((p): p is string => typeof p === 'string')
        ? rawScopeProtocols
        : [];
    const sealed = await sealWorkerCredentials(this.verifiedBinding, this.verifiedPkW, {
      ownerDid,
      grantGeneration: creds.grantGeneration,
      delegatedDwnSession: creds.delegatedDwnSession,
      userKey: creds.userKey,
      allowedProtocols,
      keyLockerOptOut: readStoredKeyLockerOptOut(ownerDid),
    });
    const reply = await this.sendChannelRpc<ConfidentialSessionInitResult>(
      'session.refresh_grants',
      { envelope: sealed },
      60_000,
    );
    if (Array.isArray(reply.modules)) {
      this.authorizedModules = [...reply.modules];
    }
    if (Array.isArray(reply.standardSharedModules)) {
      setKnownStandardGrantedModules(reply.standardSharedModules);
    }
    if (typeof reply.keyLockerOptOut === 'boolean') {
      writeStoredKeyLockerOptOut(ownerDid, reply.keyLockerOptOut);
    }
    void this.reconcilePendingCheckpoints(ownerDid).catch(() => {});
    return reply;
  }

  private async fetchPendingCheckpoints(
    ownerDid: string,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; envelopes: EncryptedQueueEnvelope[] }> {
    try {
      const response = await this.relayFetch('/v1/queue/jobs?hasCheckpoint=1', { signal }, ownerDid);
      if (!response.ok) return { ok: false, envelopes: [] };
      const body = (await response.json()) as { jobs?: unknown };
      if (!body || typeof body !== 'object' || !Array.isArray(body.jobs)) {
        return { ok: false, envelopes: [] };
      }
      const envelopes: EncryptedQueueEnvelope[] = [];
      for (const entry of body.jobs) {
        if (!entry || typeof entry !== 'object') continue;
        const ct = (entry as { checkpoint_ct?: unknown }).checkpoint_ct;
        if (!ct || typeof ct !== 'object') continue;
        const candidate = ct as Partial<EncryptedQueueEnvelope>;
        if (
          typeof candidate.workspace === 'string' &&
          typeof candidate.jobId === 'string' &&
          typeof candidate.keyId === 'string' &&
          typeof candidate.field === 'string' &&
          typeof candidate.direction === 'string' &&
          typeof candidate.nonce === 'string' &&
          typeof candidate.ciphertext === 'string' &&
          candidate.version === QUEUE_ENVELOPE_VERSION
        ) {
          envelopes.push(candidate as EncryptedQueueEnvelope);
        }
      }
      return { ok: true, envelopes };
    } catch {
      return { ok: false, envelopes: [] };
    }
  }

  async reconcilePendingCheckpoints(ownerDid: string): Promise<void> {
    const existing = this.reconcileInFlight.get(ownerDid);
    if (existing) return existing;

    const promise = (async () => {
      const ws = this.ws;
      const channel = this.channel;
      const activeSessionId = this.sessionId;
      if (!ws || !channel || !activeSessionId || !this.isSessionOpen(ownerDid)) return;
      const result = await this.fetchPendingCheckpoints(ownerDid);
      if (!this.isSessionOpen(ownerDid) || this.ws !== ws || this.channel !== channel) return;
      if (!result.ok) return;
      if (result.envelopes.length === 0) {
        this.clearPausedCheckpoints();
        return;
      }
      await this.sealAndSend(
        ws,
        channel,
        activeSessionId,
        this.connectionId || this.deviceId,
        'reconcile_checkpoints',
        {
          envelopes: result.envelopes,
        },
      );
    })();

    this.reconcileInFlight.set(ownerDid, promise);
    try {
      await promise;
    } finally {
      if (this.reconcileInFlight.get(ownerDid) === promise) {
        this.reconcileInFlight.delete(ownerDid);
      }
    }
  }

  private async probeSessionStatus(
    ownerDid: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{
    kind: 'live' | 'dead' | 'transient';
    browserWsUrl?: string;
    leaseExpiresAtMs?: number;
    state?: string;
  }> {
    try {
      const response = await this.relayFetch(
        `/v1/sessions/${encodeURIComponent(sessionId)}/status`,
        { signal },
        ownerDid,
      );
      if (response.status === 404 || response.status === 410) {
        return { kind: 'dead' };
      }
      if (!response.ok) {
        return { kind: 'transient' };
      }
      const body = (await response.json().catch(() => ({}))) as {
        state?: string;
        status?: string;
        browserWsUrl?: string;
        leaseExpiresAtMs?: number;
      };
      const state = body.state ?? body.status;
      if (typeof state === 'string' && DEAD_SESSION_STATES.has(state)) {
        return { kind: 'dead', state };
      }
      if (typeof state === 'string' && LIVE_SESSION_STATES.has(state)) {
        return {
          kind: 'live',
          state,
          browserWsUrl: body.browserWsUrl,
          leaseExpiresAtMs: body.leaseExpiresAtMs,
        };
      }
      return { kind: 'transient', state };
    } catch {
      return { kind: 'transient' };
    }
  }

  private async allocateOrResumeSession(
    ownerDid: string,
    allowSaved: boolean,
    sendForceNew: boolean,
    signal?: AbortSignal,
  ): Promise<SavedConfidentialSession> {
    if (signal?.aborted) throw abortReason(signal);
    if (allowSaved && !sendForceNew) {
      const saved = readSavedConfidentialSession(ownerDid);
      if (saved) {
        const status = await this.probeSessionStatus(ownerDid, saved.sessionId, signal);
        if (signal?.aborted) throw abortReason(signal);
        if (status.kind === 'live') {
          const updated: SavedConfidentialSession = {
            sessionId: saved.sessionId,
            browserWsUrl:
              status.browserWsUrl ||
              saved.browserWsUrl ||
              `/v1/sessions/${encodeURIComponent(saved.sessionId)}/browser`,
            leaseExpiresAtMs: status.leaseExpiresAtMs ?? saved.leaseExpiresAtMs,
          };
          writeSavedConfidentialSession(ownerDid, updated);
          return updated;
        }
        if (status.kind === 'dead') {
          clearSavedConfidentialSession(ownerDid);
        }
      }
    }

    if (signal?.aborted) throw abortReason(signal);
    const created = await this.relayJson<{
      sessionId: string;
      browserWsUrl?: string;
      leaseExpiresAtMs?: number;
      status?: string;
    }>(
      '/v1/sessions',
      { method: 'POST', body: JSON.stringify(sendForceNew ? { forceNew: true } : {}), signal },
      ownerDid,
    );

    const sessionId = created.sessionId;
    if (!sessionId) {
      throw new Error('Could not allocate a private workspace session.');
    }
    const saved: SavedConfidentialSession = {
      sessionId,
      browserWsUrl: created.browserWsUrl || `/v1/sessions/${encodeURIComponent(sessionId)}/browser`,
      leaseExpiresAtMs: created.leaseExpiresAtMs ?? Date.now() + DEFAULT_LEASE_TTL_MS,
    };
    writeSavedConfidentialSession(ownerDid, saved);
    return saved;
  }

  private async establishSession(
    ownerDid: string,
    getCredentialsToSeal: () => Promise<{
      delegatedDwnSession: Record<string, unknown>;
      userKey: WorkspaceUserKeyRecord;
      grantGeneration: number;
      delegateDid?: string;
    }>,
    forceNew = false,
    hasRetriedFresh = false,
  ): Promise<ConfidentialSessionInitResult> {
    this.activeHandshakeAbort?.abort();
    const handshakeAbort = new AbortController();
    this.activeHandshakeAbort = handshakeAbort;
    const gen = ++this.attemptGen;
    const isCurrent = () => gen === this.attemptGen && !handshakeAbort.signal.aborted;
    const assertCurrent = () => {
      if (!isCurrent()) {
        throw new Error('Private workspace connection attempt was superseded.');
      }
    };

    this.owner = ownerDid;
    this.recvQueue = Promise.resolve();
    verificationStore.publish({ phase: 'verifying' });
    const releaseWakeLock = acquireScreenWakeLock();
    let activeWs: WebSocketLike | undefined;
    let activeStopPing: (() => void) | undefined;

    try {
      let session = await this.allocateOrResumeSession(ownerDid, !forceNew, forceNew, handshakeAbort.signal);
      assertCurrent();
      let deadlineAt = Date.now() + HANDSHAKE_TIMEOUT_MS;
      let reallocated = false;

      let ws!: WebSocketLike;
      let stopAttemptPing!: () => void;
      let browserKeys!: Awaited<ReturnType<typeof generateX25519RawKeyPair>>;
      let verified!: Extract<Awaited<ReturnType<typeof verifyWorkerAttestation>>, { ok: true }>;
      let getEarlyRelayError!: () => { code: string; message: string } | undefined;
      let cleanupEarlyRelayListener!: () => void;

      for (;;) {
        assertCurrent();
        const remainingMs = deadlineAt - Date.now();
        if (remainingMs <= 0) {
          throw new Error('Timed out waiting for private workspace attestation.');
        }

        const wsPath = session.browserWsUrl || `/v1/sessions/${encodeURIComponent(session.sessionId)}/browser`;
        const wsUrl = buildWsUrl(getConfidentialApiOrigin(), wsPath);
        assertConfidentialUrlAllowed(wsUrl.replace(/^ws/i, 'http'), 'GET');

        const jwt = extractBearerJwt(this.authHeadersProvider());
        const wsProtocols = jwt
          ? ['briand-v1', `briand-auth.${jwt}`, `briand-tab.${this.tabId}`]
          : ['briand-v1', `briand-tab.${this.tabId}`];
        const attemptWs = this.wsFactory(wsUrl, wsProtocols);
        activeWs = attemptWs;

        let attemptStopPing: (() => void) | undefined;
        let attemptEarlyError: { code: string; message: string } | undefined;
        let removeEarlyListener: (() => void) | undefined;
        let attestationStream: ReturnType<typeof createAttestationStream> | undefined;
        try {
          await waitForWebSocketOpen(attemptWs, remainingMs, handshakeAbort.signal);
          attemptStopPing = startWsPingKeepalive(attemptWs, this.pingIntervalMs);
          activeStopPing = attemptStopPing;

          const onEarlyMessage = (event: MessageEvent) => {
            if (attemptEarlyError) return;
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
            } catch {
              return;
            }
            if (parsed?.type === 'session_terminated') {
              const reason = typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Session terminated.';
              attemptEarlyError = {
                code: 'SESSION_TERMINATED',
                message: `Private workspace session ended: ${reason}`,
              };
            } else if (parsed?.type === 'error') {
              const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : 'RELAY_ERROR';
              const msg =
                typeof parsed.message === 'string' && parsed.message
                  ? parsed.message
                  : typeof parsed.error === 'string' && parsed.error
                    ? parsed.error
                    : code === 'RELAY_VERIFICATION_UNAVAILABLE'
                      ? 'Temporary relay verification error. Please retry.'
                      : 'Private workspace session failed.';
              attemptEarlyError = { code, message: msg };
            }
          };
          attemptWs.addEventListener('message', onEarlyMessage);
          removeEarlyListener = () => {
            attemptWs.removeEventListener('message', onEarlyMessage);
          };

          const attemptBrowserKeys = await generateX25519RawKeyPair();
          const attemptChallengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
          const connectionId = this.activeConnectionId();
          this.connectionId = connectionId;

          // Aligned verbatim with `private-api/src/contracts.ts` `BrowserToRelayMessage` (strict unknown-key rejection).
          // Send browser_hello strictly ONCE per WebSocket connection.
          const helloPayload = JSON.stringify({
            type: 'browser_hello',
            v: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: session.sessionId,
            deviceId: connectionId,
            challengeB: attemptChallengeB,
            pkB: attemptBrowserKeys.publicKeyBase64Url,
            clientTimeMs: Date.now(),
          });

          // Attach the continuous FIFO attestation listener before sending browser_hello so both
          // synchronous replies and fresh attestations arriving during stale verification are buffered.
          attestationStream = createAttestationStream(attemptWs, handshakeAbort.signal);
          attemptWs.send(helloPayload);

          let attemptVerified!: Awaited<ReturnType<typeof verifyWorkerAttestation>>;
          for (let staleAttempt = 0; ; staleAttempt += 1) {
            const waitMs = Math.max(1, deadlineAt - Date.now());
            const receivedEvidence = await attestationStream.next(waitMs);
            assertCurrent();
            const evidencePayload = (receivedEvidence.evidence ?? receivedEvidence) as AttestationEvidenceBundle;
            const allowStaleRetry = staleAttempt < 2;
            attemptVerified = await verifyWorkerAttestation({
              evidence: evidencePayload,
              challengeB: attemptChallengeB,
              pkB: attemptBrowserKeys.publicKeyBase64Url,
              sessionId: session.sessionId,
              expectedRole: 'worker',
              expectedChannel: getExpectedReleaseChannel(),
              requireCcel: true,
              shouldPublish: isCurrent,
              ...(allowStaleRetry ? { suppressFailureCodes: ['REPORT_DATA_MISMATCH'] } : {}),
            });
            assertCurrent();
            if (
              !attemptVerified.ok &&
              attemptVerified.code === 'REPORT_DATA_MISMATCH' &&
              allowStaleRetry &&
              Date.now() < deadlineAt
            ) {
              continue;
            }
            break;
          }
          attestationStream.dispose();
          attestationStream = undefined;

          if (!attemptVerified.ok) {
            removeEarlyListener();
            removeEarlyListener = undefined;
            attemptStopPing();
            if (activeStopPing === attemptStopPing) activeStopPing = undefined;
            clearSavedConfidentialSession(ownerDid);
            attemptWs.close(1008, 'attestation_failed');
            if (isVmFaultAttestationCode(attemptVerified.code)) {
              await this.relayFetch(
                `/v1/sessions/${encodeURIComponent(session.sessionId)}`,
                { method: 'DELETE' },
                ownerDid,
              ).catch(() => {});
            }
            const err = new Error(attemptVerified.userMessage) as Error & { code?: string };
            err.code = attemptVerified.code;
            throw err;
          }

          if (attemptEarlyError) {
            removeEarlyListener();
            removeEarlyListener = undefined;
            attemptStopPing();
            if (activeStopPing === attemptStopPing) activeStopPing = undefined;
            attemptWs.close(1008, 'relay_error');
            if (attemptEarlyError.code !== 'RELAY_VERIFICATION_UNAVAILABLE') {
              clearSavedConfidentialSession(ownerDid);
            }
            verificationStore.publish({
              phase: 'failed',
              sessionId: session.sessionId,
              errorCode: attemptEarlyError.code,
              error: attemptEarlyError.message,
            });
            const err = new Error(attemptEarlyError.message) as Error & { code?: string };
            err.code = attemptEarlyError.code;
            throw err;
          }

          ws = attemptWs;
          stopAttemptPing = attemptStopPing;
          browserKeys = attemptBrowserKeys;
          verified = attemptVerified;
          cleanupEarlyRelayListener = removeEarlyListener;
          getEarlyRelayError = () => attemptEarlyError;
          removeEarlyListener = undefined;
          break;
        } catch (err) {
          attestationStream?.dispose();
          attestationStream = undefined;
          removeEarlyListener?.();
          removeEarlyListener = undefined;
          attemptStopPing?.();
          if (activeStopPing === attemptStopPing) activeStopPing = undefined;
          try {
            attemptWs.close(1000, 'handshake_retry');
          } catch {
            /* ignore close errors */
          }
          if (activeWs === attemptWs) activeWs = undefined;

          if (err instanceof SessionFatalHandshakeError) {
            clearSavedConfidentialSession(ownerDid);
            throw err;
          }
          if (!(err instanceof HandshakeWsClosedError)) {
            throw err;
          }
          assertCurrent();

          // Pause while tab/device is asleep so hidden time never triggers a false Retry failure.
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            const hiddenStart = Date.now();
            await waitUntilDocumentVisible(handshakeAbort.signal);
            assertCurrent();
            deadlineAt += Date.now() - hiddenStart;
          } else {
            const delayMs = Math.min(this.resumeRetryDelayMs, Math.max(0, deadlineAt - Date.now()));
            if (delayMs > 0) {
              await sleepAbortable(delayMs, handshakeAbort.signal);
            }
            assertCurrent();
          }

          if (Date.now() >= deadlineAt) {
            throw new Error('Private workspace connection closed before verification completed.');
          }

          const status = await this.probeSessionStatus(ownerDid, session.sessionId, handshakeAbort.signal);
          assertCurrent();
          if (status.kind === 'live') {
            session = {
              sessionId: session.sessionId,
              browserWsUrl: status.browserWsUrl || session.browserWsUrl,
              leaseExpiresAtMs: status.leaseExpiresAtMs ?? session.leaseExpiresAtMs,
            };
            writeSavedConfidentialSession(ownerDid, session);
            continue;
          }
          if (status.kind === 'dead') {
            clearSavedConfidentialSession(ownerDid);
            if (!reallocated) {
              reallocated = true;
              session = await this.allocateOrResumeSession(ownerDid, false, true, handshakeAbort.signal);
              assertCurrent();
              deadlineAt = Date.now() + HANDSHAKE_TIMEOUT_MS;
              continue;
            }
            throw new SessionFatalHandshakeError('Private workspace session ended. Please try again.', 'SESSION_ENDED');
          }
          // Transient status probe error: retry same session until overall active deadline expires.
          continue;
        }
      }

      const sessionId = session.sessionId;
      assertCurrent();

      const binding: ConfidentialChannelBinding = verified.binding;
      const channel = await createConfidentialChannel({
        binding,
        localPrivateKey: browserKeys.privateKey,
        isInitiator: true,
      });
      assertCurrent();

      this.sessionId = sessionId;
      this.ws = ws;
      this.stopPing = stopAttemptPing;
      this.channel = channel;
      this.verifiedBinding = binding;
      this.verifiedPkW = verified.binding.pkW;
      this.sendChain = Promise.resolve();
      activeWs = undefined;
      activeStopPing = undefined;

      // Mutual confirmation travels inside `ciphertext_frame` so relay only sees opaque frames.
      const peerConfirmPromise = waitForWsMessage<{
        type: 'ciphertext_frame';
        frame: ConfidentialChannelFrame;
      }>(ws, msg => msg?.type === 'ciphertext_frame' && msg?.frame, HANDSHAKE_TIMEOUT_MS, handshakeAbort.signal);
      peerConfirmPromise.catch(() => {});
      let peerConfirmMsg: { type: 'ciphertext_frame'; frame: ConfidentialChannelFrame };
      try {
        await this.sealAndSend(ws, channel, sessionId, this.connectionId, 'confirm', {
          confirmTag: await channel.confirmTag(),
        });
        peerConfirmMsg = await peerConfirmPromise;
      } catch (confirmErr) {
        cleanupEarlyRelayListener();
        throw confirmErr;
      }
      assertCurrent();
      const openedConfirm = await channel.openFrame<{ confirmTag?: string }>(peerConfirmMsg.frame);
      assertCurrent();
      if (
        openedConfirm.type !== 'confirm' ||
        typeof openedConfirm.payload?.confirmTag !== 'string' ||
        !(await channel.verifyConfirmTag(openedConfirm.payload.confirmTag))
      ) {
        cleanupEarlyRelayListener();
        channel.zeroize();
        ws.close(1008, 'confirm_mismatch');
        verificationStore.publish({
          phase: 'failed',
          sessionId,
          errorCode: 'CONFIRM_TAG_MISMATCH',
          error: 'Private workspace handshake verification failed.',
        });
        throw new Error('Private workspace handshake verification failed.');
      }

      const lateRelayError = getEarlyRelayError();
      cleanupEarlyRelayListener();
      if (lateRelayError) {
        channel.zeroize();
        ws.close(1008, 'relay_error');
        if (lateRelayError.code !== 'RELAY_VERIFICATION_UNAVAILABLE') {
          clearSavedConfidentialSession(ownerDid);
        }
        verificationStore.publish({
          phase: 'failed',
          sessionId,
          errorCode: lateRelayError.code,
          error: lateRelayError.message,
        });
        const err = new Error(lateRelayError.message) as Error & { code?: string };
        err.code = lateRelayError.code;
        throw err;
      }

      this.attachChannelListener(ws, channel, ownerDid);

      // Fetch pending encrypted write checkpoints before sealing credentials so worker can reconcile on reconnect.
      const checkpointResult = await this.fetchPendingCheckpoints(ownerDid, handshakeAbort.signal);
      assertCurrent();
      const pendingCheckpoints = checkpointResult.envelopes;
      if (!checkpointResult.ok) {
        const notice: Record<string, unknown>[] = [
          { state: 'checkpoint_fetch_unavailable', code: 'CHECKPOINT_QUERY_FAILED' },
        ];
        this.pausedCheckpoints = notice;
        for (const listener of this.pausedCheckpointListeners) {
          try {
            listener([...notice]);
          } catch {
            /* Isolate listener errors so active TDX session stays healthy. */
          }
        }
      } else if (pendingCheckpoints.length === 0) {
        this.clearPausedCheckpoints();
      }

      // Silently HPKE-seal delegated DWN session + singleton K_user directly to verified PK_W.
      const creds = await getCredentialsToSeal();
      assertCurrent();
      const rawScopeProtocols = (creds.delegatedDwnSession as { scopeProtocols?: unknown })?.scopeProtocols;
      const allowedProtocols =
        Array.isArray(rawScopeProtocols) &&
        rawScopeProtocols.length > 0 &&
        rawScopeProtocols.every((p): p is string => typeof p === 'string')
          ? rawScopeProtocols
          : undefined;
      const sealed: SealedWorkerCredentialsEnvelope = await sealWorkerCredentials(binding, verified.binding.pkW, {
        ownerDid,
        grantGeneration: creds.grantGeneration,
        delegatedDwnSession: creds.delegatedDwnSession,
        userKey: creds.userKey,
        keyLockerOptOut: readStoredKeyLockerOptOut(ownerDid),
        ...(allowedProtocols ? { allowedProtocols } : {}),
        ...(pendingCheckpoints.length > 0 ? { pendingCheckpoints } : {}),
      });
      assertCurrent();

      try {
        const initReply = await this.sendChannelRpc<ConfidentialSessionInitResult>(
          'session.seal',
          {
            envelope: sealed,
            ...(pendingCheckpoints.length > 0 ? { pendingCheckpoints } : {}),
          },
          60_000,
        );
        assertCurrent();
        if (Array.isArray(initReply.modules)) {
          this.authorizedModules = [...initReply.modules];
        }
        if (Array.isArray(initReply.standardSharedModules)) {
          setKnownStandardGrantedModules(initReply.standardSharedModules);
        }
        if (typeof initReply.keyLockerOptOut === 'boolean') {
          writeStoredKeyLockerOptOut(ownerDid, initReply.keyLockerOptOut);
        }
        return initReply;
      } catch (sealErr) {
        assertCurrent();
        const sealStatus = (sealErr as { status?: number })?.status;
        const sealCode = (sealErr as { code?: string })?.code;
        if (sealStatus !== 409 && sealCode !== 'ALREADY_BOUND') {
          throw sealErr;
        }
        // On 409 ALREADY_BOUND the worker channel may already be zeroized; go straight to a fresh warm VM.
        if (!forceNew && !hasRetriedFresh) {
          clearSavedConfidentialSession(ownerDid);
          this.close(false);
          return this.establishSession(ownerDid, getCredentialsToSeal, true, true);
        }
        throw sealErr;
      }
    } catch (err) {
      activeStopPing?.();
      try {
        activeWs?.close(1000, 'failed');
      } catch {
        /* ignore close errors */
      }
      if (gen === this.attemptGen) {
        const current = verificationStore.getSnapshot();
        if (current.phase !== 'failed') {
          verificationStore.publish({
            phase: 'failed',
            sessionId: this.sessionId,
            error: err instanceof Error ? err.message : 'Private workspace verification failed.',
            errorCode: (err as { code?: string })?.code ?? 'HANDSHAKE_FAILED',
          });
        }
        this.close(false);
      }
      throw err;
    } finally {
      if (this.activeHandshakeAbort === handshakeAbort) {
        this.activeHandshakeAbort = undefined;
      }
      releaseWakeLock();
    }
  }

  private attachChannelListener(ws: WebSocketLike, channel: ConfidentialChannel, ownerDid: string): void {
    const onMessage = (event: MessageEvent) => {
      this.recvQueue = this.recvQueue
        .then(async () => {
          if (this.ws !== ws || this.channel !== channel) return;
          let parsed: {
            type?: string;
            frame?: ConfidentialChannelFrame;
            state?: string;
            workerConnected?: boolean;
            code?: string;
            message?: string;
            error?: string;
            reason?: string;
          };
          try {
            parsed = JSON.parse(String(event.data)) as typeof parsed;
          } catch {
            return;
          }
          if (parsed.type === 'pong') return;
          if (
            parsed.type === 'error' ||
            parsed.type === 'session_terminated' ||
            (parsed.type === 'session_state' &&
              (parsed.state === 'terminated' || (parsed.state === 'draining' && parsed.workerConnected === false)))
          ) {
            const isTerminalSessionState = parsed.type === 'session_terminated' || parsed.type === 'session_state';
            if (isTerminalSessionState) {
              clearSavedConfidentialSession(ownerDid);
            }
            const closedOwner = this.owner ?? ownerDid;
            this.close(isTerminalSessionState);
            this.notifyClose(closedOwner);
            return;
          }
          if (parsed.type === 'session_state') return;
          const frame =
            parsed.type === 'ciphertext_frame' ? parsed.frame : (parsed as unknown as ConfidentialChannelFrame);
          if (!frame || typeof frame !== 'object' || !('ciphertext' in frame)) return;
          let opened: { type: string; payload: Record<string, unknown> };
          try {
            opened = await channel.openFrame<Record<string, unknown>>(frame);
          } catch {
            // Sequence, direction, or AEAD failure terminates the compromised channel immediately.
            if (this.owner === ownerDid) {
              verificationStore.publish({
                phase: 'failed',
                sessionId: this.sessionId,
                errorCode: 'CHANNEL_INTEGRITY_ERROR',
                error: 'Private session integrity check failed. Reconnect to verify a fresh workspace.',
              });
            }
            this.close(false);
            this.notifyClose(ownerDid);
            return;
          }
          const payload =
            opened.payload && typeof opened.payload === 'object' ? opened.payload : ({} as Record<string, unknown>);
          if (opened.type === 'rpc.response') {
            const response = payload as unknown as EncryptedRpcResponse;
            if (typeof response.requestId !== 'string') return;
            const pending = this.pendingRpcs.get(response.requestId);
            if (pending) {
              this.pendingRpcs.delete(response.requestId);
              clearTimeout(pending.timer);
              pending.resolve(response);
            }
          } else if (opened.type === 'rpc.response.chunk') {
            const chunk = payload as {
              requestId?: unknown;
              chunkIndex?: unknown;
              totalChunks?: unknown;
              data?: unknown;
            };
            const reqId = typeof chunk.requestId === 'string' ? chunk.requestId : '';
            const idx = chunk.chunkIndex;
            const total = chunk.totalChunks;
            const data = chunk.data;
            if (
              !reqId ||
              typeof data !== 'string' ||
              typeof total !== 'number' ||
              !Number.isInteger(total) ||
              total < 1 ||
              typeof idx !== 'number' ||
              !Number.isInteger(idx) ||
              idx < 0 ||
              idx >= total ||
              !this.pendingRpcs.has(reqId)
            ) {
              return;
            }
            let entry = this.responseChunks.get(reqId);
            if (!entry) {
              const timer = setTimeout(() => {
                this.responseChunks.delete(reqId);
              }, RPC_TIMEOUT_MS);
              entry = {
                totalChunks: total,
                parts: new Array<string | undefined>(total),
                receivedCount: 0,
                totalBytes: 0,
                timer,
              };
              this.responseChunks.set(reqId, entry);
            }
            if (entry.totalChunks !== total || entry.parts[idx] !== undefined) return;
            entry.totalBytes += utf8Encoder.encode(data).byteLength;
            if (entry.totalBytes > MAX_RPC_REASSEMBLED_BYTES) {
              clearTimeout(entry.timer);
              this.responseChunks.delete(reqId);
              const pending = this.pendingRpcs.get(reqId);
              if (pending) {
                this.pendingRpcs.delete(reqId);
                clearTimeout(pending.timer);
                pending.reject(new Error('Encrypted response exceeded maximum allowed size (8 MiB).'));
              }
              return;
            }
            entry.parts[idx] = data;
            entry.receivedCount += 1;
            if (entry.receivedCount === entry.totalChunks) {
              clearTimeout(entry.timer);
              this.responseChunks.delete(reqId);
              const pending = this.pendingRpcs.get(reqId);
              try {
                const response = JSON.parse(entry.parts.join('')) as EncryptedRpcResponse;
                if (pending) {
                  this.pendingRpcs.delete(reqId);
                  clearTimeout(pending.timer);
                  pending.resolve(response);
                }
              } catch (parseErr) {
                if (pending) {
                  this.pendingRpcs.delete(reqId);
                  clearTimeout(pending.timer);
                  pending.reject(
                    parseErr instanceof Error ? parseErr : new Error('Malformed chunked encrypted response.'),
                  );
                }
              }
            }
          } else if (opened.type === 'session.ready') {
            const requestId = String(payload.requestId ?? '');
            const pending = this.pendingRpcs.get(requestId);
            if (pending) {
              this.pendingRpcs.delete(requestId);
              clearTimeout(pending.timer);
              pending.resolve({ requestId, status: 200, body: payload });
            }
          } else if (opened.type === 'checkpoint_reconciled') {
            const outcomes = Array.isArray(payload.outcomes)
              ? (payload.outcomes as Array<Record<string, unknown>>)
              : [];
            const paused = outcomes.filter(item => {
              const state =
                typeof item.state === 'string'
                  ? item.state
                  : typeof item.status === 'string'
                    ? item.status
                    : typeof item.outcome === 'string'
                      ? item.outcome
                      : '';
              return state.startsWith('paused_') || state === 'safe_to_retry';
            });
            if (paused.length > 0 || this.pausedCheckpoints.length > 0) {
              this.pausedCheckpoints = paused;
              for (const listener of this.pausedCheckpointListeners) {
                try {
                  listener([...paused]);
                } catch {
                  /* Isolate listener errors so active TDX session stays healthy. */
                }
              }
            }
            for (const listener of this.eventListeners) {
              try {
                listener({ topic: 'checkpoints', detail: payload });
              } catch {
                /* Isolate listener errors so active TDX session stays healthy. */
              }
            }
          } else if (opened.type === 'event') {
            const topic = String(payload.topic ?? '');
            if (topic) {
              for (const listener of this.eventListeners) {
                try {
                  listener({ topic, detail: payload.detail });
                } catch {
                  /* Isolate listener errors so active TDX session stays healthy. */
                }
              }
            }
          } else if (opened.type === 'shared.collection') {
            const mod = String(payload.module ?? '');
            if (mod) {
              try {
                markCollectionSharedWithStandard(mod, payload.shared === true);
              } catch {
                /* Isolate listener errors so active TDX session stays healthy. */
              }
            }
          }
        })
        .catch(() => {});
    };

    const onClose = () => {
      if (this.ws !== ws) return;
      const closedOwner = this.owner;
      this.close(false);
      this.notifyClose(closedOwner);
    };

    const onPageHide = (event: PageTransitionEvent) => {
      if (event.persisted) return;
      if (this.ws === ws && ws.readyState === WS_OPEN && this.sessionId) {
        try {
          ws.send(
            JSON.stringify({
              type: 'close_tab',
              v: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId: this.sessionId,
              deviceId: this.connectionId || this.deviceId,
            }),
          );
        } catch {
          /* Best-effort detach hint; worker finishes accepted jobs either way. */
        }
        this.close(false);
      }
    };

    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
      this.cleanupPageHide = () => window.removeEventListener('pagehide', onPageHide);
    }
  }

  private sendChannelRpc<T>(
    frameType: string,
    payload: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<T> {
    const channel = this.channel;
    const ws = this.ws;
    const activeSessionId = this.sessionId;
    if (!channel || !ws || ws.readyState !== WS_OPEN || !activeSessionId) {
      return Promise.reject(new Error('Private workspace channel is not connected.'));
    }
    const requestId = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(new Error('Private workspace request timed out.'));
      }, timeoutMs);
      this.pendingRpcs.set(requestId, {
        timer,
        reject,
        resolve: res => {
          if (res.status >= 400) {
            const body = (res.body && typeof res.body === 'object' ? res.body : {}) as {
              error?: string;
              code?: string;
            };
            const err = new Error(body.error || `Request failed (${res.status}).`) as Error & {
              status?: number;
              code?: string;
            };
            err.status = res.status;
            if (body.code) err.code = body.code;
            reject(err);
            return;
          }
          resolve(res.body as T);
        },
      });
      void this.sealAndSend(ws, channel, activeSessionId, this.connectionId || this.deviceId, frameType, {
        ...payload,
        requestId,
      }).catch(err => {
        if (!this.pendingRpcs.delete(requestId)) return;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  /** Sends an arbitrary Briand API call encrypted inside the verified TDX channel. */
  async encryptedFetch(apiPath: string, init: RequestInit = {}, timeoutMs = RPC_TIMEOUT_MS): Promise<Response> {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    const channel = this.channel;
    const ws = this.ws;
    if (!channel || !ws || ws.readyState !== WS_OPEN) {
      throw new Error('Private workspace channel is not connected. Verify your session first.');
    }
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value;
      });
    }
    let bodyPayload: unknown = undefined;
    let bodyEncoding: 'json' | 'text' | 'base64' | undefined = undefined;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') {
        const ct = headers['content-type'] ?? headers['Content-Type'] ?? '';
        if (ct.includes('application/json') || init.body.startsWith('{') || init.body.startsWith('[')) {
          try {
            bodyPayload = JSON.parse(init.body);
            bodyEncoding = 'json';
          } catch {
            bodyPayload = init.body;
            bodyEncoding = 'text';
          }
        } else {
          bodyPayload = init.body;
          bodyEncoding = 'text';
        }
      } else if (init.body instanceof Uint8Array) {
        bodyPayload = toBase64(init.body);
        bodyEncoding = 'base64';
      } else if (init.body instanceof ArrayBuffer) {
        bodyPayload = toBase64(new Uint8Array(init.body));
        bodyEncoding = 'base64';
      } else {
        bodyPayload = String(init.body);
        bodyEncoding = 'text';
      }
    }

    const rawPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const normalizedPath =
      rawPath.startsWith('/api/') || rawPath.startsWith('/v1/') || rawPath.startsWith('/confidential/')
        ? rawPath
        : `/api${rawPath}`;
    const activeSessionId = this.sessionId;
    if (!activeSessionId) {
      throw new Error('Private workspace session ID missing.');
    }
    const requestId = crypto.randomUUID();
    const rpcPayload: Record<string, unknown> = {
      requestId,
      method,
      path: normalizedPath,
      headers,
      ...(bodyPayload !== undefined ? { body: bodyPayload, bodyEncoding } : {}),
    };
    const serializedRpc = JSON.stringify(rpcPayload);
    const rpcByteLength = utf8Encoder.encode(serializedRpc).byteLength;
    if (rpcByteLength > MAX_RPC_REASSEMBLED_BYTES) {
      throw new Error('Encrypted request exceeded maximum allowed size (8 MiB).');
    }

    const activeConnectionId = this.connectionId || this.deviceId;
    const rpcResponse = await new Promise<EncryptedRpcResponse>((resolve, reject) => {
      const clearResponseChunks = () => {
        const partial = this.responseChunks.get(requestId);
        if (partial) {
          clearTimeout(partial.timer);
          this.responseChunks.delete(requestId);
        }
      };
      const sendRemoteCancel = () => {
        if (ws.readyState === WS_OPEN) {
          void this.sealAndSend(ws, channel, activeSessionId, activeConnectionId, 'rpc.cancel', { requestId }).catch(
            () => {},
          );
        }
      };
      const timer = setTimeout(() => {
        init.signal?.removeEventListener('abort', onAbort);
        clearResponseChunks();
        const wasPending = this.pendingRpcs.delete(requestId);
        if (wasPending) sendRemoteCancel();
        reject(new Error('Private workspace did not answer in time. Try again.'));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        clearResponseChunks();
        const wasPending = this.pendingRpcs.delete(requestId);
        if (wasPending) sendRemoteCancel();
        reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      init.signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingRpcs.set(requestId, {
        timer,
        resolve: res => {
          init.signal?.removeEventListener('abort', onAbort);
          resolve(res);
        },
        reject: err => {
          init.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      const onSendError = (err: unknown) => {
        if (!this.pendingRpcs.delete(requestId)) return;
        clearTimeout(timer);
        clearResponseChunks();
        init.signal?.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      if (rpcByteLength > RPC_CHUNK_PLAINTEXT_BYTES) {
        const chunks = splitStringByUtf8Bytes(serializedRpc, RPC_CHUNK_PLAINTEXT_BYTES);
        const totalChunks = chunks.length;
        for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
          void this.sealAndSend(ws, channel, activeSessionId, activeConnectionId, 'rpc.request.chunk', {
            requestId,
            chunkIndex,
            totalChunks,
            data: chunks[chunkIndex]!,
          }).catch(onSendError);
        }
      } else {
        void this.sealAndSend(ws, channel, activeSessionId, activeConnectionId, 'rpc.request', rpcPayload).catch(
          onSendError,
        );
      }
    });

    const responseHeaders = new Headers(rpcResponse.headers ?? {});
    if (rpcResponse.status === 204 || rpcResponse.status === 205 || rpcResponse.status === 304) {
      return new Response(null, { status: rpcResponse.status, headers: responseHeaders });
    }
    if (rpcResponse.bodyBase64 !== undefined) {
      const bytes = bytesFromBase64(rpcResponse.bodyBase64);
      return new Response(bytes as BodyInit, { status: rpcResponse.status, headers: responseHeaders });
    }
    if (!responseHeaders.has('Content-Type')) {
      responseHeaders.set('Content-Type', 'application/json');
    }
    const serialized =
      rpcResponse.body === undefined
        ? ''
        : typeof rpcResponse.body === 'string'
          ? rpcResponse.body
          : JSON.stringify(rpcResponse.body);
    return new Response(serialized, { status: rpcResponse.status, headers: responseHeaders });
  }

  /** Submits a `K_user`-encrypted job envelope to `AccountQueueDO` (zero plaintext fields on Cloudflare). */
  async submitEncryptedQueueJob(params: {
    workspace: string;
    jobId: string;
    userKey: WorkspaceUserKeyRecord;
    payload: unknown;
  }): Promise<EncryptedQueueEnvelope> {
    const opaqueWorkspace = await resolveOpaqueWorkspaceId(params.workspace, this.authHeadersProvider());
    const rawKey = fromBase64Url(params.userKey.kUser);
    try {
      const envelope = await encryptQueueEnvelope(
        rawKey,
        {
          workspace: opaqueWorkspace,
          jobId: params.jobId,
          keyId: params.userKey.keyId,
          field: 'submission',
          direction: 'browser_to_worker',
        },
        params.payload,
      );
      await this.relayJson('/v1/queue/jobs', { method: 'POST', body: JSON.stringify({ envelope }) }, params.workspace);
      return envelope;
    } finally {
      rawKey.fill(0);
    }
  }

  /**
   * Opens the `AccountQueueDO` SSE stream (`/v1/queue/stream`) and decrypts every incoming
   * `K_user` `job_event` envelope into standard Briand `event: change` SSE frames before `ChangeStream` sees it.
   */
  async openEncryptedChangeStream(
    ownerDid: string,
    signal: AbortSignal,
    getUserKey: (opts?: {
      forceRemoteRefresh?: boolean;
    }) => Promise<{ record: WorkspaceUserKeyRecord; rawBytes: Uint8Array }>,
  ): Promise<Response> {
    const opaqueWorkspace = await resolveOpaqueWorkspaceId(ownerDid, this.authHeadersProvider());
    const upstream = await this.relayFetch(
      '/v1/queue/stream',
      { cache: 'no-store', signal, headers: { Accept: 'text/event-stream' } },
      ownerDid,
    );
    if (!upstream.ok || !upstream.body) return upstream;

    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const upstreamReader = upstream.body.getReader();
    let closed = false;
    let stopUnsub = () => {};

    const cleanupStream = () => {
      if (closed) return;
      closed = true;
      stopUnsub();
    };

    const stream = new ReadableStream<Uint8Array>({
      start: async controller => {
        const safeEnqueue = (chunk: string) => {
          if (closed || signal.aborted) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            /* stream already closed */
          }
        };
        const pushFrame = (event: string, data: unknown) => {
          safeEnqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        stopUnsub = this.subscribeEvents(ev => {
          pushFrame('change', { topic: ev.topic, ...(ev.detail && typeof ev.detail === 'object' ? ev.detail : {}) });
        });
        let readySent = false;
        const pushReady = () => {
          if (readySent) return;
          readySent = true;
          pushFrame('ready', { encrypted: true });
        };
        pushReady();
        let buffer = '';
        try {
          for (;;) {
            const { value, done } = await upstreamReader.read();
            if (done || closed || signal.aborted) break;
            buffer += decoder.decode(value, { stream: true });
            for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
              const frame = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              if (frame.trimStart().startsWith(':')) {
                safeEnqueue(': keepalive\n\n');
                continue;
              }
              const event = /^event: (.+)$/m.exec(frame)?.[1];
              const data = /^data: (.+)$/m.exec(frame)?.[1];
              if (event === 'ready') {
                pushReady();
              } else if (event === 'ping' || event === 'keepalive') {
                safeEnqueue(': keepalive\n\n');
              } else if (event === 'job_event' && data) {
                try {
                  const payload = JSON.parse(data) as {
                    jobId?: string;
                    envelope?: EncryptedQueueEnvelope;
                  };
                  const envelope = payload.envelope;
                  if (!envelope) continue;
                  let decrypted: { topic?: string; [key: string]: unknown } | undefined;
                  try {
                    const key = await getUserKey();
                    decrypted = await decryptQueueEnvelope(key.rawBytes, envelope, {
                      workspace: opaqueWorkspace,
                      jobId: payload.jobId ?? envelope.jobId,
                      keyId: key.record.keyId,
                      field: envelope.field,
                      direction: envelope.direction,
                      version: QUEUE_ENVELOPE_VERSION,
                    });
                  } catch (err) {
                    if (err instanceof QueueKeyMismatchError) {
                      const refreshed = await getUserKey({ forceRemoteRefresh: true });
                      decrypted = await decryptQueueEnvelope(refreshed.rawBytes, envelope, {
                        workspace: opaqueWorkspace,
                        jobId: payload.jobId ?? envelope.jobId,
                        keyId: refreshed.record.keyId,
                        field: envelope.field,
                        direction: envelope.direction,
                        version: QUEUE_ENVELOPE_VERSION,
                      });
                    }
                  }
                  if (decrypted?.topic) pushFrame('change', decrypted);
                } catch {
                  /* Ignore malformed or undecryptable SSE frames so live stream survives. */
                }
              } else if (event === 'job_state' || event === 'job_deleted' || event === 'queue_purged') {
                pushFrame('change', { topic: 'jobs' });
              }
            }
          }
        } catch {
          /* Stream aborted or disconnected; ChangeStream handles reconnect. */
        } finally {
          cleanupStream();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
      cancel: () => {
        cleanupStream();
        void upstreamReader.cancel().catch(() => {});
      },
    });

    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' },
    });
  }

  async syncKeyLockerOptOut(ownerDid: string): Promise<boolean> {
    try {
      const res = await this.relayJson<{ zeroStorageOptOut?: boolean }>('/v1/account/key-locker-policy', {}, ownerDid);
      if (typeof res.zeroStorageOptOut === 'boolean') {
        writeStoredKeyLockerOptOut(ownerDid, res.zeroStorageOptOut);
        return res.zeroStorageOptOut;
      }
    } catch {
      /* Retain local state if offline or before auth completes. */
    }
    return readStoredKeyLockerOptOut(ownerDid);
  }

  async setKeyLockerOptOut(ownerDid: string, optOut: boolean): Promise<boolean> {
    const prev = readStoredKeyLockerOptOut(ownerDid);
    writeStoredKeyLockerOptOut(ownerDid, optOut);
    try {
      await this.relayJson(
        '/v1/account/key-locker-policy',
        { method: 'PUT', body: JSON.stringify({ zeroStorageOptOut: optOut }) },
        ownerDid,
      );
    } catch (err) {
      writeStoredKeyLockerOptOut(ownerDid, prev);
      throw err;
    }
    if (this.isSessionOpen(ownerDid)) {
      await this.encryptedFetch('/confidential/key-locker', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zeroStorageOptOut: optOut }),
      }).catch(() => {});
    }
    return optOut;
  }

  async stopWorker(ownerDid: string): Promise<void> {
    const activeSessionId = this.sessionId ?? readSavedConfidentialSession(ownerDid)?.sessionId;
    clearSavedConfidentialSession(ownerDid);
    this.clearPausedCheckpoints();
    if (this.isSessionOpen(ownerDid)) {
      try {
        await this.encryptedFetch('/background/session', { method: 'DELETE' }, 15_000);
      } catch {
        /* Proceed to explicit relay teardown even if channel is dropping. */
      }
      try {
        if (this.sessionId) {
          this.ws?.send(
            JSON.stringify({
              type: 'close_tab',
              v: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId: this.sessionId,
              deviceId: this.connectionId || this.deviceId,
            }),
          );
        }
      } catch {
        /* ignore close send error */
      }
    }
    this.close(true);
    if (activeSessionId) {
      await this.relayFetch(
        `/v1/sessions/${encodeURIComponent(activeSessionId)}`,
        { method: 'DELETE' },
        ownerDid,
      ).catch(() => {});
    }
  }

  close(resetBadge = true): void {
    this.attemptGen += 1;
    this.activeHandshakeAbort?.abort();
    this.activeHandshakeAbort = undefined;
    const ws = this.ws;
    const channel = this.channel;
    const stopPing = this.stopPing;
    this.stopPing = undefined;
    this.cleanupPageHide?.();
    this.cleanupPageHide = undefined;
    this.ws = undefined;
    this.channel = undefined;
    this.sessionId = undefined;
    this.verifiedBinding = undefined;
    this.verifiedPkW = undefined;
    this.authorizedModules = [];
    this.sendChain = Promise.resolve();
    this.recvQueue = Promise.resolve();
    stopPing?.();
    for (const [id, chunk] of this.responseChunks) {
      clearTimeout(chunk.timer);
      this.responseChunks.delete(id);
    }
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Private workspace channel closed.'));
      this.pendingRpcs.delete(id);
    }
    channel?.zeroize();
    try {
      ws?.close(1000, 'closed');
    } catch {
      /* ignore close errors */
    }
    if (resetBadge || verificationStore.getSnapshot().phase === 'active') {
      verificationStore.reset();
    }
  }
}

function waitForWebSocketOpen(ws: WebSocketLike, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    try {
      ws.close(1000, 'aborted');
    } catch {
      /* ignore close errors */
    }
    return Promise.reject(abortReason(signal));
  }
  if (ws.readyState === WS_OPEN) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Private workspace WebSocket timed out while connecting.'));
    }, timeoutMs);
    const onOpen = () => {
      cleanup();
      resolve();
    };
    const onClosed = () => {
      cleanup();
      reject(new HandshakeWsClosedError('Could not connect to private workspace relay.'));
    };
    const onAbort = () => {
      cleanup();
      try {
        ws.close(1000, 'aborted');
      } catch {
        /* ignore close errors */
      }
      reject(abortReason(signal!));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onClosed);
      ws.removeEventListener('close', onClosed);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onClosed, { once: true });
    ws.addEventListener('close', onClosed, { once: true });
  });
}

type AttestationFrame = {
  type: 'worker_attestation';
  evidence?: AttestationEvidenceBundle;
} & Partial<AttestationEvidenceBundle>;

function createAttestationStream(
  ws: WebSocketLike,
  signal?: AbortSignal,
): { next: (timeoutMs: number) => Promise<AttestationFrame>; dispose: () => void } {
  const queue: AttestationFrame[] = [];
  let terminalError: Error | undefined;
  let waiter:
    | { resolve: (frame: AttestationFrame) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
    | undefined;
  let disposed = false;

  const fail = (err: Error) => {
    if (terminalError || disposed) return;
    terminalError = err;
    if (waiter) {
      const current = waiter;
      waiter = undefined;
      clearTimeout(current.timer);
      current.reject(err);
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (disposed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (parsed?.type === 'worker_attestation') {
      const frame = parsed as AttestationFrame;
      if (waiter) {
        const current = waiter;
        waiter = undefined;
        clearTimeout(current.timer);
        current.resolve(frame);
      } else {
        queue.push(frame);
      }
      return;
    }
    if (parsed?.type === 'session_terminated') {
      const reason = typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'Session terminated.';
      fail(new SessionFatalHandshakeError(`Private workspace session ended: ${reason}`, 'SESSION_TERMINATED'));
      return;
    }
    if (parsed?.type === 'error') {
      const code = typeof parsed.code === 'string' && parsed.code ? parsed.code : 'RELAY_ERROR';
      const msg =
        typeof parsed.message === 'string' && parsed.message
          ? parsed.message
          : typeof parsed.error === 'string' && parsed.error
            ? parsed.error
            : code === 'RELAY_VERIFICATION_UNAVAILABLE'
              ? 'Temporary relay verification error. Please retry.'
              : 'Private workspace session failed.';
      if (code === 'RELAY_VERIFICATION_UNAVAILABLE') {
        const err = new Error(msg) as Error & { code?: string };
        err.code = code;
        fail(err);
        return;
      }
      fail(new SessionFatalHandshakeError(msg, code));
      return;
    }
    if (
      parsed?.type === 'session_state' &&
      (parsed.state === 'terminated' || (parsed.state === 'draining' && parsed.workerConnected === false))
    ) {
      fail(
        new SessionFatalHandshakeError(
          'Private workspace session ended before verification completed.',
          parsed.state === 'draining' ? 'SESSION_DRAINING' : 'SESSION_TERMINATED',
        ),
      );
    }
  };
  const onClose = () => fail(new HandshakeWsClosedError());
  const onAbort = () => {
    try {
      ws.close(1000, 'aborted');
    } catch {
      /* ignore close errors */
    }
    fail(abortReason(signal!));
  };

  ws.addEventListener('message', onMessage);
  ws.addEventListener('close', onClose, { once: true });
  signal?.addEventListener('abort', onAbort, { once: true });

  return {
    next(timeoutMs: number): Promise<AttestationFrame> {
      if (queue.length > 0) {
        return Promise.resolve(queue.shift()!);
      }
      if (signal?.aborted) {
        try {
          ws.close(1000, 'aborted');
        } catch {
          /* ignore close errors */
        }
        return Promise.reject(abortReason(signal));
      }
      if (terminalError) {
        return Promise.reject(terminalError);
      }
      if (ws.readyState !== WS_OPEN) {
        return Promise.reject(new HandshakeWsClosedError());
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (waiter?.timer === timer) waiter = undefined;
          reject(new Error('Timed out waiting for private workspace attestation.'));
        }, timeoutMs);
        waiter = { resolve, reject, timer };
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (waiter) {
        const current = waiter;
        waiter = undefined;
        clearTimeout(current.timer);
      }
      signal?.removeEventListener('abort', onAbort);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    },
  };
}

function waitForWsMessage<T>(
  ws: WebSocketLike,
  predicate: (msg: any) => boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    try {
      ws.close(1000, 'aborted');
    } catch {
      /* ignore close errors */
    }
    return Promise.reject(abortReason(signal));
  }
  if (ws.readyState !== WS_OPEN) {
    return Promise.reject(new Error('Private workspace connection closed before verification completed.'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for private workspace attestation.'));
    }, timeoutMs);
    const onMessage = (event: MessageEvent) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        if (record.type === 'session_terminated') {
          cleanup();
          const reason = typeof record.reason === 'string' && record.reason ? record.reason : 'Session terminated.';
          reject(new SessionFatalHandshakeError(`Private workspace session ended: ${reason}`, 'SESSION_TERMINATED'));
          return;
        }
        if (record.type === 'error') {
          cleanup();
          const code = typeof record.code === 'string' && record.code ? record.code : 'RELAY_ERROR';
          const msg =
            typeof record.message === 'string' && record.message
              ? record.message
              : typeof record.error === 'string' && record.error
                ? record.error
                : code === 'RELAY_VERIFICATION_UNAVAILABLE'
                  ? 'Temporary relay verification error. Please retry.'
                  : 'Private workspace session failed.';
          const err = new Error(msg) as Error & { code?: string };
          err.code = code;
          reject(err);
          return;
        }
      }
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed as T);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Private workspace connection closed before verification completed.'));
    };
    const onAbort = () => {
      cleanup();
      try {
        ws.close(1000, 'aborted');
      } catch {
        /* ignore close errors */
      }
      reject(abortReason(signal!));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose, { once: true });
  });
}

export const confidentialTransport = new ConfidentialTransport();

/**
 * Installs a defense-in-depth `window.fetch` guard in confidential mode so no
 * accidental library or caller can ever transmit plaintext API content or
 * `/share-target` POST bodies to Cloudflare.
 */
let egressGuardInstalled = false;
export function installConfidentialEgressGuard(): void {
  if (!isConfidentialMode() || egressGuardInstalled || typeof window === 'undefined') return;
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    assertConfidentialUrlAllowed(rawUrl, method);
    return originalFetch(input, init);
  };
  egressGuardInstalled = true;
}

export { isPrivateRelayHttpPath };
