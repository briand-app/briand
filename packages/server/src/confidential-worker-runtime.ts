import { createHmac } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { computeGcpMrOwner } from '@briand/shared/confidential-attestation';
import { BRIAND_PRIVATE_PROTOCOL_URI, privateInternalWorkspaceBundle } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import {
  MAX_EVENT_SUMMARY_BYTES,
  MAX_RPC_REASSEMBLED_BYTES,
  RPC_CHUNK_PLAINTEXT_BYTES,
  computeDeviceJoinKUserProof,
  verifyDeviceJoinKUserProof,
  type DeviceJoinProofInput,
} from '@briand/shared/confidential-channel';
import { checkUnattendedWakeDwnOperation, validateKeyLockerDelegatedScope } from '@briand/shared/key-locker-scope';
import type { Enbox } from '@enbox/api';
import { KeyLockerClient } from '../../key-locker/src/client.js';
import type { AttestationEvidence, WakeReason } from '../../key-locker/src/types.js';
import { AppDataSources } from './app-data-sources.js';
import { BackgroundDwnStore } from './background-dwn-store.js';
import type { BackgroundDwnExecuteHooks } from './background-dwn/types.js';
import {
  buildAttestationEvidenceBundle,
  checkClockSanity,
  enforceGuestHardeningChecks,
  type TdxQuoteProvider,
} from './confidential-attestation-provider.js';
import { WebPushService, notifyJobPushTransition } from './web-push.js';
import {
  assertCredentialFreeCheckpoint,
  createConfidentialChannel,
  decodeBase64Url,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encodeBase64Url,
  encryptQueueEnvelope,
  generateX25519RawKeyPair,
  sha256Hex,
  unsealWorkerCredentials,
  type ConfidentialSessionChannel,
  type EphemeralX25519KeyPair,
} from './confidential-channel.js';
import {
  CLOCK_SKEW_DEFAULT_SECONDS,
  CONFIDENTIAL_CHANNEL_VERSION,
  ConfidentialSecurityError,
  DEFAULT_LEASE_SAFETY_MARGIN_MS,
  DEFAULT_MAX_GUEST_LIFETIME_MS,
  DEFAULT_MAX_RELAY_DISCONNECT_MS,
  OPEN_TAB_IDLE_DEFAULT_MS,
  OPEN_TAB_IDLE_MAX_MS,
  OPEN_TAB_IDLE_MIN_MS,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  TABS_CLOSED_DRAIN_MS,
  UNATTENDED_WAKE_DRAIN_DEFAULT_MS,
  UNATTENDED_WAKE_DRAIN_MAX_MS,
  UNATTENDED_WAKE_DRAIN_MIN_MS,
  type AuditEvent,
  type CheckpointOutboxState,
  type CheckpointReconcileOutcome,
  type ConfidentialChannelBinding,
  type ConfidentialQueueClient,
  type ConfidentialSessionCredentials,
  type DeviceJoinProof,
  type EncryptedQueueEnvelope,
  type RelayToWorkerMessage,
  type ShutdownReason,
  type SignedReleaseManifest,
  type WorkerStatusState,
} from './confidential-contracts.js';
import {
  buildWorkerRelaySubprotocols,
  ConfidentialRelayClient,
  type WebSocketConstructor,
} from './confidential-relay-client.js';
import { ConfidentialDwnStateSync, type ConfidentialStateDomain } from './confidential-dwn-state.js';
import {
  ConfidentialConnectorStore,
  deriveConfidentialWorkspaceId,
  type ConfidentialMcpTunnelListener,
} from './confidential-mcp/index.js';
import { ConfidentialWorkerCoordinator } from './confidential-worker-coordinator.js';
import { ExternalMediaProxyClient, type ExternalMediaProxy } from './external-media/index.js';
import { EntitlementError, TurnError } from './http-error.js';
import type { InferenceProvider, InferenceTool } from './inference.js';
import { resolveCatalogBundleFromEnbox } from './mcp/stores/index.js';
import type { AttachmentAnalyzer } from './media-analysis.js';
import type { MemorySemanticIndex } from './memory-embeddings.js';
import { MicroAppArtifactStore } from './microapp-artifacts.js';
import { GuardedInferenceProvider, isGuardedInference } from './policy.js';
import type { SafetyChecker } from './safety-classifier.js';
import { createWebFetchTool } from './web-fetch.js';
import { BackgroundWorkspace } from './workspace/index.js';

export {
  MAX_EVENT_SUMMARY_BYTES,
  MAX_RPC_REASSEMBLED_BYTES,
  RPC_CHUNK_PLAINTEXT_BYTES,
  computeDeviceJoinKUserProof,
  verifyDeviceJoinKUserProof,
  type DeviceJoinProofInput,
};
export type DeviceJoinProofBindingInput = DeviceJoinProofInput;
const RPC_CHUNK_TIMEOUT_MS = 60_000;
const MAX_PENDING_RPC_CHUNKS = 32;
const MAX_RPC_TOTAL_CHUNKS = 256;
const MAX_IN_FLIGHT_RPCS = 32;
const MAX_ACTIVE_DEVICES = 16;
const RPC_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
// Key Locker wake errors that cannot resolve until the user re-enrolls in a browser session.
// Clear the Cloudflare wake schedule immediately so fallback retries don't boot wasted VMs.
const TERMINAL_WAKE_ERROR_CODES = new Set([
  'BUNDLE_NOT_FOUND',
  'ZERO_STORAGE_OPT_OUT',
  'DELEGATION_REVOKED',
  'BUNDLE_EXPIRED',
]);

function isValidRpcRequestId(value: unknown): value is string {
  return typeof value === 'string' && RPC_REQUEST_ID_RE.test(value);
}

function extractDelegateDidFromSession(session: Record<string, unknown> | undefined): string | undefined {
  const raw = (session as { delegatePortableDid?: { uri?: unknown } } | undefined)?.delegatePortableDid?.uri;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.startsWith('did:') ? trimmed : undefined;
}

function resolveRequestedModules(
  allowedProtocols: readonly string[] | undefined,
  session: Record<string, unknown> | undefined,
): string[] {
  if (Array.isArray(allowedProtocols) && allowedProtocols.length > 0) {
    return [...new Set(allowedProtocols.filter(uri => typeof uri === 'string' && uri.length > 0))];
  }
  const scope = (session as { scopeProtocols?: unknown } | undefined)?.scopeProtocols;
  if (Array.isArray(scope) && scope.length > 0) {
    return [...new Set(scope.filter((uri): uri is string => typeof uri === 'string' && uri.length > 0))];
  }
  return [];
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    while (end > start && Buffer.byteLength(text.slice(start, end), 'utf8') > maxBytes) {
      const step = Math.max(1, Math.floor((end - start) / 4));
      end -= step;
      if (end < text.length) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end -= 1;
      }
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export interface DwnRevocationCheckResult {
  valid: boolean;
  reason?: 'revoked' | 'wrong_owner' | 'expired' | 'unreachable' | 'missing_private_scope';
  modules?: string[];
}

export interface DwnStateProbeResult {
  status: 'exists' | 'missing' | 'permission_denied' | 'unreachable';
  cid?: string;
}

export interface ConfidentialDwnBackend {
  /** True when `execute()` invokes `hooks.onBeforeSend` with real encrypted `recordId`/`dataCid`. */
  readonly supportsPreparedCheckpoint?: boolean;
  /** Acquires or stores the verified owner delegate session strictly in worker RAM. */
  initializeSession(credentials: ConfidentialSessionCredentials): Promise<void>;
  /** Refreshes the bound owner's live delegate session and returns actual verified modules. */
  refreshSession?(credentials: ConfidentialSessionCredentials): Promise<{ modules: string[] }>;
  /** Performs a live DWN revocation check for initial bind, reseal, refresh, or second-tab join. */
  verifyDeviceDelegate(proof: DeviceJoinProof): Promise<DwnRevocationCheckResult>;
  /** Executes authorized DWN operations (backed by `BackgroundDwnStore` on RAM-only `tmpfs`). */
  execute(
    op: BackgroundDataOperation,
    assertActive: () => void,
    hooks?: BackgroundDwnExecuteHooks,
  ): Promise<BackgroundDataResult>;
  /** Probes live DWN state for `checkpoint_ct` crash reconciliation. */
  probeRecordVersion(module: string, path: string, recordId: string): Promise<DwnStateProbeResult>;
  /** Propagates forgotten record/job IDs to the in-RAM `BackgroundDwnStore`. */
  forget?(recordIds: readonly string[], jobIds: readonly string[]): void;
  /** Evicts all delegate sessions and zeroes sensitive RAM material. */
  zeroize(): Promise<void>;
}

export interface LeaseRenewalClient {
  renewLease(input: { sessionId: string; leaseId: string; ownerDid: string }): Promise<{
    ok: boolean;
    leaseExpiresAtMs?: number;
    reason?: string;
  }>;
  releaseLease(input: { sessionId: string; leaseId: string; ownerDid?: string; workspaceId?: string }): Promise<void>;
}

function boundedSummary(value: unknown, maxBytes = 24_000): unknown {
  if (value === undefined) return undefined;
  try {
    const encoded = JSON.stringify(value);
    if (Buffer.byteLength(encoded, 'utf8') <= maxBytes) return value;
    return { truncated: true, preview: encoded.slice(0, Math.min(2_000, maxBytes)) };
  } catch {
    return { truncated: true };
  }
}

export interface ConfidentialWorkerRuntimeOptions {
  /** Opaque session ID (never ownerDid). */
  sessionId: string;
  /** Opaque GCE instance identifier sent in `worker_hello`. */
  instanceId?: string;
  /** GCP zone sent in `worker_hello`. */
  zone?: string;
  /** Immutable image build SHA sent in `worker_hello`. */
  imageBuildSha?: string;
  /** Outbound WSS URL to `ConfidentialSessionDO` (opaque, no user identifiers). */
  relayUrl: string;
  /** RAM-only `tmpfs` working directory (e.g. `/run/briand-worker/<sessionId>`). */
  workDir: string;
  /** Dedicated sandbox-allowed session directory for micro-app builds (e.g. `/var/lib/briand/microapps/<sessionId>`). */
  artifactRootDir?: string;
  /** Signed release manifest baked into the measured UKI. */
  manifest: SignedReleaseManifest;
  /** Hardware `ConfigfsTsmQuoteProvider` in production; `SoftwareFixtureQuoteProvider` strictly in tests. */
  quoteProvider: TdxQuoteProvider;
  /** Optional GCP PZID metadata reported inside attestation evidence. */
  gcpPzid?: { projectId?: string; projectNumber?: string; zone: string; instanceId: string };
  /** Pinned Tinfoil EHBP inference provider — zero OpenRouter fallback. */
  inferenceProvider: InferenceProvider;
  /** Optional confidential attachment analyzer passed into `BackgroundWorkspace`. */
  attachmentAnalyzer?: Pick<AttachmentAnalyzer, 'analyze'>;
  /** Optional confidential safety classifier passed into `BackgroundWorkspace`. */
  safety?: SafetyChecker;
  /** Optional in-RAM semantic memory index backed by Tinfoil embeddings. */
  semanticIndex?: MemorySemanticIndex;
  /** Optional `relay_ready` callback supplying `{ workerProxyToken, proxyBaseUrl, maxSpendMicroUsd, leaseExpiresAtMs, braveApiKey?, keyLockerUrl?, vapidSecret?, externalMediaEnabled }`. */
  onRelayReady?: (ready: {
    workerProxyToken: string;
    proxyBaseUrl: string;
    maxSpendMicroUsd: number;
    leaseExpiresAtMs: number;
    braveApiKey?: string;
    keyLockerUrl?: string;
    vapidSecret?: string;
    externalMediaEnabled: boolean;
  }) => void;
  /** Optional encrypted `rpc.request` dispatcher (mounts real `createBackgroundRouter` on loopback in guest main). */
  onEncryptedRpc?: (req: EncryptedRpcRequest, signal?: AbortSignal) => Promise<EncryptedRpcResponse>;
  /** Optional module list returned inside `session.ready` when browser seals credentials. */
  getAuthorizedModules?: () => readonly string[] | Promise<readonly string[]>;
  /** Optional `AccountQueueDO` HTTP client (created dynamically from `relay_ready.proxyBaseUrl` if omitted). */
  queueClient?: ConfidentialQueueClient;
  /** Optional custom `fetch` used by the default `AccountQueueDO` HTTP client. */
  queueFetch?: typeof fetch;
  /** Optional custom external media proxy client (injectable for tests; defaults to `ExternalMediaProxyClient`). */
  externalMediaProxy?: ExternalMediaProxy;
  /** Optional PII-scrubbed public web search tools (queries contain zero private memories). */
  searchTools?: () => readonly InferenceTool[];
  /** Optional custom web fetch tool (defaults to `createWebFetchTool` sharing GCP outbound NAT IP). */
  webFetchTool?: () => InferenceTool;
  /** Optional custom DWN backend (defaults to `BackgroundDwnStore` on RAM-only `tmpfs`). */
  dwnBackend?: ConfidentialDwnBackend;
  /** Required when using the default `BackgroundDwnStore` backend without a custom `dwnBackend`. */
  acquireEnboxHandle?: (
    op?: BackgroundDataOperation,
    verify?: boolean,
  ) => Promise<{ enbox: Enbox; allowedModules: readonly string[] }>;
  /** Optional Key Locker lease renewal client for unattended 24/7 wakes. */
  leaseClient?: LeaseRenewalClient;
  /** Optional pre-configured Key Locker HTTP client (tests); otherwise created dynamically from `relay_ready.keyLockerUrl`. */
  keyLockerClient?: KeyLockerClient;
  /** Optional Key Locker client factory (injectable for loopback tests). */
  createKeyLockerClient?: (baseUrl: string) => KeyLockerClient;
  /** Optional OS lease-watchdog deadline file path (e.g. `/run/briand-worker/lease-deadline`). */
  leaseDeadlineFilePath?: string;
  /** Public site origin used for Web Push click links (defaults to `https://private.briand.app`). */
  siteOrigin?: string;
  /** Keep Node's event loop alive across relay reconnect/disconnect timers (set `true` in guest daemon). */
  keepAlive?: boolean;
  /** Optional worker-initiated relay heartbeat ping interval (ms). Defaults to 25 s when `keepAlive` is true. */
  pingIntervalMs?: number;
  /** Optional custom WebSocket constructor for tests. */
  webSocketCtor?: WebSocketConstructor;
  /** Optional clock provider (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Allowed clock skew leeway in seconds (default 450s, clamped 300..600s). */
  maxClockSkewSeconds?: number;
  /** Idle timer with an open tab (5–30 min, default 15 min). */
  openTabIdleMs?: number;
  /** Drain timer after all browser tabs close (3 min). */
  tabsClosedDrainMs?: number;
  /** Drain timer after unattended 24/7 wake finishes (15–30 s, default 20 s). */
  unattendedWakeDrainMs?: number;
  /** Drain timer after unattended MCP wake or MCP traffic (default 120 s / 2 min). */
  mcpWakeDrainMs?: number;
  /** Optional hook invoked right after credentials activate and DWN state hydrates. */
  onCredentialsActivated?: () => Promise<void> | void;
  /** Maximum guest uptime watchdog even if the relay disappears. */
  maxGuestLifetimeMs?: number;
  /** Continuous relay disconnect watchdog before self-poweroff. */
  maxRelayDisconnectMs?: number;
  /** Unified clean-shutdown flush budget for pending wake-schedule updates (default 12 s). */
  wakeFlushTimeoutMs?: number;
  /** Safety margin before `leaseExpiresAtMs` to trigger anti-split-brain self-poweroff. */
  leaseSafetyMarginMs?: number;
  /** Lease renewal interval (ms). */
  leaseRenewIntervalMs?: number;
  /** Guest hardening hooks (injectable for unit tests). */
  hardening?: {
    env?: NodeJS.ProcessEnv;
    readMounts?: () => string;
    probeMetadata?: () => Promise<boolean>;
    requireTmpfs?: boolean;
    requireMetadataBlocked?: boolean;
  };
  /** Poweroff hook (production guest runs `/sbin/poweroff -f`). */
  poweroff?: (reason: ShutdownReason) => Promise<void> | void;
  /** Allowlisted structured audit logger (zero plaintext content). */
  onAudit?: (event: AuditEvent) => void;
  /** Optional job runner poll interval (ms). */
  pollMs?: number;
  /** Optional retry delays (ms) for initial `ConfidentialDwnStateSync.hydrate()` attempts. */
  stateSyncHydrateRetryDelaysMs?: readonly number[];
}

const DEFAULT_MCP_WAKE_DRAIN_MS = 120_000;

const STATE_SYNC_RPC_PATH_RE =
  /^\/(?:api\/)?(?:background\/(routines|briefings|memory\/dream|push\/(?:preferences|config|subscribe|subscriptions|test)|media-orders)|(connectors))(?:\/|\?|$)/i;

function stateSyncDomainForRpcPath(path: string): ConfidentialStateDomain | undefined {
  const match = STATE_SYNC_RPC_PATH_RE.exec(path);
  if (!match) return undefined;
  if (match[2]) return 'connectors';
  const segment = match[1]!.toLowerCase();
  if (segment === 'routines') return 'routines';
  if (segment === 'briefings') return 'briefings';
  if (segment === 'memory/dream') return 'dream';
  if (segment === 'media-orders') return 'media';
  if (segment.startsWith('push/')) return 'notification-prefs';
  return undefined;
}

const MAX_QUEUE_ERROR_BODY_BYTES = 2_048;

async function readBoundedQueueErrorJson(res: Response): Promise<{ code?: string; currentCheckpointSeq?: number }> {
  if (!res.body) return {};
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_QUEUE_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = MAX_QUEUE_ERROR_BODY_BYTES - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (value.byteLength >= remaining) break;
    }
  } catch {
    return {};
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (total === 0) return {};
  try {
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed = JSON.parse(new TextDecoder().decode(combined)) as {
      code?: unknown;
      currentCheckpointSeq?: unknown;
    };
    return {
      ...(typeof parsed?.code === 'string' && parsed.code ? { code: parsed.code } : {}),
      ...(typeof parsed?.currentCheckpointSeq === 'number' && Number.isSafeInteger(parsed.currentCheckpointSeq)
        ? { currentCheckpointSeq: parsed.currentCheckpointSeq }
        : {}),
    };
  } catch {
    return {};
  }
}

export interface EncryptedRpcRequest {
  requestId: string;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  bodyEncoding?: 'json' | 'text' | 'base64';
}

export interface EncryptedRpcResponse {
  requestId: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bodyBase64?: string;
}

interface ActiveDeviceSession {
  deviceId: string;
  isInitial: boolean;
  binding: ConfidentialChannelBinding;
  channel: ConfidentialSessionChannel;
  verifiedOwner: boolean;
  zeroized: boolean;
  delegateDid?: string;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function createHttpQueueClient(input: {
  baseUrl: string;
  sessionId: string;
  getToken: () => string | undefined;
  fetchImpl: typeof fetch;
}): ConfidentialQueueClient {
  const root = input.baseUrl.replace(/\/+$/, '');
  const call = async (
    method: string,
    path: string,
    body: unknown,
    timeoutMs = 15_000,
  ): Promise<{ ok: boolean; status?: number; code?: string; currentCheckpointSeq?: number }> => {
    const token = input.getToken();
    if (!token) return { ok: false, code: 'NO_WORKER_TOKEN' };
    const res = await input.fetchImpl(`${root}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Briand-Session-Id': input.sessionId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      await res.body?.cancel();
      return { ok: true, status: res.status };
    }
    const errMeta = await readBoundedQueueErrorJson(res);
    return { ok: false, status: res.status, ...errMeta };
  };
  return {
    putCheckpoint: ({ jobId, checkpointSeq, envelope }) =>
      call('PUT', `/v1/queue/jobs/${encodeURIComponent(jobId)}/checkpoint`, { checkpointSeq, envelope }),
    confirmCheckpoint: ({ jobId, checkpointSeq }) =>
      call('POST', `/v1/queue/jobs/${encodeURIComponent(jobId)}/checkpoint/confirm`, { checkpointSeq }),
    putResult: ({ jobId, envelope, confirmCheckpointSeq }) =>
      call('PUT', `/v1/queue/jobs/${encodeURIComponent(jobId)}/result`, {
        envelope,
        ...(confirmCheckpointSeq !== undefined ? { confirmCheckpointSeq } : {}),
      }),
    putError: ({ jobId, envelope }) => call('PUT', `/v1/queue/jobs/${encodeURIComponent(jobId)}/error`, { envelope }),
    postEvent: ({ jobId, envelope }) =>
      call('POST', `/v1/queue/jobs/${encodeURIComponent(jobId)}/events`, { envelope }),
    putWakeSchedule: ({ nextWakeAtMs, wakeReason, clientSeq }) =>
      call(
        'PUT',
        '/v1/account/wake-schedule',
        {
          nextWakeAtMs,
          ...(wakeReason ? { wakeReason } : {}),
          ...(clientSeq !== undefined ? { clientSeq } : {}),
        },
        4_000,
      ),
  };
}

async function withPrivateBriandRemap(
  op: BackgroundDataOperation,
  run: (remappedOp: BackgroundDataOperation) => Promise<BackgroundDataResult>,
): Promise<BackgroundDataResult> {
  const requestedStandardBriand = 'module' in op && op.module === BRIAND_PROTOCOL_URI;
  const remappedOp = requestedStandardBriand ? { ...op, module: BRIAND_PRIVATE_PROTOCOL_URI } : op;
  const result = await run(remappedOp);
  if (!requestedStandardBriand) return result;
  let changed = false;
  let record = result.record;
  if (record?.module === BRIAND_PRIVATE_PROTOCOL_URI) {
    record = { ...record, module: BRIAND_PROTOCOL_URI };
    changed = true;
  }
  let records = result.records;
  if (records?.some(item => item.module === BRIAND_PRIVATE_PROTOCOL_URI)) {
    records = records.map(item =>
      item.module === BRIAND_PRIVATE_PROTOCOL_URI ? { ...item, module: BRIAND_PROTOCOL_URI } : item,
    );
    changed = true;
  }
  if (!changed) return result;
  return {
    ...result,
    ...(record !== undefined ? { record } : {}),
    ...(records !== undefined ? { records } : {}),
  };
}

/**
 * Default RAM-only `BackgroundDwnStore` backend living inside the guest's `tmpfs` `workDir`.
 * Uses zero disk snapshots and zero gateway `/internal/worker/*` routes.
 * Rewrites standard `briand/v1` operations to `briand-private/v1` so confidential data never
 * touches the standard Briand protocol namespace.
 */
export function createRamBackgroundDwnBackend(input: {
  ownerDid: string;
  workDir: string;
  acquire: (
    operation?: BackgroundDataOperation,
    verify?: boolean,
  ) => Promise<{ enbox: Enbox; allowedModules: readonly string[]; release?: () => void }>;
  verifyDeviceDelegate: (proof: DeviceJoinProof) => Promise<DwnRevocationCheckResult>;
  probeRecordVersion: (module: string, path: string, recordId: string) => Promise<DwnStateProbeResult>;
}): ConfidentialDwnBackend {
  const store = new BackgroundDwnStore({
    ownerDid: input.ownerDid,
    path: join(input.workDir, 'background-dwn.sqlite'),
    acquire: input.acquire,
    resolveBundle: async (module, enbox) => {
      const internal = privateInternalWorkspaceBundle(module) ?? internalWorkspaceBundle(module);
      if (internal) return internal;
      return resolveCatalogBundleFromEnbox(enbox, module, true, { confidential: true });
    },
  });
  return {
    supportsPreparedCheckpoint: true,
    async initializeSession() {
      /* session handle owned by acquire() */
    },
    verifyDeviceDelegate: input.verifyDeviceDelegate,
    execute: (op, assertActive, hooks) =>
      withPrivateBriandRemap(op, remappedOp => store.execute(remappedOp, assertActive, undefined, hooks)),
    probeRecordVersion: input.probeRecordVersion,
    forget: (recordIds, jobIds) => {
      store.forget(recordIds, jobIds);
    },
    async zeroize() {
      store.checkpoint();
      store.close();
    },
  };
}

/**
 * Dedicated GCP Intel TDX User Worker Runtime (Steps 1–2):
 * - Composes real `BackgroundWorkspace` + `BackgroundDwnStore` + PII-scrubbed web fetch/search + `AppDataSources`.
 * - Connects outbound-only via WebSocket to `ConfidentialSessionDO` (exact `v: 1` protocol matching #12/#17).
 * - Verifies clock bounds (build floor + ±5–10 min buffer), guest hardening (`tmpfs`, blocked metadata, zero API keys).
 * - Enforces live DWN revocation check on every second-tab/device join.
 * - Completes active jobs after tab close, emits `K_user`-encrypted status & events via `AccountQueueDO`.
 * - Persists credential-free `checkpoint_ct` before DWN writes, clears on confirm, reconciles safely after crash.
 * - Runs tiered idle shutdown (3–5 min / 30 s / 15–30 s), max-lifetime, relay-disconnect, and Key Locker lease-expiry self-poweroff watchdogs.
 */
export class ConfidentialWorkerRuntime {
  readonly sessionId: string;
  readonly appDataSources: AppDataSources;
  private readonly instanceId: string;
  private readonly zone: string;
  private readonly imageBuildSha: string;
  private readonly nowMs: () => number;
  private readonly openTabIdleMs: number;
  private readonly tabsClosedDrainMs: number;
  private readonly unattendedWakeDrainMs: number;
  private readonly mcpWakeDrainMs: number;
  private readonly maxGuestLifetimeMs: number;
  private readonly leaseSafetyMarginMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly maxClockSkewSeconds: number;
  private readonly wakeFlushTimeoutMs: number;

  private relayClient?: ConfidentialRelayClient;
  private queueClient?: ConfidentialQueueClient;
  private externalMediaProxyClient?: ExternalMediaProxy;
  private externalMediaProxyBaseUrl?: string;
  private workerProxyToken?: string;
  private proxyBaseUrl?: string;
  private braveApiKey?: string;
  private vapidSecret?: string;
  private externalMediaEnabled = false;
  private keyLockerClient?: KeyLockerClient;
  private webPush?: WebPushService;
  private pendingWake?: { workspaceId: string; wakeReason: WakeReason };
  private wakeInFlight = false;
  private lastPublishedWakeKey?: string;
  private wakeScheduleClientSeq = 0;
  private wakeSyncInFlight?: Promise<boolean>;
  private wakeSyncDirty = false;
  private wakeSyncFinalFlush = false;
  private wakeScheduleMutated = false;
  private wakeScheduleSuperseded = false;
  private keyLockerEnrolled?: boolean;
  private keyLockerEnrollmentEpoch = 0;
  private forceClearUnenrolledWake = false;
  private readonly notifiedPushJobTransitions = new Map<string, number>();
  private workerKeys?: EphemeralX25519KeyPair;
  private ownerDid?: string;
  private opaqueWorkspaceId?: string;
  private kUserBytes?: Uint8Array;
  private keyId?: string;
  private currentGrantGen = 0;
  private currentModules = new Set<string>();
  private isUnattendedWake = false;
  private unattendedWakeReason?: WakeReason;
  private inFlightMcpCalls = 0;
  private servedMcpInWake = false;
  private openDevices = 0;
  private leaseId?: string;
  private leaseExpiresAtMs?: number;
  private checkpointSeq = 0;
  private readonly checkpointSeqByOp = new Map<string, number>();
  private readonly pendingRpcChunks = new Map<
    string,
    {
      deviceId: string;
      totalChunks: number;
      chunks: Array<string | undefined>;
      received: number;
      bytes: number;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly inFlightRpcs = new Map<string, { deviceId: string; path: string; controller: AbortController }>();

  private coordinator?: ConfidentialWorkerCoordinator;
  private workspace?: BackgroundWorkspace;
  private dwnBackend?: ConfidentialDwnBackend;
  private stateSync?: ConfidentialDwnStateSync;
  private connectorStore?: ConfidentialConnectorStore;
  private mcpTunnelListener?: ConfidentialMcpTunnelListener;
  private readonly publishedTerminalJobs = new Set<string>();
  private readonly forgottenJobIds = new Set<string>();
  private unsubscribeJobChanges?: () => void;
  private unsubscribeListingChanges?: () => void;

  private readonly devices = new Map<string, ActiveDeviceSession>();
  private readonly pendingCheckpoints = new Map<string, CheckpointOutboxState>();
  private readonly reconcileHistory: CheckpointReconcileOutcome[] = [];

  private started = false;
  private shuttingDown = false;
  private bindingInFlight = false;
  private bindingPromise?: Promise<void>;
  private shutdownReason?: ShutdownReason;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private lifetimeTimer?: ReturnType<typeof setTimeout>;
  private leaseWatchdogTimer?: ReturnType<typeof setTimeout>;
  private leaseRenewTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: ConfidentialWorkerRuntimeOptions) {
    this.sessionId = options.sessionId;
    this.instanceId = options.instanceId ?? options.gcpPzid?.instanceId ?? `bw-${options.sessionId.slice(0, 16)}`;
    this.zone = options.zone ?? options.gcpPzid?.zone ?? 'us-central1-a';
    this.imageBuildSha = options.imageBuildSha ?? '000000000000';
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.openTabIdleMs = clamp(
      options.openTabIdleMs ?? OPEN_TAB_IDLE_DEFAULT_MS,
      OPEN_TAB_IDLE_MIN_MS,
      OPEN_TAB_IDLE_MAX_MS,
    );
    this.tabsClosedDrainMs = options.tabsClosedDrainMs ?? TABS_CLOSED_DRAIN_MS;
    this.unattendedWakeDrainMs = clamp(
      options.unattendedWakeDrainMs ?? UNATTENDED_WAKE_DRAIN_DEFAULT_MS,
      UNATTENDED_WAKE_DRAIN_MIN_MS,
      UNATTENDED_WAKE_DRAIN_MAX_MS,
    );
    this.mcpWakeDrainMs = Math.max(50, options.mcpWakeDrainMs ?? DEFAULT_MCP_WAKE_DRAIN_MS);
    this.maxGuestLifetimeMs = Math.max(500, options.maxGuestLifetimeMs ?? DEFAULT_MAX_GUEST_LIFETIME_MS);
    this.leaseSafetyMarginMs = Math.max(100, options.leaseSafetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS);
    this.leaseRenewIntervalMs = Math.max(100, options.leaseRenewIntervalMs ?? 15_000);
    this.maxClockSkewSeconds = options.maxClockSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS;
    this.wakeFlushTimeoutMs = Math.max(50, options.wakeFlushTimeoutMs ?? 12_000);
    this.queueClient = options.queueClient;
    this.keyLockerClient = options.keyLockerClient;
    this.appDataSources = new AppDataSources();
  }

  getKeyLockerClient(): KeyLockerClient | undefined {
    return this.keyLockerClient;
  }

  private getLeaseClient(): LeaseRenewalClient | undefined {
    return this.options.leaseClient ?? this.keyLockerClient;
  }

  buildWorkerEvidence(challengeB: string, pkB: string, guestTimeSeconds = Math.floor(this.nowMs() / 1000)) {
    if (!this.workerKeys) {
      throw new ConfidentialSecurityError('Worker keys not initialized.', 'NOT_READY', 503);
    }
    return buildAttestationEvidenceBundle({
      quoteProvider: this.options.quoteProvider,
      manifest: this.options.manifest,
      sessionId: this.sessionId,
      role: 'worker',
      challengeB,
      pkB,
      pkW: this.workerKeys.publicKeyBase64Url,
      guestTimeSeconds,
      gcpPzid: this.options.gcpPzid,
    });
  }

  getWebPush(): WebPushService | undefined {
    if (!this.webPush && this.vapidSecret && this.coordinator) {
      this.webPush = new WebPushService({
        jobs: this.coordinator.jobs,
        vapidSecret: Buffer.from(this.vapidSecret, 'utf8'),
        siteOrigin: this.options.siteOrigin ?? 'https://private.briand.app',
        now: this.nowMs,
      });
    }
    return this.webPush;
  }

  getKeyLockerEnrollmentEpoch(): number {
    return this.keyLockerEnrollmentEpoch;
  }

  /** Updates cached Key Locker enrollment state and re-syncs (or clears) the relay wake schedule. */
  setKeyLockerEnrolled(enrolled: boolean, options?: { clearIfUnenrolled?: boolean; expectedEpoch?: number }): void {
    if (options?.expectedEpoch !== undefined) {
      if (options.expectedEpoch !== this.keyLockerEnrollmentEpoch) return;
    } else {
      this.keyLockerEnrollmentEpoch += 1;
    }
    const prev = this.keyLockerEnrolled;
    this.keyLockerEnrolled = enrolled;
    if (!enrolled && (prev === true || options?.clearIfUnenrolled)) {
      this.forceClearUnenrolledWake = true;
    }
    if (prev !== enrolled || this.forceClearUnenrolledWake) {
      this.lastPublishedWakeKey = undefined;
      void this.syncWakeScheduleToRelay();
    }
  }

  /** Forces re-checking Key Locker enrollment and re-publishing the opaque wake schedule. */
  notifyKeyLockerActionCompleted(): void {
    this.keyLockerEnrollmentEpoch += 1;
    this.keyLockerEnrolled = undefined;
    this.wakeScheduleMutated = true;
    this.forceClearUnenrolledWake = true;
    this.lastPublishedWakeKey = undefined;
    void this.syncWakeScheduleToRelay();
  }

  /** Builds hardware TDX attestation evidence committing Key Locker's `(challengeB, keyLockerPkB)` for wake or worker-auth. */
  async buildKeyLockerWorkerEvidence(challengeB: string, keyLockerPkB: string): Promise<AttestationEvidence> {
    const { evidence } = await this.buildWorkerEvidence(challengeB, keyLockerPkB);
    const mrOwner =
      this.options.gcpPzid?.projectNumber && this.options.gcpPzid.zone && this.options.gcpPzid.instanceId
        ? await computeGcpMrOwner({
            projectNumber: this.options.gcpPzid.projectNumber,
            zone: this.options.gcpPzid.zone,
            instanceId: this.options.gcpPzid.instanceId,
          })
        : '';
    return {
      quote: evidence.quote,
      mrOwner,
      mrTd: this.options.manifest.payload.measurements.mrTd,
      pkW: evidence.pkW,
      sessionId: this.sessionId,
      role: 'worker',
      challengeB,
      guestTimeSeconds: evidence.guestTimeSeconds,
      imageBuildTimeSeconds: this.options.manifest.payload.imageBuildTimeSeconds,
      bundle: evidence,
    };
  }

  private audit(event: AuditEvent['event'], extra: Partial<Omit<AuditEvent, 'event' | 'sessionId' | 'ts'>> = {}): void {
    this.options.onAudit?.({
      event,
      sessionId: this.sessionId,
      ts: new Date(this.nowMs()).toISOString(),
      ...extra,
    });
  }

  private emitStatus(state: WorkerStatusState): void {
    const activeJobs = this.coordinator ? this.coordinator.getRunnableJobCount() : 0;
    this.relayClient?.send({
      type: 'worker_status',
      v: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: this.sessionId,
      state,
      activeJobs,
      connectedDevices: this.openDevices,
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await enforceGuestHardeningChecks({
      workDir: this.options.workDir,
      ...this.options.hardening,
    });
    this.workerKeys = await generateX25519RawKeyPair();
    this.started = true;

    this.lifetimeTimer = setTimeout(() => {
      void this.initiateShutdown('max_lifetime_exceeded');
    }, this.maxGuestLifetimeMs);
    this.lifetimeTimer.unref?.();

    const pingIntervalMs = this.options.pingIntervalMs ?? (this.options.keepAlive ? 25_000 : undefined);
    this.relayClient = new ConfidentialRelayClient({
      relayUrl: this.options.relayUrl,
      sessionId: this.sessionId,
      protocols: buildWorkerRelaySubprotocols(this.instanceId),
      headers: { 'x-briand-instance-id': this.instanceId },
      webSocketCtor: this.options.webSocketCtor,
      maxDisconnectMs: this.options.maxRelayDisconnectMs ?? DEFAULT_MAX_RELAY_DISCONNECT_MS,
      keepAlive: this.options.keepAlive,
      ...(pingIntervalMs !== undefined ? { pingIntervalMs } : {}),
      onOpen: () => {
        this.audit('relay_connected');
        this.relayClient?.send({
          type: 'worker_hello',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: this.sessionId,
          instanceId: this.instanceId,
          zone: this.zone,
          imageBuildSha: this.imageBuildSha,
          pkW: this.workerKeys!.publicKeyBase64Url,
          guestTimeMs: this.nowMs(),
        });
      },
      onClose: code => {
        this.audit('relay_disconnected', { count: code });
      },
      onError: () => {
        this.audit('relay_error');
      },
      onMessage: msg => this.handleRelayMessage(msg),
      onDisconnectTimeout: () => {
        void this.initiateShutdown('relay_disconnected');
      },
      onRejectedMessage: reason => {
        this.audit('relay_rejected_message', { reason });
      },
    });
    this.relayClient.connect();
    this.audit('worker_started');
  }

  getWorkerPublicKey(): string | undefined {
    return this.workerKeys?.publicKeyBase64Url;
  }

  getWorkerPrivateKey(): CryptoKey | undefined {
    return this.workerKeys?.privateKey;
  }
  getOwnerDid(): string | undefined {
    return this.ownerDid;
  }

  getConnectorStore(): ConfidentialConnectorStore | undefined {
    return this.connectorStore;
  }

  getDwnBackend(): ConfidentialDwnBackend | undefined {
    return this.dwnBackend;
  }

  async ensureConnectorsReady(): Promise<boolean> {
    if (this.shuttingDown || !this.stateSync) return false;
    const hydrated = await this.stateSync.ensureHydrated();
    return hydrated && !this.stateSync.isDomainBlocked('connectors');
  }

  isUnattendedWakeActive(): boolean {
    return this.isUnattendedWake;
  }

  getKUserDerivedSecret(domain: string): Uint8Array | undefined {
    if (!this.kUserBytes) return undefined;
    return new Uint8Array(createHmac('sha256', this.kUserBytes).update(domain, 'utf8').digest());
  }

  setMcpTunnelListener(listener: ConfidentialMcpTunnelListener | undefined): void {
    this.mcpTunnelListener = listener;
  }

  onMcpRequestStart(): void {
    this.inFlightMcpCalls += 1;
    this.clearIdleTimer();
  }

  onMcpAuthenticatedActivity(): void {
    this.servedMcpInWake = true;
  }

  onMcpRequestEnd(): void {
    this.inFlightMcpCalls = Math.max(0, this.inFlightMcpCalls - 1);
    this.rescheduleIdleTimer();
  }

  getWorkspaceId(): string | undefined {
    return this.opaqueWorkspaceId;
  }

  getWorkerProxyToken(): string | undefined {
    return this.workerProxyToken;
  }

  getProxyBaseUrl(): string | undefined {
    return this.proxyBaseUrl;
  }

  isExternalMediaEnabled(): boolean {
    return this.externalMediaEnabled;
  }

  getWorkspace(): BackgroundWorkspace | undefined {
    return this.workspace;
  }

  getReconcileHistory(): readonly CheckpointReconcileOutcome[] {
    return [...this.reconcileHistory];
  }

  /** Pushes a change-feed notification encrypted to every verified connected browser device. */
  async emitEncryptedEvent(topic: string, detail?: unknown): Promise<void> {
    const targets = [...this.devices.values()].filter(dev => dev.verifiedOwner && !dev.zeroized);
    await Promise.all(
      targets.map(dev =>
        this.sendToDevice(dev, 'event', { topic, ...(detail !== undefined ? { detail } : {}) }).catch(() => {}),
      ),
    );
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getShutdownReason(): ShutdownReason | undefined {
    return this.shutdownReason;
  }

  /** Allows Key Locker unattended wake startup with sealed credentials + optional pending checkpoints. */
  async activateFromWakeGrant(input: {
    sealedBundle: Parameters<typeof unsealWorkerCredentials>[0];
    expectedBinding?: { challengeB: string; pkB: string; quoteHash: string };
    pendingCheckpoints?: EncryptedQueueEnvelope[];
  }): Promise<void> {
    if (!this.workerKeys || this.ownerDid) return;
    const initiatorBinding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: this.sessionId,
      quoteHash: input.expectedBinding?.quoteHash ?? input.sealedBundle.quoteHash,
      challengeB: input.expectedBinding?.challengeB ?? input.sealedBundle.challengeB,
      pkB: input.expectedBinding?.pkB ?? input.sealedBundle.pkB,
      pkW: this.workerKeys.publicKeyBase64Url,
      role: 'key-locker',
      peerRole: 'worker',
    };
    const credentials = await unsealWorkerCredentials<ConfidentialSessionCredentials>(
      input.sealedBundle,
      this.workerKeys.privateKey,
      initiatorBinding,
    );
    await this.activateCredentials(credentials, true);
    if (input.pendingCheckpoints?.length) {
      await this.reconcileCheckpoints(input.pendingCheckpoints);
    }
    this.rescheduleIdleTimer();
  }

  private async handleRelayMessage(msg: RelayToWorkerMessage): Promise<void> {
    if (this.shuttingDown) return;
    switch (msg.type) {
      case 'worker_session_token':
        // Reconnect token is retained exclusively in RAM inside `ConfidentialRelayClient`.
        return;
      case 'relay_ready':
        this.workerProxyToken = msg.workerProxyToken;
        this.proxyBaseUrl = msg.proxyBaseUrl;
        this.externalMediaEnabled = msg.externalMediaEnabled === true;
        if (typeof msg.braveApiKey === 'string' && msg.braveApiKey.trim()) {
          this.braveApiKey = msg.braveApiKey.trim();
        }
        if (typeof msg.vapidSecret === 'string' && msg.vapidSecret.trim()) {
          this.vapidSecret = msg.vapidSecret.trim();
        }
        if (typeof msg.keyLockerUrl === 'string' && msg.keyLockerUrl.trim() && !this.keyLockerClient) {
          try {
            const factory = this.options.createKeyLockerClient ?? (baseUrl => new KeyLockerClient({ baseUrl }));
            this.keyLockerClient = factory(msg.keyLockerUrl.trim());
          } catch {
            this.audit('wake_failed', { code: 'INVALID_KEY_LOCKER_URL' });
          }
        }
        if (!this.queueClient && msg.proxyBaseUrl) {
          this.queueClient = createHttpQueueClient({
            baseUrl: msg.proxyBaseUrl,
            sessionId: this.sessionId,
            getToken: () => this.workerProxyToken,
            fetchImpl: this.options.queueFetch ?? fetch,
          });
        }
        this.options.onRelayReady?.({
          workerProxyToken: msg.workerProxyToken,
          proxyBaseUrl: msg.proxyBaseUrl,
          maxSpendMicroUsd: msg.maxSpendMicroUsd,
          leaseExpiresAtMs: msg.leaseExpiresAtMs,
          ...(this.braveApiKey ? { braveApiKey: this.braveApiKey } : {}),
          ...(msg.keyLockerUrl ? { keyLockerUrl: msg.keyLockerUrl } : {}),
          ...(this.vapidSecret ? { vapidSecret: this.vapidSecret } : {}),
          externalMediaEnabled: this.externalMediaEnabled,
        });
        this.audit('relay_ready');
        this.emitStatus(this.ownerDid ? 'active' : 'attesting');
        // Handle interactive `session.seal` arriving before `relay_ready`: initialize WebPush, wake schedule & interactive media reconciliation now.
        if (this.ownerDid && this.coordinator) {
          this.getWebPush();
          if (this.stateSync?.isHydrated()) {
            void this.syncWakeScheduleToRelay();
            this.maybeStartInteractiveMediaReconciliation();
          }
        }
        if (this.pendingWake && !this.ownerDid && !this.wakeInFlight) {
          void this.completeUnattendedWake(this.pendingWake);
        }
        return;
      case 'wake_start':
        await this.handleWakeStart(msg);
        return;
      case 'browser_hello':
      case 'browser_join':
        await this.handleBrowserHandshake(msg);
        return;
      case 'ciphertext_frame': {
        const dev = this.devices.get(msg.deviceId);
        if (!dev) {
          this.audit('relay_rejected_message', { reason: 'unknown_device_channel' });
          return;
        }
        const next = dev.recvChain.then(async () => {
          if (this.shuttingDown || dev.zeroized) return;
          await this.handleChannelFrame(msg.deviceId, msg.frame);
        });
        dev.recvChain = next.catch(() => {});
        await next;
        return;
      }
      case 'device_disconnected':
        this.handleDeviceDisconnected(msg.deviceId, msg.remainingDevices);
        return;
      case 'session_terminated':
        if (!this.hasActiveWork()) {
          void this.initiateShutdown('relay_disconnected');
        }
        return;
      case 'ping':
        this.relayClient?.send({ type: 'pong', v: CONFIDENTIAL_CHANNEL_VERSION, ts: msg.ts });
        return;
      case 'pong':
      case 'error':
        return;
    }
  }

  private async handleWakeStart(msg: Extract<RelayToWorkerMessage, { type: 'wake_start' }>): Promise<void> {
    if (!this.workerKeys || this.ownerDid || this.shuttingDown) return;
    this.pendingWake = { workspaceId: msg.workspaceId, wakeReason: msg.wakeReason };
    this.audit('wake_started', { reason: msg.wakeReason });
    try {
      const { evidence, quoteHash } = await this.buildWorkerEvidence(msg.wakeChallenge, msg.relayPkB);
      this.relayClient?.send({
        type: 'worker_wake_attestation',
        v: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: this.sessionId,
        pkW: this.workerKeys.publicKeyBase64Url,
        quoteHash,
        evidence,
      });
    } catch (err) {
      const code = err instanceof ConfidentialSecurityError ? err.code : 'WAKE_ATTESTATION_FAILED';
      this.audit('wake_failed', { code });
      void this.initiateShutdown('fatal_security_error');
    }
  }

  private async completeUnattendedWake(wake: { workspaceId: string; wakeReason: WakeReason }): Promise<void> {
    if (this.wakeInFlight || this.ownerDid || this.shuttingDown) return;
    this.wakeInFlight = true;
    try {
      const client = this.keyLockerClient;
      if (!client) {
        this.audit('wake_failed', { code: 'KEY_LOCKER_UNAVAILABLE' });
        if (!this.ownerDid && this.devices.size === 0 && !this.bindingInFlight) {
          await this.initiateShutdown('fatal_security_error');
        }
        return;
      }
      const unwrapped = await client.requestWakeUnwrap({
        workspaceId: wake.workspaceId,
        wakeReason: wake.wakeReason,
        buildWorkerEvidence: (challengeB, keyLockerPkB) => this.buildKeyLockerWorkerEvidence(challengeB, keyLockerPkB),
      });
      // Coordinate with any concurrent interactive `session.seal` via the shared binding mutex.
      if (!this.ownerDid && this.bindingInFlight) {
        await this.bindingPromise?.catch(() => {});
      }
      if (this.ownerDid || this.shuttingDown) {
        // An interactive browser bound this VM or shutdown began while wake unwrap was in flight:
        // release the unneeded wake lease (falling back to opaque workspaceId when ownerDid is unset).
        await client
          .releaseLease({
            sessionId: this.sessionId,
            leaseId: unwrapped.leaseId,
            ...(this.ownerDid ? { ownerDid: this.ownerDid } : { workspaceId: wake.workspaceId }),
          })
          .catch(() => {});
        return;
      }
      let releaseBinding!: () => void;
      this.bindingInFlight = true;
      this.bindingPromise = new Promise<void>(resolve => {
        releaseBinding = resolve;
      });
      try {
        const expectedQuoteHash = sha256Hex(decodeBase64Url(unwrapped.workerQuoteBase64Url));
        await this.activateFromWakeGrant({
          sealedBundle: unwrapped.sealedBundle,
          expectedBinding: {
            challengeB: unwrapped.challengeB,
            pkB: unwrapped.keyLockerPkB,
            quoteHash: expectedQuoteHash,
          },
        });
        this.emitStatus('active');
      } finally {
        this.bindingInFlight = false;
        this.bindingPromise = undefined;
        releaseBinding();
        if (this.ownerDid && !this.shuttingDown) {
          this.rescheduleIdleTimer();
        }
      }
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'WAKE_UNWRAP_FAILED';
      this.audit('wake_failed', { code });
      if (
        code === 'LEASE_WATCHDOG_ARM_FAILED' ||
        err instanceof ConfidentialSecurityError ||
        err instanceof QueueKeyMismatchError
      ) {
        await this.initiateShutdown('fatal_security_error');
        return;
      }
      if (TERMINAL_WAKE_ERROR_CODES.has(code) && !this.ownerDid) {
        await this.queueClient
          ?.putWakeSchedule?.({ nextWakeAtMs: null, clientSeq: ++this.wakeScheduleClientSeq })
          .catch(() => {});
      }
      if (!this.ownerDid && this.devices.size === 0 && !this.bindingInFlight) {
        await this.initiateShutdown('unattended_wake_drained');
      }
    } finally {
      this.wakeInFlight = false;
    }
  }

  private computeNextWakeSchedule(): { nextWakeAtMs: number | null; wakeReason?: 'routine' | 'memory.dream' } {
    if (!this.coordinator || !this.ownerDid) return { nextWakeAtMs: null };
    const schedules = this.coordinator.jobs.listSchedules(this.ownerDid);
    let earliestMs: number | null = null;
    let earliestReason: 'routine' | 'memory.dream' | undefined;
    for (const sched of schedules) {
      if (!sched.enabled) continue;
      if (sched.kind !== 'routine.run' && sched.kind !== 'memory.dream') continue;
      const ts = Date.parse(sched.nextRunAt);
      if (!Number.isFinite(ts) || ts <= 0) continue;
      if (earliestMs === null || ts < earliestMs) {
        earliestMs = Math.floor(ts);
        earliestReason = sched.kind === 'memory.dream' ? 'memory.dream' : 'routine';
      }
    }
    return earliestMs !== null ? { nextWakeAtMs: earliestMs, wakeReason: earliestReason } : { nextWakeAtMs: null };
  }

  private async resolveKeyLockerEnrolledForWakeSync(): Promise<boolean | undefined> {
    if (this.keyLockerEnrolled !== undefined) return this.keyLockerEnrolled;
    if (!this.keyLockerClient || !this.ownerDid) return undefined;
    const ownerDid = this.ownerDid;
    const client = this.keyLockerClient;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.shuttingDown && !this.wakeSyncFinalFlush) return undefined;
      try {
        const workerToken = await client.ensureWorkerToken(ownerDid, (challengeB, keyLockerPkB) =>
          this.buildKeyLockerWorkerEvidence(challengeB, keyLockerPkB),
        );
        if (this.keyLockerEnrolled !== undefined) return this.keyLockerEnrolled;
        const startEpoch = this.keyLockerEnrollmentEpoch;
        const status = await client.getOwnerStatus({
          ownerDid,
          workerToken,
        });
        if (this.keyLockerEnrollmentEpoch !== startEpoch) {
          return this.keyLockerEnrolled;
        }
        const enrolled = Boolean(status.enrolled && !status.zeroStorageOptOut);
        if (this.keyLockerEnrolled === undefined) {
          this.keyLockerEnrolled = enrolled;
        }
        return this.keyLockerEnrolled;
      } catch (err) {
        // Retry once on 401 (e.g. cached workerToken evicted after Key Locker HA failover).
        const status = (err as { status?: unknown } | undefined)?.status;
        if (attempt === 0 && status === 401) continue;
        return undefined;
      }
    }
    return undefined;
  }

  /**
   * Sends a sequenced wake-schedule PUT. Invalidates `lastPublishedWakeKey` BEFORE sending so an
   * uncertain/lost response after server commit forces the next sync or clean-shutdown flush to
   * send a fresh correcting `clientSeq` rather than assuming the prior state still holds.
   */
  private async publishWakeSchedule(payload: {
    nextWakeAtMs: number | null;
    wakeReason?: 'routine' | 'memory.dream';
  }): Promise<boolean> {
    if (this.wakeScheduleSuperseded) return true;
    if (!this.queueClient?.putWakeSchedule) return false;
    const key = `${payload.nextWakeAtMs ?? 'none'}:${payload.wakeReason ?? ''}`;
    this.lastPublishedWakeKey = undefined;
    try {
      const res = await this.queueClient.putWakeSchedule({
        ...payload,
        clientSeq: ++this.wakeScheduleClientSeq,
      });
      if (res.ok) {
        this.lastPublishedWakeKey = key;
        return true;
      }
      if (res.status === 409 && res.code === 'STALE_SESSION') {
        this.wakeScheduleSuperseded = true;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async syncWakeScheduleToRelay(options?: { finalFlush?: boolean }): Promise<boolean> {
    const finalFlush = options?.finalFlush === true;
    if (
      this.wakeScheduleSuperseded ||
      !this.queueClient?.putWakeSchedule ||
      !this.ownerDid ||
      (!finalFlush && this.shuttingDown && !this.wakeSyncFinalFlush) ||
      !this.stateSync?.isHydrated()
    ) {
      return true;
    }
    // When Key Locker is disabled on this deployment (`relay_ready` omitted `keyLockerUrl`) and
    // enrollment was never explicitly set, skip wake-schedule syncing without spurious flush warnings.
    if (!this.keyLockerClient && this.keyLockerEnrolled === undefined) {
      return true;
    }
    this.wakeSyncDirty = true;
    if (finalFlush) this.wakeSyncFinalFlush = true;
    if (this.wakeSyncInFlight) {
      return this.wakeSyncInFlight;
    }
    this.wakeSyncInFlight = (async () => {
      let lastAttemptOk = true;
      while (this.wakeSyncDirty && !this.wakeScheduleSuperseded && (!this.shuttingDown || this.wakeSyncFinalFlush)) {
        const isFinal = this.wakeSyncFinalFlush;
        this.wakeSyncDirty = false;
        if (!this.queueClient?.putWakeSchedule || !this.ownerDid || !this.stateSync?.isHydrated()) {
          return lastAttemptOk;
        }
        if (!this.keyLockerClient && this.keyLockerEnrolled === undefined) {
          lastAttemptOk = true;
          continue;
        }
        // Only skip a final-flush Key Locker round-trip when nothing was mutated, no clear is forced, and no wakes exist.
        if (
          this.keyLockerEnrolled === undefined &&
          isFinal &&
          !this.forceClearUnenrolledWake &&
          !this.wakeScheduleMutated &&
          this.computeNextWakeSchedule().nextWakeAtMs === null
        ) {
          lastAttemptOk = true;
          continue;
        }
        const enrolled = await this.resolveKeyLockerEnrolledForWakeSync();
        if (
          this.wakeScheduleSuperseded ||
          (this.shuttingDown && !this.wakeSyncFinalFlush) ||
          !this.coordinator ||
          !this.stateSync?.isHydrated()
        ) {
          return lastAttemptOk;
        }
        if (enrolled === undefined) {
          lastAttemptOk = false;
          continue;
        }
        if (!enrolled) {
          const shouldClear =
            this.forceClearUnenrolledWake ||
            (this.lastPublishedWakeKey !== undefined && this.lastPublishedWakeKey !== 'none:');
          if (!shouldClear) {
            this.lastPublishedWakeKey = 'none:';
            lastAttemptOk = true;
            continue;
          }
          lastAttemptOk = await this.publishWakeSchedule({ nextWakeAtMs: null });
          if (lastAttemptOk) {
            this.forceClearUnenrolledWake = false;
          }
          continue;
        }
        this.forceClearUnenrolledWake = false;
        const next = this.computeNextWakeSchedule();
        const key = `${next.nextWakeAtMs ?? 'none'}:${next.wakeReason ?? ''}`;
        if (key === this.lastPublishedWakeKey) {
          lastAttemptOk = true;
          continue;
        }
        lastAttemptOk = await this.publishWakeSchedule(next);
      }
      return lastAttemptOk && !this.wakeSyncDirty;
    })();
    try {
      return await this.wakeSyncInFlight;
    } finally {
      this.wakeSyncInFlight = undefined;
      this.wakeSyncFinalFlush = false;
    }
  }

  private async handleBrowserHandshake(
    msg: Extract<RelayToWorkerMessage, { type: 'browser_hello' | 'browser_join' }>,
  ): Promise<void> {
    if (!this.workerKeys) return;
    // Pause any short unattended-wake drain timer while a browser handshake / takeover is in progress.
    this.clearIdleTimer();
    const guestTimeSeconds = Math.floor(this.nowMs() / 1000);
    const browserTimeSeconds = Math.floor(msg.clientTimeMs / 1000);
    const clock = checkClockSanity({
      guestTimeSeconds,
      browserTimeSeconds,
      imageBuildTimeSeconds: this.options.manifest.payload.imageBuildTimeSeconds,
      maxSkewSeconds: this.maxClockSkewSeconds,
    });
    if (!clock.ok) {
      this.audit('clock_rejected', { code: clock.code });
      if (clock.code === 'CLOCK_BEFORE_IMAGE_BUILD') {
        this.emitStatus('shutting_down');
        await this.initiateShutdown('fatal_security_error');
      } else {
        this.rescheduleIdleTimer();
      }
      return;
    }

    if (!this.devices.has(msg.deviceId) && this.devices.size >= MAX_ACTIVE_DEVICES) {
      let evicted = false;
      for (const [existingId, existing] of this.devices.entries()) {
        if (!existing.verifiedOwner) {
          existing.zeroized = true;
          existing.channel.zeroize();
          this.devices.delete(existingId);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        this.audit('handshake_failed', { code: 'TOO_MANY_DEVICES' });
        this.rescheduleIdleTimer();
        return;
      }
    }

    try {
      const { evidence, quoteHash } = await this.buildWorkerEvidence(msg.challengeB, msg.pkB, guestTimeSeconds);

      const binding: ConfidentialChannelBinding = {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: this.sessionId,
        quoteHash,
        challengeB: msg.challengeB,
        pkB: msg.pkB,
        pkW: this.workerKeys.publicKeyBase64Url,
        role: 'worker',
        peerRole: 'browser',
      };
      const channel = await createConfidentialChannel({
        binding,
        localPrivateKey: this.workerKeys.privateKey,
        isInitiator: false,
      });
      const prev = this.devices.get(msg.deviceId);
      if (prev) {
        prev.zeroized = true;
        prev.channel.zeroize();
      } else if (this.devices.size >= MAX_ACTIVE_DEVICES) {
        channel.zeroize();
        this.audit('handshake_failed', { code: 'TOO_MANY_DEVICES' });
        this.rescheduleIdleTimer();
        return;
      }
      this.devices.set(msg.deviceId, {
        deviceId: msg.deviceId,
        isInitial: msg.type === 'browser_hello' && !this.ownerDid,
        binding,
        channel,
        verifiedOwner: false,
        zeroized: false,
        sendChain: Promise.resolve(),
        recvChain: Promise.resolve(),
      });
      // Exact strict envelope matching `private-api/src/contracts.ts` (zero unknown keys!).
      this.relayClient?.send({
        type: 'worker_attestation',
        v: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: this.sessionId,
        deviceId: msg.deviceId,
        pkW: this.workerKeys.publicKeyBase64Url,
        quoteHash,
        evidence,
      });
      this.audit('handshake_ok');
    } catch (err) {
      const rawCode = (err as { code?: unknown } | undefined)?.code;
      const code = typeof rawCode === 'string' && /^[A-Z0-9_]{1,48}$/.test(rawCode) ? rawCode : 'HANDSHAKE_FAILED';
      this.audit('handshake_failed', { code });
      this.rescheduleIdleTimer();
    }
  }

  private async handleChannelFrame(
    deviceId: string,
    frame: Extract<RelayToWorkerMessage, { type: 'ciphertext_frame' }>['frame'],
  ): Promise<void> {
    const dev = this.devices.get(deviceId);
    if (!dev) {
      this.audit('relay_rejected_message', { reason: 'unknown_device_channel' });
      return;
    }
    let opened: { type: string; payload: unknown };
    try {
      opened = await dev.channel.openFrame(frame);
    } catch (err) {
      this.audit('handshake_failed', {
        code: err instanceof ConfidentialSecurityError ? err.code : 'FRAME_REJECTED',
      });
      return;
    }

    if (opened.type === 'confirm') {
      const payload = (opened.payload ?? {}) as { confirmTag?: string; tag?: string };
      const usesBrowserShape = typeof payload.confirmTag === 'string';
      const receivedTag = usesBrowserShape ? payload.confirmTag! : (payload.tag ?? '');
      const valid = await dev.channel.verifyConfirmTag(receivedTag);
      if (!valid) {
        this.audit('handshake_failed', { code: 'CONFIRM_TAG_MISMATCH' });
        dev.zeroized = true;
        dev.channel.zeroize();
        this.devices.delete(deviceId);
        this.rescheduleIdleTimer();
        return;
      }
      const ownTag = await dev.channel.confirmTag();
      if (usesBrowserShape) {
        await this.sendToDevice(dev, 'confirm', { confirmTag: ownTag });
      } else {
        await this.sendToDevice(dev, 'confirm_ok', { tag: ownTag });
      }
      return;
    }

    if (opened.type === 'seal_credentials' || opened.type === 'session.seal') {
      const isBrowserSeal = opened.type === 'session.seal';
      const sealPayload = (opened.payload ?? {}) as {
        envelope?: Parameters<typeof unsealWorkerCredentials>[0];
        requestId?: string;
      };
      const requestId = typeof sealPayload.requestId === 'string' ? sealPayload.requestId : '';
      const envelope = (isBrowserSeal ? sealPayload.envelope : opened.payload) as Parameters<
        typeof unsealWorkerCredentials
      >[0];
      if (this.bindingInFlight) {
        await this.bindingPromise?.catch(() => {});
        if (this.shuttingDown) return;
      }
      const isReseal = Boolean(this.ownerDid);
      let releaseBinding: (() => void) | undefined;
      if (!isReseal) {
        this.bindingInFlight = true;
        this.bindingPromise = new Promise<void>(resolve => {
          releaseBinding = resolve;
        });
      }
      try {
        // Match the browser initiator's role/peerRole perspective verified by `@briand/shared/confidential-channel`.
        const expectedInitiatorBinding: ConfidentialChannelBinding = {
          ...dev.binding,
          role: dev.binding.peerRole,
          peerRole: dev.binding.role,
        };
        const rawCreds = await unsealWorkerCredentials<
          Partial<ConfidentialSessionCredentials> & {
            userKey?: { keyId?: string; kUser?: string };
            keyLockerOptOut?: boolean;
          }
        >(envelope, this.workerKeys!.privateKey, expectedInitiatorBinding);
        const kUser = rawCreds.kUser ?? rawCreds.userKey?.kUser ?? '';
        const keyId = rawCreds.keyId ?? rawCreds.userKey?.keyId ?? '';
        const credentials: ConfidentialSessionCredentials = {
          ownerDid: rawCreds.ownerDid ?? '',
          workspaceId: rawCreds.workspaceId,
          grantGeneration: rawCreds.grantGeneration ?? 1,
          allowedProtocols: resolveRequestedModules(rawCreds.allowedProtocols, rawCreds.delegatedDwnSession),
          delegatedDwnSession: rawCreds.delegatedDwnSession ?? {},
          kUser,
          keyId,
          peerTimeSeconds: rawCreds.peerTimeSeconds ?? Math.floor(this.nowMs() / 1000),
          wake: rawCreds.wake,
          pendingCheckpoints: rawCreds.pendingCheckpoints,
        };
        const auth = await this.authorizeDeviceSession({
          mode: isReseal ? 'reseal' : 'initial_bind',
          dev,
          ownerDid: credentials.ownerDid,
          peerTimeSeconds: credentials.peerTimeSeconds,
          delegatedDwnSession: credentials.delegatedDwnSession,
          allowedProtocols: credentials.allowedProtocols,
          grantGeneration: credentials.grantGeneration,
          keyId: credentials.keyId,
          kUser: credentials.kUser,
        });
        if (!auth.ok) {
          const isTransient = auth.code === 'DWN_UNAVAILABLE' || auth.status >= 500;
          this.audit(isReseal ? 'join_revoked' : 'handshake_failed', { code: auth.code });
          if (isBrowserSeal) {
            await this.sendToDevice(dev, 'rpc.response', {
              requestId,
              status: auth.status,
              body: { code: auth.code, error: auth.message },
            });
          } else {
            await this.sendToDevice(dev, 'error', { code: auth.code, message: auth.message });
          }
          dev.zeroized = true;
          dev.channel.zeroize();
          this.devices.delete(deviceId);
          if (!isReseal && !isTransient) {
            await this.initiateShutdown('fatal_security_error');
          } else if (!this.shuttingDown) {
            this.rescheduleIdleTimer();
          }
          return;
        }
        if (isReseal) {
          auth.kUserBytes.fill(0);
          const hasNewModules = auth.verifiedModules.some(m => !this.currentModules.has(m));
          const upgradingFromUnattended = this.isUnattendedWake;
          let modules = [...(this.currentModules.size ? this.currentModules : auth.verifiedModules)];
          if (
            this.dwnBackend?.refreshSession &&
            (upgradingFromUnattended || credentials.grantGeneration > this.currentGrantGen || hasNewModules)
          ) {
            const refreshed = await this.dwnBackend.refreshSession({
              ...credentials,
              allowedProtocols: auth.verifiedModules,
            });
            this.currentGrantGen = Math.max(this.currentGrantGen + 1, credentials.grantGeneration);
            this.currentModules = new Set(refreshed.modules);
            modules = [...refreshed.modules];
          }
          if (upgradingFromUnattended) {
            this.isUnattendedWake = false;
            this.unattendedWakeReason = undefined;
            this.servedMcpInWake = false;
            // Interactive browser delegate now owns this VM: release the Key Locker wake lease cleanly
            // so purging/opting-out Key Locker in Settings never kills this active interactive session.
            await this.releaseKeyLockerLeaseOnInteractiveTakeover();
            this.maybeStartInteractiveMediaReconciliation();
          }
          dev.verifiedOwner = true;
          dev.delegateDid = auth.delegateDid;
          this.openDevices = Math.max(this.openDevices, this.verifiedDeviceCount());
          this.clearIdleTimer();
          this.emitStatus('active');
          this.audit('join_accepted');
          if (isBrowserSeal) {
            await this.sendToDevice(dev, 'session.ready', {
              requestId,
              ready: true,
              modules,
              keyId: this.keyId,
              workspaceId: this.opaqueWorkspaceId,
              keyLockerOptOut: Boolean(rawCreds.keyLockerOptOut),
            });
          } else {
            await this.sendToDevice(dev, 'credentials_ready', {
              ok: true,
              keyId: this.keyId,
              workspaceId: this.opaqueWorkspaceId,
            });
          }
          if (credentials.pendingCheckpoints?.length) {
            const outcomes = await this.reconcileCheckpoints(credentials.pendingCheckpoints);
            await this.sendToDevice(dev, 'checkpoint_reconciled', { outcomes });
          }
          this.rescheduleIdleTimer();
          return;
        }
        await this.activateCredentials(
          { ...credentials, allowedProtocols: auth.verifiedModules },
          false,
          auth.backend,
          auth.kUserBytes,
        );
        dev.verifiedOwner = true;
        dev.delegateDid = auth.delegateDid;
        this.openDevices = Math.max(this.openDevices, 1);
        this.clearIdleTimer();
        this.emitStatus('active');
        if (isBrowserSeal) {
          const modules = this.options.getAuthorizedModules
            ? [...(await this.options.getAuthorizedModules())]
            : [...auth.verifiedModules];
          await this.sendToDevice(dev, 'session.ready', {
            requestId,
            ready: true,
            modules,
            keyId: this.keyId,
            workspaceId: this.opaqueWorkspaceId,
            keyLockerOptOut: Boolean(rawCreds.keyLockerOptOut),
          });
        } else {
          await this.sendToDevice(dev, 'credentials_ready', {
            ok: true,
            keyId: this.keyId,
            workspaceId: this.opaqueWorkspaceId,
          });
        }
        if (credentials.pendingCheckpoints?.length) {
          const outcomes = await this.reconcileCheckpoints(credentials.pendingCheckpoints);
          await this.sendToDevice(dev, 'checkpoint_reconciled', { outcomes });
        }
        this.rescheduleIdleTimer();
      } catch (err) {
        const isSecurityError = err instanceof ConfidentialSecurityError || err instanceof QueueKeyMismatchError;
        const status = isSecurityError ? (err instanceof ConfidentialSecurityError ? err.status : 403) : 503;
        const code =
          err instanceof ConfidentialSecurityError
            ? err.code
            : err instanceof QueueKeyMismatchError
              ? 'KEY_ID_MISMATCH'
              : 'TRANSIENT_SESSION_ERROR';
        this.audit('handshake_failed', { code });
        if (isBrowserSeal) {
          await this.sendToDevice(dev, 'rpc.response', {
            requestId,
            status,
            body: {
              code,
              error: isSecurityError
                ? 'Could not verify session credentials.'
                : 'Session initialization failed transiently. Please retry.',
            },
          });
        } else {
          await this.sendToDevice(dev, 'error', {
            code,
            message: isSecurityError
              ? 'Could not verify session credentials.'
              : 'Session initialization failed transiently. Please retry.',
          });
        }
        dev.zeroized = true;
        dev.channel.zeroize();
        this.devices.delete(deviceId);
        if (!isReseal && isSecurityError) {
          await this.initiateShutdown('fatal_security_error');
        } else if (!this.shuttingDown) {
          this.rescheduleIdleTimer();
        }
      } finally {
        if (releaseBinding) {
          this.bindingInFlight = false;
          this.bindingPromise = undefined;
          releaseBinding();
          if (this.ownerDid && !this.shuttingDown) {
            this.rescheduleIdleTimer();
          }
        }
      }
      return;
    }

    if (opened.type === 'device_join') {
      const proof = (opened.payload ?? {}) as DeviceJoinProof;
      const reqIdField = typeof proof.requestId === 'string' && proof.requestId ? { requestId: proof.requestId } : {};
      if (this.bindingInFlight) {
        await this.bindingPromise?.catch(() => {});
        if (this.shuttingDown) return;
      }
      if (!this.ownerDid || !this.dwnBackend) {
        await this.sendToDevice(dev, 'join_rejected', { code: 'WORKER_NOT_READY', ...reqIdField });
        this.rescheduleIdleTimer();
        return;
      }
      const requestedModules = resolveRequestedModules(proof.allowedProtocols, proof.delegatedDwnSession);
      const auth = await this.authorizeDeviceSession({
        mode: 'device_join',
        dev,
        ownerDid: proof.ownerDid,
        peerTimeSeconds: proof.peerTimeSeconds,
        delegateDid: proof.delegateDid,
        delegatedDwnSession: proof.delegatedDwnSession ?? {},
        allowedProtocols: requestedModules,
        grantGeneration: this.currentGrantGen || 1,
        keyId: proof.keyId,
        kUserProof: proof.kUserProof,
      });
      if (!auth.ok) {
        this.audit(auth.code.includes('CLOCK') ? 'clock_rejected' : 'join_revoked', { code: auth.code });
        await this.sendToDevice(dev, 'join_rejected', {
          code: auth.code,
          message: auth.message,
          ...reqIdField,
        });
        dev.zeroized = true;
        dev.channel.zeroize();
        this.devices.delete(deviceId);
        this.rescheduleIdleTimer();
        return;
      }
      let modules = [...(this.currentModules.size ? this.currentModules : auth.verifiedModules)];
      const hasNewModules = auth.verifiedModules.some(m => !this.currentModules.has(m));
      const upgradingFromUnattended =
        this.isUnattendedWake &&
        Boolean(proof.delegatedDwnSession && Object.keys(proof.delegatedDwnSession).length > 0);
      if (
        (upgradingFromUnattended || hasNewModules) &&
        this.dwnBackend.refreshSession &&
        this.kUserBytes &&
        this.keyId
      ) {
        try {
          const refreshed = await this.dwnBackend.refreshSession({
            ownerDid: this.ownerDid,
            workspaceId: this.opaqueWorkspaceId,
            grantGeneration: this.currentGrantGen + 1,
            allowedProtocols: auth.verifiedModules,
            delegatedDwnSession: proof.delegatedDwnSession ?? {},
            kUser: encodeBase64Url(this.kUserBytes),
            keyId: this.keyId,
            peerTimeSeconds: proof.peerTimeSeconds,
          });
          this.currentGrantGen += 1;
          this.currentModules = new Set(refreshed.modules);
          modules = [...refreshed.modules];
          if (upgradingFromUnattended) {
            this.isUnattendedWake = false;
            this.unattendedWakeReason = undefined;
            this.servedMcpInWake = false;
            await this.releaseKeyLockerLeaseOnInteractiveTakeover();
            this.maybeStartInteractiveMediaReconciliation();
          }
        } catch (err) {
          const code = err instanceof ConfidentialSecurityError ? err.code : 'REFRESH_FAILED';
          this.audit('join_revoked', { code });
          await this.sendToDevice(dev, 'join_rejected', { ok: false, code, ...reqIdField });
          dev.zeroized = true;
          dev.channel.zeroize();
          this.devices.delete(deviceId);
          this.rescheduleIdleTimer();
          return;
        }
      } else if (this.options.getAuthorizedModules) {
        modules = [...(await this.options.getAuthorizedModules())];
      }
      dev.verifiedOwner = true;
      dev.delegateDid = auth.delegateDid;
      this.openDevices = Math.max(this.openDevices, this.verifiedDeviceCount());
      this.clearIdleTimer();
      this.audit('join_accepted');
      await this.sendToDevice(dev, 'join_accepted', {
        ok: true,
        keyId: this.keyId,
        workspaceId: this.opaqueWorkspaceId,
        modules,
        ...reqIdField,
      });
      this.rescheduleIdleTimer();
      return;
    }

    // All subsequent commands strictly require a verified owner channel.
    if (!dev.verifiedOwner || !this.workspace || !this.kUserBytes || !this.keyId) {
      await this.sendToDevice(dev, 'error', { code: 'UNAUTHENTICATED_CHANNEL' });
      return;
    }

    this.clearIdleTimer();
    if (opened.type === 'session.refresh_grants') {
      const payload = (opened.payload ?? {}) as {
        envelope?: Parameters<typeof unsealWorkerCredentials>[0];
        requestId?: string;
      };
      const requestId = typeof payload.requestId === 'string' ? payload.requestId : '';
      try {
        const expectedInitiatorBinding: ConfidentialChannelBinding = {
          ...dev.binding,
          role: dev.binding.peerRole,
          peerRole: dev.binding.role,
        };
        const rawCreds = await unsealWorkerCredentials<
          Partial<ConfidentialSessionCredentials> & {
            userKey?: { keyId?: string; kUser?: string };
            keyLockerOptOut?: boolean;
          }
        >(payload.envelope!, this.workerKeys!.privateKey, expectedInitiatorBinding);
        const credentials: ConfidentialSessionCredentials = {
          ownerDid: rawCreds.ownerDid ?? '',
          workspaceId: rawCreds.workspaceId,
          grantGeneration: rawCreds.grantGeneration ?? this.currentGrantGen + 1,
          allowedProtocols: resolveRequestedModules(rawCreds.allowedProtocols, rawCreds.delegatedDwnSession),
          delegatedDwnSession: rawCreds.delegatedDwnSession ?? {},
          kUser: rawCreds.kUser ?? rawCreds.userKey?.kUser ?? '',
          keyId: rawCreds.keyId ?? rawCreds.userKey?.keyId ?? '',
          peerTimeSeconds: rawCreds.peerTimeSeconds ?? Math.floor(this.nowMs() / 1000),
        };
        const auth = await this.authorizeDeviceSession({
          mode: 'refresh_grants',
          dev,
          ownerDid: credentials.ownerDid,
          peerTimeSeconds: credentials.peerTimeSeconds,
          delegatedDwnSession: credentials.delegatedDwnSession,
          allowedProtocols: credentials.allowedProtocols,
          grantGeneration: credentials.grantGeneration,
          keyId: credentials.keyId,
          kUser: credentials.kUser,
        });
        if (!auth.ok) {
          this.audit('join_revoked', { code: auth.code });
          await this.sendToDevice(dev, 'rpc.response', {
            requestId,
            status: auth.status,
            body: { code: auth.code, error: auth.message },
          });
          this.rescheduleIdleTimer();
          return;
        }
        auth.kUserBytes.fill(0);
        const refreshed = this.dwnBackend?.refreshSession
          ? await this.dwnBackend.refreshSession({ ...credentials, allowedProtocols: auth.verifiedModules })
          : { modules: auth.verifiedModules };
        const wasUnattended = this.isUnattendedWake;
        this.currentGrantGen = Math.max(this.currentGrantGen + 1, credentials.grantGeneration);
        this.currentModules = new Set(refreshed.modules);
        this.isUnattendedWake = false;
        if (wasUnattended) {
          this.unattendedWakeReason = undefined;
          this.servedMcpInWake = false;
          await this.releaseKeyLockerLeaseOnInteractiveTakeover();
          this.maybeStartInteractiveMediaReconciliation();
        }
        dev.delegateDid = auth.delegateDid;
        this.audit('join_accepted');
        await this.sendToDevice(dev, 'session.ready', {
          requestId,
          ready: true,
          modules: [...refreshed.modules],
          keyId: this.keyId,
          workspaceId: this.opaqueWorkspaceId,
          keyLockerOptOut: Boolean(rawCreds.keyLockerOptOut),
        });
      } catch (err) {
        const code = err instanceof ConfidentialSecurityError ? err.code : 'REFRESH_REJECTED';
        await this.sendToDevice(dev, 'rpc.response', {
          requestId,
          status: 403,
          body: { code, error: 'Could not refresh session permissions.' },
        });
      }
      this.rescheduleIdleTimer();
      return;
    }

    if (opened.type === 'rpc.request') {
      void this.dispatchEncryptedRpc(dev, opened.payload as EncryptedRpcRequest).catch(() => {});
    } else if (opened.type === 'rpc.request.chunk') {
      await this.handleRpcRequestChunk(dev, opened.payload as Record<string, unknown>);
    } else if (opened.type === 'rpc.cancel') {
      this.handleRpcCancel(dev, opened.payload as { requestId?: unknown });
    } else if (opened.type === 'reconcile_checkpoints') {
      const { envelopes } = opened.payload as { envelopes: EncryptedQueueEnvelope[] };
      const outcomes = await this.reconcileCheckpoints(envelopes ?? []);
      await this.sendToDevice(dev, 'checkpoint_reconciled', { outcomes });
    } else if (opened.type === 'owner_purge') {
      await this.handleOwnerPurge();
    } else if (opened.type === 'ping') {
      await this.sendToDevice(dev, 'pong', { ts: this.nowMs() });
    } else {
      await this.sendToDevice(dev, 'error', { code: 'UNKNOWN_COMMAND' });
    }
    this.rescheduleIdleTimer();
  }

  private async authorizeDeviceSession(input: {
    mode: 'initial_bind' | 'reseal' | 'device_join' | 'refresh_grants';
    dev: ActiveDeviceSession;
    ownerDid: string;
    peerTimeSeconds: number;
    delegateDid?: string;
    delegatedDwnSession: Record<string, unknown>;
    allowedProtocols: string[];
    grantGeneration: number;
    keyId: string;
    kUser?: string;
    kUserProof?: string;
  }): Promise<
    | {
        ok: true;
        delegateDid: string;
        kUserBytes: Uint8Array;
        keyId: string;
        verifiedModules: string[];
        backend: ConfidentialDwnBackend;
      }
    | { ok: false; status: number; code: string; message: string }
  > {
    const clock = checkClockSanity({
      guestTimeSeconds: Math.floor(this.nowMs() / 1000),
      browserTimeSeconds: input.peerTimeSeconds,
      imageBuildTimeSeconds: this.options.manifest.payload.imageBuildTimeSeconds,
      maxSkewSeconds: this.maxClockSkewSeconds,
    });
    if (!clock.ok) {
      return { ok: false, status: 403, code: clock.code, message: clock.userMessage };
    }
    if (!input.ownerDid?.startsWith('did:')) {
      return { ok: false, status: 403, code: 'INVALID_OWNER', message: 'Invalid ownerDid.' };
    }
    if (this.ownerDid && input.ownerDid !== this.ownerDid) {
      return input.mode === 'reseal'
        ? { ok: false, status: 409, code: 'ALREADY_BOUND', message: 'Worker already bound to an account.' }
        : { ok: false, status: 403, code: 'WRONG_OWNER', message: 'Session belongs to a different account.' };
    }
    const extractedDelegateDid = extractDelegateDidFromSession(input.delegatedDwnSession);
    if (!extractedDelegateDid) {
      return {
        ok: false,
        status: 403,
        code: 'INVALID_DELEGATE',
        message: 'Delegated DWN session missing delegatePortableDid.',
      };
    }
    if (input.delegateDid && input.delegateDid !== extractedDelegateDid) {
      return { ok: false, status: 403, code: 'DELEGATE_MISMATCH', message: 'Delegate DID does not match session.' };
    }

    let kUserBytes: Uint8Array;
    let resolvedKeyId: string;
    if (input.mode === 'device_join') {
      if (!this.kUserBytes || !this.keyId || input.keyId !== this.keyId) {
        return { ok: false, status: 403, code: 'KEY_ID_MISMATCH', message: 'Session key does not match bound worker.' };
      }
      const validProof = await verifyDeviceJoinKUserProof(
        this.kUserBytes,
        {
          sessionId: this.sessionId,
          deviceId: input.dev.deviceId,
          challengeB: input.dev.binding.challengeB,
          pkB: input.dev.binding.pkB,
          pkW: input.dev.binding.pkW,
          delegateDid: extractedDelegateDid,
        },
        input.kUserProof ?? '',
      );
      if (!validProof) {
        return { ok: false, status: 403, code: 'INVALID_JOIN_PROOF', message: 'Device join K_user proof rejected.' };
      }
      kUserBytes = this.kUserBytes;
      resolvedKeyId = this.keyId;
    } else {
      try {
        kUserBytes = decodeBase64Url(input.kUser ?? '');
      } catch {
        return { ok: false, status: 403, code: 'INVALID_KEY', message: 'Invalid workspace key encoding.' };
      }
      if (kUserBytes.byteLength !== 32) {
        kUserBytes.fill(0);
        return { ok: false, status: 403, code: 'INVALID_KEY', message: 'Workspace key must be 32 bytes.' };
      }
      resolvedKeyId = await deriveUserKeyId(kUserBytes);
      if (input.keyId !== resolvedKeyId || (this.keyId && resolvedKeyId !== this.keyId)) {
        kUserBytes.fill(0);
        return { ok: false, status: 403, code: 'KEY_ID_MISMATCH', message: 'Session key does not match bound worker.' };
      }
    }

    const requestedModules = resolveRequestedModules(input.allowedProtocols, input.delegatedDwnSession);
    if (!requestedModules.includes(BRIAND_PRIVATE_PROTOCOL_URI)) {
      if (input.mode !== 'device_join') kUserBytes.fill(0);
      return {
        ok: false,
        status: 403,
        code: 'PRIVATE_VAULT_SCOPE_REQUIRED',
        message: 'Delegate must authorize briand-private/v1.',
      };
    }

    const backend =
      this.dwnBackend ??
      this.options.dwnBackend ??
      (this.options.acquireEnboxHandle
        ? createRamBackgroundDwnBackend({
            ownerDid: input.ownerDid,
            workDir: this.options.workDir,
            acquire: this.options.acquireEnboxHandle,
            verifyDeviceDelegate: async () => ({ valid: false, reason: 'unreachable' }),
            probeRecordVersion: async () => ({ status: 'unreachable' }),
          })
        : undefined);
    if (!backend) {
      if (input.mode !== 'device_join') kUserBytes.fill(0);
      return {
        ok: false,
        status: 500,
        code: 'DWN_BACKEND_MISSING',
        message: 'No confidential DWN backend configured.',
      };
    }

    let check: DwnRevocationCheckResult;
    try {
      check = await backend.verifyDeviceDelegate({
        deviceId: input.dev.deviceId,
        ownerDid: input.ownerDid,
        delegateDid: extractedDelegateDid,
        delegatedDwnSession: input.delegatedDwnSession,
        allowedProtocols: requestedModules,
        peerTimeSeconds: input.peerTimeSeconds,
        keyId: resolvedKeyId,
        kUserProof: '',
      });
    } catch {
      check = { valid: false, reason: 'unreachable' };
    }
    if (!check.valid) {
      if (input.mode !== 'device_join') kUserBytes.fill(0);
      const code =
        check.reason === 'unreachable'
          ? 'DWN_UNAVAILABLE'
          : check.reason === 'missing_private_scope'
            ? 'PRIVATE_VAULT_SCOPE_REQUIRED'
            : check.reason === 'wrong_owner'
              ? 'WRONG_OWNER'
              : 'DEVICE_REVOKED';
      return {
        ok: false,
        status: check.reason === 'unreachable' ? 503 : 403,
        code,
        message:
          check.reason === 'unreachable'
            ? 'Could not reach your Enbox Node right now. Please try again.'
            : 'Could not verify session delegate.',
      };
    }
    const verifiedModules = check.modules?.length ? [...new Set(check.modules)] : requestedModules;
    if (!verifiedModules.includes(BRIAND_PRIVATE_PROTOCOL_URI)) {
      if (input.mode !== 'device_join') kUserBytes.fill(0);
      return {
        ok: false,
        status: 403,
        code: 'PRIVATE_VAULT_SCOPE_REQUIRED',
        message: 'Delegate must authorize briand-private/v1.',
      };
    }
    return {
      ok: true,
      delegateDid: extractedDelegateDid,
      kUserBytes,
      keyId: resolvedKeyId,
      verifiedModules,
      backend,
    };
  }

  private handleRpcCancel(dev: ActiveDeviceSession, payload: { requestId?: unknown } | undefined): void {
    const requestId = payload?.requestId;
    if (!isValidRpcRequestId(requestId)) return;
    const key = `${dev.deviceId}\0${requestId}`;
    const pendingChunk = this.pendingRpcChunks.get(key);
    if (pendingChunk) {
      clearTimeout(pendingChunk.timer);
      this.pendingRpcChunks.delete(key);
    }
    const inFlight = this.inFlightRpcs.get(key);
    if (inFlight) {
      this.inFlightRpcs.delete(key);
      inFlight.controller.abort();
    }
  }

  private async dispatchEncryptedRpc(dev: ActiveDeviceSession, rpcReq: EncryptedRpcRequest): Promise<void> {
    if (
      dev.zeroized ||
      this.shuttingDown ||
      !isValidRpcRequestId(rpcReq?.requestId) ||
      typeof rpcReq?.path !== 'string'
    ) {
      return;
    }
    const key = `${dev.deviceId}\0${rpcReq.requestId}`;
    const existing = this.inFlightRpcs.get(key);
    if (existing) {
      this.inFlightRpcs.delete(key);
      existing.controller.abort();
    } else if (this.inFlightRpcs.size >= MAX_IN_FLIGHT_RPCS) {
      await this.sendRpcResponse(dev, {
        requestId: rpcReq.requestId,
        status: 429,
        body: { code: 'TOO_MANY_CONCURRENT_RPCS', error: 'Too many concurrent requests.' },
      });
      return;
    }
    const controller = new AbortController();
    this.inFlightRpcs.set(key, { deviceId: dev.deviceId, path: rpcReq.path ?? '', controller });
    this.clearIdleTimer();
    try {
      if (this.stateSync && STATE_SYNC_RPC_PATH_RE.test(rpcReq.path)) {
        const hydrated = await this.stateSync.ensureHydrated();
        if (controller.signal.aborted || dev.zeroized || this.shuttingDown) return;
        if (!hydrated) {
          await this.sendRpcResponse(
            dev,
            {
              requestId: rpcReq.requestId,
              status: 503,
              body: {
                code: 'STATE_SYNC_UNHYDRATED',
                error: 'Could not load your saved settings from your Enbox Node yet. Please try again in a moment.',
              },
            },
            controller.signal,
          );
          return;
        }
        const method = (rpcReq.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
          const domain = stateSyncDomainForRpcPath(rpcReq.path);
          if (domain && this.stateSync.isDomainBlocked(domain)) {
            await this.sendRpcResponse(
              dev,
              {
                requestId: rpcReq.requestId,
                status: 409,
                body: {
                  code: 'STATE_SYNC_SCHEMA_UNSUPPORTED',
                  error:
                    'Your saved settings use a newer or unreadable format. Update Private Briand before changing them.',
                },
              },
              controller.signal,
            );
            return;
          }
        }
      }
      let response: EncryptedRpcResponse;
      if (this.options.onEncryptedRpc) {
        try {
          response = await this.options.onEncryptedRpc(rpcReq, controller.signal);
        } catch (err) {
          if (controller.signal.aborted || dev.zeroized || this.shuttingDown) return;
          if (err instanceof EntitlementError) {
            response = {
              requestId: rpcReq.requestId,
              status: err.status,
              body: {
                error: err.message,
                message: err.message,
                code: err.code,
                ...(err.bucket ? { bucket: err.bucket } : {}),
                ...(err.resetsAt ? { resetsAt: err.resetsAt } : {}),
              },
            };
          } else {
            response = {
              requestId: rpcReq.requestId,
              status: err instanceof ConfidentialSecurityError ? err.status : 500,
              body: {
                error: err instanceof ConfidentialSecurityError ? err.message : 'Internal worker request failed.',
                code: err instanceof ConfidentialSecurityError ? err.code : 'WORKER_RPC_FAILED',
              },
            };
          }
        }
      } else {
        response = {
          requestId: rpcReq.requestId,
          status: 404,
          body: { error: 'Not found.', code: 'RPC_ROUTE_UNAVAILABLE' },
        };
      }
      if (controller.signal.aborted || dev.zeroized || this.shuttingDown) return;
      await this.sendRpcResponse(dev, response, controller.signal);
    } finally {
      if (this.inFlightRpcs.get(key)?.controller === controller) {
        this.inFlightRpcs.delete(key);
      }
      this.rescheduleIdleTimer();
    }
  }

  private async sendRpcResponse(
    dev: ActiveDeviceSession,
    response: EncryptedRpcResponse,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted || dev.zeroized || this.shuttingDown) return;
    const serialized = JSON.stringify(response);
    const serializedBytes = Buffer.byteLength(serialized, 'utf8');
    if (serializedBytes > MAX_RPC_REASSEMBLED_BYTES) {
      if (signal?.aborted || dev.zeroized || this.shuttingDown) return;
      await this.sendToDevice(dev, 'rpc.response', {
        requestId: response.requestId,
        status: 413,
        body: { code: 'RESPONSE_TOO_LARGE', error: 'Response exceeded maximum encrypted channel size.' },
      });
      return;
    }
    if (serializedBytes <= RPC_CHUNK_PLAINTEXT_BYTES) {
      if (signal?.aborted || dev.zeroized || this.shuttingDown) return;
      await this.sendToDevice(dev, 'rpc.response', response);
      return;
    }
    const chunks = splitUtf8Chunks(serialized, RPC_CHUNK_PLAINTEXT_BYTES);
    for (let i = 0; i < chunks.length; i += 1) {
      if (signal?.aborted || dev.zeroized || this.shuttingDown) return;
      await this.sendToDevice(dev, 'rpc.response.chunk', {
        requestId: response.requestId,
        chunkIndex: i,
        totalChunks: chunks.length,
        data: chunks[i],
      });
    }
  }

  private async handleRpcRequestChunk(dev: ActiveDeviceSession, payload: Record<string, unknown>): Promise<void> {
    const requestId = isValidRpcRequestId(payload?.requestId) ? payload.requestId : '';
    const chunkIndex = payload?.chunkIndex;
    const totalChunks = payload?.totalChunks;
    const data = payload?.data;
    if (
      !requestId ||
      typeof chunkIndex !== 'number' ||
      !Number.isInteger(chunkIndex) ||
      typeof totalChunks !== 'number' ||
      !Number.isInteger(totalChunks) ||
      totalChunks < 1 ||
      totalChunks > MAX_RPC_TOTAL_CHUNKS ||
      chunkIndex < 0 ||
      chunkIndex >= totalChunks ||
      typeof data !== 'string'
    ) {
      await this.sendToDevice(dev, 'rpc.response', {
        requestId,
        status: 400,
        body: { code: 'INVALID_RPC_CHUNK', error: 'Invalid chunked RPC request frame.' },
      });
      return;
    }
    const key = `${dev.deviceId}\0${requestId}`;
    let entry = this.pendingRpcChunks.get(key);
    const dataBytes = Buffer.byteLength(data, 'utf8');
    if (!entry) {
      if (this.pendingRpcChunks.size >= MAX_PENDING_RPC_CHUNKS) {
        await this.sendToDevice(dev, 'rpc.response', {
          requestId,
          status: 429,
          body: { code: 'TOO_MANY_RPC_CHUNKS', error: 'Too many pending chunked requests.' },
        });
        return;
      }
      if (dataBytes > MAX_RPC_REASSEMBLED_BYTES) {
        await this.sendToDevice(dev, 'rpc.response', {
          requestId,
          status: 413,
          body: { code: 'RPC_TOO_LARGE', error: 'Chunked RPC request exceeded maximum size.' },
        });
        return;
      }
      const timer = setTimeout(() => {
        this.pendingRpcChunks.delete(key);
      }, RPC_CHUNK_TIMEOUT_MS);
      timer.unref?.();
      entry = {
        deviceId: dev.deviceId,
        totalChunks,
        chunks: new Array<string | undefined>(totalChunks),
        received: 0,
        bytes: 0,
        timer,
      };
      this.pendingRpcChunks.set(key, entry);
    }
    if (
      entry.deviceId !== dev.deviceId ||
      entry.totalChunks !== totalChunks ||
      entry.chunks[chunkIndex] !== undefined
    ) {
      clearTimeout(entry.timer);
      this.pendingRpcChunks.delete(key);
      await this.sendToDevice(dev, 'rpc.response', {
        requestId,
        status: 400,
        body: { code: 'INVALID_RPC_CHUNK', error: 'Inconsistent chunked RPC request frame.' },
      });
      return;
    }
    if (entry.bytes + dataBytes > MAX_RPC_REASSEMBLED_BYTES) {
      clearTimeout(entry.timer);
      this.pendingRpcChunks.delete(key);
      await this.sendToDevice(dev, 'rpc.response', {
        requestId,
        status: 413,
        body: { code: 'RPC_TOO_LARGE', error: 'Chunked RPC request exceeded maximum size.' },
      });
      return;
    }
    entry.chunks[chunkIndex] = data;
    entry.received += 1;
    entry.bytes += dataBytes;
    if (entry.received < entry.totalChunks) return;

    clearTimeout(entry.timer);
    this.pendingRpcChunks.delete(key);
    let rpcReq: EncryptedRpcRequest;
    try {
      rpcReq = JSON.parse(entry.chunks.join('')) as EncryptedRpcRequest;
    } catch {
      await this.sendToDevice(dev, 'rpc.response', {
        requestId,
        status: 400,
        body: { code: 'INVALID_RPC_JSON', error: 'Reassembled RPC request was not valid JSON.' },
      });
      return;
    }
    if (!rpcReq || typeof rpcReq !== 'object' || rpcReq.requestId !== requestId || typeof rpcReq.path !== 'string') {
      await this.sendToDevice(dev, 'rpc.response', {
        requestId,
        status: 400,
        body: { code: 'INVALID_RPC_CHUNK', error: 'Reassembled RPC request did not match chunk metadata.' },
      });
      return;
    }
    void this.dispatchEncryptedRpc(dev, rpcReq).catch(() => {});
  }

  private async activateCredentials(
    credentials: ConfidentialSessionCredentials,
    unattended: boolean,
    preverifiedBackend?: ConfidentialDwnBackend,
    preverifiedKUserBytes?: Uint8Array,
  ): Promise<void> {
    if (!credentials.ownerDid?.startsWith('did:')) {
      throw new ConfidentialSecurityError('Invalid ownerDid in unsealed credentials.', 'INVALID_OWNER', 403);
    }
    const clock = checkClockSanity({
      guestTimeSeconds: Math.floor(this.nowMs() / 1000),
      browserTimeSeconds: credentials.peerTimeSeconds,
      imageBuildTimeSeconds: this.options.manifest.payload.imageBuildTimeSeconds,
      maxSkewSeconds: this.maxClockSkewSeconds,
    });
    if (!clock.ok) {
      this.audit('clock_rejected', { code: clock.code });
      throw new ConfidentialSecurityError(clock.userMessage, clock.code, 403);
    }

    const kUser = preverifiedKUserBytes ?? decodeBase64Url(credentials.kUser);
    if (unattended) {
      const scopeCheck = validateKeyLockerDelegatedScope(credentials.delegatedDwnSession, credentials.allowedProtocols);
      if (!scopeCheck.ok) {
        kUser.fill(0);
        throw new ConfidentialSecurityError(
          scopeCheck.reason ?? 'Unattended wake credentials exceed least-privilege scope.',
          'UNATTENDED_SCOPE_FORBIDDEN',
          403,
        );
      }
    }
    const derivedKeyId = await deriveUserKeyId(kUser);
    if (credentials.keyId !== derivedKeyId) {
      kUser.fill(0);
      throw new QueueKeyMismatchError(credentials.keyId, derivedKeyId);
    }

    let backend: ConfidentialDwnBackend;
    if (preverifiedBackend) {
      backend = preverifiedBackend;
    } else if (this.options.dwnBackend) {
      backend = this.options.dwnBackend;
    } else if (this.options.acquireEnboxHandle) {
      backend = createRamBackgroundDwnBackend({
        ownerDid: credentials.ownerDid,
        workDir: this.options.workDir,
        acquire: this.options.acquireEnboxHandle,
        verifyDeviceDelegate: async () => ({ valid: false, reason: 'unreachable' }),
        probeRecordVersion: async () => ({ status: 'unreachable' }),
      });
    } else {
      kUser.fill(0);
      throw new ConfidentialSecurityError('No confidential DWN backend configured.', 'DWN_BACKEND_MISSING', 500);
    }
    try {
      await backend.initializeSession(credentials);
    } catch (err) {
      kUser.fill(0);
      throw err;
    }

    this.ownerDid = credentials.ownerDid;
    // Exact opaque workspace ID formula matching `private-api` (#23) & `conf-web` (#22) (never `did:...`).
    this.opaqueWorkspaceId =
      credentials.workspaceId && /^[a-zA-Z0-9_-]{8,96}$/.test(credentials.workspaceId)
        ? credentials.workspaceId
        : deriveConfidentialWorkspaceId(credentials.ownerDid);
    this.kUserBytes = kUser;
    this.keyId = derivedKeyId;
    this.currentGrantGen = credentials.grantGeneration;
    this.currentModules = new Set(credentials.allowedProtocols);
    this.isUnattendedWake = unattended;
    this.unattendedWakeReason = unattended ? (credentials.wake?.reason ?? this.pendingWake?.wakeReason) : undefined;
    this.servedMcpInWake = false;
    if (unattended) {
      this.keyLockerEnrolled = true;
      this.keyLockerEnrollmentEpoch += 1;
    }
    const guardedBackend: ConfidentialDwnBackend = {
      get supportsPreparedCheckpoint() {
        return backend.supportsPreparedCheckpoint;
      },
      initializeSession: creds => backend.initializeSession(creds),
      ...(backend.refreshSession ? { refreshSession: creds => backend.refreshSession!(creds) } : {}),
      verifyDeviceDelegate: proof => backend.verifyDeviceDelegate(proof),
      execute: (op, assertActive, hooks) =>
        withPrivateBriandRemap(op, remappedOp => {
          if (this.isUnattendedWake) {
            const check = checkUnattendedWakeDwnOperation(remappedOp);
            if (!check.allowed) {
              throw new ConfidentialSecurityError(check.reason, 'UNATTENDED_WRITE_FORBIDDEN', 403);
            }
          }
          return backend.execute(remappedOp, assertActive, hooks);
        }),
      probeRecordVersion: (mod, path, recordId) => backend.probeRecordVersion(mod, path, recordId),
      ...(backend.forget ? { forget: (recordIds, jobIds) => backend.forget!(recordIds, jobIds) } : {}),
      zeroize: () => backend.zeroize(),
    };
    this.dwnBackend = guardedBackend;

    // Store built app artifacts inside a dedicated session directory under `/var/lib/briand/microapps`
    // (sandbox-allowed tmpfs, separate from `/run/briand-worker` private SQLite/credentials),
    // automatically removed on shutdown alongside `workDir`.
    const artifactStore = new MicroAppArtifactStore({
      rootDir: this.options.artifactRootDir ?? join(this.options.workDir, 'microapps'),
      capturePreviews: true,
      capturePreviewImages: true,
      now: this.nowMs,
    });
    this.coordinator = new ConfidentialWorkerCoordinator({
      ownerDid: this.ownerDid,
      pollMs: this.options.pollMs ?? 50,
      now: this.nowMs,
      artifactStore,
      supportsPreparedCheckpoint: Boolean(this.dwnBackend.supportsPreparedCheckpoint),
      executeDwn: (op, assertActive, hooks) => this.dwnBackend!.execute(op, assertActive, hooks),
      onBeforeDwnWrite: state => this.persistEncryptedCheckpoint(state),
      onDwnWriteConfirmed: (operationId, jobId) => this.clearCheckpoint(operationId, jobId),
      onCheckpointWarning: code => {
        this.audit('state_sync_warning', { code });
      },
      onForgetSources: (recordIds, jobIds) => {
        for (const id of jobIds) {
          this.forgottenJobIds.add(id);
        }
        this.dwnBackend?.forget?.(recordIds, jobIds);
      },
      onStateChange: (_owner, domain, meta) => {
        this.stateSync?.markDirty(domain, meta);
        if (domain === 'routines' || domain === 'dream') {
          this.wakeScheduleMutated = true;
          void this.syncWakeScheduleToRelay();
        }
      },
      onJobDiagnostic: diag => {
        this.audit('job_failed', { code: diag.code });
      },
    });

    const boundOwnerDid = this.ownerDid;
    this.connectorStore = new ConfidentialConnectorStore({
      ownerDid: boundOwnerDid,
      now: this.nowMs,
      onCommitDraft: computeNext => {
        if (!this.stateSync) {
          return Promise.reject(new TurnError(503, 'Encrypted connector storage is unavailable.'));
        }
        return this.stateSync.commitConnectorsDraft(computeNext, 5_000);
      },
      onChange: () => {
        void this.emitEncryptedEvent('connectors');
      },
      onInvalidated: (entry, { reason }) => {
        if (reason === 'revoked' || reason === 'lineage_replaced') {
          if (this.coordinator && this.ownerDid === entry.ownerDid) {
            for (const jobId of this.coordinator.jobs.actorJobs(entry.ownerDid, entry.spiffeId)) {
              this.coordinator.jobRunner.cancel(entry.ownerDid, jobId);
            }
          }
          this.options.semanticIndex?.evictOwner(entry.ownerDid);
        }
        this.mcpTunnelListener?.evictConnector(entry.entryId);
      },
    });

    this.stateSync = new ConfidentialDwnStateSync({
      ownerDid: this.ownerDid,
      dwnBackend: this.dwnBackend,
      ledger: this.coordinator.jobs,
      connectors: {
        list: () => this.connectorStore?.list() ?? [],
        replaceAll: entries => this.connectorStore?.replaceAll(entries),
      },
      onMediaChange: pointers => {
        if (!this.isUnattendedWake) {
          this.workspace?.externalMedia.syncReconcileTimer(boundOwnerDid);
        }
        void this.emitEncryptedEvent('media', { activeCount: pointers.length });
      },
      getKUser: () => this.kUserBytes,
      nowMs: this.nowMs,
      ...(this.options.stateSyncHydrateRetryDelaysMs
        ? { hydrateRetryDelaysMs: this.options.stateSyncHydrateRetryDelaysMs }
        : {}),
      onWarning: code => {
        this.audit('state_sync_warning', { code });
      },
    });

    const baseProvider = this.options.inferenceProvider;
    const inference =
      !isGuardedInference(baseProvider) && this.options.safety
        ? new GuardedInferenceProvider(baseProvider, this.options.safety, () => [
            this.workerProxyToken,
            this.braveApiKey,
            this.vapidSecret,
          ])
        : baseProvider;
    this.getWebPush();
    const webFetchTool = this.options.webFetchTool ?? (() => createWebFetchTool());
    this.workspace = new BackgroundWorkspace(this.coordinator, {
      connectorAccess: this.connectorStore,
      inference,
      ...(this.options.attachmentAnalyzer ? { attachmentAnalyzer: this.options.attachmentAnalyzer } : {}),
      ...(this.options.safety ? { safety: this.options.safety } : {}),
      ...(this.options.semanticIndex ? { semanticIndex: this.options.semanticIndex } : {}),
      webPush: () => this.getWebPush(),
      webFetchTool,
      searchTools: this.options.searchTools,
      dataSources: this.appDataSources,
      now: this.nowMs,
      externalMediaEnabled: () => this.isExternalMediaEnabled(),
      externalMedia: {
        pointerStore: {
          hasHydratedMedia: () => this.stateSync?.hasHydratedMedia() ?? false,
          listActiveMedia: () => this.stateSync?.listActiveMedia() ?? [],
          commitActiveMedia: (mutator, timeoutMs) => {
            if (!this.stateSync) {
              return Promise.reject(new TurnError(503, 'Encrypted active media storage is unavailable.'));
            }
            return this.stateSync.commitActiveMedia(mutator, timeoutMs);
          },
        },
        getProxyClient: () => {
          if (this.options.externalMediaProxy) return this.options.externalMediaProxy;
          if (!this.proxyBaseUrl || !this.workerProxyToken) return undefined;
          if (!this.externalMediaProxyClient || this.externalMediaProxyBaseUrl !== this.proxyBaseUrl) {
            this.externalMediaProxyBaseUrl = this.proxyBaseUrl;
            this.externalMediaProxyClient = new ExternalMediaProxyClient({
              baseUrl: this.proxyBaseUrl,
              sessionId: this.sessionId,
              getToken: () => this.workerProxyToken,
              fetchImpl: this.options.queueFetch ?? fetch,
            });
          }
          return this.externalMediaProxyClient;
        },
      },
    });
    const shouldNotifyPushTransition = (key: string): boolean => {
      const now = this.nowMs();
      if (this.notifiedPushJobTransitions.size > 512) {
        for (const [k, exp] of this.notifiedPushJobTransitions) {
          if (exp < now) this.notifiedPushJobTransitions.delete(k);
        }
      }
      if ((this.notifiedPushJobTransitions.get(key) ?? 0) > now) return false;
      this.notifiedPushJobTransitions.set(key, now + 6 * 60 * 60_000);
      return true;
    };
    this.unsubscribeJobChanges?.();
    this.unsubscribeJobChanges = this.coordinator.jobs.changes.add((owner, id) => {
      if (this.shuttingDown || owner !== this.ownerDid) return;
      this.rescheduleIdleTimer();
      if (id && this.coordinator) {
        try {
          const job = this.coordinator.jobs.get(owner, id);
          notifyJobPushTransition(this.getWebPush(), owner, job, shouldNotifyPushTransition);
          if (
            (job.status === 'succeeded' || job.status === 'failed') &&
            !this.forgottenJobIds.has(job.id) &&
            !this.publishedTerminalJobs.has(job.id) &&
            this.queueClient &&
            this.kUserBytes &&
            this.keyId &&
            this.opaqueWorkspaceId &&
            /^[a-zA-Z0-9_-]{8,96}$/.test(job.id)
          ) {
            this.publishedTerminalJobs.add(job.id);
            const failed = job.status === 'failed';
            const summary = {
              jobId: job.id,
              kind: job.kind,
              title: job.title,
              status: job.status,
              updatedAt: job.updatedAt,
              ...(failed ? { error: job.error } : { result: boundedSummary(job.result, 24_000) }),
            };
            const kUserCopy = new Uint8Array(this.kUserBytes);
            const keyId = this.keyId;
            const workspace = this.opaqueWorkspaceId;
            const queueClient = this.queueClient;
            void encryptQueueEnvelope(
              kUserCopy,
              {
                workspace,
                jobId: job.id,
                keyId,
                field: failed ? 'error' : 'result',
                direction: 'worker_to_browser',
              },
              summary,
            )
              .then(envelope => {
                if (this.shuttingDown || this.forgottenJobIds.has(job.id)) return undefined;
                return failed
                  ? queueClient.putError({ jobId: job.id, envelope })
                  : queueClient.putResult({ jobId: job.id, envelope });
              })
              .catch(() => {})
              .finally(() => {
                kUserCopy.fill(0);
              });
          }
          const payload = { topic: 'jobs', detail: { jobs: [job] } };
          if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_EVENT_SUMMARY_BYTES) {
            const targets = [...this.devices.values()].filter(dev => dev.verifiedOwner && !dev.zeroized);
            const summary = { topic: 'jobs', jobId: id, status: job.status, stage: job.stage, truncated: true };
            for (const dev of targets) {
              void this.sendToDevice(dev, 'event', summary).catch(() => {});
            }
          } else {
            void this.emitEncryptedEvent('jobs', { jobs: [job] });
          }
          return;
        } catch {
          /* fall back to bare topic */
        }
      }
      void this.emitEncryptedEvent('jobs');
    });
    this.unsubscribeListingChanges?.();
    this.unsubscribeListingChanges = this.workspace.listingChanges.add((_owner, topic) => {
      if (topic) void this.emitEncryptedEvent(topic);
    });
    // Arm lease renewal and the OS lease-watchdog BEFORE network-bound DWN hydration so a stalled
    // DWN hydrate can never outrun Key Locker's 60s fencing window.
    if (credentials.wake) {
      this.armLeaseWatchdog(credentials.wake.leaseId, credentials.wake.leaseExpiresAtMs);
    }

    const hydrated = await this.stateSync.hydrate();
    this.workspace.start();
    if (hydrated) {
      this.maybeStartInteractiveMediaReconciliation();
      if (unattended) {
        await this.syncWakeScheduleToRelay();
      } else {
        void this.syncWakeScheduleToRelay();
      }
    }
    try {
      await this.options.onCredentialsActivated?.();
    } catch (err) {
      await this.initiateShutdown('fatal_security_error');
      throw err instanceof ConfidentialSecurityError
        ? err
        : new ConfidentialSecurityError(
            err instanceof Error ? err.message : 'Worker activation hook failed.',
            'ACTIVATION_FAILED',
            503,
          );
    }

    this.audit('credentials_unsealed');
  }

  private maybeStartInteractiveMediaReconciliation(): void {
    if (
      this.shuttingDown ||
      this.isUnattendedWake ||
      !this.ownerDid ||
      !this.workspace ||
      !this.stateSync?.isHydrated()
    ) {
      return;
    }
    if (this.stateSync.listActiveMedia().length === 0) {
      this.workspace.externalMedia.stopReconcileTimer();
      return;
    }
    this.workspace.externalMedia.syncReconcileTimer(this.ownerDid);
    if (this.options.externalMediaProxy || (this.proxyBaseUrl && this.workerProxyToken)) {
      void this.workspace.externalMedia.reconcileActiveMedia(this.ownerDid).catch(() => {});
    }
  }

  private clearLeaseTimers(): void {
    if (this.leaseRenewTimer) {
      clearInterval(this.leaseRenewTimer);
      this.leaseRenewTimer = undefined;
    }
    if (this.leaseWatchdogTimer) {
      clearTimeout(this.leaseWatchdogTimer);
      this.leaseWatchdogTimer = undefined;
    }
  }

  private removeLeaseDeadlineFile(): void {
    if (!this.options.leaseDeadlineFilePath) return;
    try {
      unlinkSync(this.options.leaseDeadlineFilePath);
    } catch {
      /* ignore if absent */
    }
  }

  private async releaseKeyLockerLeaseOnInteractiveTakeover(): Promise<void> {
    if (!this.leaseId || !this.ownerDid) return;
    const leaseId = this.leaseId;
    const ownerDid = this.ownerDid;
    const leaseClient = this.getLeaseClient();
    // The interactive delegate has already replaced the Key Locker delegate via `refreshSession`:
    // disarm unattended lease timers and OS watchdog immediately so a Key Locker purge/503 can never
    // kill the active interactive browser session, then release the Key Locker lease best-effort.
    this.leaseId = undefined;
    this.leaseExpiresAtMs = undefined;
    this.clearLeaseTimers();
    this.removeLeaseDeadlineFile();
    if (leaseClient) {
      // Best-effort lease release; if Key Locker is transiently unavailable, the lease expires in <=60s anyway.
      await leaseClient.releaseLease({ sessionId: this.sessionId, leaseId, ownerDid }).catch(() => {});
    }
  }

  private writeLeaseDeadlineFile(leaseExpiresAtMs: number): boolean {
    const target = this.options.leaseDeadlineFilePath;
    if (!target) return true;
    const tmp = `${target}.tmp`;
    try {
      const deadlineEpochSeconds = Math.max(0, Math.floor((leaseExpiresAtMs - this.leaseSafetyMarginMs) / 1000));
      writeFileSync(tmp, `${deadlineEpochSeconds}\n`, { mode: 0o600 });
      renameSync(tmp, target);
      return true;
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        /* ignore cleanup error */
      }
      return false;
    }
  }

  private armLeaseWatchdog(leaseId: string, leaseExpiresAtMs: number): void {
    if (!this.writeLeaseDeadlineFile(leaseExpiresAtMs)) {
      this.audit('lease_watchdog_fired', { code: 'LEASE_WATCHDOG_ARM_FAILED' });
      throw new ConfidentialSecurityError(
        'Failed to arm OS lease watchdog deadline file before starting unattended work.',
        'LEASE_WATCHDOG_ARM_FAILED',
        500,
      );
    }
    this.leaseId = leaseId;
    this.leaseExpiresAtMs = leaseExpiresAtMs;
    const armExpiryTimer = () => {
      if (this.leaseWatchdogTimer) clearTimeout(this.leaseWatchdogTimer);
      const remaining = (this.leaseExpiresAtMs ?? 0) - this.nowMs() - this.leaseSafetyMarginMs;
      const delay = Math.max(0, remaining);
      this.leaseWatchdogTimer = setTimeout(() => {
        this.audit('lease_watchdog_fired', { code: 'LEASE_EXPIRING' });
        void this.initiateShutdown('lease_expiring');
      }, delay);
      this.leaseWatchdogTimer.unref?.();
    };
    armExpiryTimer();

    const leaseClient = this.getLeaseClient();
    if (leaseClient && !this.leaseRenewTimer) {
      let renewInFlight = false;
      this.leaseRenewTimer = setInterval(() => {
        const expectedLeaseId = this.leaseId;
        if (renewInFlight || this.shuttingDown || !this.isUnattendedWake || !this.ownerDid || !expectedLeaseId) return;
        renewInFlight = true;
        void leaseClient
          .renewLease({
            sessionId: this.sessionId,
            leaseId: expectedLeaseId,
            ownerDid: this.ownerDid,
          })
          .then(res => {
            // Drop stale in-flight responses if an interactive browser took over or shutdown began.
            if (this.shuttingDown || !this.isUnattendedWake || this.leaseId !== expectedLeaseId) return;
            if (!res.ok || !res.leaseExpiresAtMs) {
              // Key Locker preserves leases on transient DWN unreachability; retry on next tick while
              // leaseWatchdogTimer + OS briand-lease-watchdog enforce the hard lease expiry boundary.
              if (res.reason === 'dwn_unavailable') {
                this.audit('lease_renew_error', { code: 'DWN_UNAVAILABLE' });
                return;
              }
              this.audit('lease_watchdog_fired', { code: 'LEASE_RENEW_FAILED' });
              void this.initiateShutdown('lease_renew_failed');
              return;
            }
            // Enforce strict monotonicity so a delayed renewal can never roll the OS watchdog deadline backwards.
            if (res.leaseExpiresAtMs <= (this.leaseExpiresAtMs ?? 0)) {
              return;
            }
            if (!this.writeLeaseDeadlineFile(res.leaseExpiresAtMs)) {
              // Preserve the last confirmed deadline & timer so the worker drains cleanly before the OS watchdog fires.
              this.audit('lease_renew_error', { code: 'LEASE_WATCHDOG_WRITE_FAILED' });
              return;
            }
            this.leaseExpiresAtMs = res.leaseExpiresAtMs;
            armExpiryTimer();
            this.audit('lease_renewed');
          })
          .catch(() => {
            // Transient network error during renewal: keep retrying on the next tick while the hard
            // leaseWatchdogTimer + OS briand-lease-watchdog guarantee self-poweroff before lease expiry.
            this.audit('lease_renew_error', { code: 'LEASE_RENEW_ERROR' });
          })
          .finally(() => {
            renewInFlight = false;
          });
      }, this.leaseRenewIntervalMs);
      this.leaseRenewTimer.unref?.();
    }
  }

  /** Persists credential-free `checkpoint_ct` encrypted under `K_user` via `AccountQueueDO` before any DWN write. */
  async persistEncryptedCheckpoint(state: CheckpointOutboxState): Promise<void> {
    if (!this.kUserBytes || !this.keyId || !this.opaqueWorkspaceId) {
      throw new ConfidentialSecurityError('Worker credentials not initialized.', 'NOT_READY', 409);
    }
    assertCredentialFreeCheckpoint(state);
    const hasExplicitSeq = state.checkpointSeq !== undefined;
    let seq = hasExplicitSeq ? state.checkpointSeq! : ++this.checkpointSeq;
    if (seq > this.checkpointSeq) this.checkpointSeq = seq;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const persistedState: CheckpointOutboxState = { ...state, checkpointSeq: seq };
      this.pendingCheckpoints.set(state.operationId, persistedState);
      this.checkpointSeqByOp.set(state.operationId, seq);
      const envelope = await encryptQueueEnvelope(
        this.kUserBytes,
        {
          workspace: this.opaqueWorkspaceId,
          jobId: state.jobId,
          keyId: this.keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
        },
        persistedState,
      );
      if (!this.queueClient) {
        this.audit('checkpoint_saved');
        return;
      }
      let res: { ok: boolean; status?: number; code?: string; currentCheckpointSeq?: number } | undefined;
      try {
        res = await this.queueClient.putCheckpoint({
          jobId: state.jobId,
          checkpointSeq: seq,
          envelope,
        });
      } catch {
        this.pendingCheckpoints.delete(state.operationId);
        this.checkpointSeqByOp.delete(state.operationId);
        throw new ConfidentialSecurityError(
          'Could not persist encrypted write checkpoint.',
          'CHECKPOINT_PERSIST_FAILED',
          503,
        );
      }
      if (res?.ok) {
        this.audit('checkpoint_saved');
        return;
      }
      if (
        attempt === 0 &&
        !hasExplicitSeq &&
        res?.status === 409 &&
        res.code === 'CHECKPOINT_SEQ_REGRESSED' &&
        typeof res.currentCheckpointSeq === 'number' &&
        Number.isSafeInteger(res.currentCheckpointSeq)
      ) {
        seq = Math.max(this.checkpointSeq, res.currentCheckpointSeq) + 1;
        this.checkpointSeq = seq;
        continue;
      }
      this.pendingCheckpoints.delete(state.operationId);
      this.checkpointSeqByOp.delete(state.operationId);
      throw new ConfidentialSecurityError(
        'Could not persist encrypted write checkpoint.',
        'CHECKPOINT_PERSIST_FAILED',
        503,
      );
    }
  }

  async clearCheckpoint(operationId: string, jobId: string, explicitSeq?: number): Promise<void> {
    const seq = explicitSeq ?? this.checkpointSeqByOp.get(operationId) ?? 0;
    if (this.queueClient) {
      let res: { ok: boolean; status?: number; code?: string } | undefined;
      try {
        res = await this.queueClient.confirmCheckpoint({
          jobId,
          checkpointSeq: seq,
        });
      } catch {
        this.audit('state_sync_warning', { code: 'CHECKPOINT_CLEAR_FAILED' });
        throw new ConfidentialSecurityError(
          'Could not confirm encrypted write checkpoint.',
          'CHECKPOINT_CLEAR_FAILED',
          503,
        );
      }
      if (!res?.ok) {
        this.audit('state_sync_warning', { code: 'CHECKPOINT_CLEAR_FAILED' });
        throw new ConfidentialSecurityError(
          'Could not confirm encrypted write checkpoint.',
          'CHECKPOINT_CLEAR_FAILED',
          503,
        );
      }
    }
    this.pendingCheckpoints.delete(operationId);
    this.checkpointSeqByOp.delete(operationId);
    this.audit('checkpoint_cleared');
  }

  /**
   * Reconciles pending `checkpoint_ct` blobs received after a mid-write `TERMINATE` crash:
   * - Detects `keyId` mismatch and pauses safely without decrypting/retrying.
   * - Probes live DWN version under current permissions.
   * - Clears already-committed writes, flags unchanged entries safe to retry, and pauses on conflict/permission/unreachable.
   */
  async reconcileCheckpoints(envelopes: readonly EncryptedQueueEnvelope[]): Promise<CheckpointReconcileOutcome[]> {
    if (!this.kUserBytes || !this.keyId || !this.opaqueWorkspaceId || !this.dwnBackend) {
      throw new ConfidentialSecurityError('Worker credentials not initialized.', 'NOT_READY', 409);
    }
    const outcomes: CheckpointReconcileOutcome[] = [];
    for (const envelope of envelopes) {
      let state: CheckpointOutboxState;
      try {
        state = await decryptQueueEnvelope<CheckpointOutboxState>(this.kUserBytes, envelope, {
          workspace: this.opaqueWorkspaceId,
          jobId: envelope.jobId,
          keyId: this.keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
          version: QUEUE_ENVELOPE_VERSION,
        });
        assertCredentialFreeCheckpoint(state);
        if (typeof state.checkpointSeq === 'number' && state.checkpointSeq > this.checkpointSeq) {
          this.checkpointSeq = state.checkpointSeq;
        }
      } catch (err) {
        if (err instanceof QueueKeyMismatchError) {
          outcomes.push({ state: 'paused_key_mismatch', jobId: envelope.jobId, code: 'KEY_ID_MISMATCH' });
          this.audit('checkpoint_reconciled', { code: 'KEY_ID_MISMATCH' });
          continue;
        }
        outcomes.push({
          state: 'paused_conflict',
          operationId: 'unknown',
          recordId: 'unknown',
          code: err instanceof ConfidentialSecurityError ? err.code : 'INVALID_CHECKPOINT',
        });
        continue;
      }

      if (this.coordinator?.isOperationInFlight(state.operationId)) {
        continue;
      }

      const probe = await this.dwnBackend.probeRecordVersion(state.module, state.path, state.recordId);
      if (probe.status === 'permission_denied') {
        outcomes.push({
          state: 'paused_permission',
          operationId: state.operationId,
          recordId: state.recordId,
          jobId: state.jobId,
          module: state.module,
          code: 'BACKGROUND_PERMISSION_REQUIRED',
        });
        this.audit('checkpoint_reconciled', { code: 'BACKGROUND_PERMISSION_REQUIRED' });
      } else if (probe.status === 'unreachable') {
        outcomes.push({
          state: 'paused_unreachable',
          operationId: state.operationId,
          recordId: state.recordId,
          jobId: state.jobId,
          code: 'DWN_UNAVAILABLE',
        });
        this.audit('checkpoint_reconciled', { code: 'DWN_UNAVAILABLE' });
      } else if (
        (state.kind === 'delete' && probe.status === 'missing') ||
        (state.kind === 'write' && probe.status === 'exists' && probe.cid === state.targetDataCid)
      ) {
        try {
          await this.clearCheckpoint(state.operationId, state.jobId, state.checkpointSeq);
          outcomes.push({
            state: 'committed_cleared',
            operationId: state.operationId,
            recordId: state.recordId,
            jobId: state.jobId,
          });
          this.audit('checkpoint_reconciled', { code: 'COMMITTED_CLEARED' });
        } catch {
          outcomes.push({
            state: 'paused_unreachable',
            operationId: state.operationId,
            recordId: state.recordId,
            jobId: state.jobId,
            code: 'CHECKPOINT_CLEAR_FAILED',
          });
          this.audit('checkpoint_reconciled', { code: 'CHECKPOINT_CLEAR_FAILED' });
        }
      } else if (
        (state.expectedDataCid === null && probe.status === 'missing') ||
        (state.expectedDataCid !== null && probe.status === 'exists' && probe.cid === state.expectedDataCid)
      ) {
        outcomes.push({
          state: 'safe_to_retry',
          operationId: state.operationId,
          recordId: state.recordId,
          jobId: state.jobId,
          kind: state.kind,
          module: state.module,
          path: state.path,
        });
        this.audit('checkpoint_reconciled', { code: 'SAFE_TO_RETRY' });
      } else {
        outcomes.push({
          state: 'paused_conflict',
          operationId: state.operationId,
          recordId: state.recordId,
          jobId: state.jobId,
          code: 'BACKGROUND_RECORD_CONFLICT',
        });
        this.audit('checkpoint_reconciled', { code: 'BACKGROUND_RECORD_CONFLICT' });
      }
    }
    this.reconcileHistory.push(...outcomes);
    return outcomes;
  }

  private async handleOwnerPurge(): Promise<void> {
    if (this.ownerDid && this.coordinator) {
      await this.coordinator.purgeOwner(this.ownerDid);
    }
    this.stateSync?.dispose();
    this.stateSync = undefined;
    this.pendingCheckpoints.clear();
    this.publishedTerminalJobs.clear();
    this.forgottenJobIds.clear();
    await this.initiateShutdown('owner_purge');
  }

  private handleDeviceDisconnected(deviceId: string, remainingDevices: number): void {
    this.openDevices = Math.max(0, remainingDevices);
    for (const [key, entry] of this.pendingRpcChunks.entries()) {
      if (entry.deviceId === deviceId) {
        clearTimeout(entry.timer);
        this.pendingRpcChunks.delete(key);
      }
    }
    for (const [key, entry] of this.inFlightRpcs.entries()) {
      if (entry.deviceId === deviceId && /^\/(?:api\/)?inference\//.test(entry.path)) {
        this.inFlightRpcs.delete(key);
        entry.controller.abort();
      }
    }
    const closed = this.devices.get(deviceId);
    if (closed) {
      closed.zeroized = true;
      closed.channel.zeroize();
      this.devices.delete(deviceId);
    }
    this.audit('tab_presence', { count: this.openDevices });
    // Closing the tab does NOT abort accepted work! Wait until work drains, then arm 30 s timer.
    this.rescheduleIdleTimer();
  }

  private verifiedDeviceCount(): number {
    let count = 0;
    for (const dev of this.devices.values()) {
      if (dev.verifiedOwner) count += 1;
    }
    return count;
  }

  private hasActiveWork(): boolean {
    return (
      Boolean(this.coordinator?.hasActiveJobs()) ||
      this.inFlightRpcs.size > 0 ||
      this.inFlightMcpCalls > 0 ||
      this.bindingInFlight ||
      (this.isUnattendedWake && this.devices.size > 0)
    );
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private rescheduleIdleTimer(): void {
    this.clearIdleTimer();
    if (this.shuttingDown || this.hasActiveWork()) return;
    let delayMs: number;
    let reason: ShutdownReason;
    if (this.isUnattendedWake) {
      delayMs =
        this.unattendedWakeReason === 'mcp' || this.servedMcpInWake ? this.mcpWakeDrainMs : this.unattendedWakeDrainMs;
      reason = 'unattended_wake_drained';
    } else if (this.openDevices === 0) {
      delayMs = this.tabsClosedDrainMs;
      reason = 'tabs_closed_drained';
    } else {
      delayMs = this.openTabIdleMs;
      reason = 'idle_open_tab';
    }
    this.idleTimer = setTimeout(() => {
      if (!this.hasActiveWork()) {
        void this.initiateShutdown(reason);
      }
    }, delayMs);
    this.idleTimer.unref?.();
  }

  private sendToDevice(dev: ActiveDeviceSession, type: string, payload: unknown): Promise<void> {
    if (dev.zeroized) return Promise.resolve();
    // Serialize seal + send per device so concurrent `jobs.changes` events and `rpc.response`
    // frames never hit the WebSocket with out-of-order monotonic sequence numbers.
    const next = dev.sendChain.then(async () => {
      if (dev.zeroized) return;
      const frame = await dev.channel.sealFrame(type, payload);
      this.relayClient?.send({
        type: 'ciphertext_frame',
        v: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: this.sessionId,
        deviceId: dev.deviceId,
        frame,
      });
    });
    dev.sendChain = next.catch(() => {});
    return next;
  }

  /**
   * Drains, zeroizes RAM (`K_user`, `workerProxyToken`, channels, DWN delegates), removes tmpfs workspace,
   * releases Key Locker lease if active, emits `worker_drain_complete`, and invokes `poweroff(reason)`.
   */
  async initiateShutdown(reason: ShutdownReason): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.shutdownReason = reason;
    this.audit('shutdown_started', { reason });

    this.clearIdleTimer();
    if (this.lifetimeTimer) {
      clearTimeout(this.lifetimeTimer);
      this.lifetimeTimer = undefined;
    }
    this.clearLeaseTimers();

    this.emitStatus('draining');

    const leaseFenceActive = reason === 'lease_expiring' || reason === 'lease_renew_failed';
    const fencedShutdown = reason === 'owner_purge' || leaseFenceActive;

    if (this.mcpTunnelListener) {
      await this.mcpTunnelListener.close({ drainTimeoutMs: fencedShutdown ? 0 : 5_000 }).catch(() => {});
      this.mcpTunnelListener = undefined;
    }

    for (const dev of this.devices.values()) {
      dev.zeroized = true;
      dev.channel.zeroize();
    }
    this.devices.clear();
    for (const pending of this.pendingRpcChunks.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingRpcChunks.clear();
    for (const inFlight of this.inFlightRpcs.values()) {
      inFlight.controller.abort();
    }
    this.inFlightRpcs.clear();
    this.pendingCheckpoints.clear();
    this.checkpointSeqByOp.clear();

    this.unsubscribeJobChanges?.();
    this.unsubscribeJobChanges = undefined;
    this.unsubscribeListingChanges?.();
    this.unsubscribeListingChanges = undefined;
    this.workspace?.dispose();
    if (this.coordinator) {
      await this.coordinator.stopRunner().catch(() => {});
    }
    if (fencedShutdown) {
      this.wakeSyncDirty = false;
      this.wakeSyncFinalFlush = false;
    }
    if (this.stateSync) {
      if (!fencedShutdown) {
        await this.stateSync.flush(5_000).catch(() => {});
        if (this.stateSync.isHydrated() && this.coordinator && this.ownerDid && this.queueClient?.putWakeSchedule) {
          let flushTimer: ReturnType<typeof setTimeout> | undefined;
          let flushTimedOut = false;
          const flushOk = await Promise.race([
            this.syncWakeScheduleToRelay({ finalFlush: true }),
            new Promise<boolean>(resolve => {
              flushTimer = setTimeout(() => {
                flushTimedOut = true;
                resolve(false);
              }, this.wakeFlushTimeoutMs);
              flushTimer.unref?.();
            }),
          ]).catch(() => false);
          if (flushTimer) clearTimeout(flushTimer);
          if (flushTimedOut) {
            this.wakeSyncDirty = false;
            this.wakeSyncFinalFlush = false;
          }
          if (!flushOk) {
            this.audit('state_sync_warning', {
              code: 'WAKE_SCHEDULE_FLUSH_FAILED',
              reason: flushTimedOut ? 'timeout' : 'publish_failed',
            });
          }
        }
      }
      this.stateSync.dispose();
      this.stateSync = undefined;
    }
    this.publishedTerminalJobs.clear();
    this.forgottenJobIds.clear();
    this.notifiedPushJobTransitions.clear();
    if (this.coordinator) {
      await this.coordinator.close();
      this.coordinator = undefined;
    }
    if (this.dwnBackend) {
      await this.dwnBackend.zeroize();
      this.dwnBackend = undefined;
    }
    const leaseClient = this.getLeaseClient();
    let leaseReleased = !this.leaseId;
    if (this.leaseId && this.ownerDid && leaseClient && !leaseFenceActive) {
      try {
        await leaseClient.releaseLease({ sessionId: this.sessionId, leaseId: this.leaseId, ownerDid: this.ownerDid });
        leaseReleased = true;
      } catch {
        leaseReleased = false;
      }
    }
    // Never disarm the root-owned OS lease watchdog unless the lease was cleanly released (or no lease was held).
    if (leaseReleased && !leaseFenceActive) {
      this.removeLeaseDeadlineFile();
    }

    if (this.kUserBytes) {
      this.kUserBytes.fill(0);
      this.kUserBytes = undefined;
    }
    this.keyId = undefined;
    this.workerProxyToken = undefined;
    this.proxyBaseUrl = undefined;
    this.externalMediaProxyClient = undefined;
    this.externalMediaProxyBaseUrl = undefined;
    this.braveApiKey = undefined;
    this.vapidSecret = undefined;
    this.externalMediaEnabled = false;
    this.webPush = undefined;
    this.keyLockerClient?.zeroize();
    this.keyLockerClient = undefined;
    this.pendingWake = undefined;
    this.workerKeys = undefined;
    this.connectorStore = undefined;
    this.inFlightMcpCalls = 0;
    this.servedMcpInWake = false;
    this.unattendedWakeReason = undefined;
    this.currentModules.clear();
    this.currentGrantGen = 0;
    this.relayClient?.send({
      type: 'worker_drain_complete',
      v: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: this.sessionId,
    });
    this.relayClient?.close(reason);

    await rm(this.options.workDir, { recursive: true, force: true }).catch(() => {});
    if (this.options.artifactRootDir) {
      await rm(this.options.artifactRootDir, { recursive: true, force: true }).catch(() => {});
    }
    this.audit('shutdown_complete', { reason });
    await this.options.poweroff?.(reason);
  }
}
