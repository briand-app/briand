import type { Enbox } from '@enbox/browser';
import { DwnInterface } from '@enbox/agent';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  ACCOUNT_GRANT_PROTOCOL,
  accountGrantDigest,
  inferenceChallengeBytes,
  type InferenceChallenge,
  type InferenceProof,
  type InferenceSessionStatus,
} from '@briand/shared/auth-contract';
import {
  ApiError,
  apiCredentials,
  apiUrl,
  authHeaders,
  clearInferenceSessionToken,
  onInferenceSessionReset,
  setInferenceSessionToken,
} from './api';

let signing:
  | {
      delegateDid: string;
      ownerDid: string;
      operation: Promise<Extract<InferenceSessionStatus, { authenticated: true }>>;
    }
  | undefined;
let cachedSession: Extract<InferenceSessionStatus, { authenticated: true }> | undefined;
let failedSignIn:
  | { delegateDid: string; ownerDid: string; attempts: number; retryAt: number; error: unknown }
  | undefined;

onInferenceSessionReset(() => {
  cachedSession = undefined;
});

/**
 * A failed sign-in is not repeated for a while, so background polls do not each start another. Something the
 * person presses is different: it must make a real attempt, not hand back the earlier failure in an instant.
 */
export function retrySignInNow(): void {
  failedSignIn = undefined;
}

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}
function assertChallenge(value: unknown): asserts value is InferenceChallenge {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid inference sign-in challenge.');
  const challenge = value as Partial<InferenceChallenge>;
  if (
    typeof challenge.id !== 'string' ||
    !/^[A-Za-z0-9_-]{32}$/.test(challenge.id) ||
    typeof challenge.nonce !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(challenge.nonce) ||
    challenge.audience !== location.origin ||
    typeof challenge.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(challenge.expiresAt)) ||
    Date.parse(challenge.expiresAt) <= Date.now() ||
    Date.parse(challenge.expiresAt) > Date.now() + 5 * 60_000
  )
    throw new Error('Invalid or expired inference sign-in challenge.');
}
/** Uses the existing browser KMS and one existing public signed grant. No new
 * wallet prompt or private/decryption-key export is involved. */
export async function signInferenceChallenge(
  enbox: Enbox,
  value: unknown,
  requireManagement = false,
): Promise<InferenceProof> {
  assertChallenge(value);
  const challenge = { id: value.id, nonce: value.nonce, audience: value.audience, expiresAt: value.expiresAt };
  const delegateDid = enbox.delegateDid;
  const ownerDid = enbox.connectedDid;
  if (!delegateDid?.startsWith('did:jwk:')) throw new Error('Reconnect your Enbox wallet to refresh sign-in.');
  let selected;
  try {
    selected = await enbox.agent.permissions.getPermissionForRequest({
      connectedDid: ownerDid,
      delegateDid,
      delegate: true,
      messageType: DwnInterface.RecordsWrite,
      module: WORKSPACE_PROTOCOL_URI,
      forceRefresh: true,
    });
  } catch {
    if (requireManagement) throw new Error('Renew your wallet access to enable workspace controls.');
    selected = await enbox.agent.permissions.getPermissionForRequest({
      connectedDid: ownerDid,
      delegateDid,
      delegate: true,
      messageType: DwnInterface.RecordsRead,
      module: ACCOUNT_GRANT_PROTOCOL,
      forceRefresh: true,
    });
  }
  const message = selected.message;
  if (message.authorization.authorDelegatedGrant || message.encryption || message.attestation)
    throw new Error('Reconnect your Enbox wallet to verify your account.');
  // Local delegate storage adds an ownerSignature countersignature. It is not
  // the grant issuer's signature and is unnecessary for public attribution.
  const grant = structuredClone({
    recordId: message.recordId,
    contextId: message.contextId,
    descriptor: message.descriptor,
    authorization: { signature: message.authorization.signature },
    encodedData: message.encodedData,
  });
  const grantDigest = await accountGrantDigest(grant);
  const bearer = await enbox.agent.did.get({ didUri: delegateDid });
  if (!bearer || bearer.uri !== delegateDid)
    throw new Error('Your browser session expired. Reconnect your Enbox wallet.');
  const signer = await bearer.getSigner();
  if (signer.algorithm !== 'EdDSA') throw new Error('Reconnect your Enbox wallet to finish sign-in.');
  const signature = await signer.sign({ data: inferenceChallengeBytes(challenge, delegateDid, ownerDid, grantDigest) });
  return { challengeId: challenge.id, delegateDid, ownerDid, grant, signature: base64url(signature) };
}
async function json<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(apiUrl(path), {
    method: body === undefined ? 'GET' : 'POST',
    credentials: apiCredentials(),
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
  if (response.status === 401) clearInferenceSessionToken();
  const result = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new ApiError(
      result.error || 'Couldn’t sign in to Briand. Please try again.',
      response.status,
      [],
      typeof result.code === 'string' ? result.code : undefined,
    );
  return result as T;
}
export async function ensureInferenceSession(
  enbox: Enbox,
  requireManagement = false,
): Promise<Extract<InferenceSessionStatus, { authenticated: true }>> {
  const delegateDid = enbox.delegateDid;
  const ownerDid = enbox.connectedDid;
  if (!delegateDid) throw new Error('Connect your Enbox wallet first.');
  if (signing?.delegateDid === delegateDid && signing.ownerDid === ownerDid) {
    const pending = await signing.operation;
    if (!requireManagement || pending.canManageWorkspace) return pending;
  }
  // Badge, connector and activity polls share one failed attempt. An unavailable
  // DWN must not turn each poll into another challenge/proof and 401 cascade.
  if (
    failedSignIn?.delegateDid === delegateDid &&
    failedSignIn.ownerDid === ownerDid &&
    failedSignIn.retryAt > Date.now()
  )
    throw failedSignIn.error;
  const operation = (async () => {
    const current = await json<InferenceSessionStatus>('/status');
    if (
      current.authenticated &&
      current.principal === delegateDid &&
      current.ownerDid === ownerDid &&
      (!requireManagement || current.canManageWorkspace) &&
      Date.parse(current.expiresAt) > Date.now()
    ) {
      cachedSession = current;
      return current;
    }
    clearInferenceSessionToken();
    const challenge = await json<InferenceChallenge>('/auth/challenge', {});
    const proof = await signInferenceChallenge(enbox, challenge, requireManagement);
    const session = await json<InferenceSessionStatus>('/auth/session', proof);
    if (!session.authenticated || session.principal !== delegateDid || session.ownerDid !== ownerDid)
      throw new Error('Wallet session changed. Please reconnect your Enbox wallet.');
    if (typeof session.token === 'string' && session.token) setInferenceSessionToken(session.token);
    cachedSession = session;
    return session;
  })();
  signing = { delegateDid, ownerDid, operation };
  try {
    const session = await operation;
    failedSignIn = undefined;
    return session;
  } catch (error) {
    const attempts =
      failedSignIn?.delegateDid === delegateDid && failedSignIn.ownerDid === ownerDid ? failedSignIn.attempts + 1 : 1;
    failedSignIn = { delegateDid, ownerDid, attempts, retryAt: Date.now() + (attempts === 1 ? 30_000 : 60_000), error };
    throw error;
  } finally {
    if (signing?.operation === operation) signing = undefined;
  }
}

export async function ensureGatewaySession(
  enbox: Enbox,
  options: { requireManagement?: boolean } = {},
): Promise<Extract<InferenceSessionStatus, { authenticated: true }>> {
  const delegateDid = enbox.delegateDid;
  const ownerDid = enbox.connectedDid;
  if (
    cachedSession &&
    cachedSession.principal === delegateDid &&
    cachedSession.ownerDid === ownerDid &&
    (!options.requireManagement || cachedSession.canManageWorkspace === true) &&
    Date.parse(cachedSession.expiresAt) > Date.now() + 30_000
  ) {
    return cachedSession;
  }
  return ensureInferenceSession(enbox, options.requireManagement);
}
