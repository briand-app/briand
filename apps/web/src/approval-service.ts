import { api, ApiError, apiCredentials, apiUrl, authHeaders, clearInferenceSessionToken } from './api';
import { assertConfidentialUrlAllowed, isConfidentialMode, isPrivateRelayHttpPath } from './confidential/config';
import { confidentialTransport } from './confidential/transport';
import { browserData } from './enbox';
import { ensureInferenceSession, retrySignInNow } from './inference-auth';

confidentialTransport.setAuthHeadersProvider(authHeaders);

let ensureConfidentialReady: ((owner: string) => Promise<void>) | undefined;
export function setConfidentialEnsureReady(fn: ((owner: string) => Promise<void>) | undefined): void {
  ensureConfidentialReady = fn;
}

let canAutoConnectConfidential: ((owner: string) => boolean) | undefined;
export function setConfidentialAutoConnectGuard(fn: ((owner: string) => boolean) | undefined): void {
  canAutoConnectConfidential = fn;
}

export const WORKSPACE_STOPPED_MESSAGE = 'Workspace is stopped. Send a request to start it again.';

async function sendConfidentialEncryptedFetch(
  owner: string,
  path: string,
  init: RequestInit,
  timeoutMs: number | undefined,
  signal: AbortSignal | null | undefined,
): Promise<Response> {
  const upperMethod = (init.method ?? 'GET').toUpperCase();
  const isRead = upperMethod === 'GET' || upperMethod === 'HEAD';
  const canAutoConnect = () => !canAutoConnectConfidential || canAutoConnectConfidential(owner);
  if (!confidentialTransport.isSessionOpen(owner)) {
    if (isRead && !canAutoConnect()) {
      throw new ApiError(WORKSPACE_STOPPED_MESSAGE, 503, [], 'WORKSPACE_STOPPED');
    }
    if (ensureConfidentialReady) {
      await ensureConfidentialReady(owner);
    }
  }
  try {
    return await confidentialTransport.encryptedFetch(path, init, timeoutMs);
  } catch (err) {
    if (isRead && canAutoConnect() && !signal?.aborted && ensureConfidentialReady && isChannelDisconnectedError(err)) {
      await ensureConfidentialReady(owner);
      return await confidentialTransport.encryptedFetch(path, init, timeoutMs);
    }
    throw err;
  }
}

function isChannelDisconnectedError(error: unknown): boolean {
  return error instanceof Error && /channel is not connected|channel closed/i.test(error.message);
}

export interface GatewayApiOptions {
  expectedOwner?: string;
  timeoutMs?: number;
  fallbackError?: string;
  friendlyNetworkError?: boolean;
  requireConnectedPhase?: boolean;
  retrySignIn?: boolean;
  missingWalletMessage?: string;
  browserData?: {
    getSnapshot(): { phase: string; did?: string };
    localAccess?(expectedOwner?: string): Promise<any>;
  };
}

function normalizeOptions(expectedOwnerOrOptions?: string | GatewayApiOptions): GatewayApiOptions {
  return typeof expectedOwnerOrOptions === 'string'
    ? { expectedOwner: expectedOwnerOrOptions }
    : (expectedOwnerOrOptions ?? {});
}

async function withGatewaySession<T>(
  opts: GatewayApiOptions,
  signal: AbortSignal | null | undefined,
  send: (owner: string) => Promise<T>,
  isUnauthorized: (value: T) => boolean = () => false,
): Promise<T> {
  const dataClient = opts.browserData ?? browserData;
  const snap = dataClient.getSnapshot();
  const owner = opts.expectedOwner ?? snap.did;
  if (opts.requireConnectedPhase !== false) {
    if (snap.phase !== 'connected' || !snap.did || !dataClient.localAccess) {
      throw new Error(opts.missingWalletMessage ?? 'Connect your wallet before using workspace controls.');
    }
  } else if (!owner || !dataClient.localAccess) {
    throw new Error(opts.missingWalletMessage ?? 'Connect your wallet first.');
  }
  if (!owner || snap.did !== owner) throw new Error('The connected wallet changed.');
  const enbox = await dataClient.localAccess(owner);
  if (opts.retrySignIn) retrySignInNow();
  await ensureInferenceSession(enbox);
  if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');

  const execute = async () => {
    try {
      return await send(owner);
    } catch (error) {
      // The browser's own words for a dropped connection ("Failed to fetch") say nothing to the person waiting.
      if (opts.friendlyNetworkError && error instanceof TypeError) {
        throw new Error('Briand could not be reached. Check your connection and try again.', { cause: error });
      }
      throw error;
    }
  };

  const retry = async () => {
    clearInferenceSessionToken();
    if (opts.retrySignIn) retrySignInNow();
    await ensureInferenceSession(enbox);
    if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
    return execute();
  };

  try {
    const result = await execute();
    if (isUnauthorized(result) && !signal?.aborted) return retry();
    return result;
  } catch (err) {
    if (err instanceof ApiError && err.status === 401 && !signal?.aborted) return retry();
    throw err;
  }
}

export async function gatewayFetch(
  path: string,
  init: RequestInit = {},
  expectedOwnerOrOptions?: string | GatewayApiOptions,
): Promise<Response> {
  const opts = normalizeOptions(expectedOwnerOrOptions);
  return withGatewaySession(
    opts,
    init.signal,
    async owner => {
      const deadline = opts.timeoutMs ? AbortSignal.timeout(opts.timeoutMs) : undefined;
      const signal = deadline && init.signal ? AbortSignal.any([init.signal, deadline]) : (deadline ?? init.signal);
      const headers = new Headers(init.headers);
      for (const [key, value] of Object.entries(authHeaders())) {
        if (!headers.has(key)) headers.set(key, value);
      }
      headers.set('X-Enbox-Owner', owner);
      if (isConfidentialMode() && !isPrivateRelayHttpPath(path)) {
        // Confidential mode: never transmit plaintext API paths to Cloudflare;
        // send encrypted inside the verified TDX channel.
        try {
          const response = await sendConfidentialEncryptedFetch(
            owner,
            path,
            { ...init, ...(signal ? { signal } : {}), headers },
            opts.timeoutMs,
            signal,
          );
          if (response.status === 401) clearInferenceSessionToken();
          return response;
        } catch (error) {
          if (deadline?.aborted && !init.signal?.aborted) {
            throw new ApiError('Briand did not answer in time. Try again.', 504);
          }
          throw error;
        }
      }
      try {
        const targetUrl = apiUrl(path);
        assertConfidentialUrlAllowed(targetUrl, init.method ?? 'GET');
        const response = await fetch(targetUrl, {
          credentials: apiCredentials(),
          ...init,
          ...(signal ? { signal } : {}),
          headers,
        });
        if (response.status === 401) clearInferenceSessionToken();
        return response;
      } catch (error) {
        if (deadline?.aborted && !init.signal?.aborted) {
          throw new ApiError('Briand did not answer in time. Try again.', 504);
        }
        throw error;
      }
    },
    res => {
      if (res.status !== 401) return false;
      void res.body?.cancel().catch(() => {});
      return true;
    },
  );
}

export async function gatewayApi<T>(
  path: string,
  init: RequestInit = {},
  expectedOwnerOrOptions?: string | GatewayApiOptions,
): Promise<T> {
  const opts = normalizeOptions(expectedOwnerOrOptions);
  return withGatewaySession(opts, init.signal, async owner => {
    if (isConfidentialMode() && !isPrivateRelayHttpPath(path)) {
      const headers = new Headers(init.headers);
      if (!headers.has('Content-Type') && init.body !== undefined) {
        headers.set('Content-Type', 'application/json');
      }
      headers.set('X-Enbox-Owner', owner);
      const response = await sendConfidentialEncryptedFetch(
        owner,
        path,
        { ...init, headers },
        opts.timeoutMs,
        init.signal,
      );
      const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (response.status === 401) clearInferenceSessionToken();
      if (!response.ok) {
        throw new ApiError(
          (typeof body.error === 'string' && body.error) ||
            opts.fallbackError ||
            `Request failed (${response.status}). Please try again.`,
          response.status,
          Array.isArray(body.issues)
            ? body.issues.filter(
                (issue: unknown) =>
                  issue &&
                  typeof issue === 'object' &&
                  typeof (issue as { path?: unknown }).path === 'string' &&
                  typeof (issue as { message?: unknown }).message === 'string',
              )
            : [],
          typeof body.code === 'string' ? body.code : undefined,
        );
      }
      return body as T;
    }
    return api<T>(path, {
      ...init,
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.fallbackError ? { fallbackError: opts.fallbackError } : {}),
      headers: {
        ...Object.fromEntries(new Headers(init.headers).entries()),
        'X-Enbox-Owner': owner,
      },
    });
  });
}
