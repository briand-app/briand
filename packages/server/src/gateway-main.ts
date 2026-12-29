import { recordJobIssue, runtimeMetrics } from './runtime-metrics.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { OpenRouterClient } from './inference.js';
import { createApp } from './app.js';
import { shutdownServer } from './shutdown.js';
import { SafetyClassifier } from './safety-classifier.js';
import { GuardedInferenceProvider } from './policy.js';
import { InferenceAuth } from './inference-auth.js';
import { OpenRouterWebSearch } from './web-search.js';
import { createWebFetchTool } from './web-fetch.js';
import { LocalCodeSandboxRunner, RemoteCodeSandboxRunner } from './code-sandbox.js';
import type { Router } from 'express';
import { UsageLedger } from './usage-ledger.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import { BriandBlindTokenVerifier } from './blind-token-verifier.js';
import { UsageMeter } from './usage-meter.js';
import { AttachmentAnalyzer } from './media-analysis.js';
import { OpenRouterImageGenerator } from './image-generation.js';
import { OpenRouterSpeechTranscriber } from './speech-transcription.js';
import { OpenRouterSpeechSynthesizer } from './speech-synthesis.js';
import { MemorySemanticIndex, OpenRouterEmbeddingProvider } from './memory-embeddings.js';
import { FleetLedger } from './fleet-ledger.js';
import { CloudCoordinator } from './cloud-coordinator.js';
import type { MachineProvisioner } from './machine-provisioner.js';
import { CloudflareContainerProvisioner } from './cf-container-provisioner.js';
import { StateSyncScheduler } from './cf-state-sync.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import type { GatewayConfig } from './gateway-config.js';
import type { AppPublisher } from './microapps/index.js';
import { R2AppPublisher } from './r2-app-publisher.js';
import { AppDataSources } from './app-data-sources.js';
import { FeedbackStore } from './feedback-store.js';

export interface GatewayOperations {
  features: Record<string, boolean>;
  backup: () => ReturnType<StateSyncScheduler['backupStatus']> | null;
  runtime: typeof runtimeMetrics;
  connectors: OAuthIssuer['connectorSummary'];
  connectorOwners: OAuthIssuer['connectorOwners'];
  pauseClient: OAuthIssuer['setClientPaused'];
  revoke: (owner: string, entryId: string, generation: number) => boolean;
  publications: Pick<R2AppPublisher, 'directory' | 'publicationHistory' | 'unpublish'> | null;
}

export interface GatewayAdminContext {
  operations: GatewayOperations;
  cfg: GatewayConfig;
  env: NodeJS.ProcessEnv;
  version: string;
  provider: 'cloudflare' | 'local';
  coordinator: CloudCoordinator;
  usageLedger: UsageLedger;
  entitlementLedger: EntitlementLedger;
  feedbackStore: FeedbackStore;
  onStateDirty: () => void;
  onStateFlush: () => Promise<void>;
  fetch?: typeof fetch;
}

export interface GatewayAppPublisherContext {
  cfg: GatewayConfig;
  publicationsDbPath: string;
  ownershipSecret: Buffer;
  onStateDirty: () => void;
  onStateFlush: () => Promise<void>;
  fetch?: typeof fetch;
}

export interface GatewayDependencies {
  /** Overrides outbound fetch for container/machine provisioner calls and Gateway→machine calls (tests). */
  fetch?: typeof fetch;
  /** ETag captured during startup state restore so StateSyncScheduler prevents split-brain overwrites. */
  initialStateEtag?: string;
  /** Optional custom machine provisioner injected by an internal deployment overlay. */
  machineProvisioner?: MachineProvisioner;
  /** Optional custom app publisher factory injected by an internal deployment overlay. */
  createAppPublisher?: (ctx: GatewayAppPublisherContext) => AppPublisher | undefined;
  /** Optional operator admin router factory injected by an internal deployment overlay. */
  createAdminRouter?: (ctx: GatewayAdminContext) => Router;
  adminOrigins?: readonly string[];
  adminHost?: string;
  adminHtmlPath?: string;
  webDistDir?: string;
}

export interface StartedGateway {
  server: Server;
  baseUrl: string;
  coordinator: CloudCoordinator;
  fleetLedger: FleetLedger;
  /** Accounts whose running machines had idle suspension re-armed at boot. */
  reconciledAccounts: string[];
  /** Drains in-flight requests and closes every Gateway resource. */
  close(): Promise<void>;
}

function parseCsvList(raw: string | undefined): string[] {
  return (raw || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

/**
 * Computes graceful HTTP drain and idle-wait budgets for Gateway shutdown.
 * When state sync is enabled, defaults to an 8 s drain so drain + SQLite close +
 * R2 snapshot flush comfortably complete inside Cloudflare DO `stopDeadline` (40 s).
 */
export function resolveGatewayShutdownTimeouts(
  cfg: Pick<GatewayConfig, 'cfWorkersControlUrl' | 'stateSyncUrl'>,
  env: NodeJS.ProcessEnv = process.env,
): { drainTimeoutMs: number; idleTimeoutMs: number } {
  const hasStateSync = Boolean(cfg.stateSyncUrl);
  const isCloudflareRuntime = Boolean(cfg.cfWorkersControlUrl || hasStateSync);
  const defaultDrainMs = hasStateSync ? 8_000 : 25_000;
  const hasExplicitDrain = typeof env.ENBOX_SHUTDOWN_DRAIN_MS === 'string' && env.ENBOX_SHUTDOWN_DRAIN_MS.trim() !== '';
  const rawDrain = hasExplicitDrain ? Number(env.ENBOX_SHUTDOWN_DRAIN_MS) : defaultDrainMs;
  const drainTimeoutMs = isCloudflareRuntime
    ? Math.max(2_000, Math.min(40_000, Number.isFinite(rawDrain) ? rawDrain : defaultDrainMs))
    : 200_000;
  const idleTimeoutMs = isCloudflareRuntime ? 5_000 : 10_000;
  return { drainTimeoutMs, idleTimeoutMs };
}

/** Fails fast on configuration that is unsafe or non-durable in production. */
export function assertProductionGatewayConfig(cfg: GatewayConfig, env: NodeJS.ProcessEnv = process.env): void {
  if (!cfg.production) return;
  const configuredOrigins = parseCsvList(cfg.origin);
  if (!configuredOrigins.length || configuredOrigins.some(item => !item.startsWith('https://'))) {
    throw new Error('Production requires an HTTPS APP_ORIGIN.');
  }
  if (!env.ENBOX_USAGE_DB || cfg.usageDatabase === ':memory:') {
    throw new Error('Production requires ENBOX_USAGE_DB on durable storage.');
  }
  if (!env.ENBOX_FLEET_DB || cfg.fleetDbPath === ':memory:') {
    throw new Error('Production requires ENBOX_FLEET_DB on durable storage.');
  }
  if (!env.ENBOX_OAUTH_DB || cfg.oauthDbPath === ':memory:') {
    throw new Error('Production requires ENBOX_OAUTH_DB on durable storage.');
  }
  if (Buffer.byteLength(cfg.oauthMasterKey, 'utf8') < 32) {
    throw new Error('Production requires ENBOX_OAUTH_MASTER_KEY of at least 32 bytes.');
  }
  if (!cfg.cfWorkersControlUrl.trim()) {
    throw new Error(
      'Production requires BRIAND_CF_WORKERS_URL for isolated worker containers. In-process workers are supported only in local development.',
    );
  }
  if (!cfg.codeSandboxUrl.trim()) {
    throw new Error(
      'Production requires BRIAND_CODE_SANDBOX_URL for isolated code execution. Local code execution is supported only in local development.',
    );
  }
}

export async function startGateway(
  cfg: GatewayConfig,
  deps: GatewayDependencies = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<StartedGateway> {
  assertProductionGatewayConfig(cfg, env);

  const configuredOrigins = parseCsvList(cfg.origin);
  const walletOrigins = parseCsvList(cfg.walletOrigins);
  const publicIssuerUrl = cfg.publicIssuerUrl || undefined;

  const usageLedger = new UsageLedger({ path: cfg.usageDatabase });
  const fleetLedger = new FleetLedger({ path: cfg.fleetDbPath });
  const entitlementLedger = new EntitlementLedger({
    path: cfg.entitlementsDatabase,
    defaultEnforced: cfg.entitlementsEnforced,
  });
  const blindTokenVerifier = new BriandBlindTokenVerifier({
    mintUrl: cfg.mintUrl,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  const oauthIssuer = new OAuthIssuer({
    dbPath: cfg.oauthDbPath,
    masterKey: cfg.oauthMasterKey,
    production: cfg.production,
    issuerUrl: publicIssuerUrl,
    walletConnectUrl: cfg.walletConnectUrl,
  });

  const usageMeter = new UsageMeter({
    ledger: usageLedger,
    apiKey: cfg.apiKey,
    onDiagnostic: code => console.warn(JSON.stringify({ event: 'usage-tracking', code })),
    beforeDispatch: scope => {
      if (!scope.accountId || scope.accountId.startsWith('system:')) return;
      const spentMicros = usageLedger.accountSpentMicros(scope.accountId);
      const reservation = entitlementLedger.reserveLlm(
        scope.accountId,
        spentMicros,
        scope.purpose === 'speech' ? 2_000 : undefined,
      );
      return { release: reservation.release };
    },
  });
  usageMeter.start();

  const devOrigins = [
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:3001',
    'http://127.0.0.1:3001',
  ];
  const auth = new InferenceAuth({
    audience: cfg.production ? configuredOrigins : [...new Set([...configuredOrigins, ...devOrigins])],
    secure: cfg.production,
  });
  const safety = cfg.apiKey
    ? new SafetyClassifier({
        apiKey: cfg.apiKey,
        model: cfg.safetyModel,
        fallbackModel: cfg.safetyFallbackModel,
        fetch: usageMeter.fetch,
        onDiagnostic: diagnostic => {
          console.warn(JSON.stringify({ event: 'safety-check-failed', ...diagnostic }));
        },
      })
    : undefined;
  const protectedValues = [
    cfg.apiKey,
    cfg.adminToken,
    cfg.mintAdminToken,
    cfg.dwnEastAdminToken,
    cfg.dwnWestAdminToken,
    cfg.oauthMasterKey,
  ].filter(Boolean);
  const inference = cfg.apiKey
    ? new GuardedInferenceProvider(
        new OpenRouterClient({ apiKey: cfg.apiKey, model: cfg.model, models: cfg.models, fetch: usageMeter.fetch }),
        safety!,
        protectedValues,
      )
    : undefined;
  const searchFallbackModel =
    cfg.models.webSearch === 'deepseek/deepseek-v4.1-flash-1017' ? undefined : 'deepseek/deepseek-v4.1-flash-1017';
  const search =
    cfg.apiKey && cfg.webSearch
      ? new OpenRouterWebSearch({
          apiKey: cfg.apiKey,
          model: cfg.models.webSearch,
          ...(searchFallbackModel ? { fallbackModel: searchFallbackModel } : {}),
          fetch: usageMeter.fetch,
          onDiagnostic: diagnostic => {
            console.warn(JSON.stringify({ event: 'web-search-failed', ...diagnostic }));
          },
        })
      : undefined;
  const searchTools = search ? () => [search.createTool()] : undefined;
  const webFetchTool = () => createWebFetchTool();
  const codeSandbox = cfg.codeSandboxUrl
    ? new RemoteCodeSandboxRunner({ remoteUrl: cfg.codeSandboxUrl, ...(deps.fetch ? { fetch: deps.fetch } : {}) })
    : new LocalCodeSandboxRunner();
  const attachmentAnalyzer = cfg.apiKey
    ? new AttachmentAnalyzer({
        apiKey: cfg.apiKey,
        model: cfg.attachmentModel,
        fetch: usageMeter.fetch,
        safety: safety!,
      })
    : undefined;
  const imageGenerator = cfg.apiKey
    ? new OpenRouterImageGenerator({
        apiKey: cfg.apiKey,
        model: cfg.imageModel,
        fetch: usageMeter.fetch,
        safety: safety!,
      })
    : undefined;
  const speechTranscriber = cfg.apiKey
    ? new OpenRouterSpeechTranscriber({
        apiKey: cfg.apiKey,
        model: cfg.speechModel,
        fetch: usageMeter.fetch,
        protectedValues,
      })
    : undefined;
  const speechSynthesizer = cfg.apiKey
    ? new OpenRouterSpeechSynthesizer({
        apiKey: cfg.apiKey,
        model: cfg.ttsModel,
        ...(cfg.ttsVoice ? { defaultVoice: cfg.ttsVoice } : {}),
        fetch: usageMeter.fetch,
        protectedValues,
      })
    : undefined;
  const semanticIndex =
    cfg.apiKey && cfg.embeddingModel
      ? new MemorySemanticIndex({
          provider: new OpenRouterEmbeddingProvider({
            apiKey: cfg.apiKey,
            model: cfg.embeddingModel,
            fetch: usageMeter.fetch,
          }),
        })
      : undefined;
  let machineProvisioner: MachineProvisioner | undefined = deps.machineProvisioner;
  let machineProvider: 'cloudflare' | 'local' = machineProvisioner ? 'cloudflare' : 'local';
  if (!machineProvisioner && cfg.cfWorkersControlUrl) {
    machineProvisioner = new CloudflareContainerProvisioner({
      controlUrl: cfg.cfWorkersControlUrl,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
    machineProvider = 'cloudflare';
  }

  let stateSync: StateSyncScheduler | undefined;
  if (cfg.stateSyncUrl && cfg.oauthMasterKey && cfg.fleetDbPath !== ':memory:') {
    stateSync = new StateSyncScheduler({
      dir: dirname(cfg.fleetDbPath),
      url: cfg.stateSyncUrl,
      secretKey: cfg.oauthMasterKey,
      context: 'briand-gateway-state-v1',
      initialEtag: deps.initialStateEtag,
      onError: err =>
        console.warn(
          JSON.stringify({ event: 'gateway_state_sync_failed', error: err instanceof Error ? err.message : 'unknown' }),
        ),
    });
    stateSync.start();
  }

  const coordinator = new CloudCoordinator({
    fleetLedger,
    provisioner: machineProvisioner,
    onJobDiagnostic: recordJobIssue,
    beforeMachineWake: accountId => {
      entitlementLedger.assertVmSeatAllowed(accountId);
    },
    ...(!machineProvisioner && cfg.fleetDbPath !== ':memory:'
      ? { lotsRootDir: resolve(dirname(cfg.fleetDbPath), 'lots') }
      : {}),
    oauthMasterKey: cfg.oauthMasterKey || undefined,
    ...(cfg.workerIdleTimeoutSeconds ? { idleTimeoutMs: cfg.workerIdleTimeoutSeconds * 1000 } : {}),
    ...(deps.fetch ? { fetchImpl: deps.fetch } : {}),
  });
  const feedbackStore = new FeedbackStore({
    path: cfg.feedbackDatabase,
    masterSecret: cfg.oauthMasterKey || cfg.adminToken || cfg.apiKey,
    protectedValues,
    ...(cfg.stateSyncUrl ? { blobBaseUrl: new URL('/feedback', cfg.stateSyncUrl).href } : {}),
    ...(!cfg.stateSyncUrl && cfg.feedbackDatabase !== ':memory:'
      ? { localBlobDir: resolve(dirname(cfg.feedbackDatabase), 'feedback-blobs') }
      : {}),
    ...(deps.fetch ? { fetchImpl: deps.fetch } : {}),
    onStateDirty: () => stateSync?.markDirty(),
    onStateFlush: () => (stateSync ? stateSync.flushNow() : Promise.resolve()),
  });
  try {
    await coordinator.ready();
  } catch (err) {
    // e.g. the persisted Gateway key cannot be unsealed with the configured master key.
    stateSync?.stop();
    await coordinator.close();
    await usageMeter.close();
    oauthIssuer.close();
    feedbackStore.close();
    fleetLedger.close();
    usageLedger.close();
    throw err;
  }
  const reconciledAccounts = coordinator.reconcileAfterRestart();
  const ownershipSecret = coordinator.deriveBackgroundSecret('app-hosting');
  const publicationsDbPath = `${cfg.fleetDbPath}.publications.sqlite`;
  const onStateDirty = () => stateSync?.markDirty();
  const onStateFlush = () => (stateSync ? stateSync.flushNow() : Promise.resolve());
  const appPublisher: AppPublisher | undefined =
    deps.createAppPublisher?.({
      cfg,
      publicationsDbPath,
      ownershipSecret,
      onStateDirty,
      onStateFlush,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    }) ??
    (cfg.appHostingUrl && cfg.appHostingPublicDomain
      ? new R2AppPublisher({
          path: publicationsDbPath,
          hostApiUrl: cfg.appHostingUrl,
          publicDomain: cfg.appHostingPublicDomain,
          ownershipSecret,
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          onStateDirty,
          onStateFlush,
        })
      : undefined);
  const dataSources = new AppDataSources({ secret: coordinator.deriveBackgroundSecret('app-data-sources') });
  const adminRouter = deps.createAdminRouter?.({
    operations: {
      features: {
        Inference: !!inference,
        'Attachment analysis': !!attachmentAnalyzer,
        'Image generation': !!imageGenerator,
        'Web search': !!searchTools,
        Transcription: !!speechTranscriber,
        'Text to speech': !!speechSynthesizer,
        'App publishing': appPublisher?.configured === true,
        'Remote code sandbox': !!cfg.codeSandboxUrl,
        'Semantic index': !!semanticIndex,
      },
      backup: () => stateSync?.backupStatus() ?? null,
      runtime: runtimeMetrics,
      connectorOwners: () => oauthIssuer.connectorOwners(),
      pauseClient: (id, paused) => oauthIssuer.setClientPaused(id, paused),
      connectors: owner => oauthIssuer.connectorSummary(owner),
      revoke(owner, id, generation) {
        const entry = oauthIssuer.connectController.getConnectorById(id);
        if (!entry || entry.ownerDid !== owner || entry.revokedAt || entry.grantGeneration !== generation) return false;
        return !!oauthIssuer.revokeConnector(owner, id);
      },
      publications: appPublisher instanceof R2AppPublisher && appPublisher.configured ? appPublisher : null,
    },
    cfg,
    env,
    version: env.ENBOX_BUILD_SHA || process.env.ENBOX_BUILD_SHA || 'dev',
    provider: machineProvider,
    coordinator,
    usageLedger,
    entitlementLedger,
    feedbackStore,
    onStateDirty,
    onStateFlush,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });

  const app = createApp({
    auth,
    inference,
    safety,
    protectedValues,
    origin: cfg.origin,
    production: cfg.production,
    searchTools,
    webFetchTool,
    codeSandbox,
    usageLedger,
    semanticIndex,
    entitlementLedger,
    blindTokenVerifier,
    feedbackStore,
    onStateDirty,
    onStateFlush,
    adminRouter,
    adminOrigins: deps.adminOrigins,
    adminHost: deps.adminHost,
    adminHtmlPath: deps.adminHtmlPath,
    webDistDir: deps.webDistDir,
    provider: machineProvider,
    mintUrl: cfg.mintUrl,
    dwnEastUrl: cfg.dwnEastUrl,
    dwnWestUrl: cfg.dwnWestUrl,
    dwnEastAdminToken: cfg.dwnEastAdminToken || undefined,
    dwnWestAdminToken: cfg.dwnWestAdminToken || undefined,
    coordinator,
    attachmentAnalyzer,
    imageGenerator,
    speechTranscriber,
    speechSynthesizer,
    appPublisher,
    dataSources,
    oauthIssuer,
    oauthMasterKey: cfg.oauthMasterKey,
    publicIssuerUrl,
    walletConnectUrl: cfg.walletConnectUrl,
    walletOrigins,
  });

  const server = await new Promise<Server>((resolveListen, rejectListen) => {
    const listening = app.listen(cfg.port, cfg.host, () => resolveListen(listening));
    listening.once('error', rejectListen);
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  const baseUrl = `http://${hostForUrl}:${address.port}`;

  let closing: Promise<void> | undefined;
  const close = () => {
    app.locals.closeChanges();
    const { drainTimeoutMs, idleTimeoutMs } = resolveGatewayShutdownTimeouts(cfg, env);
    return (closing ??= shutdownServer(
      server,
      app.locals.waitForIdle,
      async () => {
        stateSync?.stop();
        app.locals.closeInference();
        await coordinator.close();
        appPublisher?.close?.();
        await usageMeter.close();
        oauthIssuer.close();
        feedbackStore.close();
        fleetLedger.close();
        usageLedger.close();
        entitlementLedger.close();
        if (stateSync) {
          try {
            await stateSync.flushNow();
          } catch (err) {
            console.warn(
              JSON.stringify({
                event: 'gateway_state_flush_failed',
                error: err instanceof Error ? err.message : 'unknown',
              }),
            );
          }
        }
      },
      drainTimeoutMs,
      idleTimeoutMs,
    ));
  };

  return { server, baseUrl, coordinator, fleetLedger, reconciledAccounts, close };
}
