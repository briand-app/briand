import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ConnectAuthenticationResolver,
  ConnectRequest,
  ConnectVerificationSymbol,
  SessionRevocation,
} from '@enbox/connect';
import type { Jwk } from '@enbox/crypto';
import type { DidDhtNetworkConfig, PortableDid } from '@enbox/dids';
import type { DataEncodedRecordsWriteMessage } from '@enbox/dwn-sdk-js';
import { canonicalJson as sharedCanonicalJson } from '@briand/shared/record-schema';
import type { ConnectorMemoryScope } from '@briand/shared/capability-contract';

export const CONNECT_VERIFICATION_ATTEMPTS = 5;
export const CIPHER_VERSION_PREFIX = Buffer.from([0x01]);
export const DEFAULT_TTL_MS = 10 * 60 * 1000;
export const MAX_TTL_MS = 30 * 60 * 1000;
export const MAX_COMPACT_RESPONSE_CHARS = 65_536;
export const CONNECT_TOKEN_RE = /^[A-Za-z0-9_-]{22,128}$/u;
export const SUPPORTED_DID_METHODS = ['did:dht', 'did:jwk'] as const;

export type WalletConnectMode = 'delegate-read';

export type WalletTransactionStatus =
  | 'awaiting_wallet'
  | 'callback_received'
  | 'wallet_verified_pending_consent'
  | 'completed'
  | 'cancelled'
  | 'expired'
  | 'failed';

export class WalletConnectError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number = 400,
    message = `Wallet Connect error: ${code}`,
  ) {
    super(message);
    this.name = 'WalletConnectError';
  }
}

export interface CanonicalOAuthBinding {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  requestedScopes: string[];
  state?: string;
}

export interface ConnectorEnrollmentMeta {
  clientId: string;
  displayName: string;
  verifiedOrigin?: string;
  allowedProtocols: string[];
  allowedMemoryScopes: ConnectorMemoryScope[];
  approvedScopes?: string[];
}

export interface WalletOwnerConsentSelection {
  approvedScopes?: string[];
  allowedMemoryScopes?: ConnectorMemoryScope[];
}

export interface VerifiedWalletSession {
  mode: WalletConnectMode;
  ownerDid: string;
  providerDid: string;
  authenticatedAt: number;
  delegatePortableDid?: PortableDid;
  delegateGrants?: DataEncodedRecordsWriteMessage[];
  sessionRevocations?: SessionRevocation[];
  dwnEndpoints: string[];
  scopeProtocols: string[];
}

export interface WalletTransactionStoreOptions {
  db?: DatabaseSync;
  dbPath?: string;
  masterKey: string | Uint8Array;
  issuerUrl: string;
  walletConnectUrl?: string;
  appName?: string;
  production?: boolean;
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  now?: () => number;
}

export interface EncryptedTransactionPayload {
  transactionId: string;
  mode: WalletConnectMode;
  audience: string;
  challenge: string;
  authorizeHandle: string;
  callbackState: string;
  requestDigest: string;
  request: ConnectRequest;
  scopeProtocols: string[];
  expectedOwnerDid?: string;
  oauthBinding?: CanonicalOAuthBinding;
  connectorMeta?: ConnectorEnrollmentMeta;
  ownerConsent?: WalletOwnerConsentSelection;
  browserConsentHash?: string;
  fetchedByWallet: boolean;
  secrets?: {
    requestKeyB64u: string;
    requestJwe: string;
    responsePrivateKey: Jwk;
    walletEpk?: Jwk;
    verificationSymbols?: ConnectVerificationSymbol[];
    popupRequest?: ConnectRequest;
    popupRequestDigest?: string;
    responseChannel?: 'relay' | 'popup';
    responseJwe?: string;
    connectUri?: string;
  };
  verifiedCallback?: {
    ownerDid: string;
    proofExpiresAt: number;
    verifiedSession: VerifiedWalletSession;
    confirmTokenHash?: string;
  };
}

function assertCanonicalJsonSafe(value: unknown, depth = 0): void {
  if (depth > 32) {
    throw new WalletConnectError('invalid-input', 400, 'JSON nesting depth exceeded.');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new WalletConnectError('invalid-input', 400, 'Non-finite number in canonical JSON.');
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertCanonicalJsonSafe(item, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) {
      if (item !== undefined) assertCanonicalJsonSafe(item, depth + 1);
    }
    return;
  }
  throw new WalletConnectError('invalid-input', 400, 'Unsupported JSON value.');
}

export function canonicalJson(value: unknown): string {
  assertCanonicalJsonSafe(value);
  return sharedCanonicalJson(value);
}

export function normalizeOAuthBinding(input: CanonicalOAuthBinding): CanonicalOAuthBinding {
  const scopes = [...new Set(input.requestedScopes.map(s => s.trim()).filter(Boolean))].sort();
  return {
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: 'S256',
    resource: input.resource,
    requestedScopes: scopes,
    ...(input.state !== undefined ? { state: input.state } : {}),
  };
}

export function hashUpgradeConfirmToken(
  transactionId: string,
  ownerDid: string,
  browserNonce: string,
  confirmToken: string,
): Buffer {
  return createHash('sha256')
    .update(`enbox:wallet-upgrade-confirm:v1\0${transactionId}\0${ownerDid}\0${browserNonce}\0${confirmToken}`, 'utf8')
    .digest();
}

export function hashBrowserConsentToken(transactionId: string, browserNonce: string, csrfToken: string): Buffer {
  return createHash('sha256')
    .update(`enbox:wallet-browser-consent:v1\0${transactionId}\0${browserNonce}\0${csrfToken}`, 'utf8')
    .digest();
}

export function toHttpsAudience(issuerUrl: string): string {
  const parsed = new URL(issuerUrl);
  if (parsed.protocol === 'https:') {
    return parsed.href.endsWith('/') && parsed.pathname === '/' ? parsed.origin : parsed.href.replace(/\/+$/, '');
  }
  // @enbox/connect v0.1.29 requires authentication.audience to use https://.
  // When running local dev/tests on http://127.0.0.1 or http://localhost, map to canonical https://enbox.id unless overridden.
  return 'https://enbox.id';
}

export function activeResponseBinding(payload: EncryptedTransactionPayload):
  | {
      request: ConnectRequest;
      requestDigest: string;
      handshakeKey?: Jwk;
    }
  | undefined {
  if (payload.secrets?.responseChannel === 'popup') {
    if (!payload.secrets.popupRequest || !payload.secrets.popupRequestDigest) return undefined;
    return {
      request: payload.secrets.popupRequest,
      requestDigest: payload.secrets.popupRequestDigest,
    };
  }
  if (!payload.secrets?.walletEpk) return undefined;
  return {
    request: payload.request,
    requestDigest: payload.requestDigest,
    handshakeKey: payload.secrets.walletEpk,
  };
}

export function assertValidCompactResponse(
  token: string,
  labels: { missingMessage: string; tooLargeMessage: string; formatMessage: string },
): void {
  if (typeof token !== 'string' || token.length === 0) {
    throw new WalletConnectError('invalid-input', 400, labels.missingMessage);
  }
  if (token.length > MAX_COMPACT_RESPONSE_CHARS) {
    throw new WalletConnectError('payload-too-large', 413, labels.tooLargeMessage);
  }
  if (token !== 'DENIED' && (token.split('.').length !== 5 || !/^[A-Za-z0-9_.-]+$/u.test(token))) {
    throw new WalletConnectError('invalid-input', 400, labels.formatMessage);
  }
}
