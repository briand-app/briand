import { type ConnectorRegistrationEntry, connectorLineageGeneration } from '@briand/shared/capability-contract';
import { isReservedModule } from '@briand/shared/reserved-modules';
import express, { type Request, type Router } from 'express';
import { TurnError } from '../../http-error.js';
import type { InferenceAuth } from '../../inference-auth.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import type { ConnectorConnectionBundle, ConnectorReplacementImpact, RemoteMcpRouterOptions } from './registry.js';
import { resolveSafeBaseUrl } from './shared.js';

function buildPublicOAuthSetupBundle(baseUrl: string): ConnectorConnectionBundle {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const mcpUrl = `${cleanBase}/mcp`;
  const cursorConfigBase64 = Buffer.from(JSON.stringify({ url: mcpUrl }), 'utf8').toString('base64');
  const vscodePayload = encodeURIComponent(JSON.stringify({ name: 'briand', type: 'http', url: mcpUrl }));
  return {
    mcpUrl,
    baseMcpUrl: mcpUrl,
    claudeCodeCommand: `claude mcp add --transport http briand ${mcpUrl}`,
    codexCommand: `codex mcp add briand --url ${mcpUrl}`,
    openCodeCommand: `opencode mcp add briand --url ${mcpUrl}`,
    claudeWebSettingsUrl: 'https://claude.ai/settings/connectors',
    chatGptWebSettingsUrl: 'https://chatgpt.com/#settings/Connectors',
    cursorDeepLink: `cursor://anysphere.cursor-deeplink/mcp/install?name=Briand&config=${cursorConfigBase64}`,
    vscodeDeepLink: `vscode:mcp/install?${vscodePayload}`,
  };
}

interface ConnectorApiDeps {
  options: RemoteMcpRouterOptions;
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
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

function registerConnectorManagementRoutes(router: Router, deps: ConnectorApiDeps): void {
  const { options, auth, oauthIssuer } = deps;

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
      await oauthIssuer.connectController.flushDelegateProtocolSync(ownerDid, entryId);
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
  const { options, auth, oauthIssuer } = deps;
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
      res.json({
        connectors,
        setup: publicSetup,
        connections,
        impacts,
        backgroundSync: Boolean(options.background),
      });
    } catch (err) {
      next(err);
    }
  });

  registerConnectorManagementRoutes(connectorApiRouter, deps);

  app.use('/api/connectors', connectorApiRouter);
}
