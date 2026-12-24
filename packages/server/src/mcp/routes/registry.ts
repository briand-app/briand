import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import type { BackgroundWorkspace } from '../../background-workspace.js';
import type { InferenceAuth } from '../../inference-auth.js';
import type { MemorySemanticIndex } from '../../memory-embeddings.js';
import type { SafetyChecker } from '../../safety-classifier.js';
import type { OAuthIssuer } from '../../wallet-oauth/oidc-issuer.js';
import { MemoryMcpServer } from '../server/index.js';
import {
  DelegatedConnectorMcpStore,
  type EnclaveDelegatedReadExecutor,
  PersistentMcpStagingStore,
} from '../stores/index.js';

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
  now?: () => number;
}

export interface ConnectorConnectionBundle {
  mcpUrl: string;
  baseMcpUrl: string;
  claudeCodeCommand: string;
  codexCommand: string;
  openCodeCommand: string;
  claudeWebSettingsUrl: string;
  chatGptWebSettingsUrl: string;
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
  private readonly enclaveReadExecutor?: EnclaveDelegatedReadExecutor;
  private readonly background?: BackgroundWorkspace;
  private readonly semanticIndex?: MemorySemanticIndex;
  private readonly connectorStores = new Map<string, DelegatedConnectorMcpStore>();
  private readonly connectorServers = new Map<string, MemoryMcpServer>();
  private readonly unsubscribeRevoke: () => void;
  private readonly unsubscribeConsentChange: () => void;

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
    this.unsubscribeRevoke = oauthIssuer.onConnectorRevoked((ownerDid, entryId) => {
      const entry = oauthIssuer.connectController.getConnectorById(entryId);
      if (entry && this.background) {
        for (const jobId of this.background.coordinator.jobs.actorJobs(ownerDid, entry.spiffeId)) {
          this.background.coordinator.jobRunner.cancel(ownerDid, jobId);
        }
      }
      this.connectorServers.delete(entryId);
      this.connectorStores.delete(entryId);
      this.semanticIndex?.evictOwner(ownerDid);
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
      store = new DelegatedConnectorMcpStore({
        ownerDid,
        getConnectorEntry: () => this.oauthIssuer.connectController.getConnectorById(entryId),
        sealer: this.oauthIssuer.sealer,
        staging: this.staging,
        enclaveReadExecutor: this.enclaveReadExecutor,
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
    this.unsubscribeRevoke();
    this.unsubscribeConsentChange();
  }
}
