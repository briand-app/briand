import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackgroundDataOperation, BackgroundDataResult } from '@briand/shared/background-data';
import { internalWorkspaceBundle } from '@briand/shared/workspace-protocol';
import type { Enbox } from '@enbox/api';
import { BackgroundDwnStore } from './background-dwn-store.js';
import { AppDataSources } from './app-data-sources.js';
import {
  buildAttestationEvidenceBundle,
  checkClockSanity,
  enforceGuestHardeningChecks,
  type TdxQuoteProvider,
} from './confidential-attestation-provider.js';
import {
  assertCredentialFreeCheckpoint,
  createConfidentialChannel,
  decryptQueueEnvelope,
  deriveUserKeyId,
  encryptQueueEnvelope,
  fromBase64Url,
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
  type ConfidentialInferenceAdapter,
  type ConfidentialSessionCredentials,
  type DeviceJoinProof,
  type EncryptedQueueEnvelope,
  type RelayToWorkerMessage,
  type ShutdownReason,
  type SignedReleaseManifest,
} from './confidential-contracts.js';
import { ConfidentialRelayClient, type WebSocketConstructor } from './confidential-relay-client.js';
import { ConfidentialWorkerCoordinator } from './confidential-worker-coordinator.js';
import type { InferenceProvider, InferenceTool } from './inference.js';
import { resolveCatalogBundleFromEnbox } from './mcp/stores/index.js';
import { createWebFetchTool } from './web-fetch.js';
import { BackgroundWorkspace } from './workspace/index.js';
import type { CloudCoordinator } from './cloud-coordinator.js';

export interface DwnRevocationCheckResult {
  valid: boolean;
  reason?: 'revoked' | 'wrong_owner' | 'expired' | 'unreachable';
}

export interface DwnStateProbeResult {
  status: 'exists' | 'missing' | 'permission_denied' | 'unreachable';
  cid?: string;
}

export interface ConfidentialDwnBackend {
  /** Acquires or stores the verified owner delegate session strictly in worker RAM. */
  initializeSession(credentials: ConfidentialSessionCredentials): Promise<void>;
  /** Performs a live DWN revocation check for a second-tab/device joiner's own delegate. */
  verifyDeviceDelegate(proof: DeviceJoinProof): Promise<DwnRevocationCheckResult>;
  /** Executes authorized DWN operations (backed by `BackgroundDwnStore` on RAM-only `tmpfs`). */
  execute(op: BackgroundDataOperation, assertActive: () => void): Promise<BackgroundDataResult>;
  /** Probes live DWN state for `checkpoint_ct` crash reconciliation. */
  probeRecordVersion(module: string, path: string, recordId: string): Promise<DwnStateProbeResult>;
  /** Evicts all delegate sessions and zeroes sensitive RAM material. */
  zeroize(): Promise<void>;
}

export interface LeaseRenewalClient {
  renewLease(input: { sessionId: string; leaseId: string; ownerDid: string }): Promise<{
    ok: boolean;
    leaseExpiresAtMs?: number;
    reason?: string;
  }>;
  releaseLease(input: { sessionId: string; leaseId: string; ownerDid: string }): Promise<void>;
}

export interface ConfidentialWorkerRuntimeOptions {
  /** Opaque session ID (never ownerDid). */
  sessionId: string;
  /** Outbound WSS URL to `ConfidentialSessionDO` (opaque, no user identifiers). */
  relayUrl: string;
  /** RAM-only `tmpfs` working directory (e.g. `/run/briand-worker/<sessionId>`). */
  workDir: string;
  /** Signed release manifest baked into the measured UKI. */
  manifest: SignedReleaseManifest;
  /** Hardware `ConfigfsTsmQuoteProvider` in production; `SoftwareFixtureQuoteProvider` strictly in tests. */
  quoteProvider: TdxQuoteProvider;
  /** Optional GCP PZID metadata reported inside attestation evidence. */
  gcpPzid?: { projectId?: string; projectNumber?: string; zone: string; instanceId: string };
  /** Pinned Tinfoil EHBP inference adapter — zero OpenRouter fallback. */
  inference: ConfidentialInferenceAdapter;
  /** Optional PII-scrubbed public web search tools (queries contain zero private memories). */
  searchTools?: () => readonly InferenceTool[];
  /** Optional custom web fetch tool (defaults to `createWebFetchTool` sharing GCP outbound NAT IP). */
  webFetchTool?: () => InferenceTool;
  /** Optional `AppDataSources` secret (ephemeral RAM secret generated if omitted). */
  appDataSecret?: Uint8Array;
  /** Optional custom DWN backend (defaults to `BackgroundDwnStore` on RAM-only `tmpfs`). */
  dwnBackend?: ConfidentialDwnBackend;
  /** Required when using the default `BackgroundDwnStore` backend without a custom `dwnBackend`. */
  acquireEnboxHandle?: (
    op?: BackgroundDataOperation,
    verify?: boolean,
  ) => Promise<{ enbox: Enbox; allowedModules: readonly string[] }>;
  /** Optional Key Locker lease renewal client for unattended 24/7 wakes. */
  leaseClient?: LeaseRenewalClient;
  /** Optional custom WebSocket constructor for tests. */
  webSocketCtor?: WebSocketConstructor;
  /** Optional clock provider (defaults to `Date.now`). */
  nowMs?: () => number;
  /** Allowed clock skew leeway in seconds (default 450s, clamped 300..600s). */
  maxClockSkewSeconds?: number;
  /** Idle timer with an open tab (3–5 min, default 4 min). */
  openTabIdleMs?: number;
  /** Drain timer after all browser tabs close (30 s). */
  tabsClosedDrainMs?: number;
  /** Drain timer after unattended 24/7 wake finishes (15–30 s, default 20 s). */
  unattendedWakeDrainMs?: number;
  /** Maximum guest uptime watchdog even if the relay disappears. */
  maxGuestLifetimeMs?: number;
  /** Continuous relay disconnect watchdog before self-poweroff. */
  maxRelayDisconnectMs?: number;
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
}

interface ActiveTabSession {
  tabId: string;
  isInitial: boolean;
  binding: ConfidentialChannelBinding;
  channel: ConfidentialSessionChannel;
  verifiedOwner: boolean;
  delegateDid?: string;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function adaptTinfoilInference(adapter: ConfidentialInferenceAdapter): InferenceProvider {
  const zeroUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const mapMessages = (input: Parameters<InferenceProvider['run']>[0]) => {
    const msgs: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }> = [];
    if (input.systemPrompt) msgs.push({ role: 'system', content: input.systemPrompt });
    for (const m of input.messages ?? []) {
      msgs.push({ role: m.role, content: m.content });
    }
    return msgs;
  };
  const failClosed = () => {
    throw new ConfidentialSecurityError(
      'Confidential Tinfoil EHBP inference is unavailable; refusing any fallback.',
      'CONFIDENTIAL_INFERENCE_UNAVAILABLE',
      503,
    );
  };
  const models = {
    chat: adapter.models?.chat ?? adapter.model,
    catalog: adapter.models?.catalog ?? adapter.model,
    appPlanning: adapter.models?.appPlanning ?? adapter.model,
    appCode: adapter.models?.appCode ?? adapter.model,
    webSearch: adapter.models?.webSearch ?? adapter.model,
  };
  return {
    model: adapter.model,
    models,
    guarded: true,
    async run(input) {
      if (adapter.providerId !== 'tinfoil-ehbp') failClosed();
      await adapter.verifyReady();
      const started = Date.now();
      const out = await adapter.runChat({
        messages: mapMessages(input),
        tools: input.tools?.map(t => t.definition),
        signal: input.signal,
        onDelta: delta => input.onEvent?.({ type: 'delta', content: delta }),
      });
      return {
        content: out.content,
        reasoningDetails: [],
        usage: out.usage ?? zeroUsage,
        model: out.model,
        durationMs: Math.max(1, Date.now() - started),
        generationIds: [], // Explicitly stripped: zero operator-correlatable generation IDs.
        finishReason: out.finishReason,
        toolRuns: [],
      };
    },
    async generate(input) {
      if (adapter.providerId !== 'tinfoil-ehbp') failClosed();
      await adapter.verifyReady();
      const msgs: Array<{ role: 'system' | 'user' | 'assistant' | 'tool'; content: string }> = [];
      if (input.system) msgs.push({ role: 'system', content: input.system });
      msgs.push({ role: 'user', content: input.prompt });
      const out = await adapter.runChat({ messages: msgs, signal: input.signal });
      return {
        content: out.content,
        reasoningDetails: [],
        usage: out.usage ?? zeroUsage,
        finishReason: out.finishReason,
        model: out.model,
      };
    },
  };
}

/**
 * Default RAM-only `BackgroundDwnStore` backend living inside the guest's `tmpfs` `workDir`.
 * Uses zero disk snapshots and zero gateway `/internal/worker/*` routes.
 */
export function createRamBackgroundDwnBackend(input: {
  ownerDid: string;
  workDir: string;
  acquire: (
    operation?: BackgroundDataOperation,
    verify?: boolean,
  ) => Promise<{ enbox: Enbox; allowedModules: readonly string[] }>;
  verifyDeviceDelegate: (proof: DeviceJoinProof) => Promise<DwnRevocationCheckResult>;
  probeRecordVersion: (module: string, path: string, recordId: string) => Promise<DwnStateProbeResult>;
}): ConfidentialDwnBackend {
  const store = new BackgroundDwnStore({
    ownerDid: input.ownerDid,
    path: join(input.workDir, 'background-dwn.sqlite'),
    acquire: input.acquire,
    resolveBundle: async (module, enbox) => {
      const internal = internalWorkspaceBundle(module);
      if (internal) return internal;
      return resolveCatalogBundleFromEnbox(enbox, module, true);
    },
  });
  return {
    async initializeSession() {
      /* session handle owned by acquire() */
    },
    verifyDeviceDelegate: input.verifyDeviceDelegate,
    execute: (op, assertActive) => store.execute(op, assertActive),
    probeRecordVersion: input.probeRecordVersion,
    async zeroize() {
      store.checkpoint();
      store.close();
    },
  };
}

/**
 * Dedicated GCP Intel TDX User Worker Runtime (Steps 1–2):
 * - Composes real `BackgroundWorkspace` + `BackgroundDwnStore` + PII-scrubbed web fetch/search + `AppDataSources`.
 * - Connects outbound-only via WebSocket to `ConfidentialSessionDO` (never exposes `/internal/worker/*` or `create-app.ts`).
 * - Verifies clock bounds (build floor + ±5–10 min buffer), guest hardening (`tmpfs`, blocked metadata, zero API keys).
 * - Enforces live DWN revocation check on every second-tab/device join.
 * - Completes active jobs after tab close, emits `K_user`-encrypted status & events.
 * - Persists credential-free `checkpoint_ct` before DWN writes, clears on confirm, reconciles safely after crash.
 * - Runs tiered idle shutdown (3–5 min / 30 s / 15–30 s), max-lifetime, relay-disconnect, and Key Locker lease-expiry self-poweroff watchdogs.
 */
export class ConfidentialWorkerRuntime {
  readonly sessionId: string;
  readonly appDataSources: AppDataSources;
  private readonly nowMs: () => number;
  private readonly openTabIdleMs: number;
  private readonly tabsClosedDrainMs: number;
  private readonly unattendedWakeDrainMs: number;
  private readonly maxGuestLifetimeMs: number;
  private readonly leaseSafetyMarginMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly maxClockSkewSeconds: number;

  private relayClient?: ConfidentialRelayClient;
  private workerKeys?: EphemeralX25519KeyPair;
  private ownerDid?: string;
  private kUserBytes?: Uint8Array;
  private keyId?: string;
  private isUnattendedWake = false;
  private openTabs = 0;
  private leaseId?: string;
  private leaseExpiresAtMs?: number;

  private coordinator?: ConfidentialWorkerCoordinator;
  private workspace?: BackgroundWorkspace;
  private dwnBackend?: ConfidentialDwnBackend;

  private readonly tabs = new Map<string, ActiveTabSession>();
  private readonly pendingCheckpoints = new Map<string, CheckpointOutboxState>();
  private readonly reconcileHistory: CheckpointReconcileOutcome[] = [];

  private started = false;
  private shuttingDown = false;
  private shutdownReason?: ShutdownReason;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private lifetimeTimer?: ReturnType<typeof setTimeout>;
  private leaseWatchdogTimer?: ReturnType<typeof setTimeout>;
  private leaseRenewTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: ConfidentialWorkerRuntimeOptions) {
    this.sessionId = options.sessionId;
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
    this.maxGuestLifetimeMs = Math.max(500, options.maxGuestLifetimeMs ?? DEFAULT_MAX_GUEST_LIFETIME_MS);
    this.leaseSafetyMarginMs = Math.max(100, options.leaseSafetyMarginMs ?? DEFAULT_LEASE_SAFETY_MARGIN_MS);
    this.leaseRenewIntervalMs = Math.max(100, options.leaseRenewIntervalMs ?? 15_000);
    this.maxClockSkewSeconds = options.maxClockSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS;
    this.appDataSources = new AppDataSources({
      secret: options.appDataSecret ?? crypto.getRandomValues(new Uint8Array(32)),
    });
  }

  private audit(event: AuditEvent['event'], extra: Partial<Omit<AuditEvent, 'event' | 'sessionId' | 'ts'>> = {}): void {
    this.options.onAudit?.({
      event,
      sessionId: this.sessionId,
      ts: new Date(this.nowMs()).toISOString(),
      ...extra,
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

    this.relayClient = new ConfidentialRelayClient({
      relayUrl: this.options.relayUrl,
      sessionId: this.sessionId,
      webSocketCtor: this.options.webSocketCtor,
      maxDisconnectMs: this.options.maxRelayDisconnectMs ?? DEFAULT_MAX_RELAY_DISCONNECT_MS,
      onOpen: () => {
        this.relayClient?.send({
          type: 'worker_hello',
          sessionId: this.sessionId,
          protocolVersion: CONFIDENTIAL_CHANNEL_VERSION,
          role: 'worker',
          pkW: this.workerKeys!.publicKeyBase64Url,
          guestTimeSeconds: Math.floor(this.nowMs() / 1000),
        });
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

  getPublicKeyBase64Url(): string | undefined {
    return this.workerKeys?.publicKeyBase64Url;
  }

  getOwnerDid(): string | undefined {
    return this.ownerDid;
  }

  getWorkspace(): BackgroundWorkspace | undefined {
    return this.workspace;
  }

  getReconcileHistory(): readonly CheckpointReconcileOutcome[] {
    return [...this.reconcileHistory];
  }

  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  getShutdownReason(): ShutdownReason | undefined {
    return this.shutdownReason;
  }

  private async handleRelayMessage(msg: RelayToWorkerMessage): Promise<void> {
    if (this.shuttingDown) return;
    switch (msg.type) {
      case 'handshake_init':
        await this.handleHandshakeInit(msg);
        return;
      case 'channel_frame':
        await this.handleChannelFrame(msg.tabId, msg.frame);
        return;
      case 'tab_presence':
        this.handleTabPresence(msg.openTabs, msg.closedTabId);
        return;
      case 'checkpoint_ack':
        return;
      case 'wake_grant':
        await this.handleWakeGrant(msg);
        return;
      case 'ping':
        return;
      case 'relay_close':
        if (!this.hasActiveWork()) {
          void this.initiateShutdown('relay_disconnected');
        }
        return;
    }
  }

  private async handleHandshakeInit(msg: Extract<RelayToWorkerMessage, { type: 'handshake_init' }>): Promise<void> {
    if (!this.workerKeys) return;
    const guestTimeSeconds = Math.floor(this.nowMs() / 1000);
    const clock = checkClockSanity({
      guestTimeSeconds,
      browserTimeSeconds: msg.browserTimeSeconds,
      imageBuildTimeSeconds: this.options.manifest.payload.imageBuildTimeSeconds,
      maxSkewSeconds: this.maxClockSkewSeconds,
    });
    if (!clock.ok) {
      this.audit('clock_rejected', { code: clock.code });
      this.relayClient?.send({
        type: 'worker_draining',
        sessionId: this.sessionId,
        reason: 'fatal_security_error',
      });
      await this.initiateShutdown('fatal_security_error');
      return;
    }

    const { evidence, quoteHash } = await buildAttestationEvidenceBundle({
      quoteProvider: this.options.quoteProvider,
      manifest: this.options.manifest,
      challengeB: msg.challengeB,
      pkB: msg.pkB,
      pkW: this.workerKeys.publicKeyBase64Url,
      sessionId: this.sessionId,
      role: 'worker',
      guestTimeSeconds,
      gcpPzid: this.options.gcpPzid,
    });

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
    const confirmTag = await channel.confirmTag();
    this.tabs.set(msg.tabId, {
      tabId: msg.tabId,
      isInitial: msg.isInitial && !this.ownerDid,
      binding,
      channel,
      verifiedOwner: false,
    });
    this.relayClient?.send({
      type: 'attestation_evidence',
      sessionId: this.sessionId,
      tabId: msg.tabId,
      evidence,
      confirmTag,
    });
    this.audit('handshake_ok');
  }

  private async handleWakeGrant(msg: Extract<RelayToWorkerMessage, { type: 'wake_grant' }>): Promise<void> {
    if (!this.workerKeys || this.ownerDid) return;
    // Key Locker unattended wake binds strictly to a synthetic wake channel binding.
    const binding: ConfidentialChannelBinding = {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: this.sessionId,
      quoteHash: sha256Hex(new TextEncoder().encode(this.sessionId)),
      challengeB: msg.sealedBundle.ephemeralPk,
      pkB: msg.sealedBundle.ephemeralPk,
      pkW: this.workerKeys.publicKeyBase64Url,
      role: 'worker',
      peerRole: 'key-locker',
    };
    const credentials = await unsealWorkerCredentials<ConfidentialSessionCredentials>(
      msg.sealedBundle,
      this.workerKeys.privateKey,
      binding,
    );
    await this.activateCredentials(credentials, true);
    if (msg.pendingCheckpoints?.length) {
      await this.reconcileCheckpoints(msg.pendingCheckpoints);
    }
    this.rescheduleIdleTimer();
  }

  private async handleChannelFrame(
    tabId: string,
    frame: Extract<RelayToWorkerMessage, { type: 'channel_frame' }>['frame'],
  ): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      this.audit('relay_rejected_message', { reason: 'unknown_tab_channel' });
      return;
    }
    let opened: { type: string; payload: unknown };
    try {
      opened = await tab.channel.openFrame(frame);
    } catch (err) {
      this.audit('handshake_failed', {
        code: err instanceof ConfidentialSecurityError ? err.code : 'FRAME_REJECTED',
      });
      return;
    }

    if (opened.type === 'seal_credentials') {
      if (this.ownerDid) {
        await this.sendToTab(tab, 'error', { code: 'ALREADY_BOUND', message: 'Worker already bound to an account.' });
        return;
      }
      const envelope = opened.payload as Parameters<typeof unsealWorkerCredentials>[0];
      try {
        const credentials = await unsealWorkerCredentials<ConfidentialSessionCredentials>(
          envelope,
          this.workerKeys!.privateKey,
          tab.binding,
        );
        await this.activateCredentials(credentials, false);
        tab.verifiedOwner = true;
        this.openTabs = Math.max(this.openTabs, 1);
        this.clearIdleTimer();
        await this.sendToTab(tab, 'credentials_ready', { ok: true, keyId: this.keyId });
        if (credentials.pendingCheckpoints?.length) {
          const outcomes = await this.reconcileCheckpoints(credentials.pendingCheckpoints);
          await this.sendToTab(tab, 'checkpoint_reconciled', { outcomes });
        }
        this.rescheduleIdleTimer();
      } catch (err) {
        const code = err instanceof ConfidentialSecurityError ? err.code : 'CREDENTIALS_REJECTED';
        this.audit('handshake_failed', { code });
        await this.sendToTab(tab, 'error', { code, message: 'Could not verify session credentials.' });
        await this.initiateShutdown('fatal_security_error');
      }
      return;
    }

    if (opened.type === 'device_join') {
      if (!this.ownerDid || !this.dwnBackend) {
        await this.sendToTab(tab, 'join_rejected', { code: 'WORKER_NOT_READY' });
        return;
      }
      const proof = opened.payload as DeviceJoinProof;
      const clock = checkClockSanity({
        guestTimeSeconds: Math.floor(this.nowMs() / 1000),
        browserTimeSeconds: proof.peerTimeSeconds,
        imageBuildTimeSeconds: this.options.manifest.payload.imageBuildTimeSeconds,
        maxSkewSeconds: this.maxClockSkewSeconds,
      });
      if (!clock.ok) {
        this.audit('clock_rejected', { code: clock.code });
        await this.sendToTab(tab, 'join_rejected', { code: clock.code, message: clock.userMessage });
        tab.channel.zeroize();
        this.tabs.delete(tabId);
        return;
      }
      if (proof.ownerDid !== this.ownerDid) {
        this.audit('join_revoked', { code: 'WRONG_OWNER' });
        await this.sendToTab(tab, 'join_rejected', { code: 'WRONG_OWNER' });
        tab.channel.zeroize();
        this.tabs.delete(tabId);
        return;
      }
      // Mandatory live DWN revocation check on second-tab / second-device join (fails closed!).
      let check: DwnRevocationCheckResult;
      try {
        check = await this.dwnBackend.verifyDeviceDelegate(proof);
      } catch {
        check = { valid: false, reason: 'unreachable' };
      }
      if (!check.valid) {
        this.audit('join_revoked', { code: check.reason ?? 'revoked' });
        await this.sendToTab(tab, 'join_rejected', {
          code: check.reason === 'unreachable' ? 'DWN_UNAVAILABLE' : 'DEVICE_REVOKED',
        });
        tab.channel.zeroize();
        this.tabs.delete(tabId);
        return;
      }
      tab.verifiedOwner = true;
      tab.delegateDid = proof.delegateDid;
      this.openTabs = Math.max(this.openTabs, this.verifiedTabCount());
      this.clearIdleTimer();
      this.audit('join_accepted');
      await this.sendToTab(tab, 'join_accepted', { ok: true, keyId: this.keyId });
      this.rescheduleIdleTimer();
      return;
    }

    // All subsequent commands strictly require a verified owner channel.
    if (!tab.verifiedOwner || !this.workspace || !this.kUserBytes || !this.keyId) {
      await this.sendToTab(tab, 'error', { code: 'UNAUTHENTICATED_CHANNEL' });
      return;
    }

    this.clearIdleTimer();
    if (opened.type === 'job_submit') {
      const env = opened.payload as EncryptedQueueEnvelope;
      await this.handleEncryptedJobSubmit(tab, env);
    } else if (opened.type === 'reconcile_checkpoints') {
      const { envelopes } = opened.payload as { envelopes: EncryptedQueueEnvelope[] };
      const outcomes = await this.reconcileCheckpoints(envelopes ?? []);
      await this.sendToTab(tab, 'checkpoint_reconciled', { outcomes });
    } else if (opened.type === 'owner_purge') {
      await this.handleOwnerPurge();
    } else if (opened.type === 'ping') {
      await this.sendToTab(tab, 'pong', { ts: this.nowMs() });
    } else {
      await this.sendToTab(tab, 'error', { code: 'UNKNOWN_COMMAND' });
    }
    this.rescheduleIdleTimer();
  }

  private async activateCredentials(credentials: ConfidentialSessionCredentials, unattended: boolean): Promise<void> {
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

    const kUser = fromBase64Url(credentials.kUser);
    const derivedKeyId = deriveUserKeyId(kUser);
    if (credentials.keyId !== derivedKeyId) {
      kUser.fill(0);
      throw new QueueKeyMismatchError();
    }

    this.ownerDid = credentials.ownerDid;
    this.kUserBytes = kUser;
    this.keyId = derivedKeyId;
    this.isUnattendedWake = unattended;

    // Initialize RAM-only `BackgroundDwnStore` backend.
    if (this.options.dwnBackend) {
      this.dwnBackend = this.options.dwnBackend;
    } else if (this.options.acquireEnboxHandle) {
      this.dwnBackend = createRamBackgroundDwnBackend({
        ownerDid: this.ownerDid,
        workDir: this.options.workDir,
        acquire: this.options.acquireEnboxHandle,
        verifyDeviceDelegate: async () => ({ valid: false, reason: 'unreachable' }),
        probeRecordVersion: async () => ({ status: 'unreachable' }),
      });
    } else {
      throw new ConfidentialSecurityError('No confidential DWN backend configured.', 'DWN_BACKEND_MISSING', 500);
    }
    await this.dwnBackend.initializeSession(credentials);

    this.coordinator = new ConfidentialWorkerCoordinator({
      ownerDid: this.ownerDid,
      pollMs: this.options.pollMs ?? 50,
      executeDwn: (op, assertActive) => this.dwnBackend!.execute(op, assertActive),
      onBeforeDwnWrite: state => this.persistEncryptedCheckpoint(state),
      onDwnWriteConfirmed: (operationId, jobId) => this.clearCheckpoint(operationId, jobId),
      onJobDiagnostic: diag => {
        this.audit('job_failed', { code: diag.code });
      },
    });

    const webFetchTool = this.options.webFetchTool ?? (() => createWebFetchTool());
    this.workspace = new BackgroundWorkspace(this.coordinator as unknown as CloudCoordinator, {
      inference: adaptTinfoilInference(this.options.inference),
      webFetchTool,
      searchTools: this.options.searchTools,
      dataSources: this.appDataSources,
      now: this.nowMs,
    });
    this.workspace.start();

    // Anti-split-brain lease watchdog for Key-Locker-woken VMs.
    if (credentials.wake) {
      this.armLeaseWatchdog(credentials.wake.leaseId, credentials.wake.leaseExpiresAtMs);
    }
    this.audit('credentials_unsealed');
  }

  private armLeaseWatchdog(leaseId: string, leaseExpiresAtMs: number): void {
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

    if (this.options.leaseClient && !this.leaseRenewTimer) {
      this.leaseRenewTimer = setInterval(() => {
        if (this.shuttingDown || !this.ownerDid || !this.leaseId) return;
        void this.options
          .leaseClient!.renewLease({ sessionId: this.sessionId, leaseId: this.leaseId, ownerDid: this.ownerDid })
          .then(res => {
            if (!res.ok || !res.leaseExpiresAtMs) {
              this.audit('lease_watchdog_fired', { code: 'LEASE_RENEW_FAILED' });
              void this.initiateShutdown('lease_renew_failed');
              return;
            }
            this.leaseExpiresAtMs = res.leaseExpiresAtMs;
            armExpiryTimer();
            this.audit('lease_renewed');
          })
          .catch(() => {
            this.audit('lease_watchdog_fired', { code: 'LEASE_RENEW_ERROR' });
            void this.initiateShutdown('lease_renew_failed');
          });
      }, this.leaseRenewIntervalMs);
      this.leaseRenewTimer.unref?.();
    }
  }

  /** Persists credential-free `checkpoint_ct` encrypted under `K_user` before any DWN write. */
  async persistEncryptedCheckpoint(state: CheckpointOutboxState): Promise<void> {
    if (!this.kUserBytes || !this.keyId || !this.ownerDid) {
      throw new ConfidentialSecurityError('Worker credentials not initialized.', 'NOT_READY', 409);
    }
    assertCredentialFreeCheckpoint(state);
    this.pendingCheckpoints.set(state.operationId, state);
    const envelope = await encryptQueueEnvelope(
      this.kUserBytes,
      {
        workspace: this.ownerDid,
        jobId: state.jobId,
        keyId: this.keyId,
        field: 'checkpoint_ct',
        direction: 'worker_to_queue',
        version: QUEUE_ENVELOPE_VERSION,
      },
      state,
    );
    this.relayClient?.send({
      type: 'checkpoint_put',
      sessionId: this.sessionId,
      operationId: state.operationId,
      envelope,
    });
    this.audit('checkpoint_saved');
  }

  async clearCheckpoint(operationId: string, jobId: string): Promise<void> {
    this.pendingCheckpoints.delete(operationId);
    this.relayClient?.send({
      type: 'checkpoint_clear',
      sessionId: this.sessionId,
      operationId,
      jobId,
    });
    this.audit('checkpoint_cleared');
  }

  /**
   * Reconciles pending `checkpoint_ct` blobs received after a mid-write `TERMINATE` crash:
   * - Detects `keyId` mismatch and pauses safely without decrypting/retrying.
   * - Probes live DWN version under current permissions.
   * - Clears already-committed writes, flags unchanged entries safe to retry, and pauses on conflict/permission/unreachable.
   */
  async reconcileCheckpoints(envelopes: readonly EncryptedQueueEnvelope[]): Promise<CheckpointReconcileOutcome[]> {
    if (!this.kUserBytes || !this.keyId || !this.ownerDid || !this.dwnBackend) {
      throw new ConfidentialSecurityError('Worker credentials not initialized.', 'NOT_READY', 409);
    }
    const outcomes: CheckpointReconcileOutcome[] = [];
    for (const envelope of envelopes) {
      let state: CheckpointOutboxState;
      try {
        state = await decryptQueueEnvelope<CheckpointOutboxState>(this.kUserBytes, envelope, {
          workspace: this.ownerDid,
          jobId: envelope.jobId,
          keyId: this.keyId,
          field: 'checkpoint_ct',
          direction: 'worker_to_queue',
          version: QUEUE_ENVELOPE_VERSION,
        });
        assertCredentialFreeCheckpoint(state);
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

      const probe = await this.dwnBackend.probeRecordVersion(state.module, state.path, state.recordId);
      if (probe.status === 'permission_denied') {
        outcomes.push({
          state: 'paused_permission',
          operationId: state.operationId,
          recordId: state.recordId,
          code: 'BACKGROUND_PERMISSION_REQUIRED',
        });
        this.audit('checkpoint_reconciled', { code: 'BACKGROUND_PERMISSION_REQUIRED' });
      } else if (probe.status === 'unreachable') {
        outcomes.push({
          state: 'paused_unreachable',
          operationId: state.operationId,
          recordId: state.recordId,
          code: 'DWN_UNAVAILABLE',
        });
        this.audit('checkpoint_reconciled', { code: 'DWN_UNAVAILABLE' });
      } else if (
        (state.kind === 'delete' && probe.status === 'missing') ||
        (state.kind === 'write' && probe.status === 'exists' && probe.cid === state.targetDataCid)
      ) {
        await this.clearCheckpoint(state.operationId, state.jobId);
        outcomes.push({
          state: 'committed_cleared',
          operationId: state.operationId,
          recordId: state.recordId,
        });
        this.audit('checkpoint_reconciled', { code: 'COMMITTED_CLEARED' });
      } else if (
        (state.expectedDataCid === null && probe.status === 'missing') ||
        (state.expectedDataCid !== null && probe.status === 'exists' && probe.cid === state.expectedDataCid)
      ) {
        outcomes.push({
          state: 'safe_to_retry',
          operationId: state.operationId,
          recordId: state.recordId,
        });
        this.audit('checkpoint_reconciled', { code: 'SAFE_TO_RETRY' });
      } else {
        outcomes.push({
          state: 'paused_conflict',
          operationId: state.operationId,
          recordId: state.recordId,
          code: 'BACKGROUND_RECORD_CONFLICT',
        });
        this.audit('checkpoint_reconciled', { code: 'BACKGROUND_RECORD_CONFLICT' });
      }
    }
    this.reconcileHistory.push(...outcomes);
    return outcomes;
  }

  private async handleEncryptedJobSubmit(tab: ActiveTabSession, env: EncryptedQueueEnvelope): Promise<void> {
    if (!this.kUserBytes || !this.keyId || !this.ownerDid || !this.workspace) return;
    let payload: { kind: string; requestId: string; input: unknown };
    try {
      payload = await decryptQueueEnvelope(this.kUserBytes, env, {
        workspace: this.ownerDid,
        jobId: env.jobId,
        keyId: this.keyId,
        field: 'submission',
        direction: 'browser_to_worker',
        version: QUEUE_ENVELOPE_VERSION,
      });
    } catch (err) {
      await this.sendToTab(tab, 'error', {
        code: err instanceof ConfidentialSecurityError ? err.code : 'QUEUE_DECRYPT_FAILED',
      });
      return;
    }

    this.audit('job_started');
    try {
      const job = this.workspace.submit(
        this.ownerDid,
        payload.kind as Parameters<BackgroundWorkspace['submit']>[1],
        payload.input,
        payload.requestId,
      );
      const statusEnv = await encryptQueueEnvelope(
        this.kUserBytes,
        {
          workspace: this.ownerDid,
          jobId: env.jobId,
          keyId: this.keyId,
          field: 'status',
          direction: 'worker_to_browser',
          version: QUEUE_ENVELOPE_VERSION,
        },
        { jobId: job.id, status: job.status },
      );
      this.relayClient?.send({ type: 'queue_event', sessionId: this.sessionId, envelope: statusEnv });
      await this.sendToTab(tab, 'job_accepted', { jobId: job.id, status: job.status });
      this.trackJobCompletion(job.id, env.jobId);
    } catch (err) {
      const errEnv = await encryptQueueEnvelope(
        this.kUserBytes,
        {
          workspace: this.ownerDid,
          jobId: env.jobId,
          keyId: this.keyId,
          field: 'error',
          direction: 'worker_to_browser',
          version: QUEUE_ENVELOPE_VERSION,
        },
        {
          code: err instanceof ConfidentialSecurityError ? err.code : 'JOB_REJECTED',
        },
      );
      this.relayClient?.send({ type: 'queue_event', sessionId: this.sessionId, envelope: errEnv });
      await this.sendToTab(tab, 'error', { code: 'JOB_REJECTED' });
    }
  }

  /** Submits an encrypted-queue status update when an active job finishes, even if all browser tabs closed! */
  private trackJobCompletion(internalJobId: string, queueJobId: string): void {
    const check = setInterval(() => {
      if (this.shuttingDown || !this.coordinator || !this.ownerDid || !this.kUserBytes || !this.keyId) {
        clearInterval(check);
        return;
      }
      let job: ReturnType<ConfidentialWorkerCoordinator['jobs']['get']>;
      try {
        job = this.coordinator.jobs.get(this.ownerDid, internalJobId);
      } catch {
        clearInterval(check);
        return;
      }
      if (job.status === 'queued' || job.status === 'running') return;
      clearInterval(check);
      void (async () => {
        if (!this.kUserBytes || !this.keyId || !this.ownerDid) return;
        const field = job.status === 'failed' ? 'error' : 'result';
        const env = await encryptQueueEnvelope(
          this.kUserBytes,
          {
            workspace: this.ownerDid,
            jobId: queueJobId,
            keyId: this.keyId,
            field,
            direction: 'worker_to_browser',
            version: QUEUE_ENVELOPE_VERSION,
          },
          { jobId: job.id, status: job.status, result: job.result, error: job.error },
        );
        this.relayClient?.send({ type: 'queue_event', sessionId: this.sessionId, envelope: env });
        this.audit(job.status === 'failed' ? 'job_failed' : 'job_completed', {
          code: job.status,
        });
        this.rescheduleIdleTimer();
      })();
    }, 50);
    check.unref?.();
  }

  private async handleOwnerPurge(): Promise<void> {
    if (this.ownerDid && this.coordinator) {
      await this.coordinator.purgeOwner(this.ownerDid);
    }
    this.pendingCheckpoints.clear();
    await this.initiateShutdown('owner_purge');
  }

  private handleTabPresence(openTabs: number, closedTabId?: string): void {
    this.openTabs = Math.max(0, openTabs);
    if (closedTabId) {
      const closed = this.tabs.get(closedTabId);
      if (closed) {
        closed.channel.zeroize();
        this.tabs.delete(closedTabId);
      }
    }
    this.audit('tab_presence', { count: this.openTabs });
    // Closing the tab does NOT abort accepted work! Wait until work drains, then arm 30 s timer.
    this.rescheduleIdleTimer();
  }

  private verifiedTabCount(): number {
    let count = 0;
    for (const tab of this.tabs.values()) {
      if (tab.verifiedOwner) count += 1;
    }
    return count;
  }

  private hasActiveWork(): boolean {
    return Boolean(this.coordinator?.hasActiveJobs());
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
      delayMs = this.unattendedWakeDrainMs;
      reason = 'unattended_wake_drained';
    } else if (this.openTabs === 0) {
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

  private async sendToTab(tab: ActiveTabSession, type: string, payload: unknown): Promise<void> {
    if (tab.channel.isZeroized()) return;
    const frame = await tab.channel.sealFrame(type, payload);
    this.relayClient?.send({
      type: 'channel_frame',
      sessionId: this.sessionId,
      tabId: tab.tabId,
      frame,
    });
  }

  /**
   * Drains, zeroizes RAM (`K_user`, channels, DWN delegates), removes tmpfs workspace,
   * releases Key Locker lease if active, and invokes `poweroff(reason)`.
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
    if (this.leaseWatchdogTimer) {
      clearTimeout(this.leaseWatchdogTimer);
      this.leaseWatchdogTimer = undefined;
    }
    if (this.leaseRenewTimer) {
      clearInterval(this.leaseRenewTimer);
      this.leaseRenewTimer = undefined;
    }

    this.relayClient?.send({
      type: 'worker_draining',
      sessionId: this.sessionId,
      reason,
    });

    for (const tab of this.tabs.values()) {
      tab.channel.zeroize();
    }
    this.tabs.clear();
    this.pendingCheckpoints.clear();

    if (this.coordinator) {
      await this.coordinator.close();
      this.coordinator = undefined;
    }
    if (this.dwnBackend) {
      await this.dwnBackend.zeroize();
      this.dwnBackend = undefined;
    }
    if (this.leaseId && this.ownerDid && this.options.leaseClient && reason !== 'lease_expiring') {
      await this.options.leaseClient
        .releaseLease({ sessionId: this.sessionId, leaseId: this.leaseId, ownerDid: this.ownerDid })
        .catch(() => {});
    }

    if (this.kUserBytes) {
      this.kUserBytes.fill(0);
      this.kUserBytes = undefined;
    }
    this.keyId = undefined;
    this.workerKeys = undefined;
    this.relayClient?.close(reason);

    await rm(this.options.workDir, { recursive: true, force: true }).catch(() => {});
    this.audit('shutdown_complete', { reason });
    await this.options.poweroff?.(reason);
  }
}
