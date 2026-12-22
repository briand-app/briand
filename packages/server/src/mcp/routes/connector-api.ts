import {
  type ConnectorMemoryScope,
  type ConnectorRegistrationEntry,
  connectorLineageGeneration,
  DEFAULT_CONNECTOR_MEMORY_SCOPES,
} from '@briand/shared/capability-contract';
import { DATA_PROTOCOL_URI } from '@briand/shared/data-protocol';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { isReservedModule } from '@briand/shared/reserved-modules';
import express, { type Request, type Router } from 'express';
import type { InferenceAuth } from '../../inference-auth.js';
import { TurnError } from '../../inference-turns.js';
import { MINIMAL_INITIAL_OAUTH_SCOPES, OAuthEnrollmentError } from '../../wallet-oauth/connect-controller.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { WalletConnectError } from '../../wallet-oauth/wallet-transactions.js';
import { buildPublicOAuthSetupBundle } from './bundles.js';
import type {
  ConnectorConnectionBundle,
  ConnectorReplacementImpact,
  RemoteMcpBridgeRegistry,
  RemoteMcpRouterOptions,
} from './registry.js';
import { parseScopeListInput, resolveSafeBaseUrl } from './shared.js';

interface ConnectorApiDeps {
  options: RemoteMcpRouterOptions;
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
  registry: RemoteMcpBridgeRegistry;
}

function parseVerdictBody(body: Record<string, unknown>): {
  verdict: 'confirmed' | 'dismissed';
  committedRecordId: string | undefined;
} {
  const verdict = body.verdict === 'confirmed' || body.verdict === 'dismissed' ? body.verdict : undefined;
  if (!verdict) {
    throw new TurnError(400, 'verdict must be "confirmed" or "dismissed".');
  }
  const committedRecordId =
    typeof body.committedRecordId === 'string' && body.committedRecordId.trim()
      ? body.committedRecordId.trim()
      : undefined;
  return { verdict, committedRecordId };
}

async function buildConnectionsAndImpacts(
  options: RemoteMcpRouterOptions,
  ownerDid: string,
  connectors: readonly ConnectorRegistrationEntry[],
  publicSetup: ConnectorConnectionBundle,
): Promise<{
  connections: Record<string, ConnectorConnectionBundle>;
  impacts: Record<string, ConnectorReplacementImpact>;
}> {
  const connections: Record<string, ConnectorConnectionBundle> = {};
  const impacts: Record<string, ConnectorReplacementImpact> = {};
  const ownerApps = options.background
    ? await options.background
        .apps(ownerDid)
        .then(r => r.apps)
        .catch(() => [])
    : [];
  for (const conn of connectors) {
    if (conn.revokedAt) continue;
    connections[conn.clientId] = publicSetup;
    const lineage = connectorLineageGeneration(conn);
    const pendingJobs = options.background
      ? options.background.coordinator.jobs.actorJobs(ownerDid, conn.spiffeId, lineage).length
      : 0;
    const ownedApps = options.background
      ? ownerApps.filter(app =>
          options.background!.connectorOwnsApp(
            ownerDid,
            {
              channel: 'mcp',
              actorId: conn.spiffeId,
              grantGeneration: conn.grantGeneration,
              lineageGeneration: lineage,
            },
            app,
          ),
        ).length
      : 0;
    const collections = Object.keys(conn.moduleAccess ?? {});
    impacts[conn.clientId] = {
      grantGeneration: conn.grantGeneration,
      pendingJobs,
      ownedApps,
      collectionCount: collections.length,
      collections,
    };
  }
  return { connections, impacts };
}

async function assertConnectorModuleGrantReady(
  options: RemoteMcpRouterOptions,
  ownerDid: string,
  entry: ConnectorRegistrationEntry,
  moduleUri: string,
  access: 'read' | 'write',
): Promise<void> {
  if (entry.grantedScopes !== undefined) {
    if (access === 'write' && !entry.grantedScopes.includes('module:prepare')) {
      throw new TurnError(
        400,
        'This connection cannot save to collections yet. Reconnect it with “Prepare saves for your approval” enabled.',
      );
    }
    if (
      access === 'read' &&
      !entry.grantedScopes.includes('module:read') &&
      !entry.grantedScopes.includes('module:prepare')
    ) {
      throw new TurnError(
        400,
        'This connection does not have collection read permission yet. Reconnect it with “Read approved collections” enabled.',
      );
    }
  }
  if (!options.background) return;
  let ready = false;
  try {
    const check = await options.background.data(ownerDid, {
      operation: 'check-access',
      module: moduleUri,
      access,
    });
    ready = Boolean(check.ready);
  } catch (err) {
    const problem = err as { status?: unknown; code?: string };
    if (
      problem.status === 401 ||
      problem.status === 403 ||
      ['NO_DELEGATED_SESSION', 'REVOKED', 'BACKGROUND_PERMISSION_REQUIRED'].includes(problem.code ?? '')
    ) {
      throw new TurnError(403, 'Wallet access is still required for this collection.');
    }
    throw err;
  }
  if (!ready) {
    throw new TurnError(403, 'Wallet access is still required for this collection.');
  }
}

function registerEnrollmentRoutes(
  router: Router,
  deps: ConnectorApiDeps,
  requireBrowserAccount: (req: Request) => string,
): void {
  const { auth, oauthIssuer } = deps;

  router.post('/enroll', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const body = (req.body || {}) as Record<string, unknown>;
      const requestedProtocols = Array.isArray(body.allowedProtocols)
        ? body.allowedProtocols.map(String)
        : [ASSISTANT_PROTOCOL_URI];
      const forbidden = requestedProtocols.find(
        uri => isReservedModule(uri) && uri !== ASSISTANT_PROTOCOL_URI && uri !== DATA_PROTOCOL_URI,
      );
      if (forbidden) {
        throw new TurnError(400, 'Forbidden reserved module in allowedProtocols.');
      }
      const grantedScopes = parseScopeListInput(body.grantedScopes ?? body.approvedScopes ?? body.approved_scopes) ?? [
        ...MINIMAL_INITIAL_OAUTH_SCOPES,
      ];
      // Never pass caller-supplied verifiedOrigin; connectController enforces CIMD-only verifiedOrigin.
      const entry = await oauthIssuer.connectController.upsertConnectorEntry({
        ownerDid,
        clientId: String(body.clientId || 'claude-code'),
        displayName: String(body.displayName || body.clientId || 'Claude Code'),
        mode: 'replace',
        allowedProtocols: requestedProtocols,
        allowedMemoryScopes: Array.isArray(body.allowedMemoryScopes)
          ? (body.allowedMemoryScopes.map(String) as ConnectorMemoryScope[])
          : [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
        grantedScopes,
        delegatedGrant:
          body.delegatedGrant && typeof body.delegatedGrant === 'object'
            ? (body.delegatedGrant as Record<string, unknown>)
            : { scope: 'connector-delegated' },
      });
      const connection = buildPublicOAuthSetupBundle(baseUrl);
      res.status(201).json({ connector: entry, connection, setup: connection });
    } catch (err) {
      if (err instanceof OAuthEnrollmentError) {
        return next(new TurnError(err.status, err.message));
      }
      next(err);
    }
  });

  router.post('/enroll/start', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const body = (req.body || {}) as Record<string, unknown>;
      const clientId = String(body.clientId || 'claude-code').trim();
      const displayName = String(body.displayName || clientId)
        .trim()
        .slice(0, 120);
      const requestedProtocols = Array.isArray(body.allowedProtocols) ? body.allowedProtocols.map(String) : [];
      const allowedMemoryScopes = Array.isArray(body.allowedMemoryScopes)
        ? (body.allowedMemoryScopes.map(String) as ConnectorMemoryScope[])
        : [...DEFAULT_CONNECTOR_MEMORY_SCOPES];
      const approvedScopes = parseScopeListInput(body.grantedScopes ?? body.approvedScopes ?? body.approved_scopes) ?? [
        ...MINIMAL_INITIAL_OAUTH_SCOPES,
      ];

      const created = await oauthIssuer.walletTransactions.beginConnectTransaction({
        mode: 'delegate-read',
        appName: displayName,
        scopeProtocols: requestedProtocols,
        expectedOwnerDid: ownerDid,
        transportBaseUrl: resolveSafeBaseUrl(oauthIssuer, req),
        connectorMeta: {
          clientId,
          displayName,
          allowedMemoryScopes,
          allowedProtocols: requestedProtocols,
          approvedScopes,
        },
      });
      res.status(201).json({
        transactionId: created.transactionId,
        walletUri: created.connectUri,
        requestUri: created.authorizeUrl,
        expiresAt: new Date(created.expiresAt).toISOString(),
      });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });

  router.get('/enroll/:transactionId/status', (req, res, next) => {
    try {
      const ownerDid = requireBrowserAccount(req);
      const txId = String(req.params.transactionId || '').trim();
      const status = oauthIssuer.walletTransactions.getTransactionStatus(txId);
      if (status.expectedOwnerDid !== ownerDid) {
        return res.status(404).json({ error: 'Wallet transaction not found.', code: 'transaction-not-found' });
      }
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        transactionId: status.transactionId,
        status: status.status,
        hasWalletResponse: status.hasWalletResponse,
        verificationSymbols: status.verificationSymbols ?? null,
        expiresAt: new Date(status.expiresAt).toISOString(),
      });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });

  router.post('/enroll/verify', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const body = (req.body || {}) as Record<string, unknown>;
      const transactionId = String(body.transactionId || '').trim();

      const claimed = await oauthIssuer.walletTransactions.verifyAndClaim({ transactionId });
      if (claimed.session.ownerDid !== ownerDid) {
        throw new TurnError(403, 'Wallet approval DID does not match the connected browser account.');
      }
      const completed = oauthIssuer.walletTransactions.completeClaimedTransaction({
        transactionId,
        claimToken: claimed.claimToken,
      });

      const meta = completed.connectorMeta;
      const clientId = meta?.clientId || 'claude-code';
      const displayName = meta?.displayName || clientId;
      const session = completed.session;
      const nowIso = new Date().toISOString();

      const connector = await oauthIssuer.connectController.upsertConnectorEntry({
        ownerDid,
        clientId,
        displayName,
        mode: 'replace',
        allowedProtocols: session.scopeProtocols.length > 0 ? session.scopeProtocols : [ASSISTANT_PROTOCOL_URI],
        allowedMemoryScopes: meta?.allowedMemoryScopes ?? [...DEFAULT_CONNECTOR_MEMORY_SCOPES],
        grantedScopes: meta?.approvedScopes ?? [...MINIMAL_INITIAL_OAUTH_SCOPES],
        delegatedGrant: { protocol: ASSISTANT_PROTOCOL_URI, scope: 'wallet-connect-delegated' },
        providerDid: session.providerDid,
        delegatePortableDid: session.delegatePortableDid,
        delegateGrants: session.delegateGrants,
        sessionRevocations: session.sessionRevocations,
        dwnEndpoints: session.dwnEndpoints,
        scopeProtocols: session.scopeProtocols,
        delegatedSession: {
          ownerDid: session.ownerDid,
          providerDid: session.providerDid,
          delegatePortableDid: session.delegatePortableDid,
          delegateGrants: session.delegateGrants,
          sessionRevocations: session.sessionRevocations,
          dwnEndpoints: session.dwnEndpoints,
          scopeProtocols: session.scopeProtocols,
          createdAt: nowIso,
        },
      });
      const connection = buildPublicOAuthSetupBundle(baseUrl);
      res.json({ connector, connection, setup: connection });
    } catch (err) {
      if (err instanceof WalletConnectError) {
        return res.status(err.status).json({ error: err.message, code: err.code });
      }
      next(err);
    }
  });
}

function registerConnectorManagementRoutes(router: Router, deps: ConnectorApiDeps): void {
  const { options, auth, oauthIssuer, registry } = deps;

  router.post('/:entryId/token', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const entryId = String(req.params.entryId || '').trim();
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (!entry || entry.ownerDid !== ownerDid || entry.revokedAt) {
        throw new TurnError(404, 'Active connector registration entry not found.');
      }
      const connection = buildPublicOAuthSetupBundle(baseUrl);
      res.json({ connector: entry, connection, setup: connection });
    } catch (err) {
      next(err);
    }
  });

  router.post('/proposals/:proposalId/verdict', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const proposalId = String(req.params.proposalId || '');
      const { verdict, committedRecordId } = parseVerdictBody((req.body || {}) as Record<string, unknown>);
      const updated = registry.staging.applyProposalVerdict({ ownerDid, proposalId, verdict, committedRecordId });
      if (!updated) throw new TurnError(404, 'Staged memory proposal not found.');
      res.json({ proposal: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/drafts/:draftId/verdict', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const draftId = String(req.params.draftId || '');
      const { verdict, committedRecordId } = parseVerdictBody((req.body || {}) as Record<string, unknown>);
      const updated = registry.staging.applyDraftVerdict({ ownerDid, draftId, verdict, committedRecordId });
      if (!updated) throw new TurnError(404, 'Prepared draft not found.');
      res.json({ draft: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:entryId/modules/grant', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const entryId = String(req.params.entryId || '').trim();
      const body = (req.body || {}) as Record<string, unknown>;
      const moduleUri = typeof body.module === 'string' ? body.module.trim() : '';
      if (!moduleUri || moduleUri.length > 1024 || !moduleUri.startsWith('https://') || isReservedModule(moduleUri)) {
        throw new TurnError(400, 'Choose a personal data collection to grant.');
      }
      const rawAccess = body.access === undefined ? 'read' : body.access;
      if (rawAccess !== 'read' && rawAccess !== 'write') {
        throw new TurnError(400, 'Choose read or write access.');
      }
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (!entry || entry.ownerDid !== ownerDid || entry.revokedAt) {
        throw new TurnError(404, 'Active connector registration entry not found.');
      }
      await assertConnectorModuleGrantReady(options, ownerDid, entry, moduleUri, rawAccess);
      oauthIssuer.connectController.approveConnectorModules(
        ownerDid,
        entry.spiffeId,
        connectorLineageGeneration(entry),
        [moduleUri],
        rawAccess,
      );
      res.json({ connector: oauthIssuer.connectController.getConnectorById(entryId) });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:entryId/modules/revoke', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const entryId = String(req.params.entryId || '').trim();
      const body = (req.body || {}) as Record<string, unknown>;
      const moduleUri = typeof body.module === 'string' ? body.module.trim() : '';
      if (!moduleUri || moduleUri.length > 1024) {
        throw new TurnError(400, 'Provide the module URI to revoke.');
      }
      const updated = oauthIssuer.connectController.revokeConnectorModule(ownerDid, entryId, moduleUri);
      if (!updated) throw new TurnError(404, 'Active connector registration entry not found.');
      res.json({ connector: updated });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:entryId/revoke', async (req, res, next) => {
    try {
      const ownerDid = await auth.requireManagement(req, { fresh: true });
      const entryId = String(req.params.entryId || '');
      const revoked = oauthIssuer.revokeConnector(ownerDid, entryId);
      if (!revoked) throw new TurnError(404, 'Connector registration entry not found.');
      res.json({ connector: revoked });
    } catch (err) {
      next(err);
    }
  });
}

export function mountConnectorApiRoutes(app: express.Express, deps: ConnectorApiDeps): void {
  const { options, auth, oauthIssuer, registry } = deps;
  const connectorApiRouter = express.Router();

  const requireBrowserAccount = (req: Request): string => {
    const owner = auth.account(req);
    if (!owner) {
      throw new TurnError(401, 'Verify this browser’s account before managing connected tools.');
    }
    return owner;
  };

  connectorApiRouter.get('/', async (req, res, next) => {
    try {
      const ownerDid =
        req.query.connections === '1' ? await auth.requireManagement(req, { fresh: true }) : requireBrowserAccount(req);
      const baseUrl = resolveSafeBaseUrl(oauthIssuer, req);
      const connectors = oauthIssuer.connectController.listConnectorsForOwner(ownerDid);
      const publicSetup = buildPublicOAuthSetupBundle(baseUrl);
      // Credential-free OAuth setup bundle: never mint bearer tokens during listing or UI refresh.
      const { connections, impacts } = await buildConnectionsAndImpacts(options, ownerDid, connectors, publicSetup);
      const serverProposals = registry.staging.listProposalsForOwner(ownerDid, { status: 'pending' });
      const preparedDrafts = registry.staging.listDraftsForOwner(ownerDid, { status: 'pending' });
      res.json({
        connectors,
        setup: publicSetup,
        connections,
        impacts,
        unreviewedProposals: serverProposals.map(p => p.memory),
        serverProposals,
        preparedDrafts,
        backgroundSync: Boolean(options.background),
      });
    } catch (err) {
      next(err);
    }
  });

  registerEnrollmentRoutes(connectorApiRouter, deps, requireBrowserAccount);
  registerConnectorManagementRoutes(connectorApiRouter, deps);

  app.use('/api/connectors', connectorApiRouter);
}
