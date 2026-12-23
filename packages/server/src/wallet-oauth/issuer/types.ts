import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import { OAUTH_ADVERTISED_SCOPES, type DnsLookupFn } from '../connect-controller.js';
import type { WorkloadKeySealer } from '../workload-sealer.js';

export interface OAuthAccessTokenClaims {
  iss: string;
  sub: string;
  aud: string;
  client_id: string;
  entry_id: string;
  spiffe_id: string;
  grant_generation: number;
  grant_family_id: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token?: string;
  scope: string;
  resource: string;
}

export interface OAuthPublicJwk {
  kty: 'OKP';
  crv: 'Ed25519';
  alg: 'EdDSA';
  use: 'sig';
  kid: string;
  x: string;
}

export interface LoadedIssuerKeyPair {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export interface OAuthIssuerOptions {
  db?: DatabaseSync;
  dbPath?: string;
  path?: string;
  sealer?: WorkloadKeySealer;
  masterKey?: string;
  production?: boolean;
  issuerUrl?: string;
  walletConnectUrl?: string;
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  now?: () => number;
  /** Access-token lifetime in seconds, tuned independently of the underlying wallet grant (no 30-day floor). */
  accessTokenTtlSeconds?: number;
  fetchImpl?: typeof fetch;
  fetchFn?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  issuerKeyPair?: {
    privateKey: CryptoKey;
    publicKey?: CryptoKey;
    publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  };
}

export const SAFE_HOST_HEADER_RE = /^[a-z0-9.-]+(?::\d{1,5})?$/iu;
/** RFC 7636 §4.1: 43-128 unreserved characters `[A-Za-z0-9\-._~]`. */
export const PKCE_CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;
/** RFC 7636 §4.2 S256: base64url(SHA-256) without padding is always 43 characters. */
export const PKCE_S256_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;

export function hashToken(raw: string): string {
  return createHash('sha256').update(`enbox:oauth-token:v1\0${raw}`).digest('hex');
}

export function computeEd25519JwkThumbprint(x: string): string {
  // RFC 7638 canonical lexicographic member order for OKP JWK: crv, kty, x
  const canonical = JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x });
  return createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

export function computeS256CodeChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
}

export function normalizeResource(resource: string): string {
  return resource.trim().replace(/\/+$/, '');
}

export function resolveEffectiveTokenScopes(
  rawScope: string,
  entryGrantedScopes: readonly string[] | undefined,
): string[] | undefined {
  const rowScopes = rawScope.split(/\s+/).filter(Boolean);
  const entryAllowed = entryGrantedScopes ? new Set(entryGrantedScopes) : undefined;
  const effective = entryAllowed ? rowScopes.filter(s => entryAllowed.has(s)) : rowScopes;
  return effective.filter(s => s !== 'offline_access').length > 0 ? effective : undefined;
}

export function resolveIssuerPublicBaseUrl(
  issuerUrl: string,
  hasPinnedIssuerUrl: boolean,
  requestCandidate?: { protocol?: string; host?: string },
): string {
  if (hasPinnedIssuerUrl || !requestCandidate?.host) {
    return issuerUrl;
  }
  const rawHost = requestCandidate.host.trim();
  if (!SAFE_HOST_HEADER_RE.test(rawHost)) {
    return issuerUrl;
  }
  const proto = requestCandidate.protocol === 'https' ? 'https' : 'http';
  try {
    const parsed = new URL(`${proto}://${rawHost}`);
    return parsed.origin;
  } catch {
    return issuerUrl;
  }
}

export function buildProtectedResourceMetadata(issuerUrl: string, hasPinnedIssuerUrl: boolean, baseUrl?: string) {
  const effective = hasPinnedIssuerUrl ? issuerUrl : (baseUrl || issuerUrl).replace(/\/+$/, '');
  return {
    resource: `${effective}/mcp`,
    authorization_servers: [effective],
    bearer_methods_supported: ['header'],
    scopes_supported: [...OAUTH_ADVERTISED_SCOPES],
  };
}

export function buildOpenIdConfiguration(issuerUrl: string, hasPinnedIssuerUrl: boolean, baseUrl?: string) {
  const clean = hasPinnedIssuerUrl ? issuerUrl : (baseUrl || issuerUrl).replace(/\/+$/, '');
  return {
    issuer: clean,
    authorization_endpoint: `${clean}/oauth/authorize`,
    token_endpoint: `${clean}/oauth/token`,
    jwks_uri: `${clean}/oauth/jwks`,
    registration_endpoint: `${clean}/oauth/register`,
    revocation_endpoint: `${clean}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...OAUTH_ADVERTISED_SCOPES],
    client_id_metadata_document_supported: true,
    // Every authorization response carries `iss` (RFC 9207), so clients can tell issuers apart.
    authorization_response_iss_parameter_supported: true,
  };
}
