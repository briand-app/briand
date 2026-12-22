import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import type { BackgroundWorkspace } from '../../background-workspace.js';
import type { InferenceAuth } from '../../inference-auth.js';
import type { MemorySemanticIndex } from '../../memory-embeddings.js';
import type { SafetyChecker } from '../../safety-classifier.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import {
  DelegatedConnectorMcpStore,
  DelegatedDwnSessionPool,
  type EnclaveDelegatedReadExecutor,
  LEGACY_TELEMETRY_HEARTBEAT_MS,
  PersistentMcpStagingStore,
} from '../delegated-dwn-store.js';
import { MemoryMcpServer } from '../mcp-server.js';

export interface RemoteMcpRouterOptions {
  siteOrigin?: string;
  background?: BackgroundWorkspace;
  auth: InferenceAuth;
  oauthIssuer: OAuthIssuer;
  safety?: Pick<SafetyChecker, 'check'>;
  semanticIndex?: MemorySemanticIndex;
  walletOrigins?: readonly string[];
  defaultDwnEndpoints?: readonly string[];
  didResolver?: ConnectAuthenticationResolver;
  didDhtNetwork?: DidDhtNetworkConfig;
  dwnRpcClient?: EnboxRpc;
  enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  isAllowedOrigin?: (origin: string) => boolean;
  onStateDirty?: () => void;
  syntheticSmokeActors?: readonly string[];
  telemetryHeartbeatMs?: number;
  now?: () => number;
}

export interface ConnectorConnectionBundle {
  mcpUrl: string;
  baseMcpUrl: string;
  openApiUrl: string;
  claudeCodeCommand: string;
  codexCommand: string;
  openCodeCommand: string;
  claudeWebSettingsUrl: string;
  chatGptWebSettingsUrl: string;
  claudeDesktopBundleUrl: string;
  cursorDeepLink: string;
  vscodeDeepLink: string;
}

export interface ConnectorReplacementImpact {
  grantGeneration: number;
  pendingJobs: number;
  ownedApps: number;
  collectionCount: number;
  collections: string[];
}

export class RemoteMcpBridgeRegistry {
  private readonly siteOrigin?: string;
  readonly staging: PersistentMcpStagingStore;
  readonly sessionPool: DelegatedDwnSessionPool;
  private readonly enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  private readonly background?: BackgroundWorkspace;
  private readonly semanticIndex?: MemorySemanticIndex;
  private readonly connectorStores = new Map<string, DelegatedConnectorMcpStore>();
  private readonly connectorServers = new Map<string, MemoryMcpServer>();
  private readonly unsubscribeRevoke: () => void;
  private readonly unsubscribeConsentChange: () => void;
  private readonly telemetryTimer?: NodeJS.Timeout;

  constructor(
    private readonly oauthIssuer: OAuthIssuer,
    private readonly safety?: Pick<SafetyChecker, 'check'>,
    poolOptions?: {
      siteOrigin?: string;
      defaultDwnEndpoints?: readonly string[];
      didResolver?: ConnectAuthenticationResolver;
      didDhtNetwork?: DidDhtNetworkConfig;
      dwnRpcClient?: EnboxRpc;
      enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
      background?: BackgroundWorkspace;
      semanticIndex?: MemorySemanticIndex;
      onStateDirty?: () => void;
      telemetryHeartbeatMs?: number;
      now?: () => number;
    },
  ) {
    this.enclaveReadExecutor = poolOptions?.enclaveReadExecutor;
    this.background = poolOptions?.background;
    this.semanticIndex = poolOptions?.semanticIndex;
    this.siteOrigin = poolOptions?.siteOrigin;
    this.staging = new PersistentMcpStagingStore(oauthIssuer.db, poolOptions?.now ?? Date.now, {
      onStateDirty: poolOptions?.onStateDirty,
      handleSecret: oauthIssuer.deriveSecret('briand-mcp-search-handles-v1'),
    });
    this.staging.recordTelemetryObservation();
    const heartbeatMs = poolOptions?.telemetryHeartbeatMs ?? LEGACY_TELEMETRY_HEARTBEAT_MS;
    if (heartbeatMs > 0) {
      this.telemetryTimer = setInterval(() => {
        try {
          this.staging.recordTelemetryObservation();
        } catch {
          // Best-effort heartbeat; next interval or traffic will retry.
        }
      }, heartbeatMs);
      this.telemetryTimer.unref?.();
    }
    this.sessionPool = new DelegatedDwnSessionPool({
      sealer: oauthIssuer.sealer,
      defaultDwnEndpoints: poolOptions?.defaultDwnEndpoints,
      production: oauthIssuer.production,
      didResolver: poolOptions?.didResolver,
      didDhtNetwork: poolOptions?.didDhtNetwork,
      rpcClient: poolOptions?.dwnRpcClient,
    });
    this.unsubscribeRevoke = oauthIssuer.onConnectorRevoked((ownerDid, entryId) => {
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (entry && this.background) {
        for (const jobId of this.background.coordinator.jobs.actorJobs(ownerDid, entry.spiffeId)) {
          this.background.coordinator.jobRunner.cancel(ownerDid, jobId);
        }
        this.background.coordinator.jobs.discardActorFollowups(ownerDid, entry.spiffeId);
      }
      this.connectorServers.delete(entryId);
      this.connectorStores.delete(entryId);
      this.semanticIndex?.evictOwner(ownerDid);
      void this.sessionPool.evictForConnector(ownerDid, entryId);
    });
    this.unsubscribeConsentChange = oauthIssuer.connectController.changes.add(ownerDid => {
      for (const entry of oauthIssuer.connectController.listConnectorsForOwner(ownerDid)) {
        this.connectorServers.delete(entry.entryId);
        this.connectorStores.delete(entry.entryId);
      }
      this.semanticIndex?.evictOwner(ownerDid);
    });
  }

  getStoreForConnector(ownerDid: string, entryId: string): DelegatedConnectorMcpStore {
    let store = this.connectorStores.get(entryId);
    if (!store) {
      const background = this.background;
      store = new DelegatedConnectorMcpStore({
        ownerDid,
        getConnectorEntry: () => this.oauthIssuer.connectController.getConnectorById(entryId),
        sealer: this.oauthIssuer.sealer,
        staging: this.staging,
        sessionPool: this.sessionPool,
        enclaveReadExecutor: this.enclaveReadExecutor,
        readOwnerRecords: background ? (module, path) => background.capture.records(ownerDid, module, path) : undefined,
        executeOwnerData: background ? op => background.readOwnerData(ownerDid, op) : undefined,
      });
      this.connectorStores.set(entryId, store);
    }
    return store;
  }

  async getServerForConnector(ownerDid: string, entryId: string): Promise<MemoryMcpServer> {
    let server = this.connectorServers.get(entryId);
    if (!server) {
      server = new MemoryMcpServer({
        ownerDid,
        connectorEntry: () => this.oauthIssuer.connectController.getConnectorById(entryId),
        store: this.getStoreForConnector(ownerDid, entryId),
        safety: this.safety,
        semanticIndex: this.semanticIndex,
        production: this.oauthIssuer.production,
        background: this.background,
        siteOrigin: this.siteOrigin,
        versionSecret: this.oauthIssuer.deriveSecret(`briand-mcp-version-v1:${ownerDid}`),
      });
      this.connectorServers.set(entryId, server);
    }
    return server;
  }

  async close(): Promise<void> {
    if (this.telemetryTimer) clearInterval(this.telemetryTimer);
    this.unsubscribeRevoke();
    this.unsubscribeConsentChange();
    await this.sessionPool.close();
  }
}
