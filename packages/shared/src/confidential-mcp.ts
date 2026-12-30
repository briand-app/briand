import type { AttestationEvidenceBundle } from './confidential-attestation.js';
import { decodeBase64Url, encodeBase64Url, importX25519PublicKey } from './confidential-channel.js';
import { canonicalJson } from './record-schema.js';

export const MCP_OAUTH_APPROVAL_DOMAIN = 'briand-mcp-oauth-approve-v1' as const;
export const MCP_TUNNEL_AAD_DOMAIN = 'briand-mcp-tunnel-v1' as const;
export const MCP_TUNNEL_MAX_SKEW_MS = 60_000;
/** Max plaintext JSON-RPC body accepted by `mcp-ingress` (1.5 MiB → ~2.05 MiB after AES-GCM + base64url + envelope). */
export const MAX_MCP_RPC_BODY_BYTES = 1_536 * 1024;
/** Max encrypted envelope accepted by worker `:9443` listener (2.5 MiB, safely above framed `MAX_MCP_RPC_BODY_BYTES`). */
export const MAX_MCP_TUNNEL_ENVELOPE_BYTES = Math.floor(2.5 * 1024 * 1024);

const WORKSPACE_ID_RE = /^ws_[a-f0-9]{32}$/;
const ACCOUNT_ID_RE = /^ac_[a-f0-9]{32}$/;
const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function isValidWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && WORKSPACE_ID_RE.test(value);
}

export function isValidAccountId(value: unknown): value is string {
  return typeof value === 'string' && ACCOUNT_ID_RE.test(value);
}

export interface WorkerOAuthApprovalPayload {
  v: 1;
  transactionId: string;
  workspaceId: string;
  accountId: string;
  entryId: string;
  clientId: string;
  grantGeneration: number;
  grantedScopes: string[];
  spiffeId: string;
  issuedAtMs: number;
}

export function isValidWorkerOAuthApprovalPayload(value: unknown): value is WorkerOAuthApprovalPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const p = value as Record<string, unknown>;
  return (
    p.v === 1 &&
    typeof p.transactionId === 'string' &&
    p.transactionId.length > 0 &&
    p.transactionId.length <= 128 &&
    isValidWorkspaceId(p.workspaceId) &&
    isValidAccountId(p.accountId) &&
    typeof p.entryId === 'string' &&
    p.entryId.length > 0 &&
    p.entryId.length <= 128 &&
    typeof p.clientId === 'string' &&
    p.clientId.length > 0 &&
    p.clientId.length <= 512 &&
    typeof p.grantGeneration === 'number' &&
    Number.isSafeInteger(p.grantGeneration) &&
    p.grantGeneration >= 1 &&
    Array.isArray(p.grantedScopes) &&
    p.grantedScopes.length > 0 &&
    p.grantedScopes.length <= 32 &&
    p.grantedScopes.every(s => typeof s === 'string' && s.length > 0 && s.length <= 64) &&
    typeof p.spiffeId === 'string' &&
    p.spiffeId.startsWith('spiffe://') &&
    p.spiffeId.length <= 256 &&
    typeof p.issuedAtMs === 'number' &&
    Number.isFinite(p.issuedAtMs) &&
    p.issuedAtMs > 0
  );
}

/**
 * Computes the deterministic 32-byte base64url challenge bound into the worker's TDX quote
 * `report_data` when approving an OAuth 2.1 consent transaction on MCP Front Door:
 * `base64url(SHA-256("briand-mcp-oauth-approve-v1\0" + approvalChallenge + "\0" + canonicalJson(approval)))`.
 */
export async function computeWorkerOAuthApprovalChallenge(
  approvalChallenge: string,
  approval: WorkerOAuthApprovalPayload,
): Promise<string> {
  if (typeof approvalChallenge !== 'string' || approvalChallenge.length === 0) {
    throw new Error('approvalChallenge is required.');
  }
  if (!isValidWorkerOAuthApprovalPayload(approval)) {
    throw new Error('Invalid WorkerOAuthApprovalPayload.');
  }
  const input = textEncoder.encode(`${MCP_OAUTH_APPROVAL_DOMAIN}\0${approvalChallenge}\0${canonicalJson(approval)}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input as BufferSource));
  return encodeBase64Url(digest);
}

export interface McpTunnelChallengeRequest {
  ingressNodeId: string;
}

export interface McpTunnelChallengeResponse {
  challengeW: string;
  workerPkW: string;
  expiresAtMs: number;
}

export interface McpTunnelHandshakeRequest {
  challengeW: string;
  ingressNodeId: string;
  ingressChallenge: string;
  ingressEvidence: AttestationEvidenceBundle;
  pkIngress: string;
}

export interface McpTunnelHandshakeResponse {
  tunnelId: string;
  expiresAtMs: number;
  workerEvidence: AttestationEvidenceBundle;
}

export interface McpTunnelRequestPayload {
  requestId: string;
  entryId: string;
  grantGeneration: number;
  clientId: string;
  scope: string;
  sub: string;
  mcpProtocolVersion?: string;
  method: 'POST' | 'DELETE';
  body?: unknown;
}

export interface McpTunnelResponsePayload {
  requestId: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  connectorRevoked?: boolean;
}

export interface McpTunnelEnvelope {
  tunnelId: string;
  reqId: string;
  tsMs: number;
  iv: string;
  ciphertext: string;
}

export type McpTunnelDirection = 'req' | 'res';

function assertNonEmptyField(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty string.`);
  }
}

function assertAllNonZero(bytes: Uint8Array, label: string): void {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i += 1) acc |= bytes[i]!;
  if (acc === 0) throw new Error(`${label} must not be all zeros.`);
}

export function buildMcpTunnelAad(
  direction: McpTunnelDirection,
  tunnelId: string,
  reqId: string,
  tsMs: number,
): Uint8Array {
  if (direction !== 'req' && direction !== 'res') {
    throw new Error(`Invalid MCP tunnel direction: ${String(direction)}.`);
  }
  assertNonEmptyField(tunnelId, 'tunnelId');
  assertNonEmptyField(reqId, 'reqId');
  if (tunnelId.includes('|') || reqId.includes('|')) {
    throw new Error('MCP tunnelId and reqId must not contain "|".');
  }
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) {
    throw new Error(`Invalid MCP tunnel timestamp: ${String(tsMs)}.`);
  }
  return textEncoder.encode(`${MCP_TUNNEL_AAD_DOMAIN}|${direction}|${tunnelId}|${reqId}|${tsMs}`);
}

/**
 * Derives the symmetric 32-byte AES-256-GCM session key for the mutually TDX-attested
 * MCP Front Door <-> User Worker VPC tunnel (`:9443`).
 */
export async function deriveMcpTunnelSessionKey(input: {
  localPrivateKey: CryptoKey;
  peerPublicKey: CryptoKey | string;
  ingressChallenge: string;
  challengeW: string;
  tunnelId: string;
  workerSessionId: string;
  ingressNodeId: string;
}): Promise<Uint8Array> {
  assertNonEmptyField(input.ingressChallenge, 'ingressChallenge');
  assertNonEmptyField(input.challengeW, 'challengeW');
  assertNonEmptyField(input.tunnelId, 'tunnelId');
  assertNonEmptyField(input.workerSessionId, 'workerSessionId');
  assertNonEmptyField(input.ingressNodeId, 'ingressNodeId');

  const peerPub =
    typeof input.peerPublicKey === 'string' ? await importX25519PublicKey(input.peerPublicKey) : input.peerPublicKey;
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: peerPub }, input.localPrivateKey, 256),
  );
  try {
    assertAllNonZero(shared, 'X25519 shared secret');
    const salt = new Uint8Array(
      await crypto.subtle.digest(
        'SHA-256',
        textEncoder.encode(`${input.ingressChallenge}\0${input.challengeW}`) as BufferSource,
      ),
    );
    const info = textEncoder.encode(
      `${MCP_TUNNEL_AAD_DOMAIN}\0${input.tunnelId}\0${input.workerSessionId}\0${input.ingressNodeId}`,
    );
    const hkdfKey = await crypto.subtle.importKey('raw', shared as BufferSource, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource },
        hkdfKey,
        256,
      ),
    );
  } finally {
    shared.fill(0);
  }
}

/**
 * Imports a 32-byte non-zero raw tunnel key as a non-extractable AES-256-GCM `CryptoKey`
 * and immediately zeroes the raw key buffer so concurrent in-flight RPCs never suffer use-after-zeroize.
 */
export async function importMcpTunnelAesKey(rawKey: Uint8Array): Promise<CryptoKey> {
  if (!(rawKey instanceof Uint8Array) || rawKey.byteLength !== 32) {
    throw new Error('tunnelKey must be a 32-byte Uint8Array.');
  }
  try {
    assertAllNonZero(rawKey, 'tunnelKey');
    return await crypto.subtle.importKey('raw', rawKey as BufferSource, { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt',
    ]);
  } finally {
    rawKey.fill(0);
  }
}

async function resolveTunnelAesKey(
  tunnelKey: CryptoKey | Uint8Array,
  usage: 'encrypt' | 'decrypt',
): Promise<CryptoKey> {
  if (tunnelKey instanceof Uint8Array) {
    if (tunnelKey.byteLength !== 32) throw new Error('tunnelKey must be a 32-byte Uint8Array.');
    assertAllNonZero(tunnelKey, 'tunnelKey');
    return crypto.subtle.importKey('raw', tunnelKey as BufferSource, { name: 'AES-GCM' }, false, [usage]);
  }
  if (!tunnelKey || typeof tunnelKey !== 'object') {
    throw new Error('tunnelKey must be a CryptoKey or 32-byte Uint8Array.');
  }
  return tunnelKey;
}

export async function sealMcpTunnelFrame<T>(
  tunnelKey: CryptoKey | Uint8Array,
  input: {
    tunnelId: string;
    reqId: string;
    tsMs: number;
    direction: McpTunnelDirection;
    payload: T;
  },
): Promise<McpTunnelEnvelope> {
  const aesKey = await resolveTunnelAesKey(tunnelKey, 'encrypt');
  const aad = buildMcpTunnelAad(input.direction, input.tunnelId, input.reqId, input.tsMs);
  const iv = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const plaintext = textEncoder.encode(JSON.stringify(input.payload));
  try {
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
        aesKey,
        plaintext as BufferSource,
      ),
    );
    return {
      tunnelId: input.tunnelId,
      reqId: input.reqId,
      tsMs: input.tsMs,
      iv: encodeBase64Url(iv),
      ciphertext: encodeBase64Url(ct),
    };
  } finally {
    plaintext.fill(0);
  }
}

export async function openMcpTunnelFrame<T>(
  tunnelKey: CryptoKey | Uint8Array,
  envelope: McpTunnelEnvelope,
  expected: {
    tunnelId: string;
    reqId: string;
    tsMs: number;
    direction: McpTunnelDirection;
  },
): Promise<T> {
  const aesKey = await resolveTunnelAesKey(tunnelKey, 'decrypt');
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    envelope.tunnelId !== expected.tunnelId ||
    envelope.reqId !== expected.reqId ||
    envelope.tsMs !== expected.tsMs
  ) {
    throw new Error('MCP tunnel envelope binding mismatch.');
  }
  const aad = buildMcpTunnelAad(expected.direction, expected.tunnelId, expected.reqId, expected.tsMs);
  const iv = decodeBase64Url(envelope.iv, NONCE_BYTES);
  const ct = decodeBase64Url(envelope.ciphertext);
  if (ct.byteLength < GCM_TAG_BYTES) {
    throw new Error('MCP tunnel ciphertext is truncated.');
  }
  const pt = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad as BufferSource },
      aesKey,
      ct as BufferSource,
    ),
  );
  try {
    return JSON.parse(textDecoder.decode(pt)) as T;
  } finally {
    pt.fill(0);
  }
}
