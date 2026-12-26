import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import {
  assertConfidentialUrlAllowed,
  getConfidentialApiOrigin,
  isConfidentialMode,
  isPrivateRelayHttpPath,
} from './config';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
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
}

const WS_OPEN = 1;
const HANDSHAKE_TIMEOUT_MS = 150_000;
const RPC_TIMEOUT_MS = 180_000;
const KEY_LOCKER_STORAGE_PREFIX = 'briand:private:key-locker-opt-out:v1:';
const OPAQUE_ID_PATTERN = /^[a-zA-Z0-9_-]{8,96}$/;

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
  private ws?: WebSocketLike;
  private cleanupPageHide?: () => void;
  private channel?: ConfidentialChannel;
  private connecting?: { owner: string; promise: Promise<ConfidentialSessionInitResult> };
  private pendingRpcs = new Map<
    string,
    {
      resolve: (res: EncryptedRpcResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private eventListeners = new Set<(event: { topic: string; detail?: unknown }) => void>();
  private authHeadersProvider: () => Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: (url: string, protocols?: string | string[]) => WebSocketLike;
  private recvQueue: Promise<void> = Promise.resolve();

  constructor(deps: ConfidentialTransportDeps = {}) {
    this.fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
    this.wsFactory =
      deps.createWebSocket ??
      ((url, protocols) =>
        (protocols ? new WebSocket(url, protocols) : new WebSocket(url)) as unknown as WebSocketLike);
    this.authHeadersProvider = deps.getAuthHeaders ?? (() => ({}));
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

  subscribeEvents(listener: (event: { topic: string; detail?: unknown }) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private activeDeviceId(): string {
    return readJwtOpaqueClaim(extractBearerJwt(this.authHeadersProvider()), 'deviceId') ?? this.deviceId;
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
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(this.authHeadersProvider())) {
      if (!headers.has(key)) headers.set(key, value);
    }
    if (expectedOwner && !apiPath.startsWith('/v1/')) headers.set('X-Enbox-Owner', expectedOwner);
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
    }>,
    options?: { forceNew?: boolean },
  ): Promise<ConfidentialSessionInitResult> {
    if (!ownerDid) throw new Error('Connect your wallet first.');
    if (!options?.forceNew && this.isSessionOpen(ownerDid)) {
      return { ready: true, modules: [] };
    }
    if (this.connecting?.owner === ownerDid && !options?.forceNew) {
      return this.connecting.promise;
    }

    if (this.owner && this.owner !== ownerDid) {
      this.close();
    } else if (options?.forceNew) {
      this.close();
    }

    const promise = this.establishSession(ownerDid, getCredentialsToSeal);
    this.connecting = { owner: ownerDid, promise };
    try {
      return await promise;
    } finally {
      if (this.connecting?.promise === promise) this.connecting = undefined;
    }
  }

  private async establishSession(
    ownerDid: string,
    getCredentialsToSeal: () => Promise<{
      delegatedDwnSession: Record<string, unknown>;
      userKey: WorkspaceUserKeyRecord;
      grantGeneration: number;
    }>,
  ): Promise<ConfidentialSessionInitResult> {
    this.owner = ownerDid;
    verificationStore.publish({ phase: 'verifying' });

    try {
      const created = await this.relayJson<{
        sessionId: string;
        browserWsUrl?: string;
        leaseExpiresAtMs?: number;
        status?: string;
      }>('/v1/sessions', { method: 'POST', body: JSON.stringify({}) }, ownerDid);

      const sessionId = created.sessionId;
      if (!sessionId) {
        throw new Error('Could not allocate a private workspace session.');
      }
      const wsPath = created.browserWsUrl || `/v1/sessions/${encodeURIComponent(sessionId)}/browser`;
      const wsUrl = buildWsUrl(getConfidentialApiOrigin(), wsPath);
      assertConfidentialUrlAllowed(wsUrl.replace(/^ws/i, 'http'), 'GET');

      const jwt = extractBearerJwt(this.authHeadersProvider());
      const wsProtocols = jwt ? ['briand-v1', `briand-auth.${jwt}`] : undefined;
      const ws = this.wsFactory(wsUrl, wsProtocols);
      await waitForWebSocketOpen(ws, HANDSHAKE_TIMEOUT_MS);

      const browserKeys = await generateX25519RawKeyPair();
      const challengeB = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

      const evidencePromise = waitForWsMessage<
        {
          type: 'worker_attestation';
          evidence?: AttestationEvidenceBundle;
        } & Partial<AttestationEvidenceBundle>
      >(ws, msg => msg?.type === 'worker_attestation', HANDSHAKE_TIMEOUT_MS);

      const deviceId = this.activeDeviceId();
      this.deviceId = deviceId;
      // Aligned verbatim with `private-api/src/contracts.ts` `BrowserToRelayMessage` (strict unknown-key rejection).
      const helloPayload = JSON.stringify({
        type: 'browser_hello',
        v: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId,
        deviceId,
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        clientTimeMs: Date.now(),
      });

      let resentHello = false;
      const onSessionState = (event: MessageEvent) => {
        if (resentHello) return;
        let parsed: { type?: string; workerConnected?: boolean };
        try {
          parsed = JSON.parse(String(event.data)) as { type?: string; workerConnected?: boolean };
        } catch {
          return;
        }
        if (parsed?.type === 'session_state' && parsed.workerConnected === true && ws.readyState === WS_OPEN) {
          resentHello = true;
          try {
            ws.send(helloPayload);
          } catch {
            /* close listener handles dropped socket */
          }
        }
      };

      ws.addEventListener('message', onSessionState);
      let evidenceMsg: {
        type: 'worker_attestation';
        evidence?: AttestationEvidenceBundle;
      } & Partial<AttestationEvidenceBundle>;
      try {
        ws.send(helloPayload);
        evidenceMsg = await evidencePromise;
      } finally {
        ws.removeEventListener('message', onSessionState);
      }
      const evidencePayload = (evidenceMsg.evidence ?? evidenceMsg) as AttestationEvidenceBundle;
      const verified = await verifyWorkerAttestation({
        evidence: evidencePayload,
        challengeB,
        pkB: browserKeys.publicKeyBase64Url,
        sessionId,
        expectedRole: 'worker',
      });
      if (!verified.ok) {
        ws.close(1008, 'attestation_failed');
        const err = new Error(verified.userMessage) as Error & { code?: string };
        err.code = verified.code;
        throw err;
      }

      const binding: ConfidentialChannelBinding = verified.binding;
      const channel = await createConfidentialChannel({
        binding,
        localPrivateKey: browserKeys.privateKey,
        isInitiator: true,
      });

      this.sessionId = sessionId;
      this.ws = ws;
      this.channel = channel;

      // Mutual confirmation travels inside `ciphertext_frame` so relay only sees opaque frames.
      const confirmFrame = await channel.sealFrame('confirm', { confirmTag: await channel.confirmTag() });
      const peerConfirmPromise = waitForWsMessage<{
        type: 'ciphertext_frame';
        frame: ConfidentialChannelFrame;
      }>(ws, msg => msg?.type === 'ciphertext_frame' && msg?.frame, HANDSHAKE_TIMEOUT_MS);
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId,
          deviceId: this.deviceId,
          frame: confirmFrame,
        }),
      );
      const peerConfirmMsg = await peerConfirmPromise;
      const openedConfirm = await channel.openFrame<{ confirmTag?: string }>(peerConfirmMsg.frame);
      if (
        openedConfirm.type !== 'confirm' ||
        typeof openedConfirm.payload?.confirmTag !== 'string' ||
        !(await channel.verifyConfirmTag(openedConfirm.payload.confirmTag))
      ) {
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

      this.attachChannelListener(ws, channel, ownerDid);

      // Silently HPKE-seal delegated DWN session + singleton K_user directly to verified PK_W.
      const creds = await getCredentialsToSeal();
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
      });

      const initReply = await this.sendChannelRpc<ConfidentialSessionInitResult>(
        'session.seal',
        { envelope: sealed },
        60_000,
      );
      if (Array.isArray(initReply.standardSharedModules)) {
        setKnownStandardGrantedModules(initReply.standardSharedModules);
      }
      if (typeof initReply.keyLockerOptOut === 'boolean') {
        writeStoredKeyLockerOptOut(ownerDid, initReply.keyLockerOptOut);
      }
      return initReply;
    } catch (err) {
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
      throw err;
    }
  }

  private attachChannelListener(ws: WebSocketLike, channel: ConfidentialChannel, ownerDid: string): void {
    const onMessage = (event: MessageEvent) => {
      this.recvQueue = this.recvQueue.then(async () => {
        if (this.ws !== ws || this.channel !== channel) return;
        let parsed: { type?: string; frame?: ConfidentialChannelFrame };
        try {
          parsed = JSON.parse(String(event.data)) as { type?: string; frame?: ConfidentialChannelFrame };
        } catch {
          return;
        }
        if (parsed.type === 'pong' || parsed.type === 'session_state') return;
        const frame =
          parsed.type === 'ciphertext_frame' ? parsed.frame : (parsed as unknown as ConfidentialChannelFrame);
        if (!frame || typeof frame !== 'object' || !('ciphertext' in frame)) return;
        try {
          const opened = await channel.openFrame<Record<string, unknown>>(frame);
          if (opened.type === 'rpc.response') {
            const response = opened.payload as unknown as EncryptedRpcResponse;
            const pending = this.pendingRpcs.get(response.requestId);
            if (pending) {
              this.pendingRpcs.delete(response.requestId);
              clearTimeout(pending.timer);
              pending.resolve(response);
            }
          } else if (opened.type === 'session.ready') {
            const requestId = String(opened.payload.requestId ?? '');
            const pending = this.pendingRpcs.get(requestId);
            if (pending) {
              this.pendingRpcs.delete(requestId);
              clearTimeout(pending.timer);
              pending.resolve({ requestId, status: 200, body: opened.payload });
            }
          } else if (opened.type === 'event') {
            const topic = String(opened.payload.topic ?? '');
            if (topic) {
              for (const listener of this.eventListeners) listener({ topic, detail: opened.payload.detail });
            }
          } else if (opened.type === 'shared.collection') {
            const mod = String(opened.payload.module ?? '');
            if (mod) markCollectionSharedWithStandard(mod, opened.payload.shared === true);
          }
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
        }
      });
    };

    const onClose = () => {
      if (this.ws !== ws) return;
      this.close(false);
    };

    const onPageHide = () => {
      if (this.ws === ws && ws.readyState === WS_OPEN && this.sessionId) {
        try {
          ws.send(
            JSON.stringify({
              type: 'close_tab',
              v: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId: this.sessionId,
              deviceId: this.deviceId,
            }),
          );
        } catch {
          /* Best-effort detach hint; worker finishes accepted jobs either way. */
        }
      }
    };

    ws.addEventListener('message', onMessage);
    ws.addEventListener('close', onClose);
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', onPageHide);
      this.cleanupPageHide = () => window.removeEventListener('pagehide', onPageHide);
    }
  }

  private async sendChannelRpc<T>(
    frameType: string,
    payload: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<T> {
    const channel = this.channel;
    const ws = this.ws;
    if (!channel || !ws || ws.readyState !== WS_OPEN) {
      throw new Error('Private workspace channel is not connected.');
    }
    const requestId = crypto.randomUUID();
    const frame = await channel.sealFrame(frameType, { ...payload, requestId });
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
      const activeSessionId = this.sessionId;
      if (!activeSessionId) {
        clearTimeout(timer);
        this.pendingRpcs.delete(requestId);
        reject(new Error('Private workspace session ID missing.'));
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: activeSessionId,
          deviceId: this.deviceId,
          frame,
        }),
      );
    });
  }

  /** Sends an arbitrary Briand API call encrypted inside the verified TDX channel. */
  async encryptedFetch(apiPath: string, init: RequestInit = {}, timeoutMs = RPC_TIMEOUT_MS): Promise<Response> {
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
    const requestId = crypto.randomUUID();
    const frame = await channel.sealFrame('rpc.request', {
      requestId,
      method,
      path: normalizedPath,
      headers,
      ...(bodyPayload !== undefined ? { body: bodyPayload, bodyEncoding } : {}),
    });

    const rpcResponse = await new Promise<EncryptedRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(new Error('Private workspace did not answer in time. Try again.'));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.pendingRpcs.delete(requestId);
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
      const activeSessionId = this.sessionId;
      if (!activeSessionId) {
        clearTimeout(timer);
        init.signal?.removeEventListener('abort', onAbort);
        this.pendingRpcs.delete(requestId);
        reject(new Error('Private workspace session ID missing.'));
        return;
      }
      ws.send(
        JSON.stringify({
          type: 'ciphertext_frame',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: activeSessionId,
          deviceId: this.deviceId,
          frame,
        }),
      );
    });

    const responseHeaders = new Headers(rpcResponse.headers ?? {});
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

    const stream = new ReadableStream<Uint8Array>({
      start: async controller => {
        const pushFrame = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };
        const stopUnsub = this.subscribeEvents(ev => {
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
            if (done || signal.aborted) break;
            buffer += decoder.decode(value, { stream: true });
            for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
              const frame = buffer.slice(0, end);
              buffer = buffer.slice(end + 2);
              const event = /^event: (.+)$/m.exec(frame)?.[1];
              const data = /^data: (.+)$/m.exec(frame)?.[1];
              if (event === 'ready') {
                pushReady();
              } else if (event === 'job_event' && data) {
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
              } else if (event === 'job_state' || event === 'job_deleted' || event === 'queue_purged') {
                pushFrame('change', { topic: 'jobs' });
              }
            }
          }
        } catch {
          /* Stream aborted or disconnected; ChangeStream handles reconnect. */
        } finally {
          stopUnsub();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      },
      cancel: () => {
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
    writeStoredKeyLockerOptOut(ownerDid, optOut);
    await this.relayJson(
      '/v1/account/key-locker-policy',
      { method: 'PUT', body: JSON.stringify({ zeroStorageOptOut: optOut }) },
      ownerDid,
    );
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
    const activeSessionId = this.sessionId;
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
              deviceId: this.deviceId,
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
    const ws = this.ws;
    const channel = this.channel;
    this.cleanupPageHide?.();
    this.cleanupPageHide = undefined;
    this.ws = undefined;
    this.channel = undefined;
    this.sessionId = undefined;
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
    if (resetBadge) verificationStore.reset();
  }
}

function waitForWebSocketOpen(ws: WebSocketLike, timeoutMs: number): Promise<void> {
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
    const onError = () => {
      cleanup();
      reject(new Error('Could not connect to private workspace relay.'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('error', onError);
    };
    ws.addEventListener('open', onOpen, { once: true });
    ws.addEventListener('error', onError, { once: true });
  });
}

function waitForWsMessage<T>(ws: WebSocketLike, predicate: (msg: any) => boolean, timeoutMs: number): Promise<T> {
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
      if (predicate(parsed)) {
        cleanup();
        resolve(parsed as T);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Private workspace connection closed before verification completed.'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      ws.removeEventListener('close', onClose);
    };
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
