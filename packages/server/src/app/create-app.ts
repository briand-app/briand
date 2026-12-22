import express from 'express';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { createBackgroundRouter } from '../background-routes.js';
import { BackgroundWorkspace } from '../background-workspace.js';
import { CloudCoordinator } from '../cloud-coordinator.js';
import { LocalCodeSandboxRunner } from '../code-sandbox.js';
import { MIN_DREAM_CREDITS_MICROS } from '../dream/index.js';
import { FleetLedger } from '../fleet-ledger.js';
import { TurnError } from '../http-error.js';
import { mountRemoteMcpAndOAuthRoutes } from '../mcp/routes/index.js';
import { OnboardingStorageHandoffStore } from '../onboarding-handoff.js';
import { expandProtectedSecrets } from '../policy.js';
import { MIN_ROUTINE_CREDITS_MICROS } from '../routine-service.js';
import { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import { createWebFetchTool } from '../web-fetch.js';
import { WebPushService } from '../web-push.js';
import { WorkspaceManagementVerifier } from '../workspace-management.js';
import {
  mountAccountAndOnboardingRoutes,
  mountCoreApiRoutes,
  mountFeedbackRoute,
  mountStaticHosting,
} from './account-routes.js';
import { createChangeNotifications } from './change-notifications.js';
import {
  createApiBodyObjectMiddleware,
  createApiRateLimitMiddleware,
  createErrorHandler,
  createJsonBodyMiddleware,
  createSecurityMiddleware,
  resolveAppOrigins,
} from './security-middleware.js';
import { mountSpeechRoutes } from './speech-routes.js';
import type { AppOptions } from './types.js';

export function createApp({
  auth,
  inference,
  safety,
  protectedValues,
  origin,
  production = false,
  searchTools,
  webFetchTool,
  codeSandbox,
  usageLedger,
  semanticIndex,
  webPush: passedWebPush,
  attachmentAnalyzer,
  imageGenerator,
  speechTranscriber,
  speechSynthesizer,
  fleetLedger,
  coordinator: passedCoordinator,
  machineProvisioner,
  oauthIssuer,
  oauthMasterKey,
  oauthDbPath,
  publicIssuerUrl,
  walletConnectUrl,
  walletOrigins,
  defaultDwnEndpoints,
  didResolver,
  didDhtNetwork,
  dwnRpcClient,
  appPublisher,
  dataSources,
  entitlementLedger,
  blindTokenVerifier,
  feedbackStore,
  adminRouter,
  adminOrigins,
  adminHost,
  adminHtmlPath,
  webDistDir = resolve('apps/web/dist'),
  provider,
  mintUrl,
  dwnEastUrl,
  dwnWestUrl,
  dwnEastAdminToken,
  dwnWestAdminToken,
  onStateDirty,
  onStateFlush,
}: AppOptions) {
  const management = new WorkspaceManagementVerifier({
    rpc: dwnRpcClient,
    didResolver,
    didDhtNetwork,
    defaultDwnEndpoints,
    production,
  });
  auth.configureManagementVerifier((owner, grantId) => management.check(owner, grantId));

  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  if (production) app.set('trust proxy', 1);

  const configuredAdminOrigins = new Set((adminOrigins ?? []).map(item => item.trim()).filter(Boolean));
  const expandedSecrets = expandProtectedSecrets([
    ...(protectedValues ?? []),
    oauthMasterKey,
    dwnEastAdminToken,
    dwnWestAdminToken,
  ]);
  const { isAllowedOrigin, isAllowedWalletOrigin, siteOrigin } = resolveAppOrigins({
    origin,
    walletOrigins,
    production,
  });

  const onboardingHandoffs = new OnboardingStorageHandoffStore({ production });
  const ownedFleetLedger = !passedCoordinator && !fleetLedger ? new FleetLedger({ path: ':memory:' }) : undefined;
  const ownedOAuthIssuer = !oauthIssuer
    ? new OAuthIssuer({
        dbPath: oauthDbPath,
        masterKey: oauthMasterKey,
        production,
        issuerUrl: publicIssuerUrl,
        walletConnectUrl,
        defaultDwnEndpoints,
        didResolver,
        didDhtNetwork,
      })
    : undefined;
  const activeOAuthIssuer = oauthIssuer ?? ownedOAuthIssuer!;
  const coordinator =
    passedCoordinator ??
    new CloudCoordinator({
      fleetLedger: fleetLedger ?? ownedFleetLedger!,
      provisioner: machineProvisioner,
      defaultDwnEndpoints: defaultDwnEndpoints ? [...defaultDwnEndpoints] : undefined,
      oauthMasterKey,
      dwnSessionPoolOptions: { production, didResolver, didDhtNetwork, rpcClient: dwnRpcClient },
    });
  activeOAuthIssuer.sealer.setEnclaveSessionBridge?.(coordinator);
  app.locals.coordinator = coordinator;

  const activeCodeSandbox = codeSandbox ?? new LocalCodeSandboxRunner({ useBwrap: production ? 'required' : 'auto' });
  const activeWebFetchTool = webFetchTool ?? (() => createWebFetchTool());
  const createCreditGate = (minMicros: number) =>
    entitlementLedger
      ? (ownerDid: string): boolean => {
          try {
            const spent = usageLedger?.accountSpentMicros(ownerDid) ?? 0;
            const st = entitlementLedger.getAccountStatus(ownerDid, spent, false);
            if (!st.entitlementsEnforced) return true;
            return !st.suspended && st.vmSeatActive && st.llmRemainingMicros >= minMicros;
          } catch {
            return false;
          }
        }
      : undefined;
  const canRunDream = createCreditGate(MIN_DREAM_CREDITS_MICROS);
  const canRunRoutine = createCreditGate(MIN_ROUTINE_CREDITS_MICROS);

  const vapidSecret =
    typeof coordinator.deriveBackgroundSecret === 'function'
      ? coordinator.deriveBackgroundSecret('briand-web-push-vapid-v1')
      : createHash('sha256').update(activeOAuthIssuer.deriveSecret('briand-web-push-vapid-v1'), 'utf8').digest();
  const webPush =
    passedWebPush ??
    new WebPushService({
      jobs: coordinator.jobs,
      vapidSecret,
      siteOrigin,
    });

  const backgroundWorkspace = new BackgroundWorkspace(coordinator, {
    connectorAccess: activeOAuthIssuer.connectController,
    inference,
    safety,
    semanticIndex,
    webPush,
    attachmentAnalyzer,
    imageGenerator,
    codeSandbox: activeCodeSandbox,
    webFetchTool: activeWebFetchTool,
    searchTools,
    publisher: appPublisher,
    dataSources,
    requireSafety: production,
    dataSourceUrl: publicIssuerUrl ? `${publicIssuerUrl.replace(/\/+$/, '')}/api/app-data` : undefined,
    canRunDream,
    canRunRoutine,
  });
  app.locals.backgroundWorkspace = backgroundWorkspace;
  backgroundWorkspace.start();
  app.locals.oauthIssuer = activeOAuthIssuer;

  let mcpRegistry: ReturnType<typeof mountRemoteMcpAndOAuthRoutes> | undefined;
  const { changes, closeChanges } = createChangeNotifications({
    coordinator,
    backgroundWorkspace,
    oauthIssuer: activeOAuthIssuer,
    webPush,
  });

  app.use(
    createSecurityMiddleware({
      auth,
      production,
      publicIssuerUrl,
      configuredAdminOrigins,
      isAllowedOrigin,
      isAllowedWalletOrigin,
      onStateDirty,
    }),
  );
  app.get('/healthz', (req, res) => {
    if (req.get('X-Briand-Cron')) backgroundWorkspace.coordinator.jobRunner.tick();
    res.json({ ok: true });
  });
  app.use('/api', createApiRateLimitMiddleware());

  const speechControl = mountSpeechRoutes(app, {
    auth,
    entitlementLedger,
    usageLedger,
    speechTranscriber,
    speechSynthesizer,
  });

  // Called first on shutdown: open streams would otherwise hold the server's drain open.
  app.locals.closeChanges = closeChanges;
  app.locals.waitForIdle = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (speechControl.activeInFlightCount() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return !speechControl.activeInFlightCount();
  };
  app.locals.closeInference = () => {
    app.locals.closeChanges();
    speechControl.abortAll();
    if (!ownedOAuthIssuer) activeOAuthIssuer.sealer.setEnclaveSessionBridge?.(undefined);
    void mcpRegistry?.close();
    void management.close();
    void coordinator.close();
    ownedFleetLedger?.close();
    ownedOAuthIssuer?.close();
  };

  mountFeedbackRoute(app, { auth, feedbackStore });
  app.use(createJsonBodyMiddleware());
  app.use('/api', createApiBodyObjectMiddleware());
  app.use('/api/connectors', async (req, _res, next) => {
    try {
      await auth.requireManagement(req);
      next();
    } catch (error) {
      next(error);
    }
  });

  mountCoreApiRoutes(app, {
    auth,
    inference,
    attachmentAnalyzer,
    speechTranscriber,
    speechSynthesizer,
    searchTools,
    usageLedger,
    appPublisher,
    dataSources,
  });

  app.use('/api/background', createBackgroundRouter({ auth, workspace: backgroundWorkspace, changes, webPush }));
  mcpRegistry = mountRemoteMcpAndOAuthRoutes(app, {
    auth,
    oauthIssuer: activeOAuthIssuer,
    safety,
    semanticIndex,
    siteOrigin,
    walletOrigins,
    defaultDwnEndpoints,
    didResolver,
    didDhtNetwork,
    dwnRpcClient,
    enclaveReadExecutor: coordinator,
    background: backgroundWorkspace,
    isAllowedOrigin,
    onStateDirty,
  });
  app.locals.mcpRegistry = mcpRegistry;

  mountAccountAndOnboardingRoutes(app, {
    auth,
    entitlementLedger,
    blindTokenVerifier,
    usageLedger,
    coordinator,
    onboardingHandoffs,
    provider,
    mintUrl,
    walletConnectUrl,
    dwnEastUrl,
    dwnWestUrl,
    dwnEastAdminToken,
    dwnWestAdminToken,
    didResolver,
    didDhtNetwork,
    defaultDwnEndpoints,
    production,
    onStateDirty,
    onStateFlush,
  });

  if (adminRouter) {
    app.use('/api/admin', adminRouter);
  }
  app.use((req, _res, next) => {
    const p = req.path.toLowerCase();
    if (p === '/api' || p.startsWith('/api/')) return next(new TurnError(404, 'Endpoint not found.'));
    next();
  });

  mountStaticHosting(app, { adminHost, adminHtmlPath, webDistDir });
  app.use(createErrorHandler(expandedSecrets));
  return app;
}
