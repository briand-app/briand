import express, { type Request, type Response, type NextFunction } from 'express';
import { dirname, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import { InferenceAuth } from './inference-auth.js';
import { InferenceTurns, TurnError } from './inference-turns.js';
import {
  InferenceError,
  type InferenceProvider,
  type InferenceTool,
  type ChatMessage,
  type MemoryContext,
} from './inference.js';
import {
  buildMemoryExtractionRequest,
  isMemoryRecord,
  MEMORY_KINDS,
  MEMORY_ORIGIN_CLASSES,
  MEMORY_STATUSES,
} from '@briand/shared/memory';
import { isRecord as object } from '@briand/shared/record-schema';
import type { UsageLedger } from './usage-ledger.js';
import { withUsageScope } from './usage-meter.js';
import type { AttachmentAnalyzer } from './media-analysis.js';
import type { ImageGenerator } from './image-generation.js';
import type { SpeechAudioFormat, SpeechTranscriptionProvider } from './speech-transcription.js';
import { SpeechSynthesisError, type SpeechOutputFormat, type SpeechSynthesisProvider } from './speech-synthesis.js';
import { LocalCodeSandboxRunner, type CodeSandboxRunner } from './code-sandbox.js';
import { createWebFetchTool } from './web-fetch.js';
import type { SafetyChecker } from './safety-classifier.js';
import { FleetLedger } from './fleet-ledger.js';
import { CloudCoordinator } from './cloud-coordinator.js';
import { createFleetRouter } from './fleet-routes.js';
import type { MachineProvisioner } from './machine-provisioner.js';
import { OAuthIssuer } from './wallet-oauth/oidc-issuer.js';
import { mountRemoteMcpAndOAuthRoutes } from './mcp/remote-mcp-routes.js';
import type { MemorySemanticIndex } from './memory-embeddings.js';
import { expandProtectedSecrets, redactProtectedSecrets } from './policy.js';
import { BackgroundWorkspace } from './background-workspace.js';
import { MIN_DREAM_CREDITS_MICROS } from './memory-dream-service.js';
import { MIN_ROUTINE_CREDITS_MICROS } from './routine-service.js';
import { WebPushService } from './web-push.js';
import { createBackgroundRouter } from './background-routes.js';
import { ChangeFeed } from './change-feed.js';
import type { AppPublisher } from './microapp-service.js';
import type { AppDataSources } from './app-data-sources.js';
import { WorkspaceManagementVerifier } from './workspace-management.js';
import type { AppModelVariant } from '@briand/shared/app-model-variants';
import { EntitlementError, EntitlementLedger } from './entitlement-ledger.js';
import { BriandBlindTokenVerifier } from './blind-token-verifier.js';
import { buildAccountOverview } from './account-overview.js';
import { FeedbackValidationError, type FeedbackStore } from './feedback-store.js';
import { OnboardingHandoffError, OnboardingStorageHandoffStore } from './onboarding-handoff.js';

export interface AppOptions {
  auth: InferenceAuth;
  inference?: InferenceProvider;
  safety?: SafetyChecker;
  protectedValues?: string[];
  origin?: string;
  production?: boolean;
  turns?: InferenceTurns;
  searchTools?: () => readonly InferenceTool[];
  webFetchTool?: () => InferenceTool;
  codeSandbox?: CodeSandboxRunner;
  usageLedger?: UsageLedger;
  semanticIndex?: MemorySemanticIndex;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
  webPush?: WebPushService;
  attachmentAnalyzer?: Pick<AttachmentAnalyzer, 'analyze'>;
  imageGenerator?: Pick<ImageGenerator, 'model' | 'generate'>;
  speechTranscriber?: Pick<SpeechTranscriptionProvider, 'transcribe'>;
  speechSynthesizer?: Pick<SpeechSynthesisProvider, 'model' | 'defaultVoice' | 'voices' | 'synthesize'>;
  fleetLedger?: FleetLedger;
  coordinator?: CloudCoordinator;
  machineProvisioner?: MachineProvisioner;
  oauthIssuer?: OAuthIssuer;
  oauthMasterKey?: string;
  oauthDbPath?: string;
  publicIssuerUrl?: string;
  walletConnectUrl?: string;
  walletOrigins?: readonly string[];
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  dwnRpcClient?: EnboxRpc;
  appPublisher?: AppPublisher;
  dataSources?: AppDataSources;
  appModelVariants?: readonly AppModelVariant[];
  entitlementLedger?: EntitlementLedger;
  blindTokenVerifier?: BriandBlindTokenVerifier;
  feedbackStore?: FeedbackStore;
  adminRouter?: express.Router;
  adminOrigins?: readonly string[];
  adminHost?: string;
  adminHtmlPath?: string;
  webDistDir?: string;
  provider?: 'cloudflare' | 'local';
  mintUrl?: string;
  dwnEastUrl?: string;
  dwnWestUrl?: string;
  dwnEastAdminToken?: string;
  dwnWestAdminToken?: string;
  onStateDirty?: () => void;
  onStateFlush?: () => Promise<void>;
  syntheticSmokeActors?: readonly string[];
  telemetryHeartbeatMs?: number;
}
const text = (value: unknown, label: string, max = 32000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new TurnError(400, `${label} must contain 1–${max} characters.`);
  return value;
};
const exact = (value: Record<string, unknown>, keys: string[]) => {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new TurnError(400, 'Unsupported request fields.');
};
function contextInput(value: Record<string, unknown>): {
  messages: ChatMessage[];
  memories: MemoryContext[];
  coordinate: boolean;
} {
  exact(value, ['messages', 'memories', 'coordinate']);
  if (!Array.isArray(value.messages) || !value.messages.length || value.messages.length > 50)
    throw new TurnError(400, 'Provide 1–50 conversation messages.');
  const messages = value.messages.map(item => {
    if (!object(item) || !['user', 'assistant'].includes(String(item.role)))
      throw new TurnError(400, 'Only user and assistant conversation messages are accepted.');
    exact(item, ['role', 'content']);
    return { role: item.role as ChatMessage['role'], content: text(item.content, 'Message') };
  });
  if (messages.at(-1)?.role !== 'user') throw new TurnError(400, 'The last message must be from the user.');
  if (value.coordinate !== undefined && typeof value.coordinate !== 'boolean')
    throw new TurnError(400, 'Coordinate must be a boolean.');
  if (value.memories !== undefined && (!Array.isArray(value.memories) || value.memories.length > 20))
    throw new TurnError(400, 'Provide at most 20 selected context records.');
  const memories = ((value.memories || []) as unknown[]).map(item => {
    if (!object(item)) throw new TurnError(400, 'Invalid context record.');
    exact(item, ['id', 'content', 'category', 'kind', 'status', 'originClass', 'slotKey', 'source']);
    const memory: MemoryContext = {
      id: text(item.id, 'Context ID', 200),
      content: text(item.content, 'Context text', 4000),
    };
    if (item.category !== undefined) memory.category = text(item.category, 'Context category', 80);
    if (item.kind !== undefined) {
      const kind = text(item.kind, 'Context kind', 40);
      if (!(MEMORY_KINDS as readonly string[]).includes(kind)) throw new TurnError(400, 'Invalid context kind.');
      memory.kind = kind;
    }
    if (item.status !== undefined) {
      const status = text(item.status, 'Context status', 40);
      if (!(MEMORY_STATUSES as readonly string[]).includes(status)) throw new TurnError(400, 'Invalid context status.');
      memory.status = status;
    }
    if (item.originClass !== undefined) {
      const originClass = text(item.originClass, 'Context originClass', 40);
      if (!(MEMORY_ORIGIN_CLASSES as readonly string[]).includes(originClass))
        throw new TurnError(400, 'Invalid context originClass.');
      memory.originClass = originClass;
    }
    if (item.slotKey !== undefined) memory.slotKey = text(item.slotKey, 'Context slotKey', 120);
    if (item.source !== undefined) {
      if (!object(item.source)) throw new TurnError(400, 'Invalid context provenance.');
      const fields = [
        'protocol',
        'protocolId',
        'path',
        'recordId',
        'field',
        'conversationId',
        'sourceMessageId',
        'sourceType',
        'updatedAt',
        'trust',
        'actorSpiffeId',
      ];
      exact(item.source, fields);
      const source: Record<string, string> = {};
      for (const key of fields)
        if (item.source[key] !== undefined)
          source[key] = text(item.source[key], `Source ${key}`, key === 'protocol' ? 2000 : 500);
      Object.assign(memory, { source });
    }
    return memory;
  });
  if (Buffer.byteLength(JSON.stringify({ messages, memories }), 'utf8') > 128000)
    throw new TurnError(413, 'Select a smaller context packet.');
  return { messages, memories, coordinate: value.coordinate === true };
}
const errorMessage = (error: unknown, expandedSecrets: readonly string[] = []) =>
  error instanceof Error
    ? redactProtectedSecrets(error.message, expandedSecrets).slice(0, 500)
    : 'The inference request could not be completed.';

/** No DWN, wallet delegate, filesystem persistence or user-record API lives here.
 * The browser supplies bounded untrusted context and owns every data operation. */
export function createApp({
  auth,
  inference,
  safety,
  protectedValues,
  origin,
  production = false,
  turns = new InferenceTurns(),
  searchTools,
  webFetchTool,
  codeSandbox,
  usageLedger,
  semanticIndex,
  vapidPublicKey,
  vapidPrivateKey,
  vapidSubject,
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
  appModelVariants,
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
  syntheticSmokeActors,
  telemetryHeartbeatMs,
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
  const pending = new Set<string>();
  const mediaPending = new Map<string, AbortController>();
  const speechPending = new Map<string, AbortController>();
  const ttsPending = new Map<string, Set<AbortController>>();
  const ttsPendingCount = () => {
    let total = 0;
    for (const controllers of ttsPending.values()) total += controllers.size;
    return total;
  };
  const limits = new Map<string, { count: number; until: number }>();
  const configuredOrigins = (origin || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => new URL(item).origin);
  const allowEnboxPagesPreview = configuredOrigins.includes('https://enbox.pages.dev');
  const isAllowedOrigin = (candidate: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return false;
    }
    if (parsed.origin !== candidate) return false;
    if (configuredOrigins.includes(candidate)) return true;
    if (
      allowEnboxPagesPreview &&
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.enbox\.pages\.dev$/i.test(parsed.hostname)
    )
      return true;
    if (!production && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))
      return true;
    return false;
  };
  const configuredWalletOrigins = (
    walletOrigins && walletOrigins.length
      ? walletOrigins
      : ['https://wallet.enbox.id', 'https://orange-enbox-wallet.pages.dev']
  )
    .map(item => {
      try {
        return new URL(item).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  const isAllowedWalletOrigin = (candidate: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return false;
    }
    if (parsed.origin !== candidate) return false;
    if (configuredWalletOrigins.includes(candidate)) return true;
    if (
      configuredWalletOrigins.includes('https://orange-enbox-wallet.pages.dev') &&
      parsed.protocol === 'https:' &&
      parsed.port === '' &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.orange-enbox-wallet\.pages\.dev$/i.test(parsed.hostname)
    )
      return true;
    if (!production && parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))
      return true;
    return false;
  };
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
  const syncConnectorDelegate = {
    listConnectors: (accountId: string) => activeOAuthIssuer.connectController.listConnectorsForOwner(accountId),
    revokeConnector: (accountId: string, clientIdOrEntryId: string) => {
      const byId = activeOAuthIssuer.connectController.getConnectorById(clientIdOrEntryId);
      const target =
        byId && byId.ownerDid === accountId
          ? byId
          : activeOAuthIssuer.connectController.getConnectorByClient(accountId, clientIdOrEntryId);
      if (!target) throw new Error(`Connector "${clientIdOrEntryId}" is not registered.`);
      const revoked = activeOAuthIssuer.revokeConnector(accountId, target.entryId);
      if (!revoked) throw new Error(`Connector "${clientIdOrEntryId}" is not registered.`);
      return revoked;
    },
  };
  const coordinator =
    passedCoordinator ??
    new CloudCoordinator({
      fleetLedger: fleetLedger ?? ownedFleetLedger!,
      provisioner: machineProvisioner,
      inference,
      safety,
      protectedValues: protectedValues ?? [],
      searchTools,
      defaultDwnEndpoints: defaultDwnEndpoints ? [...defaultDwnEndpoints] : undefined,
      connectorDelegate: syncConnectorDelegate,
      oauthMasterKey,
      dwnSessionPoolOptions: { production, didResolver, didDhtNetwork, rpcClient: dwnRpcClient },
    });
  activeOAuthIssuer.sealer.setEnclaveSessionBridge?.(coordinator);
  app.locals.coordinator = coordinator;
  const activeCodeSandbox = codeSandbox ?? new LocalCodeSandboxRunner({ useBwrap: production ? 'required' : 'auto' });
  const activeWebFetchTool = webFetchTool ?? (() => createWebFetchTool());
  const canRunDream = entitlementLedger
    ? (ownerDid: string): boolean => {
        try {
          const spent = usageLedger?.accountSpentMicros(ownerDid) ?? 0;
          const st = entitlementLedger.getAccountStatus(ownerDid, spent, false);
          if (!st.entitlementsEnforced) return true;
          return !st.suspended && st.vmSeatActive && st.llmRemainingMicros >= MIN_DREAM_CREDITS_MICROS;
        } catch {
          return false;
        }
      }
    : undefined;
  const siteOrigin = configuredOrigins.includes('https://briand.app')
    ? 'https://briand.app'
    : configuredOrigins.includes('https://briand.pages.dev')
      ? 'https://briand.pages.dev'
      : (configuredOrigins[0] ?? (production ? 'https://briand.app' : 'http://localhost:5173'));
  const vapidSecret =
    typeof coordinator.deriveBackgroundSecret === 'function'
      ? coordinator.deriveBackgroundSecret('briand-web-push-vapid-v1')
      : createHash('sha256').update(activeOAuthIssuer.deriveSecret('briand-web-push-vapid-v1'), 'utf8').digest();
  const webPush =
    passedWebPush ??
    new WebPushService({
      jobs: coordinator.jobs,
      vapidSecret,
      vapidPublicKey,
      vapidPrivateKey,
      vapidSubject,
      siteOrigin,
    });
  const canRunRoutine = entitlementLedger
    ? (ownerDid: string): boolean => {
        try {
          const spent = usageLedger?.accountSpentMicros(ownerDid) ?? 0;
          const st = entitlementLedger.getAccountStatus(ownerDid, spent, false);
          if (!st.entitlementsEnforced) return true;
          return !st.suspended && st.vmSeatActive && st.llmRemainingMicros >= MIN_ROUTINE_CREDITS_MICROS;
        } catch {
          return false;
        }
      }
    : undefined;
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
    appModelVariants,
    canRunDream,
    canRunRoutine,
  });
  app.locals.backgroundWorkspace = backgroundWorkspace;
  backgroundWorkspace.start();
  app.locals.oauthIssuer = activeOAuthIssuer;
  let mcpRegistry: ReturnType<typeof mountRemoteMcpAndOAuthRoutes> | undefined;
  // Open tabs learn about job and connector-queue changes from one stream instead of polling.
  // Changed jobs and the reviews waiting travel in the event itself; the rest name their topic.
  const changes = new ChangeFeed({
    jobs: (owner, ids) =>
      ids.length
        ? {
            jobs: ids.flatMap(id => {
              try {
                return [coordinator.jobs.get(owner, id)];
              } catch {
                return [];
              }
            }),
          }
        : undefined,
    reviews: owner => {
      const reviews = backgroundWorkspace.cachedReviews(owner);
      return reviews ? { reviews } : undefined;
    },
  });
  const notifiedJobTransitions = new Map<string, number>();
  const shouldNotifyJob = (key: string) => {
    const now = Date.now();
    if (notifiedJobTransitions.size > 2000) {
      for (const [k, exp] of notifiedJobTransitions) if (exp < now) notifiedJobTransitions.delete(k);
    }
    if ((notifiedJobTransitions.get(key) ?? 0) > now) return false;
    notifiedJobTransitions.set(key, now + 6 * 60 * 60_000);
    return true;
  };
  const stopChanges = [
    coordinator.jobs.changes.add((owner, id) => {
      changes.notify(owner, 'jobs', id);
      if (!id) return;
      try {
        const job = coordinator.jobs.get(owner, id);
        if (job.kind === 'routine.run') return;
        const dedupeKey = `${job.id}:${job.status}:${job.stage}`;
        if ((job.status === 'waiting_permission' || job.status === 'waiting_review') && shouldNotifyJob(dedupeKey)) {
          void webPush.notifyOwner(owner, 'job_needs_you', {
            title: job.status === 'waiting_permission' ? 'Wallet access needed' : 'Needs your review',
            body: `${job.title || 'A request'} is waiting in Briand Inbox.`,
            url: `/?view=activity&job=${encodeURIComponent(job.id)}`,
            tag: `job-${job.id}`,
          });
        } else if (
          (job.kind === 'apps.build' || job.kind === 'apps.publish') &&
          job.status === 'succeeded' &&
          shouldNotifyJob(dedupeKey)
        ) {
          void webPush.notifyOwner(owner, 'app_ready', {
            title: job.kind === 'apps.publish' ? 'Your app is live' : 'Your app is ready',
            body: `${job.title || 'Personal app'} finished in Briand.`,
            url: `/?view=apps`,
            tag: `app-${job.id}`,
          });
        }
      } catch {
        /* Best-effort push notification; never disrupt job events. */
      }
    }),
    activeOAuthIssuer.connectController.changes.add(owner => changes.notify(owner, 'connectors')),
    backgroundWorkspace.listingChanges.add((owner, topic) =>
      changes.notify(owner, topic as 'reviews' | 'receipts' | 'apps' | 'directory' | 'routines'),
    ),
  ];
  // Called first on shutdown: open streams would otherwise hold the server's drain open.
  app.locals.closeChanges = () => {
    changes.close();
    for (const stop of stopChanges.splice(0)) stop();
  };
  app.locals.waitForIdle = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    while (
      (turns.size || pending.size || mediaPending.size || speechPending.size || ttsPendingCount()) &&
      Date.now() < deadline
    )
      await new Promise(resolve => setTimeout(resolve, 25));
    return !turns.size && !pending.size && !mediaPending.size && !speechPending.size && !ttsPendingCount();
  };
  app.locals.closeInference = () => {
    app.locals.closeChanges();
    turns.closeAll();
    for (const controller of mediaPending.values()) controller.abort();
    for (const controller of speechPending.values()) controller.abort();
    for (const controllers of ttsPending.values()) for (const controller of controllers) controller.abort();
    if (!ownedOAuthIssuer) activeOAuthIssuer.sealer.setEnclaveSessionBridge?.(undefined);
    void mcpRegistry?.close();
    void management.close();
    void coordinator.close();
    ownedFleetLedger?.close();
    ownedOAuthIssuer?.close();
  };
  app.use((req, res, next) => {
    const pathLower = req.path.toLowerCase();
    const isStateMutation =
      (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method) &&
        (pathLower.startsWith('/api/') ||
          pathLower.startsWith('/oauth/') ||
          pathLower.startsWith('/mcp') ||
          pathLower.startsWith('/wallet/connect/'))) ||
      (req.method === 'GET' && pathLower === '/oauth/authorize');
    if (onStateDirty && isStateMutation) {
      res.on('finish', () => {
        if (res.statusCode < (req.method === 'GET' ? 400 : 500)) onStateDirty();
      });
    }
    if (pathLower === '/api/app-data' && ['POST', 'OPTIONS'].includes(req.method)) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (req.method === 'OPTIONS') return res.status(204).end();
      return next();
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'geolocation=(), payment=(), usb=(), microphone=(self)');
    if (production) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob: https://wallet.enbox.id https://orange-enbox-wallet.pages.dev; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' https: wss:; worker-src 'self' blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
    if (/^\/assets\/schema-validation\.worker-/.test(pathLower))
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src 'none'",
      );
    const isOAuthOrMcp =
      pathLower === '/openapi.json' ||
      pathLower === '/mcp' ||
      pathLower.startsWith('/mcp/') ||
      pathLower.startsWith('/oauth/') ||
      pathLower.startsWith('/.well-known/') ||
      pathLower.startsWith('/wallet/connect/') ||
      pathLower.startsWith('/api/hooks/');
    const isApiOrHealth = pathLower === '/healthz' || pathLower === '/api' || pathLower.startsWith('/api/');
    const isAdminApi = pathLower === '/api/admin' || pathLower.startsWith('/api/admin/');
    if (isOAuthOrMcp) {
      res.setHeader('Cache-Control', 'no-store');
      return next();
    }
    if (isApiOrHealth) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Vary', 'Origin');
      const reqOrigin = req.headers.origin;
      if (reqOrigin !== undefined) {
        const reqHost = req.get('host');
        const selfOrigin = publicIssuerUrl
          ? (() => {
              try {
                return new URL(publicIssuerUrl).origin;
              } catch {
                return undefined;
              }
            })()
          : undefined;
        const isAdminAllowedOrigin = (candidate: string) => {
          if (configuredAdminOrigins.has(candidate)) return true;
          if (!production) {
            if (candidate === selfOrigin) return true;
            if (reqHost && (candidate === `https://${reqHost}` || candidate === `http://${reqHost}`)) return true;
            try {
              const u = new URL(candidate);
              if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) return true;
            } catch {}
          }
          return false;
        };
        if (
          isAdminApi
            ? !isAdminAllowedOrigin(reqOrigin)
            : pathLower.startsWith('/api/onboarding/storage-handoff/') &&
                ['GET', 'POST', 'OPTIONS'].includes(req.method)
              ? !(isAllowedOrigin(reqOrigin) || isAllowedWalletOrigin(reqOrigin))
              : !isAllowedOrigin(reqOrigin)
        )
          return next(new TurnError(403, 'Request origin is not allowed.'));
        res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('sec-fetch-site') === 'cross-site') {
        return next(new TurnError(403, 'Request origin is not allowed.'));
      }
      if (req.method === 'OPTIONS') {
        if (reqOrigin !== undefined) {
          res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Enbox-Owner');
          res.setHeader('Access-Control-Max-Age', '600');
        }
        return res.status(204).end();
      }
      const expectedOwner = req.get('X-Enbox-Owner');
      if (
        expectedOwner &&
        pathLower !== '/api/status' &&
        !pathLower.startsWith('/api/auth/') &&
        !isAdminApi &&
        auth.account(req) !== expectedOwner
      )
        return next(
          new TurnError(401, 'The request belongs to a different wallet session. Reconnect before continuing.'),
        );
    } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      if (req.get('sec-fetch-site') === 'cross-site' || (req.headers.origin && !isAllowedOrigin(req.headers.origin)))
        return next(new TurnError(403, 'Request origin is not allowed.'));
    }
    next();
  });
  app.get('/healthz', (req, res) => {
    if (req.get('X-Briand-Cron')) backgroundWorkspace.coordinator.jobRunner.tick();
    res.json({ ok: true });
  });
  app.use('/api', (req, _res, next) => {
    if (req.method === 'POST' && /^\/inference\/turns\/[^/]+\/results$/.test(req.path)) return next();
    const key = req.ip || 'unknown';
    const now = Date.now();
    if (limits.size >= 10000) for (const [k, v] of limits) if (v.until < now) limits.delete(k);
    let limit = limits.get(key);
    if (!limit || limit.until < now) {
      if (!limit && limits.size >= 10000) return next(new TurnError(503, 'The inference service is busy.'));
      limit = { count: 0, until: now + 60000 };
      limits.set(key, limit);
    }
    if (++limit.count > 600) return next(new TurnError(429, 'Too many requests. Please wait a minute.'));
    next();
  });
  // Admit authenticated media work before allocating the larger JSON body.
  // Files are transient inference input; originals go browser -> encrypted DWN.
  app.post(
    '/api/inference/attachment',
    (req, res, next) => {
      const owner = auth.account(req);
      if (!owner) return next(new TurnError(401, 'Authenticate this browser before analyzing attachments.'));
      if (!attachmentAnalyzer) return next(new TurnError(503, 'Attachment analysis is not configured.'));
      if (entitlementLedger) {
        const spentMicros = usageLedger?.accountSpentMicros(owner) ?? 0;
        try {
          entitlementLedger.assertLlmAllowed(owner, spentMicros);
        } catch (err) {
          if (err instanceof EntitlementError)
            return res.status(err.status).json({ error: err.message, code: err.code });
          return next(err);
        }
      }
      if (mediaPending.has(owner))
        return next(new TurnError(409, 'An attachment is already being analyzed for this account.'));
      if (mediaPending.size >= 2) return next(new TurnError(503, 'Attachment analysis is busy. Please retry shortly.'));
      const controller = new AbortController();
      mediaPending.set(owner, controller);
      res.locals.mediaOwner = owner;
      res.locals.mediaController = controller;
      const release = () => {
        if (mediaPending.get(owner) === controller) mediaPending.delete(owner);
      };
      res.once('finish', release);
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
        release();
      });
      next();
    },
    express.json({ limit: '12mb' }),
    async (req, res) => {
      if (!object(req.body)) throw new TurnError(400, 'The attachment request must be an object.');
      exact(req.body, ['filename', 'mimeType', 'data', 'question']);
      const input = {
        filename: text(req.body.filename, 'Filename', 255),
        mimeType: text(req.body.mimeType, 'Media type', 100),
        data: text(req.body.data, 'Attachment data', 12 * 1024 * 1024),
        question: text(req.body.question, 'Attachment question', 8000),
      };
      const controller = res.locals.mediaController as AbortController;
      const result = await withUsageScope(
        { accountId: res.locals.mediaOwner as string, operationId: randomUUID(), purpose: 'media' },
        () => attachmentAnalyzer!.analyze(input, { signal: controller.signal }),
      );
      res.json(result);
    },
  );
  // Admit authenticated dictation before allocating the larger JSON body.
  // Audio bytes stay transient in RAM and are never logged or persisted.
  app.post(
    '/api/inference/transcribe',
    (req, res, next) => {
      const owner = auth.account(req);
      if (!owner) return next(new TurnError(401, 'Authenticate this browser before using voice dictation.'));
      if (!speechTranscriber) return next(new TurnError(503, 'Voice dictation is not configured.'));
      if (entitlementLedger) {
        const spentMicros = usageLedger?.accountSpentMicros(owner) ?? 0;
        try {
          entitlementLedger.assertLlmAllowed(owner, spentMicros);
        } catch (err) {
          if (err instanceof EntitlementError)
            return res.status(err.status).json({ error: err.message, code: err.code });
          return next(err);
        }
      }
      if (speechPending.has(owner)) {
        if (req.query.replace === '1') {
          const prev = speechPending.get(owner)!;
          speechPending.delete(owner);
          prev.abort();
        } else {
          return next(new TurnError(409, 'A voice recording is already being transcribed for this account.'));
        }
      }
      if (speechPending.size >= 4)
        return next(new TurnError(503, 'Voice transcription is busy. Please retry shortly.'));
      const controller = new AbortController();
      speechPending.set(owner, controller);
      res.locals.speechOwner = owner;
      res.locals.speechController = controller;
      const release = () => {
        if (speechPending.get(owner) === controller) speechPending.delete(owner);
      };
      res.once('finish', release);
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
        release();
      });
      next();
    },
    express.json({ limit: '9mb' }),
    async (req, res) => {
      if (!object(req.body)) throw new TurnError(400, 'The transcription request must be an object.');
      exact(req.body, ['audio', 'format', 'language']);
      const language = req.body.language === undefined ? undefined : text(req.body.language, 'Language', 16);
      const input = {
        audio: text(req.body.audio, 'Audio data', 9 * 1024 * 1024),
        format: text(req.body.format, 'Audio format', 16) as SpeechAudioFormat,
        ...(language ? { language } : {}),
      };
      const controller = res.locals.speechController as AbortController;
      const result = await withUsageScope(
        { accountId: res.locals.speechOwner as string, operationId: randomUUID(), purpose: 'speech' },
        () => speechTranscriber!.transcribe(input, { signal: controller.signal }),
      );
      res.json(result);
    },
  );
  // Admit authenticated text-to-speech synthesis and stream audio bytes straight through.
  // Up to 2 concurrent chunks per account allow zero-gap prefetch while chunk N plays.
  app.post(
    '/api/inference/speak',
    (req, res, next) => {
      const owner = auth.account(req);
      if (!owner) return next(new TurnError(401, 'Authenticate this browser before using voice playback.'));
      if (!speechSynthesizer) return next(new TurnError(503, 'Voice playback is not configured.'));
      if (entitlementLedger) {
        const spentMicros = usageLedger?.accountSpentMicros(owner) ?? 0;
        try {
          entitlementLedger.assertLlmAllowed(owner, spentMicros);
        } catch (err) {
          if (err instanceof EntitlementError)
            return res.status(err.status).json({ error: err.message, code: err.code });
          return next(err);
        }
      }
      const accountSet = ttsPending.get(owner);
      if ((accountSet?.size ?? 0) >= 2) {
        res.setHeader('Retry-After', '1');
        return next(new TurnError(429, 'Too many voice clips are synthesizing at once.'));
      }
      if (ttsPendingCount() >= 8) return next(new TurnError(503, 'Voice synthesis is busy. Please retry shortly.'));
      const controller = new AbortController();
      const bucket = accountSet ?? new Set<AbortController>();
      bucket.add(controller);
      ttsPending.set(owner, bucket);
      res.locals.ttsOwner = owner;
      res.locals.ttsController = controller;
      const release = () => {
        const set = ttsPending.get(owner);
        if (!set) return;
        set.delete(controller);
        if (set.size === 0) ttsPending.delete(owner);
      };
      res.once('finish', release);
      res.once('close', () => {
        if (!res.writableEnded) controller.abort();
        release();
      });
      next();
    },
    express.json({ limit: '32kb' }),
    async (req, res) => {
      if (!object(req.body)) throw new TurnError(400, 'The speech request must be an object.');
      exact(req.body, ['text', 'voice', 'format', 'speed']);
      const spokenText = text(req.body.text, 'Speech text', 4000);
      const voice = req.body.voice === undefined ? undefined : text(req.body.voice, 'Voice', 64);
      const rawFormat = req.body.format === undefined ? undefined : text(req.body.format, 'Audio format', 16);
      if (rawFormat !== undefined && rawFormat !== 'mp3' && rawFormat !== 'pcm')
        throw new TurnError(400, 'Unsupported audio format.');
      const format = rawFormat as SpeechOutputFormat | undefined;
      let speed: number | undefined;
      if (req.body.speed !== undefined) {
        if (
          typeof req.body.speed !== 'number' ||
          !Number.isFinite(req.body.speed) ||
          req.body.speed < 0.25 ||
          req.body.speed > 4
        )
          throw new TurnError(400, 'Speech speed must be between 0.25 and 4.');
        speed = req.body.speed;
      }
      const controller = res.locals.ttsController as AbortController;
      const result = await withUsageScope(
        { accountId: res.locals.ttsOwner as string, operationId: randomUUID(), purpose: 'speech' },
        () =>
          speechSynthesizer!.synthesize(
            {
              text: spokenText,
              ...(voice ? { voice } : {}),
              ...(format ? { format } : {}),
              ...(speed !== undefined ? { speed } : {}),
            },
            { signal: controller.signal },
          ),
      );
      const reader = result.audio.getReader();
      let wroteAudio = false;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          if (!part.value || part.value.byteLength === 0) continue;
          if (res.destroyed || res.writableEnded || controller.signal.aborted) break;
          if (!wroteAudio) {
            wroteAudio = true;
            res.status(200);
            res.setHeader('Content-Type', result.contentType);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('X-Accel-Buffering', 'no');
          }
          if (!res.write(Buffer.from(part.value))) {
            if (res.destroyed || res.writableEnded || controller.signal.aborted) {
              if (!res.destroyed && !res.writableEnded) res.destroy();
              break;
            }
            await new Promise<void>(resolve => {
              const onDone = () => {
                res.off('drain', onDone);
                res.off('close', onDone);
                res.off('error', onDone);
                controller.signal.removeEventListener('abort', onDone);
                resolve();
              };
              res.once('drain', onDone);
              res.once('close', onDone);
              res.once('error', onDone);
              controller.signal.addEventListener('abort', onDone, { once: true });
            });
            if (controller.signal.aborted && !res.destroyed && !res.writableEnded) {
              res.destroy();
              break;
            }
          }
        }
        if (!wroteAudio) {
          if (controller.signal.aborted) return;
          throw new SpeechSynthesisError('unavailable');
        }
        if (!res.destroyed && !res.writableEnded) res.end();
      } catch (error) {
        if (!res.headersSent) throw error;
        res.destroy();
      } finally {
        void reader.cancel().catch(() => {});
        try {
          reader.releaseLock();
        } catch {}
      }
    },
  );
  const feedbackLimits = new Map<string, { count: number; until: number }>();
  // Dedicated 10 MB JSON limit for owner-approved conversation + trace feedback bundles.
  app.post(
    '/api/feedback',
    (req, res, next) => {
      const owner = auth.account(req);
      if (!owner) return next(new TurnError(401, 'Verify this browser’s account before submitting feedback.'));
      if (!feedbackStore) return next(new TurnError(503, 'Feedback storage is not configured.'));
      const now = Date.now();
      for (const [key, entry] of feedbackLimits) if (entry.until <= now) feedbackLimits.delete(key);
      let limit = feedbackLimits.get(owner);
      if (!limit || limit.until <= now) {
        if (feedbackLimits.size >= 10000) return next(new TurnError(503, 'Feedback service is busy.'));
        limit = { count: 0, until: now + 3600000 };
        feedbackLimits.set(owner, limit);
      }
      if (++limit.count > 20) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((limit.until - now) / 1000))));
        return next(new TurnError(429, 'Too many feedback submissions. Please wait before trying again.'));
      }
      res.locals.feedbackOwner = owner;
      next();
    },
    express.json({ limit: '10mb' }),
    async (req, res) => {
      try {
        const saved = await feedbackStore!.save(res.locals.feedbackOwner as string, req.body);
        res.status(201).json(saved);
      } catch (err) {
        if (err instanceof FeedbackValidationError) {
          res.status(err.status).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    },
  );
  // Worker webhooks were retired; old senders get a clear answer instead of a 404.
  app.post('/api/hooks/:triggerId', (_req, _res, next) =>
    next(new TurnError(410, 'Worker webhooks have been retired. Use background jobs.')),
  );
  app.use((req, res, next) => {
    const p = req.path.toLowerCase();
    return p.startsWith('/wallet/connect/') || p.startsWith('/oauth/') || p === '/mcp' || p.startsWith('/mcp/')
      ? next()
      : express.json({ limit: '256kb' })(req, res, next);
  });
  app.use('/api', (req, _res, next) => {
    if (req.body === undefined) req.body = {};
    if (!object(req.body)) return next(new TurnError(400, 'The request body must be a JSON object.'));
    next();
  });
  app.use('/api/connectors', async (req, _res, next) => {
    try {
      await auth.requireManagement(req);
      next();
    } catch (error) {
      next(error);
    }
  });
  const principal = (req: Request) => {
    const identity = auth.principal(req);
    if (!identity) throw new TurnError(401, 'Authenticate this browser before requesting inference.');
    return identity;
  };
  const account = (req: Request) => {
    const owner = auth.account(req);
    if (!owner) throw new TurnError(401, 'Verify this browser’s account before requesting inference.');
    return owner;
  };
  app.get('/api/status', (req, res) =>
    res.json({
      ...auth.status(req),
      version: process.env.ENBOX_BUILD_SHA || 'dev',
      inferenceReady: !!inference,
      attachmentAnalysisReady: !!attachmentAnalyzer,
      speechReady: !!speechTranscriber,
      ttsReady: !!speechSynthesizer,
      ...(speechSynthesizer
        ? { ttsDefaultVoice: speechSynthesizer.defaultVoice, ttsVoices: speechSynthesizer.voices }
        : {}),
      webSearchReady: !!searchTools,
      usageReady: !!usageLedger,
      model: inference?.model,
      ...(inference?.models ? { models: inference.models } : {}),
      ...(appModelVariants?.length ? { appModelVariants } : {}),
      storage: 'personal-dwn',
      serverDwnAccess: false,
      gatewayDwnKeys: false,
      backgroundJobsReady: true,
      backgroundAccess: 'separate-wallet-delegation',
      appPublishingReady: appPublisher?.configured === true,
    }),
  );
  app.get('/api/usage', (req, res) => {
    const accountId = account(req);
    if (!usageLedger) throw new TurnError(503, 'Usage tracking is not configured.');
    if (Object.keys(req.query).some(key => !['from', 'to', 'limit', 'cursor'].includes(key)))
      throw new TurnError(400, 'Unsupported usage query fields.');
    for (const value of Object.values(req.query))
      if (typeof value !== 'string') throw new TurnError(400, 'Invalid usage query value.');
    const now = Date.now();
    const from = req.query.from === undefined ? now - 30 * 86400000 : Date.parse(String(req.query.from));
    const to = req.query.to === undefined ? now : Date.parse(String(req.query.to));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to || to - from > 366 * 86400000)
      throw new TurnError(400, 'Select a valid usage period of at most 366 days.');
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new TurnError(400, 'Usage page size must be between 1 and 100.');
    const cursor = req.query.cursor === undefined ? undefined : String(req.query.cursor);
    if (cursor !== undefined && (!/^\d{1,16}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
      throw new TurnError(400, 'Invalid usage cursor.');
    const range = { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
    // The customer view covers answer-model usage only. Internal safety, media,
    // memory, search and specialist calls remain in the operator ledger.
    const summary = usageLedger.summary(accountId, { ...range, purpose: 'answer' });
    const page = usageLedger.list(accountId, { ...range, limit, cursor, purpose: 'answer' });
    res.json({
      accountId,
      trackingOnly: true,
      summary: {
        from: summary.from,
        to: summary.to,
        inputTokens: summary.inputTokens,
        outputTokens: summary.outputTokens,
        byModel: summary.byModel.map(row => ({
          actualModel: row.actualModel,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
        })),
      },
      entries: page.entries
        .filter(row => !row.duplicateOf)
        .map(row => ({
          id: row.id,
          accountId: row.accountId,
          startedAt: row.startedAt,
          actualModel: row.actualModel,
          requestedModel: row.requestedModel,
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
        })),
      nextCursor: page.nextCursor,
    });
  });
  app.post('/api/auth/challenge', (req, res) => res.json(auth.challenge(req, res)));
  app.post('/api/auth/session', async (req, res) => res.json(await auth.establish(req, res, req.body)));
  app.post('/api/auth/logout', (req, res) => {
    auth.logout(req, res);
    res.json({ ok: true });
  });
  app.post('/api/inference/turns/:id/results', (req, res) => {
    turns.submit(principal(req), String(req.params.id), req.body);
    res.json({ accepted: true });
  });
  app.post('/api/inference', async (req, res) => {
    const owner = principal(req);
    if (!inference) throw new TurnError(503, 'Inference is not configured on this server.');
    const input = contextInput(req.body);
    if (entitlementLedger) {
      const entitlementAccount = auth.account(req);
      if (entitlementAccount) {
        const spentMicros = usageLedger?.accountSpentMicros(entitlementAccount) ?? 0;
        try {
          entitlementLedger.assertLlmAllowed(entitlementAccount, spentMicros);
        } catch (err) {
          if (err instanceof EntitlementError) {
            res.status(err.status).json({ error: err.message, code: err.code });
            return;
          }
          throw err;
        }
      }
    }
    if (pending.size + turns.size >= 24)
      throw new TurnError(503, 'The inference service is busy. Please retry shortly.');
    const emit = (event: unknown) => {
      if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n');
    };
    const turn = turns.start(owner, emit, auth.account(req) ?? undefined);
    res.on('close', () => {
      if (!res.writableEnded) turns.close(turn.id);
    });
    res.status(200).setHeader('Content-Type', 'application/x-ndjson');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    emit({ type: 'turn', turnId: turn.id });
    try {
      const result = await withUsageScope({ accountId: account(req), operationId: turn.id, purpose: 'answer' }, () =>
        inference.run({
          ...input,
          tools: [...turn.tools, ...(searchTools?.() ?? [])],
          signal: turn.signal,
          onEvent: emit,
        }),
      );
      emit({ type: 'done', result });
    } catch (error) {
      const partial = error instanceof InferenceError ? error.partialResult : undefined;
      emit({
        type: 'error',
        error: errorMessage(error, expandedSecrets),
        ...(error instanceof EntitlementError ? { code: error.code } : {}),
        ...(partial ? { result: partial } : {}),
      });
    } finally {
      turn.finish();
      res.end();
    }
  });
  app.post('/api/inference/memory', async (req, res) => {
    const owner = principal(req);
    if (!inference) throw new TurnError(503, 'Inference is not configured on this server.');
    if (entitlementLedger) {
      const entitlementAccount = auth.account(req);
      if (entitlementAccount) {
        const spentMicros = usageLedger?.accountSpentMicros(entitlementAccount) ?? 0;
        try {
          entitlementLedger.assertLlmAllowed(entitlementAccount, spentMicros);
        } catch (err) {
          if (err instanceof EntitlementError) {
            res.status(err.status).json({ error: err.message, code: err.code });
            return;
          }
          throw err;
        }
      }
    }
    exact(req.body, ['userMessage', 'assistantMessage', 'existing']);
    const userMessage = text(req.body.userMessage, 'User message');
    const assistantMessage = text(req.body.assistantMessage, 'Assistant message', 64000);
    if (!Array.isArray(req.body.existing) || req.body.existing.length > 200 || !req.body.existing.every(isMemoryRecord))
      throw new TurnError(400, 'Provide a bounded list of existing memory facts.');
    if (Buffer.byteLength(JSON.stringify(req.body), 'utf8') > 128000)
      throw new TurnError(413, 'The memory context packet is too large.');
    if (pending.has(owner)) throw new TurnError(409, 'Memory inference is already running for this browser.');
    if (pending.size + turns.size >= 24)
      throw new TurnError(503, 'The inference service is busy. Please retry shortly.');
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    pending.add(owner);
    try {
      res.json(
        await withUsageScope({ accountId: account(req), operationId: randomUUID(), purpose: 'memory' }, () =>
          inference.generate({
            ...buildMemoryExtractionRequest({ userMessage, assistantMessage, existing: req.body.existing }),
            signal: abort.signal,
          }),
        ),
      );
    } finally {
      pending.delete(owner);
    }
  });
  const sourceLimits = new Map<string, { count: number; until: number }>();
  app.post('/api/app-data', async (req, res) => {
    if (!dataSources) throw new TurnError(503, 'External data-source access is unavailable.');
    const now = Date.now(),
      key = req.ip || 'unknown';
    for (const [id, value] of sourceLimits) if (value.until < now) sourceLimits.delete(id);
    let limit = sourceLimits.get(key);
    if (!limit) {
      if (sourceLimits.size >= 10000) throw new TurnError(503, 'External data is busy.');
      limit = { count: 0, until: now + 60000 };
      sourceLimits.set(key, limit);
    }
    if (++limit.count > 60) throw new TurnError(429, 'Please wait before refreshing external data again.');
    exact(req.body, ['token', 'sourceId', 'parameters']);
    if (!object(req.body.parameters)) throw new TurnError(400, 'Provide source parameters.');
    res.json(
      await dataSources.readCapability(
        text(req.body.token, 'Source capability', 33000),
        text(req.body.sourceId, 'Source ID', 40),
        req.body.parameters,
      ),
    );
  });
  app.use('/api/fleet', createFleetRouter({ auth, coordinator }));
  app.use(
    '/api/background',
    createBackgroundRouter({ auth, workspace: backgroundWorkspace, changes, oauthIssuer: activeOAuthIssuer, webPush }),
  );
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
    syntheticSmokeActors,
    telemetryHeartbeatMs,
  });
  stopChanges.push(mcpRegistry.staging.changes.add(owner => changes.notify(owner, 'connectors')));
  app.locals.mcpRegistry = mcpRegistry;
  // Explicit transition responses: no compatibility handler may resurrect DWN
  // access or accept another server delegation after the inference-only release.
  app.get('/api/entitlements', (req, res) => {
    const accountId = auth.account(req);
    if (!accountId) throw new TurnError(401, 'Wallet sign-in is required.');
    if (!entitlementLedger) throw new TurnError(503, 'Entitlements are not configured on this server.');
    const spent = usageLedger?.accountSpentMicros(accountId) ?? 0;
    const { notes: _notes, ...publicStatus } = entitlementLedger.getAccountStatus(accountId, spent, true);
    res.json(publicStatus);
  });
  app.get('/api/account/overview', async (req, res) => {
    const accountId = auth.account(req);
    if (!accountId) throw new TurnError(401, 'Wallet sign-in is required.');
    const walletOrigin = (() => {
      try {
        return walletConnectUrl ? new URL(walletConnectUrl).origin : 'https://wallet.enbox.id';
      } catch {
        return 'https://wallet.enbox.id';
      }
    })();
    const overview = await buildAccountOverview({
      accountId,
      entitlementLedger,
      usageLedger,
      coordinator,
      provider,
      mintUrl: mintUrl ?? blindTokenVerifier?.mintUrl ?? 'https://mint.enbox.id',
      walletUrl: walletOrigin,
      dwnEastUrl,
      dwnWestUrl,
      dwnEastAdminToken,
      dwnWestAdminToken,
      didResolver,
      didDhtNetwork,
      defaultDwnEndpoints,
      production,
    });
    res.json(overview);
  });
  app.post('/api/entitlements/redeem', async (req, res) => {
    const accountId = auth.account(req);
    if (!accountId) throw new TurnError(401, 'Wallet sign-in is required.');
    if (!entitlementLedger || !blindTokenVerifier)
      throw new TurnError(503, 'Entitlement redemption is not configured on this server.');
    const validation = await blindTokenVerifier.validateTokens(
      (req.body as { blindTokens?: unknown } | undefined)?.blindTokens,
    );
    if (!validation.isValid) {
      res.status(validation.status).json({ error: validation.detail, code: validation.code });
      return;
    }
    try {
      const redeemed = entitlementLedger.redeemVerifiedTokens(accountId, validation.verified);
      if (onStateFlush) {
        await onStateFlush().catch(() => onStateDirty?.());
      } else {
        onStateDirty?.();
      }
      const spent = usageLedger?.accountSpentMicros(accountId) ?? 0;
      const { notes: _notes, ...publicStatus } = entitlementLedger.getAccountStatus(accountId, spent, true);
      res.json({ redeemed, status: publicStatus });
    } catch (err) {
      if (err instanceof EntitlementError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });
  app.post('/api/onboarding/storage-handoff', (req, res) => {
    try {
      res.status(201).json(onboardingHandoffs.create(req.body));
    } catch (err) {
      if (err instanceof OnboardingHandoffError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });
  app.get('/api/onboarding/storage-handoff/:id', (req, res) => {
    const info = onboardingHandoffs.peek(String(req.params.id || ''));
    if (!info) {
      res
        .status(404)
        .json({ error: 'Starter storage credit handoff was not found or has expired.', code: 'HANDOFF_NOT_FOUND' });
      return;
    }
    res.json(info);
  });
  app.post('/api/onboarding/storage-handoff/:id/claim', (req, res) => {
    const claimed = onboardingHandoffs.claim(String(req.params.id || ''));
    if (!claimed) {
      res
        .status(404)
        .json({ error: 'Starter storage credit handoff was not found or has expired.', code: 'HANDOFF_NOT_FOUND' });
      return;
    }
    res.json(claimed);
  });
  app.delete('/api/onboarding/storage-handoff/:id', (req, res) => {
    const secret =
      req.get('X-Handoff-Secret') ||
      (object(req.body) && typeof req.body.reclaimSecret === 'string' ? req.body.reclaimSecret : '');
    try {
      res.json(onboardingHandoffs.reclaim(String(req.params.id || ''), secret));
    } catch (err) {
      if (err instanceof OnboardingHandoffError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      throw err;
    }
  });
  if (adminRouter) {
    app.use('/api/admin', adminRouter);
  }
  app.use(
    [
      '/api/auth/connect',
      '/api/chat',
      '/api/conversations',
      '/api/memories',
      '/api/protocols',
      '/api/assistant/protocols',
    ],
    (_req, _res, next) =>
      next(
        new TurnError(
          410,
          'Data and wallet permissions now stay in your browser. Update the app to use the inference-only API.',
        ),
      ),
  );
  app.use((req, _res, next) => {
    const p = req.path.toLowerCase();
    if (p === '/api' || p.startsWith('/api/')) return next(new TurnError(404, 'Endpoint not found.'));
    next();
  });
  const normalizedAdminHost = adminHost?.trim().toLowerCase();
  const resolvedAdminHtmlPath = adminHtmlPath ? resolve(adminHtmlPath) : undefined;
  const adminStatic = resolvedAdminHtmlPath
    ? express.static(dirname(resolvedAdminHtmlPath), { index: false })
    : undefined;
  const webStatic = express.static(resolve(webDistDir));
  const isAdminHostReq = (req: Request) => {
    if (!normalizedAdminHost) return false;
    const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim()?.toLowerCase();
    const host = (forwardedHost || req.hostname || '').toLowerCase();
    return host === normalizedAdminHost;
  };
  if (resolvedAdminHtmlPath) {
    app.get(['/admin', '/admin/{*path}'], (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(resolvedAdminHtmlPath);
    });
  }
  app.get('/', (req, res, next) => {
    if (resolvedAdminHtmlPath && isAdminHostReq(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.sendFile(resolvedAdminHtmlPath);
    }
    next();
  });
  app.use((req, res, next) => {
    if (adminStatic && isAdminHostReq(req)) return adminStatic(req, res, next);
    return webStatic(req, res, err => {
      if (err) return next(err);
      if (adminStatic) return adminStatic(req, res, next);
      next();
    });
  });
  app.get('/assets/{*path}', (_req, res) => {
    res.status(404).type('text/plain').send('Asset not found.');
  });
  app.get('/{*path}', (req, res) => {
    if (resolvedAdminHtmlPath && isAdminHostReq(req)) {
      res.setHeader('Cache-Control', 'no-store');
      return res.sendFile(resolvedAdminHtmlPath);
    }
    res.sendFile(resolve(webDistDir, 'index.html'));
  });
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return res.end();
    const status = Number(error.status) || 500;
    if (status >= 500)
      console.warn(
        JSON.stringify({
          event: 'request_failed',
          method: _req.method,
          route: `${_req.baseUrl}${_req.route?.path ?? ''}`,
          status,
          code: typeof error?.code === 'string' ? error.code : error instanceof Error ? error.name : 'unknown',
        }),
      );
    res.status(status >= 400 && status <= 599 ? status : 500).json({
      error: errorMessage(error, expandedSecrets),
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    });
  });
  return app;
}
