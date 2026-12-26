/**
 * Shared structural contracts for the confidential GCP Intel TDX worker runtime.
 *
 * Aligned verbatim with:
 * - `@briand/shared/briand-private-protocol`, `@briand/shared/confidential-channel`,
 *   and `@briand/shared/confidential-attestation` (#11, `feat/conf-crypto`)
 * - `infra/cloudflare/private-api/src/contracts.ts` (#12/#17, `feat/conf-cf-relay`)
 */

export const BRIAND_PRIVATE_PROTOCOL_URI = 'https://briand.app/modules/briand-private/v1';
export const WORKSPACE_SECRETS_PROTOCOL_URI = 'https://briand.app/modules/workspace-secrets/v1';

export const CONFIDENTIAL_CHANNEL_VERSION = 1 as const;
export const QUEUE_ENVELOPE_VERSION = 1 as const;

export const CLOCK_SKEW_MIN_SECONDS = 300;
export const CLOCK_SKEW_DEFAULT_SECONDS = 450;
export const CLOCK_SKEW_MAX_SECONDS = 600;

/** Static `{ delegatedDwnSession, K_user }` bundle cap for Key Locker & worker sealing. */
export const MAX_CREDENTIALS_BUNDLE_BYTES = 16_384;

/** Tiered idle shutdown bounds from the confidential execution design. */
export const OPEN_TAB_IDLE_MIN_MS = 3 * 60_000;
export const OPEN_TAB_IDLE_DEFAULT_MS = 4 * 60_000;
export const OPEN_TAB_IDLE_MAX_MS = 5 * 60_000;
export const TABS_CLOSED_DRAIN_MS = 30_000;
export const UNATTENDED_WAKE_DRAIN_MIN_MS = 15_000;
export const UNATTENDED_WAKE_DRAIN_DEFAULT_MS = 20_000;
export const UNATTENDED_WAKE_DRAIN_MAX_MS = 30_000;

export const DEFAULT_MAX_GUEST_LIFETIME_MS = 4 * 60 * 60_000;
export const DEFAULT_MAX_RELAY_DISCONNECT_MS = 90_000;
export const DEFAULT_LEASE_SAFETY_MARGIN_MS = 2_000;

export type ConfidentialChannelRole = 'browser' | 'worker' | 'key-locker' | 'mcp-ingress';
export type ConfidentialDirection = 'i2r' | 'r2i';

export interface ConfidentialChannelBinding {
  version: typeof CONFIDENTIAL_CHANNEL_VERSION;
  sessionId: string;
  quoteHash: string; // 64 lowercase hex
  challengeB: string; // b64url 32B
  pkB: string; // b64url 32B X25519 raw
  pkW: string; // b64url 32B X25519 raw
  role: ConfidentialChannelRole;
  peerRole: ConfidentialChannelRole;
}

export interface ConfidentialChannelFrame {
  version: typeof CONFIDENTIAL_CHANNEL_VERSION;
  sessionId: string;
  direction: ConfidentialDirection;
  senderRole: ConfidentialChannelRole;
  seq: number;
  type: string;
  nonce: string; // b64url 12B
  ciphertext: string; // b64url AES-256-GCM ciphertext + 16B tag
}

export interface SealedWorkerCredentialsEnvelope {
  version: typeof CONFIDENTIAL_CHANNEL_VERSION;
  sessionId: string;
  quoteHash: string;
  ephemeralPk: string; // b64url 32B X25519 raw
  nonce: string; // b64url 12B
  ciphertext: string; // b64url AES-256-GCM ciphertext + 16B tag
}

export type QueueEnvelopeDirection =
  'browser_to_worker' | 'worker_to_browser' | 'worker_to_queue' | 'queue_to_browser' | 'locker_to_worker';

export type QueueEnvelopeField =
  'submission' | 'checkpoint_ct' | 'result' | 'error' | 'event' | 'progress' | 'command' | 'status';

export interface QueueEnvelopeAadParams {
  /** Opaque workspace identifier matching `^[a-zA-Z0-9_-]{8,96}$` (never raw `did:...`). */
  workspace: string;
  jobId: string;
  keyId: string;
  field: QueueEnvelopeField;
  direction: QueueEnvelopeDirection;
  version: typeof QUEUE_ENVELOPE_VERSION;
}

export interface EncryptedQueueEnvelope extends QueueEnvelopeAadParams {
  nonce: string; // b64url 12B
  ciphertext: string; // b64url AES-256-GCM ciphertext + 16B tag
}

export interface TdxQuoteCollateralBundle {
  pckCrlIssuerChain: string;
  rootCaCrl: string; // base64
  pckCrl: string; // base64
  tcbInfoIssuerChain: string;
  tcbInfo: string; // JSON string
  tcbInfoSignature: string; // base64
  qeIdentityIssuerChain: string;
  qeIdentity: string; // JSON string
  qeIdentitySignature: string; // base64
  pckCertificateChain?: string;
}

export interface ReleaseManifestMeasurements {
  mrTd: string;
  rtMr0?: string;
  rtMr1?: string;
  rtMr2?: string;
  rtMr3?: string;
  expectedCmdline: string;
  expectedDmVerityRootHash: string;
  allowedMrOwners?: string[];
  allowedGcpProjects?: string[];
  allowedGcpZones?: string[];
  mrConfigId?: string;
}

export interface ReleaseManifestTdAttributesPolicy {
  requireDebugOff: true;
  requirePerfmonOff: true;
  requireSeptVeDisable: true;
  rejectMigratable?: boolean;
}

/** Matches `@briand/shared/confidential-attestation` verbatim (#11). */
export interface ReleaseManifestPayload {
  schemaVersion: 1;
  releaseId: string;
  channel: 'private-experimental' | 'private-staging' | 'private-dev';
  imageBuildTimeSeconds: number;
  expiresAtSeconds: number;
  measurements: ReleaseManifestMeasurements;
  tdAttributesPolicy: ReleaseManifestTdAttributesPolicy;
  trustRootsSha256: string;
  secureBootMode?: 'custom-uefi' | 'off';
  allowedTcbStatuses?: string[];
  buildFingerprint: string;
}

export interface SignedReleaseManifest {
  payload: ReleaseManifestPayload;
  keyId: string;
  signature: string; // b64url Ed25519
}

export interface AttestationEvidenceBundle {
  schemaVersion: 1;
  quote: string; // b64url
  ccel?: string; // b64url
  ccelTable?: string; // b64url
  collateral: TdxQuoteCollateralBundle;
  guestTimeSeconds: number;
  gcpPzid?: {
    projectId?: string;
    projectNumber?: string;
    zone: string;
    instanceId: string;
  };
  pkW: string; // b64url 32B X25519 raw
  sessionId: string;
  role: ConfidentialChannelRole;
  manifest: SignedReleaseManifest;
  source?: 'configfs-tsm';
}

export type ClockCheckResult =
  | { ok: true; skewSeconds: number }
  | {
      ok: false;
      code: 'CLOCK_BEFORE_BUILD' | 'CLOCK_OUT_OF_SYNC' | 'INVALID_CLOCK_CONFIG';
      reason: string;
      userMessage: string;
    };

/** Static credential bundle sealed from browser or Key Locker to an attested worker VM. */
export interface ConfidentialSessionCredentials {
  ownerDid: string;
  /** Opaque workspace ID matching `claims.workspace` in `AccountQueueDO` (derived from `ownerDid` if omitted). */
  workspaceId?: string;
  grantGeneration: number;
  allowedProtocols: string[];
  /** Exported Enbox delegated session envelope (unwrapped inside worker RAM only). */
  delegatedDwnSession: Record<string, unknown>;
  /** Base64url-encoded 32-byte K_user from `workspace-secrets/v1` singleton. */
  kUser: string;
  /** Short non-secret key identifier derived from K_user for stale-key detection. */
  keyId: string;
  /** Peer timestamp in Unix seconds for clock sanity check. */
  peerTimeSeconds: number;
  /** Optional wake authorization metadata for Key-Locker-woken VMs. */
  wake?: {
    reason: 'routine' | 'memory.dream' | 'push' | 'mcp' | 'interactive_recovery';
    leaseId: string;
    leaseExpiresAtMs: number;
    keyLockerEpoch?: number;
  };
  /** Optional existing pending encrypted outbox checkpoints to reconcile on wake. */
  pendingCheckpoints?: EncryptedQueueEnvelope[];
}

/** Proof submitted by a second tab or second device joining an already-live worker VM. */
export interface DeviceJoinProof {
  deviceId: string;
  ownerDid: string;
  delegateDid: string;
  delegatedDwnSession: Record<string, unknown>;
  allowedProtocols: string[];
  peerTimeSeconds: number;
}

/** Credential-free pending DWN outbox checkpoint stored encrypted as `checkpoint_ct`. */
export interface CheckpointOutboxState {
  operationId: string;
  jobId: string;
  kind: 'write' | 'delete';
  module: string;
  path: string;
  recordId: string;
  expectedDataCid: string | null;
  targetDataCid: string;
  digest: string;
  createdAt: string;
}

export type CheckpointReconcileOutcome =
  | { state: 'committed_cleared'; operationId: string; recordId: string }
  | { state: 'safe_to_retry'; operationId: string; recordId: string }
  | { state: 'paused_conflict'; operationId: string; recordId: string; code: string }
  | { state: 'paused_key_mismatch'; jobId: string; code: 'KEY_ID_MISMATCH' }
  | { state: 'paused_permission'; operationId: string; recordId: string; code: 'BACKGROUND_PERMISSION_REQUIRED' }
  | { state: 'paused_unreachable'; operationId: string; recordId: string; code: 'DWN_UNAVAILABLE' };

/**
 * Minimal adapter matching `@tinfoil-inference`'s `TinfoilEhbpProvider` contract (#13).
 * Zero OpenRouter fallback: failing or missing provider strictly fails closed.
 */
export interface ConfidentialInferenceAdapter {
  readonly providerId: 'tinfoil-ehbp';
  readonly routerTransitiveTrust: boolean;
  readonly model: string;
  readonly models?: Record<string, string>;
  verifyReady(): Promise<void>;
  runChat(input: {
    messages: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string; toolCallId?: string }>;
    tools?: readonly unknown[];
    signal?: AbortSignal;
    onDelta?: (delta: string) => void;
  }): Promise<{
    content: string;
    model: string;
    finishReason: string;
    usage: { promptTokens: number; completionTokens: number; totalTokens: number; cost?: number };
    toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  }>;
  classifySafety?(input: { stage: string; content: string; signal?: AbortSignal }): Promise<{
    allowed: boolean;
    categories: string[];
  }>;
  embed?(input: { texts: string[]; signal?: AbortSignal }): Promise<number[][]>;
  analyzeMedia?(input: {
    filename: string;
    mimeType: string;
    dataBase64: string;
    question: string;
    signal?: AbortSignal;
  }): Promise<{ status: 'ready' | 'blocked'; text: string; coverage: string; model: string }>;
  transcribeAudio?(input: {
    mimeType: string;
    dataBase64: string;
    language?: string;
    signal?: AbortSignal;
  }): Promise<{ text: string; model: string }>;
  synthesizeSpeech?(input: {
    text: string;
    voice?: string;
    format?: 'mp3' | 'wav' | 'opus';
    signal?: AbortSignal;
  }): Promise<{ dataBase64: string; mimeType: string; model: string }>;
}

export type WorkerStatusState = 'booting' | 'attesting' | 'active' | 'draining' | 'shutting_down';

/**
 * Exact `WorkerToRelayMessage` union matching `infra/cloudflare/private-api/src/contracts.ts` (#12/#17).
 * All variants carry `v: 1` and strictly forbid unknown keys.
 */
export type WorkerToRelayMessage =
  | {
      type: 'worker_hello';
      v: 1;
      sessionId: string;
      instanceId: string;
      zone: string;
      imageBuildSha: string;
      pkW: string;
      guestTimeMs: number;
    }
  | {
      type: 'worker_attestation';
      v: 1;
      sessionId: string;
      deviceId: string;
      pkW: string;
      quoteHash: string;
      evidence: AttestationEvidenceBundle;
    }
  | {
      type: 'ciphertext_frame';
      v: 1;
      sessionId: string;
      deviceId: string;
      frame: ConfidentialChannelFrame;
    }
  | {
      type: 'worker_status';
      v: 1;
      sessionId: string;
      state: WorkerStatusState;
      activeJobs: number;
      connectedDevices: number;
    }
  | {
      type: 'worker_drain_complete';
      v: 1;
      sessionId: string;
    }
  | {
      type: 'pong';
      v: 1;
      ts: number;
    };

/**
 * Exact `RelayToWorkerMessage` union matching `ConfidentialSessionDO` (#12/#17).
 * All variants carry `v: 1`.
 */
export type RelayToWorkerMessage =
  | {
      type: 'relay_ready';
      v: 1;
      sessionId: string;
      workerProxyToken: string;
      proxyBaseUrl: string;
      maxSpendMicroUsd: number;
      leaseExpiresAtMs: number;
    }
  | {
      type: 'browser_hello' | 'browser_join';
      v: 1;
      sessionId: string;
      deviceId: string;
      challengeB: string;
      pkB: string;
      clientTimeMs: number;
    }
  | {
      type: 'ciphertext_frame';
      v: 1;
      sessionId: string;
      deviceId: string;
      frame: ConfidentialChannelFrame;
    }
  | {
      type: 'device_disconnected';
      v: 1;
      sessionId: string;
      deviceId: string;
      remainingDevices: number;
    }
  | {
      type: 'session_terminated';
      v: 1;
      sessionId: string;
      reason: string;
    }
  | {
      type: 'error';
      v: 1;
      code: string;
    }
  | {
      type: 'ping' | 'pong';
      v: 1;
      ts: number;
    };

/** Optional `AccountQueueDO` HTTP writer authenticated with `workerProxyToken` + `X-Briand-Session-Id`. */
export interface ConfidentialQueueClient {
  putCheckpoint(input: {
    jobId: string;
    checkpointSeq: number;
    envelope: EncryptedQueueEnvelope;
  }): Promise<{ ok: boolean }>;
  confirmCheckpoint(input: { jobId: string; checkpointSeq: number }): Promise<{ ok: boolean }>;
  putResult(input: {
    jobId: string;
    envelope: EncryptedQueueEnvelope;
    confirmCheckpointSeq?: number;
  }): Promise<{ ok: boolean }>;
  putError(input: { jobId: string; envelope: EncryptedQueueEnvelope }): Promise<{ ok: boolean }>;
  postEvent(input: { jobId: string; envelope: EncryptedQueueEnvelope }): Promise<{ ok: boolean }>;
}

export type ShutdownReason =
  | 'idle_open_tab'
  | 'tabs_closed_drained'
  | 'unattended_wake_drained'
  | 'max_lifetime_exceeded'
  | 'relay_disconnected'
  | 'lease_expiring'
  | 'lease_renew_failed'
  | 'owner_purge'
  | 'explicit_stop'
  | 'fatal_security_error';

export interface AuditEvent {
  event:
    | 'worker_started'
    | 'relay_ready'
    | 'handshake_ok'
    | 'handshake_failed'
    | 'clock_rejected'
    | 'join_accepted'
    | 'join_revoked'
    | 'credentials_unsealed'
    | 'job_started'
    | 'job_completed'
    | 'job_failed'
    | 'checkpoint_saved'
    | 'checkpoint_cleared'
    | 'checkpoint_reconciled'
    | 'lease_renewed'
    | 'lease_watchdog_fired'
    | 'tab_presence'
    | 'shutdown_started'
    | 'shutdown_complete'
    | 'relay_rejected_message';
  sessionId: string;
  ts: string;
  code?: string;
  reason?: string;
  count?: number;
  durationMs?: number;
}

export class ConfidentialSecurityError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 403,
  ) {
    super(message);
    this.name = 'ConfidentialSecurityError';
  }
}

export class QueueKeyMismatchError extends ConfidentialSecurityError {
  constructor(message = 'Encrypted queue envelope keyId does not match active workspace K_user.') {
    super(message, 'KEY_ID_MISMATCH', 409);
    this.name = 'QueueKeyMismatchError';
  }
}
