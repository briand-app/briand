import { fromBase64Url, type ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { OAuthEnrollmentError, type WalletConnectController } from '../connect-controller.js';
import type { WorkloadKeySealer } from '../workload-sealer.js';
import type { OAuthKeyManager } from './keys.js';
import type { OAuthIssuerStorage } from './storage.js';
import { hashToken, normalizeResource, type OAuthAccessTokenClaims } from './types.js';

export interface TokenVerifyDeps {
  storage: OAuthIssuerStorage;
  keys: OAuthKeyManager;
  connectController: WalletConnectController;
  sealer: WorkloadKeySealer;
  issuerUrl: string;
  now: () => number;
  notifyConnectorRevoked: (ownerDid: string, entryId: string) => void;
}

/**
 * RFC 7009 idempotent token revocation (`POST /oauth/revoke`).
 * Revokes matching access token (`jti`) or refresh token (and its grant family).
 */
export async function revokeToken(deps: TokenVerifyDeps, rawToken: string, _tokenTypeHint?: string): Promise<void> {
  const token = String(rawToken || '').trim();
  if (!token) return;
  const nowMs = deps.now();
  const nowSec = Math.floor(nowMs / 1000);
  const nowIso = new Date(nowMs).toISOString();

  // 1. Check refresh token table
  const refreshHash = hashToken(token);
  deps.storage.runImmediate(() => {
    deps.storage.pruneRevokedJtiStmt.run(nowSec);
    deps.storage.pruneStaleRevokedFamilies(nowMs);
    const refreshRow = deps.storage.selectRefreshTokenStmt.get(refreshHash) as Record<string, unknown> | undefined;
    if (refreshRow) {
      deps.storage.revokeGrantFamilyInTx(String(refreshRow.grant_family_id), String(refreshRow.entry_id), nowIso);
    }
  });

  // 2. Check signed JWT access token
  const parts = token.split('.');
  if (parts.length === 3) {
    try {
      const [headerB64, payloadB64, sigB64] = parts;
      if ((await deps.keys.verifyJwtSignature(headerB64, payloadB64, sigB64)) === 'ok') {
        const claims = JSON.parse(
          Buffer.from(fromBase64Url(payloadB64)).toString('utf8'),
        ) as Partial<OAuthAccessTokenClaims>;
        if (typeof claims.jti === 'string' && claims.jti) {
          const exp = typeof claims.exp === 'number' ? claims.exp : nowSec + 3600;
          deps.storage.runImmediate(() => {
            deps.storage.upsertRevokedJtiStmt.run(claims.jti!, exp, nowIso);
          });
        }
      }
    } catch {
      // RFC 7009: invalid tokens do not cause an error response
    }
  }
}

export async function verifyAccessToken(
  deps: TokenVerifyDeps,
  accessToken: string,
  expectedResource?: string,
): Promise<{ claims: OAuthAccessTokenClaims; connectorEntry: ConnectorRegistrationEntry }> {
  const parts = String(accessToken || '').split('.');
  if (parts.length !== 3) {
    throw new OAuthEnrollmentError('Malformed Bearer access token.', 401, 'invalid_token');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const sigCheck = await deps.keys.verifyJwtSignature(headerB64, payloadB64, sigB64);
  if (sigCheck === 'invalid_encoding') {
    throw new OAuthEnrollmentError('Invalid access token signature.', 401, 'invalid_token');
  }
  if (sigCheck === 'invalid_signature') {
    throw new OAuthEnrollmentError('Access token signature verification failed.', 401, 'invalid_token');
  }

  let claims: OAuthAccessTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(fromBase64Url(payloadB64)).toString('utf8')) as OAuthAccessTokenClaims;
  } catch {
    throw new OAuthEnrollmentError('Malformed access token claims.', 401, 'invalid_token');
  }

  const nowSec = Math.floor(deps.now() / 1000);
  if (!claims.exp || claims.exp <= nowSec) {
    throw new OAuthEnrollmentError('Access token has expired.', 401, 'invalid_token');
  }
  if (claims.iss !== deps.issuerUrl) {
    throw new OAuthEnrollmentError('Access token issuer mismatch.', 401, 'invalid_token');
  }
  if (expectedResource) {
    const normExpected = normalizeResource(expectedResource);
    const normAud = normalizeResource(String(claims.aud || ''));
    if (normAud !== normExpected) {
      throw new OAuthEnrollmentError(
        'Access token resource audience does not match this endpoint.',
        401,
        'invalid_token',
      );
    }
  }
  if (claims.jti && deps.storage.selectRevokedJtiStmt.get(claims.jti)) {
    throw new OAuthEnrollmentError('Access token has been revoked.', 401, 'invalid_token');
  }
  if (claims.grant_family_id && deps.storage.isGrantFamilyRevoked(claims.grant_family_id)) {
    throw new OAuthEnrollmentError('Token grant family has been revoked.', 401, 'invalid_token');
  }

  const entry = deps.connectController.getConnectorById(claims.entry_id);
  if (
    !entry ||
    entry.revokedAt ||
    entry.grantGeneration !== claims.grant_generation ||
    !deps.sealer.hasDelegate(entry.ownerDid, entry.entryId, entry.grantGeneration)
  ) {
    throw new OAuthEnrollmentError('Connector access has been revoked or rotated.', 401, 'invalid_token');
  }

  return { claims, connectorEntry: entry };
}

export function revokeConnector(
  deps: TokenVerifyDeps,
  ownerDid: string,
  entryId: string,
): ConnectorRegistrationEntry | undefined {
  const updated = deps.storage.runImmediate(() => {
    const revoked = deps.connectController.revokeConnectorEntry(ownerDid, entryId);
    if (revoked) {
      const nowIso = new Date(deps.now()).toISOString();
      deps.storage.revokeEntryRefreshStmt.run(nowIso, entryId);
    }
    return revoked;
  });
  if (updated) {
    deps.notifyConnectorRevoked(ownerDid, entryId);
  }
  return updated;
}
