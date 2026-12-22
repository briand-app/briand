import type express from 'express';
import { mountConnectorApiRoutes } from './connector-api.js';
import { createMcpRequestDispatcher } from './mcp-dispatch.js';
import { mountMcpEndpoints } from './mcp-endpoints.js';
import { mountOAuthRoutes } from './oauth-routes.js';
import { RemoteMcpBridgeRegistry, type RemoteMcpRouterOptions } from './registry.js';
import { createMcpHttpContext } from './shared.js';

export { buildPublicOpenApiSpec } from './openapi.js';
export {
  type ConnectorConnectionBundle,
  type ConnectorReplacementImpact,
  RemoteMcpBridgeRegistry,
  type RemoteMcpRouterOptions,
} from './registry.js';
export { buildMcpServerCard } from './shared.js';

export function mountRemoteMcpAndOAuthRoutes(
  app: express.Express,
  options: RemoteMcpRouterOptions,
): RemoteMcpBridgeRegistry {
  const { auth, oauthIssuer, safety } = options;
  const registry = new RemoteMcpBridgeRegistry(oauthIssuer, safety, {
    siteOrigin: options.siteOrigin,
    defaultDwnEndpoints: options.defaultDwnEndpoints,
    didResolver: options.didResolver,
    didDhtNetwork: options.didDhtNetwork,
    dwnRpcClient: options.dwnRpcClient,
    enclaveReadExecutor: options.enclaveReadExecutor,
    background: options.background,
    semanticIndex: options.semanticIndex,
    onStateDirty: options.onStateDirty,
    telemetryHeartbeatMs: options.telemetryHeartbeatMs,
    now: options.now,
  });

  app.locals.getLegacyMcpUrlUsage = (opts?: { sinceDayUtc?: string; entryId?: string }) =>
    registry.staging.listLegacyUrlUsage(opts);
  app.locals.getLegacyMcpTelemetryReport = (opts?: { days?: number; nowMs?: number }) =>
    registry.staging.getLegacyTelemetryReport(opts);

  const http = createMcpHttpContext(options, registry);
  mountOAuthRoutes(app, options, http);

  const dispatchMcpRequest = createMcpRequestDispatcher({ options, oauthIssuer, registry, http });
  mountMcpEndpoints(app, { options, oauthIssuer, registry, http, dispatchMcpRequest });
  mountConnectorApiRoutes(app, { options, auth, oauthIssuer, registry });

  return registry;
}
