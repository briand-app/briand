import { randomBytes, randomUUID } from 'node:crypto';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { DEFAULT_OAUTH_SCOPES, OAuthEnrollmentError, type WalletConnectController } from '../connect-controller.js';
import type { WorkloadKeySealer } from '../workload-sealer.js';
import type { OAuthKeyManager } from './keys.js';
import type { OAuthIssuerStorage } from './storage.js';
import {
  computeS256CodeChallenge,
  hashToken,
  normalizeResource,
  PKCE_CODE_VERIFIER_RE,
  resolveEffectiveTokenScopes,
  type OAuthAccessTokenClaims,
  type TokenResponse,
} from './types.js';

export interface TokenGrantDeps {
  storage: OAuthIssuerStorage;
  keys: OAuthKeyManager;
  connectController: WalletConnectController;
  sealer: WorkloadKeySealer;
  issuerUrl: string;
  now: () => number;
  accessTokenTtlSeconds?: number;
  notifyConnectorRevoked: (ownerDid: string, entryId: string) => void;
}

type TokenGrantOutcome =
  | {
      ok: true;
      ownerDid: string;
      entry: ConnectorRegistrationEntry;
      oauthClientId: string;
      resource: string;
      scope: string;
      grantFamilyId: string;
    }
  | {
      ok: false;
      revokedConnector?: { ownerDid: string; entryId: string };
      error: OAuthEnrollmentError;
    };

function revokeReplayInTx(
  deps: TokenGrantDeps,
  grantFamilyId: string,
  ownerDid: string,
  entryId: string,
  nowIso: string,
): void {
  deps.storage.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
  deps.storage.revokeEntryRefreshStmt.run(nowIso, entryId);
  deps.connectController.revokeConnectorEntry(ownerDid, entryId);
}

function getActiveConnectorEntry(
  deps: TokenGrantDeps,
  ownerDid: string,
  entryId: string,
  expectedGeneration: number,
): ConnectorRegistrationEntry | undefined {
  const entry = deps.connectController.getConnectorById(entryId);
  if (
    !entry ||
    entry.revokedAt ||
    entry.grantGeneration !== expectedGeneration ||
    !deps.sealer.hasDelegate(ownerDid, entryId, entry.grantGeneration)
  ) {
    return undefined;
  }
  return entry;
}

export async function mintTokenPair(
  deps: TokenGrantDeps,
  input: {
    ownerDid: string;
    entry: ConnectorRegistrationEntry;
    oauthClientId?: string;
    resource: string;
    scope: string;
    grantFamilyId: string;
  },
): Promise<TokenResponse> {
  const nowSec = Math.floor(deps.now() / 1000);
  const configuredTtl =
    deps.accessTokenTtlSeconds ?? (input.entry.defaultTtlSeconds > 0 ? input.entry.defaultTtlSeconds : 3600);
  const expiresIn = Math.max(60, Math.min(configuredTtl, 86_400));
  const effectiveClientId = input.oauthClientId || input.entry.clientId;
  const claims: OAuthAccessTokenClaims = {
    iss: deps.issuerUrl,
    sub: input.ownerDid,
    aud: input.resource,
    client_id: effectiveClientId,
    entry_id: input.entry.entryId,
    spiffe_id: input.entry.spiffeId,
    grant_generation: input.entry.grantGeneration,
    grant_family_id: input.grantFamilyId,
    scope: input.scope,
    iat: nowSec,
    exp: nowSec + expiresIn,
    jti: `at-${randomUUID()}`,
  };
  const accessToken = await deps.keys.signAccessToken(claims);
  const refreshToken = `ebr_${randomBytes(32).toString('base64url')}`;
  const nowMs = deps.now();
  const createdAt = new Date(nowMs).toISOString();
  const refreshExpiresAt = new Date(nowMs + 90 * 86_400_000).toISOString();

  deps.storage.runImmediate(() => {
    deps.storage.pruneExpiredRefreshStmt.run(new Date(nowMs - 86_400_000).toISOString());
    deps.storage.pruneStaleRevokedFamilies(nowMs);
    const alreadyRevoked = deps.storage.isGrantFamilyRevoked(input.grantFamilyId) ? createdAt : null;
    deps.storage.insertRefreshTokenStmt.run(
      hashToken(refreshToken),
      input.grantFamilyId,
      input.ownerDid,
      input.entry.entryId,
      effectiveClientId,
      input.resource,
      input.scope,
      input.entry.grantGeneration,
      alreadyRevoked,
      refreshExpiresAt,
      createdAt,
    );
  });

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: expiresIn,
    refresh_token: refreshToken,
    scope: input.scope,
    resource: input.resource,
  };
}

/** Mints a standard short-lived access + refresh token pair for an active connector entry. */
export async function issueAccessToken(
  deps: TokenGrantDeps,
  input: { entry: ConnectorRegistrationEntry; resource: string; scope?: string },
): Promise<TokenResponse> {
  const scope =
    input.scope ?? (input.entry.grantedScopes?.length ? input.entry.grantedScopes : DEFAULT_OAUTH_SCOPES).join(' ');
  return mintTokenPair(deps, {
    ownerDid: input.entry.ownerDid,
    entry: input.entry,
    resource: input.resource,
    scope,
    grantFamilyId: `gf-${randomUUID()}`,
  });
}

export async function exchangeAuthorizationCode(
  deps: TokenGrantDeps,
  input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
  },
): Promise<TokenResponse> {
  const codeVerifier = String(input.codeVerifier || '');
  if (!PKCE_CODE_VERIFIER_RE.test(codeVerifier)) {
    throw new OAuthEnrollmentError(
      'Invalid PKCE code_verifier format (must be 43-128 RFC 7636 unreserved characters).',
      400,
      'invalid_grant',
    );
  }
  const codeHash = hashToken(String(input.code || ''));
  const computedChallenge = computeS256CodeChallenge(codeVerifier);

  // Atomic synchronous BEGIN IMMEDIATE single-winner consume
  const consumedOutcome = deps.storage.runImmediate((): TokenGrantOutcome => {
    const row = deps.storage.selectAuthCodeStmt.get(codeHash) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Invalid authorization code.', 400, 'invalid_grant'),
      };
    }

    const nowMs = deps.now();
    const nowIso = new Date(nowMs).toISOString();
    const ownerDid = String(row.owner_did);
    const entryId = String(row.entry_id);
    const grantFamilyId = String(row.grant_family_id || '') || `gf-${randomUUID()}`;

    if (row.consumed_at) {
      revokeReplayInTx(deps, grantFamilyId, ownerDid, entryId, nowIso);
      return {
        ok: false,
        revokedConnector: { ownerDid, entryId },
        error: new OAuthEnrollmentError(
          'Authorization code has already been used; grant family revoked.',
          400,
          'invalid_grant',
        ),
      };
    }

    if (Date.parse(String(row.expires_at)) <= nowMs) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Authorization code has expired.', 400, 'invalid_grant'),
      };
    }

    const storedClientId = String(row.client_id);
    const clientMatches =
      Boolean(input.clientId) && deps.connectController.matchesClientId(storedClientId, input.clientId);
    const redirectMatches = Boolean(input.redirectUri) && input.redirectUri === String(row.redirect_uri);
    const storedResource = normalizeResource(String(row.resource));
    const suppliedResource = normalizeResource(input.resource);
    const resourceMatches = !suppliedResource || suppliedResource === storedResource;

    if (!clientMatches || !redirectMatches || !resourceMatches) {
      return {
        ok: false,
        error: new OAuthEnrollmentError(
          'Authorization code binding mismatch (client_id, redirect_uri, or resource).',
          400,
          'invalid_grant',
        ),
      };
    }

    if (computedChallenge !== String(row.code_challenge)) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('PKCE S256 code_verifier verification failed.', 400, 'invalid_grant'),
      };
    }

    const updateRes = deps.storage.consumeAuthCodeAtomicStmt.run(nowIso, codeHash);
    if (updateRes.changes !== 1) {
      revokeReplayInTx(deps, grantFamilyId, ownerDid, entryId, nowIso);
      return {
        ok: false,
        revokedConnector: { ownerDid, entryId },
        error: new OAuthEnrollmentError(
          'Authorization code replay detected; grant family revoked.',
          400,
          'invalid_grant',
        ),
      };
    }

    const entry = getActiveConnectorEntry(deps, ownerDid, entryId, Number(row.grant_generation));
    if (!entry) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Connector registration is no longer active.', 400, 'invalid_grant'),
      };
    }

    const effectiveScopes = resolveEffectiveTokenScopes(String(row.scope || ''), entry.grantedScopes);
    if (!effectiveScopes) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Connector scopes are no longer granted.', 401, 'invalid_grant'),
      };
    }

    return {
      ok: true,
      ownerDid,
      entry,
      oauthClientId: storedClientId,
      resource: String(row.resource),
      scope: effectiveScopes.join(' '),
      grantFamilyId,
    };
  });

  if (!consumedOutcome.ok) {
    if (consumedOutcome.revokedConnector) {
      deps.notifyConnectorRevoked(consumedOutcome.revokedConnector.ownerDid, consumedOutcome.revokedConnector.entryId);
    }
    throw consumedOutcome.error;
  }

  return mintTokenPair(deps, {
    ownerDid: consumedOutcome.ownerDid,
    entry: consumedOutcome.entry,
    oauthClientId: consumedOutcome.oauthClientId,
    resource: consumedOutcome.resource,
    scope: consumedOutcome.scope,
    grantFamilyId: consumedOutcome.grantFamilyId,
  });
}

export async function rotateRefreshToken(
  deps: TokenGrantDeps,
  input: { refreshToken: string; clientId: string; resource: string },
): Promise<TokenResponse> {
  const tokenHash = hashToken(String(input.refreshToken || ''));

  // Atomic synchronous BEGIN IMMEDIATE single-winner consume
  const rotatedOutcome = deps.storage.runImmediate((): TokenGrantOutcome => {
    const row = deps.storage.selectRefreshTokenStmt.get(tokenHash) as Record<string, unknown> | undefined;
    if (!row) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Invalid refresh token.', 401, 'invalid_grant'),
      };
    }

    const grantFamilyId = String(row.grant_family_id);
    const ownerDid = String(row.owner_did);
    const entryId = String(row.entry_id);
    const nowMs = deps.now();
    const nowIso = new Date(nowMs).toISOString();

    if (row.consumed_at || row.revoked_at || deps.storage.isGrantFamilyRevoked(grantFamilyId)) {
      revokeReplayInTx(deps, grantFamilyId, ownerDid, entryId, nowIso);
      return {
        ok: false,
        revokedConnector: { ownerDid, entryId },
        error: new OAuthEnrollmentError(
          'Refresh token replay detected; entire grant family and connector delegation revoked.',
          401,
          'invalid_grant',
        ),
      };
    }

    if (Date.parse(String(row.expires_at)) <= nowMs) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Refresh token has expired.', 401, 'invalid_grant'),
      };
    }

    const storedClientId = String(row.client_id);
    const clientMatches =
      Boolean(input.clientId) && deps.connectController.matchesClientId(storedClientId, input.clientId);
    const storedResource = normalizeResource(String(row.resource));
    const suppliedResource = normalizeResource(input.resource);
    const resourceMatches = !suppliedResource || suppliedResource === storedResource;

    if (!clientMatches || !resourceMatches) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Refresh token client_id or resource binding mismatch.', 401, 'invalid_grant'),
      };
    }

    const entry = getActiveConnectorEntry(deps, ownerDid, entryId, Number(row.grant_generation));
    if (!entry) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Connector access has been revoked.', 401, 'invalid_grant'),
      };
    }

    const updateRes = deps.storage.consumeRefreshTokenAtomicStmt.run(nowIso, tokenHash);
    if (updateRes.changes !== 1) {
      revokeReplayInTx(deps, grantFamilyId, ownerDid, entryId, nowIso);
      return {
        ok: false,
        revokedConnector: { ownerDid, entryId },
        error: new OAuthEnrollmentError(
          'Refresh token replay detected; entire grant family and connector delegation revoked.',
          401,
          'invalid_grant',
        ),
      };
    }

    const effectiveScopes = resolveEffectiveTokenScopes(String(row.scope || ''), entry.grantedScopes);
    if (!effectiveScopes) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Connector scopes are no longer granted.', 401, 'invalid_grant'),
      };
    }

    return {
      ok: true,
      ownerDid,
      entry,
      oauthClientId: storedClientId,
      resource: String(row.resource),
      scope: effectiveScopes.join(' '),
      grantFamilyId,
    };
  });

  if (!rotatedOutcome.ok) {
    if (rotatedOutcome.revokedConnector) {
      deps.notifyConnectorRevoked(rotatedOutcome.revokedConnector.ownerDid, rotatedOutcome.revokedConnector.entryId);
    }
    throw rotatedOutcome.error;
  }

  return mintTokenPair(deps, {
    ownerDid: rotatedOutcome.ownerDid,
    entry: rotatedOutcome.entry,
    oauthClientId: rotatedOutcome.oauthClientId,
    resource: rotatedOutcome.resource,
    scope: rotatedOutcome.scope,
    grantFamilyId: rotatedOutcome.grantFamilyId,
  });
}
