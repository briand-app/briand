import { api, ApiError, clearInferenceSessionToken } from './api';
import { browserData } from './enbox-client';
import { ensureGatewaySession } from './inference-auth';

export interface GatewayApiOptions {
  expectedOwner?: string;
  timeoutMs?: number;
  friendlyNetworkError?: boolean;
  requireConnectedPhase?: boolean;
  browserData?: {
    getSnapshot(): { phase: string; did?: string };
    localAccess?(expectedOwner?: string): Promise<any>;
  };
}

export async function gatewayApi<T>(
  path: string,
  init: RequestInit = {},
  expectedOwnerOrOptions?: string | GatewayApiOptions,
): Promise<T> {
  const opts: GatewayApiOptions =
    typeof expectedOwnerOrOptions === 'string'
      ? { expectedOwner: expectedOwnerOrOptions }
      : (expectedOwnerOrOptions ?? {});
  const dataClient = opts.browserData ?? browserData;
  const snap = dataClient.getSnapshot();
  const owner = opts.expectedOwner ?? snap.did;
  if (opts.requireConnectedPhase !== false) {
    if (snap.phase !== 'connected' || !snap.did || !dataClient.localAccess) {
      throw new Error('Connect your wallet before using workspace controls.');
    }
  } else if (!owner || !dataClient.localAccess) {
    throw new Error('Connect your wallet first.');
  }
  if (!owner || snap.did !== owner) throw new Error('The connected wallet changed.');
  const enbox = await dataClient.localAccess(owner);
  await ensureGatewaySession(enbox, { requireManagement: true });
  if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
  const request: RequestInit & { timeoutMs?: number } = {
    ...init,
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    headers: {
      ...Object.fromEntries(new Headers(init.headers).entries()),
      'X-Enbox-Owner': owner,
    },
  };
  const send = async () => {
    try {
      return await api<T>(path, request);
    } catch (error) {
      // The browser's own words for a dropped connection ("Failed to fetch") say nothing to the person waiting.
      if (opts.friendlyNetworkError && error instanceof TypeError) {
        throw new Error('Briand could not be reached. Check your connection and try again.', { cause: error });
      }
      throw error;
    }
  };
  try {
    return await send();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      clearInferenceSessionToken();
      await ensureGatewaySession(enbox, { requireManagement: true });
      if (dataClient.getSnapshot().did !== owner) throw new Error('The connected wallet changed.');
      return send();
    }
    throw err;
  }
}
