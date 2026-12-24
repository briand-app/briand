import { randomBytes, randomUUID } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import type { ConnectorRegistrationEntry } from '@briand/shared/capability-contract';
import { OAuthEnrollmentError } from '../connect-controller.js';
import type { OAuthIssuer } from '../oidc-issuer.js';
import {
  computeS256CodeChallenge,
  hashToken,
  normalizeResource,
  PKCE_CODE_VERIFIER_RE,
  resolveEffectiveTokenScopes,
  type OAuthAccessTokenClaims,
  type TokenResponse,
} from './types.js';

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
  deps: OAuthIssuer,
  grantFamilyId: string,
  ownerDid: string,
  entryId: string,
  nowIso: string,
): void {
  deps.storage.revokeGrantFamilyInTx(grantFamilyId, entryId, nowIso);
  deps.storage.revokeEntryRefreshStmt.run(nowIso, entryId);
  deps.connectController.revokeConnectorEntry(ownerDid, entryId);
}

export async function mintTokenPair(
  deps: OAuthIssuer,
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

async function consumeGrantAndMint(
  deps: OAuthIssuer,
  spec: {
    tokenHash: string;
    clientId: string;
    resource: string;
    selectStmt: StatementSync;
    consumeStmt: StatementSync;
    errorStatus: number;
    missingMessage: string;
    expiredMessage: string;
    bindingMismatchMessage: string;
    inactiveEntryMessage: string;
    replayMessage: string;
    isAlreadyReplayed: (row: Record<string, unknown>, grantFamilyId: string) => boolean;
    extraChecks?: (row: Record<string, unknown>) => OAuthEnrollmentError | undefined;
  },
): Promise<TokenResponse> {
  const outcome = deps.storage.runImmediate((): TokenGrantOutcome => {
    const row = spec.selectStmt.get(spec.tokenHash) as Record<string, unknown> | undefined;
    if (!row)
      return { ok: false, error: new OAuthEnrollmentError(spec.missingMessage, spec.errorStatus, 'invalid_grant') };

    const nowMs = deps.now();
    const nowIso = new Date(nowMs).toISOString();
    const ownerDid = String(row.owner_did);
    const entryId = String(row.entry_id);
    const grantFamilyId = String(row.grant_family_id || '') || `gf-${randomUUID()}`;

    if (spec.isAlreadyReplayed(row, grantFamilyId)) {
      revokeReplayInTx(deps, grantFamilyId, ownerDid, entryId, nowIso);
      return {
        ok: false,
        revokedConnector: { ownerDid, entryId },
        error: new OAuthEnrollmentError(spec.replayMessage, spec.errorStatus, 'invalid_grant'),
      };
    }
    if (Date.parse(String(row.expires_at)) <= nowMs) {
      return { ok: false, error: new OAuthEnrollmentError(spec.expiredMessage, spec.errorStatus, 'invalid_grant') };
    }

    const storedClientId = String(row.client_id);
    const clientMatches =
      Boolean(spec.clientId) && deps.connectController.matchesClientId(storedClientId, spec.clientId);
    const suppliedResource = normalizeResource(spec.resource);
    const resourceMatches = !suppliedResource || suppliedResource === normalizeResource(String(row.resource));
    if (!clientMatches || !resourceMatches) {
      return {
        ok: false,
        error: new OAuthEnrollmentError(spec.bindingMismatchMessage, spec.errorStatus, 'invalid_grant'),
      };
    }

    const extraError = spec.extraChecks?.(row);
    if (extraError) return { ok: false, error: extraError };

    const entry = deps.connectController.getConnectorById(entryId);
    const activeEntry =
      entry &&
      !entry.revokedAt &&
      entry.grantGeneration === Number(row.grant_generation) &&
      deps.sealer.hasDelegate(ownerDid, entryId, entry.grantGeneration)
        ? entry
        : undefined;
    if (!activeEntry) {
      return {
        ok: false,
        error: new OAuthEnrollmentError(spec.inactiveEntryMessage, spec.errorStatus, 'invalid_grant'),
      };
    }

    if (spec.consumeStmt.run(nowIso, spec.tokenHash).changes !== 1) {
      revokeReplayInTx(deps, grantFamilyId, ownerDid, entryId, nowIso);
      return {
        ok: false,
        revokedConnector: { ownerDid, entryId },
        error: new OAuthEnrollmentError(spec.replayMessage, spec.errorStatus, 'invalid_grant'),
      };
    }

    const effectiveScopes = resolveEffectiveTokenScopes(String(row.scope || ''), activeEntry.grantedScopes);
    if (!effectiveScopes) {
      return {
        ok: false,
        error: new OAuthEnrollmentError('Connector scopes are no longer granted.', 401, 'invalid_grant'),
      };
    }

    return {
      ok: true,
      ownerDid,
      entry: activeEntry,
      oauthClientId: storedClientId,
      resource: String(row.resource),
      scope: effectiveScopes.join(' '),
      grantFamilyId,
    };
  });

  if (!outcome.ok) {
    if (outcome.revokedConnector) {
      deps.notifyConnectorRevoked(outcome.revokedConnector.ownerDid, outcome.revokedConnector.entryId);
    }
    throw outcome.error;
  }

  return mintTokenPair(deps, {
    ownerDid: outcome.ownerDid,
    entry: outcome.entry,
    oauthClientId: outcome.oauthClientId,
    resource: outcome.resource,
    scope: outcome.scope,
    grantFamilyId: outcome.grantFamilyId,
  });
}

export async function exchangeAuthorizationCode(
  deps: OAuthIssuer,
  input: { code: string; clientId: string; redirectUri: string; codeVerifier: string; resource: string },
): Promise<TokenResponse> {
  const codeVerifier = String(input.codeVerifier || '');
  if (!PKCE_CODE_VERIFIER_RE.test(codeVerifier)) {
    throw new OAuthEnrollmentError(
      'Invalid PKCE code_verifier format (must be 43-128 RFC 7636 unreserved characters).',
      400,
      'invalid_grant',
    );
  }
  const computedChallenge = computeS256CodeChallenge(codeVerifier);
  return consumeGrantAndMint(deps, {
    tokenHash: hashToken(String(input.code || '')),
    clientId: input.clientId,
    resource: input.resource,
    selectStmt: deps.storage.selectAuthCodeStmt,
    consumeStmt: deps.storage.consumeAuthCodeAtomicStmt,
    errorStatus: 400,
    missingMessage: 'Invalid authorization code.',
    expiredMessage: 'Authorization code has expired.',
    bindingMismatchMessage: 'Authorization code binding mismatch (client_id, redirect_uri, or resource).',
    inactiveEntryMessage: 'Connector registration is no longer active.',
    replayMessage: 'Authorization code has already been used; grant family revoked.',
    isAlreadyReplayed: row => Boolean(row.consumed_at),
    extraChecks: row => {
      if (!input.redirectUri || input.redirectUri !== String(row.redirect_uri)) {
        return new OAuthEnrollmentError(
          'Authorization code binding mismatch (client_id, redirect_uri, or resource).',
          400,
          'invalid_grant',
        );
      }
      if (computedChallenge !== String(row.code_challenge)) {
        return new OAuthEnrollmentError('PKCE S256 code_verifier verification failed.', 400, 'invalid_grant');
      }
      return undefined;
    },
  });
}

export async function rotateRefreshToken(
  deps: OAuthIssuer,
  input: { refreshToken: string; clientId: string; resource: string },
): Promise<TokenResponse> {
  return consumeGrantAndMint(deps, {
    tokenHash: hashToken(String(input.refreshToken || '')),
    clientId: input.clientId,
    resource: input.resource,
    selectStmt: deps.storage.selectRefreshTokenStmt,
    consumeStmt: deps.storage.consumeRefreshTokenAtomicStmt,
    errorStatus: 401,
    missingMessage: 'Invalid refresh token.',
    expiredMessage: 'Refresh token has expired.',
    bindingMismatchMessage: 'Refresh token client_id or resource binding mismatch.',
    inactiveEntryMessage: 'Connector access has been revoked.',
    replayMessage: 'Refresh token replay detected; entire grant family and connector delegation revoked.',
    isAlreadyReplayed: (row, grantFamilyId) =>
      Boolean(row.consumed_at || row.revoked_at || deps.storage.isGrantFamilyRevoked(grantFamilyId)),
  });
}
