import type express from 'express';
import { isRecord } from '@briand/shared/record-schema';
import type { ConnectAuthenticationResolver } from '@enbox/connect';
import type { DidDhtNetworkConfig } from '@enbox/dids';
import type { EnboxRpc } from '@enbox/dwn-clients';
import type { AppDataSources } from '../app-data-sources.js';
import type { BriandBlindTokenVerifier } from '../blind-token-verifier.js';
import type { CloudCoordinator } from '../cloud-coordinator.js';
import type { CodeSandboxRunner } from '../code-sandbox.js';
import type { EntitlementLedger } from '../entitlement-ledger.js';
import type { FeedbackStore } from '../feedback-store.js';
import type { FleetLedger } from '../fleet-ledger.js';
import { TurnError } from '../http-error.js';
import type { ImageGenerator } from '../image-generation.js';
import type { InferenceAuth } from '../inference-auth.js';
import type { InferenceProvider, InferenceTool } from '../inference.js';
import type { MachineProvisioner } from '../machine-provisioner.js';
import type { AttachmentAnalyzer } from '../media-analysis.js';
import type { MemorySemanticIndex } from '../memory-embeddings.js';
import type { AppPublisher } from '../microapps/index.js';
import { redactProtectedSecrets } from '../policy.js';
import type { SafetyChecker } from '../safety-classifier.js';
import type { SpeechSynthesisProvider } from '../speech-synthesis.js';
import type { SpeechTranscriptionProvider } from '../speech-transcription.js';
import type { UsageLedger } from '../usage-ledger.js';
import type { OAuthIssuer } from '../wallet-oauth/oidc-issuer.js';
import type { WebPushService } from '../web-push.js';

export interface AppOptions {
  auth: InferenceAuth;
  inference?: InferenceProvider;
  safety?: SafetyChecker;
  protectedValues?: string[];
  origin?: string;
  production?: boolean;
  searchTools?: () => readonly InferenceTool[];
  webFetchTool?: () => InferenceTool;
  codeSandbox?: CodeSandboxRunner;
  usageLedger?: UsageLedger;
  semanticIndex?: MemorySemanticIndex;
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
}

export function hasOnlyKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

export function requireText(value: unknown, label: string, max = 32000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new TurnError(400, `${label} must contain 1–${max} characters.`);
  }
  return value;
}

export function requireExactFields(value: unknown, keys: readonly string[]): asserts value is Record<string, any> {
  if (!isRecord(value) || !hasOnlyKeys(value, keys)) {
    throw new TurnError(400, 'Unsupported request fields.');
  }
}

export function formatSafeErrorMessage(error: unknown, expandedSecrets: readonly string[] = []): string {
  return error instanceof Error
    ? redactProtectedSecrets(error.message, expandedSecrets).slice(0, 500)
    : 'The request could not be completed.';
}
