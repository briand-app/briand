import type { JsonWebKey as CryptoJsonWebKey } from 'node:crypto';
import {
  assertPrivateBindHost as sharedAssertPrivateBindHost,
  assertValidBindHost as sharedAssertValidBindHost,
  validatePrivatePeerUrl as sharedValidatePrivatePeerUrl,
} from '../../shared/src/enclave-ha-http.js';
import type {
  EnclaveRefereeAcquireResult,
  EnclaveRefereeLeaseClient,
  EnclaveRefereeRenewResult,
  EnclaveRefereeStatusResult,
} from '../../shared/src/enclave-referee-client.js';
import type { EnclaveAttestationVerifier } from '../../shared/src/enclave-verifier.js';
import type { CimdDnsLookupFn } from '../../shared/src/oauth-mcp-node.js';

export type DnsLookupFn = CimdDnsLookupFn;

export type McpIngressRole = 'active' | 'backup';
export type McpIngressHaMode = 'standalone' | 'ha';
export const MCP_INGRESS_NODE_ID_RE = /^mi_[a-f0-9]{16,48}$/;

export type {
  EnclaveRefereeAcquireResult as RefereeAcquireResult,
  EnclaveRefereeRenewResult as RefereeRenewResult,
  EnclaveRefereeStatusResult as RefereeStatusResult,
};

export class McpIngressError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 500,
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = 'McpIngressError';
  }
}

export const createMcpIngressError = (message: string, code: string, status: number): McpIngressError =>
  new McpIngressError(message, code, status);

export interface McpIngressInstanceMetadata {
  sessionId: string;
  instanceId: string;
  zone: string;
  projectNumber?: string;
  role: 'mcp-ingress';
  internalIp: string;
  forwardedIp?: string;
  haMode?: McpIngressHaMode;
  peerIp?: string;
  refereeUrl?: string;
  mcpDomain: string;
  acmeDirectory?: string;
}

export type McpIngressAttestationVerifier = EnclaveAttestationVerifier<'worker' | 'mcp-ingress'>;

export type ResolveWorkerResult =
  | {
      ok: true;
      status: 'active' | 'waking';
      sessionId: string;
      internalIp: string;
      instanceId: string;
      zone: string;
      leaseExpiresAtMs: number;
    }
  | {
      ok: false;
      httpStatus: 402 | 503;
      code: string;
      error: string;
    };

export interface McpIngressRefereeClient extends EnclaveRefereeLeaseClient {
  resolveWorker(input: { workspaceId: string; accountId: string; signal?: AbortSignal }): Promise<ResolveWorkerResult>;
  putAcmeDns01(
    value: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; recordId: string; fqdn: string }>;
  deleteAcmeDns01(
    input: { recordId?: string; value?: string },
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; deleted: boolean }>;
}

export interface VolatileTlsCertRecord {
  certPem: string;
  keyPem: string;
  expiresAtMs: number;
}

export interface ExportedIssuerKeyEntry {
  kid: string;
  privateKeyJwk: CryptoJsonWebKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  createdAtMs: number;
}

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  clientUri?: string;
  redirectUris: string[];
  registrationKind: 'dcr' | 'cimd';
  verifiedOrigin?: string;
  metadataUrl?: string;
  createdAtMs: number;
  cachedUntilMs?: number;
}

export interface FamilySeqEntry {
  seq: number;
  exp: number;
}

/**
 * Compact RAM-only cluster state replicated over mutually-attested `:9444` peer handoff:
 * cluster secrets (`stateSecret`, `issuerKey`), active TLS cert, `familySeq`, and `usedConsentNonces`.
 */
export interface McpIngressPeerState {
  version: 1;
  clusterEpoch: number;
  stateRevision: number;
  stateSecret: string;
  issuerKey: ExportedIssuerKeyEntry;
  tlsCert?: VolatileTlsCertRecord;
  familySeq: Record<string, FamilySeqEntry>;
  usedConsentNonces?: Record<string, number>;
}

export interface OAuthTokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
  resource: string;
}

export interface VerifiedAccessGrant {
  grantFamilyId: string;
  workspaceId: string;
  accountId: string;
  entryId: string;
  grantGeneration: number;
  clientId: string;
  spiffeId: string;
  sub: string;
  scope: string;
  jti: string;
  exp: number;
}

export interface McpIngressStoreOptions {
  zone: string;
  mcpDomain: string;
  role: McpIngressRole;
  privateWebOrigin?: string;
  verifier: McpIngressAttestationVerifier;
  accessTokenTtlSeconds?: number;
  maxFamilies?: number;
  maxNonces?: number;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
  onCommit?: (nextRevision: number) => Promise<void> | void;
  onAfterCommit?: (stateRevision: number) => Promise<void> | void;
}

export function assertPrivateBindHost(host: string): string {
  return sharedAssertPrivateBindHost(host, createMcpIngressError);
}

export function assertValidBindHost(host: string, options?: { allowLoopback?: boolean }): string {
  return sharedAssertValidBindHost(host, {
    allowLoopback: options?.allowLoopback,
    createError: createMcpIngressError,
  });
}

export function validatePrivatePeerUrl(rawUrl: string, options?: { allowLoopback?: boolean }): string {
  return sharedValidatePrivatePeerUrl(rawUrl, {
    allowLoopback: options?.allowLoopback,
    label: 'MCP Ingress peer URL',
    code: 'INVALID_PEER_URL',
    status: 500,
    createError: createMcpIngressError,
  });
}
