import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { join } from 'node:path';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  DEFAULT_PINNED_MANIFEST_KEYS,
  PRODUCTION_MIN_MANIFEST_SIGNATURES,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type ReleaseManifestRole,
} from '@briand/shared/confidential-attestation';
import {
  createHardwareTsmQuoteProvider,
  DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH,
  DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH,
  loadTdxVerifierWasmBytes,
  loadVerifiedReleaseManifest,
  readEnclaveInstanceMetadata,
} from '@briand/shared/enclave-bootstrap';
import { isPrivateIpv4 } from '@briand/shared/oauth-mcp';
import {
  DEFAULT_PINNED_REKOR_LOGGING_KEYS,
  DEFAULT_PINNED_REKOR_LOGS,
  type PinnedRekorLogKey,
  type PinnedRekorLoggingKey,
} from '@briand/shared/rekor-proof';
import { MAX_RPC_REASSEMBLED_BYTES } from '@briand/shared/confidential-channel';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import { DwnInterface } from '@enbox/agent';
import { DwnResponseError } from '@enbox/api';
import express, { type NextFunction, type Request, type Response } from 'express';
import { KeyLockerError } from '../../key-locker/src/types.js';
import { createWasmTdxVerifierBackend } from '../../tdx-verifier/src/index.js';
import { createBackgroundRouter } from './background-routes.js';
import { mountSpeechRoutes, type SpeechRouteControl } from './app/speech-routes.js';
import { EntitlementError, TurnError, type OwnerAuth } from './http-error.js';
import { readBoundedJson } from './http-utils.js';
import {
  resolveTtsVoiceCatalog,
  SpeechSynthesisError,
  TinfoilEhbpSpeechSynthesizer,
  type SpeechSynthesisProvider,
} from './speech-synthesis.js';
import {
  SpeechTranscriptionError,
  TinfoilEhbpSpeechTranscriber,
  type SpeechTranscriptionProvider,
} from './speech-transcription.js';
import type { TdxQuoteProvider } from './confidential-attestation-provider.js';
import {
  ConfidentialSecurityError,
  type AuditEvent,
  type ConfidentialSessionCredentials,
  type RelayReadyMessage,
  type SignedReleaseManifest,
} from './confidential-contracts.js';
import { fetchIntelPcsCollateralForQuote } from './confidential-pcs-collateral.js';
import {
  ConfidentialMcpTunnelListener,
  createConfidentialConnectorsRouter,
  createWorkerIngressAttestationVerifier,
} from './confidential-mcp/index.js';
import { ConfidentialBraveWebSearch } from './confidential-web-search.js';
import {
  ConfidentialWorkerRuntime,
  createRamBackgroundDwnBackend,
  type ConfidentialDwnBackend,
  type EncryptedRpcRequest,
  type EncryptedRpcResponse,
} from './confidential-worker-runtime.js';
import {
  DEFAULT_TINFOIL_MODELS,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  type InferenceProvider,
} from './inference/index.js';
import {
  DelegatedDwnSessionPool,
  hasCurrentModuleGrants,
  type SealedDelegatedSessionPayload,
} from './mcp/stores/index.js';
import { MemoryMcpError } from './mcp/server/types.js';
import { TinfoilEhbpAttachmentAnalyzer } from './media-analysis.js';
import { MemorySemanticIndex, TinfoilEhbpEmbeddingProvider } from './memory-embeddings.js';
import { GuardedInferenceProvider } from './policy.js';
import { TinfoilEhbpSafetyClassifier } from './safety-classifier.js';

const DEFAULT_INSTANCE_METADATA_PATH = DEFAULT_ENCLAVE_INSTANCE_METADATA_PATH;
const DEFAULT_RELEASE_MANIFEST_URL = 'https://private.briand.app/.well-known/briand-release-manifest.json';
const DEFAULT_LOCAL_MANIFEST_PATH = DEFAULT_ENCLAVE_LOCAL_MANIFEST_PATH;
const DEFAULT_RELAY_ORIGIN = 'wss://private-api.briand.app';
export const MAX_CONFIDENTIAL_BINARY_RPC_BYTES = Math.floor(((MAX_RPC_REASSEMBLED_BYTES - 16_384) * 3) / 4);

export { DEFAULT_PINNED_MANIFEST_KEYS };

function resolvePinnedManifestKeys(override?: readonly PinnedManifestPublicKey[]): readonly PinnedManifestPublicKey[] {
  if (override?.length) return override;
  const raw = process.env.BRIAND_MANIFEST_KEYS_JSON?.trim();
  if (!raw) return DEFAULT_PINNED_MANIFEST_KEYS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfidentialSecurityError(
      'BRIAND_MANIFEST_KEYS_JSON is not valid JSON.',
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length < PRODUCTION_MIN_MANIFEST_SIGNATURES ||
    parsed.some(
      entry =>
        !entry ||
        typeof entry !== 'object' ||
        typeof (entry as PinnedManifestPublicKey).keyId !== 'string' ||
        !(entry as PinnedManifestPublicKey).keyId ||
        (entry as PinnedManifestPublicKey).publicKeyJwk?.kty !== 'OKP' ||
        (entry as PinnedManifestPublicKey).publicKeyJwk?.crv !== 'Ed25519' ||
        typeof (entry as PinnedManifestPublicKey).publicKeyJwk?.x !== 'string',
    )
  ) {
    throw new ConfidentialSecurityError(
      `BRIAND_MANIFEST_KEYS_JSON must be an array of at least ${PRODUCTION_MIN_MANIFEST_SIGNATURES} Ed25519 PinnedManifestPublicKey entries.`,
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  const distinctX = new Set((parsed as PinnedManifestPublicKey[]).map(entry => entry.publicKeyJwk.x)).size;
  if (distinctX < PRODUCTION_MIN_MANIFEST_SIGNATURES) {
    throw new ConfidentialSecurityError(
      `BRIAND_MANIFEST_KEYS_JSON must contain at least ${PRODUCTION_MIN_MANIFEST_SIGNATURES} distinct Ed25519 public keys.`,
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  return parsed as PinnedManifestPublicKey[];
}

function resolvePinnedRekorLogs(override?: readonly PinnedRekorLogKey[]): readonly PinnedRekorLogKey[] {
  if (override?.length) return override;
  const raw = process.env.BRIAND_REKOR_LOGS_JSON?.trim();
  if (!raw) return DEFAULT_PINNED_REKOR_LOGS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfidentialSecurityError(
      'BRIAND_REKOR_LOGS_JSON is not valid JSON.',
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new ConfidentialSecurityError(
      'BRIAND_REKOR_LOGS_JSON must be a non-empty array of PinnedRekorLogKey entries.',
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  return parsed as PinnedRekorLogKey[];
}

function resolvePinnedRekorLoggingKeys(override?: readonly PinnedRekorLoggingKey[]): readonly PinnedRekorLoggingKey[] {
  if (override?.length) return override;
  const raw = process.env.BRIAND_REKOR_LOGGING_KEYS_JSON?.trim();
  if (!raw) return DEFAULT_PINNED_REKOR_LOGGING_KEYS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfidentialSecurityError(
      'BRIAND_REKOR_LOGGING_KEYS_JSON is not valid JSON.',
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new ConfidentialSecurityError(
      'BRIAND_REKOR_LOGGING_KEYS_JSON must be a non-empty array of PinnedRekorLoggingKey entries.',
      'INVALID_MANIFEST_PIN_CONFIG',
      500,
    );
  }
  return parsed as PinnedRekorLoggingKey[];
}

export interface GuestInstanceMetadata {
  sessionId: string;
  instanceId: string;
  zone: string;
  projectNumber?: string;
  internalIp?: string;
}

export function loadGuestInstanceMetadata(path = DEFAULT_INSTANCE_METADATA_PATH): GuestInstanceMetadata {
  const meta = readEnclaveInstanceMetadata(path, { deriveSessionIdFromBwPrefix: true });
  if (!meta.sessionId || !meta.instanceId || !meta.zone) {
    throw new ConfidentialSecurityError(
      'Guest instance metadata missing required sessionId, instanceId, or zone.',
      'INVALID_INSTANCE_METADATA',
      500,
    );
  }
  return {
    sessionId: meta.sessionId,
    instanceId: meta.instanceId,
    zone: meta.zone,
    ...(meta.projectNumber ? { projectNumber: meta.projectNumber } : {}),
    ...(meta.internalIp ? { internalIp: meta.internalIp } : {}),
  };
}

export async function loadSignedReleaseManifest(options: {
  manifestUrl?: string;
  localPath?: string;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
  pinnedPublicKeys?: readonly PinnedManifestPublicKey[];
  pinnedRekorLogs?: readonly PinnedRekorLogKey[];
  pinnedRekorLoggingKeys?: readonly PinnedRekorLoggingKey[];
  expectedRole?: ReleaseManifestRole;
  minSignatures?: number;
  nowSeconds?: number;
  expectedChannel?: ReleaseManifestPayload['channel'];
}): Promise<SignedReleaseManifest> {
  return loadVerifiedReleaseManifest({
    manifestUrl: options.manifestUrl ?? DEFAULT_RELEASE_MANIFEST_URL,
    localPath: options.localPath ?? DEFAULT_LOCAL_MANIFEST_PATH,
    expectedRole: options.expectedRole ?? 'worker',
    expectedChannel: options.expectedChannel ?? 'private-experimental',
    expectedTrustRootsSha256: process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256?.trim() || undefined,
    minSignatures: options.minSignatures,
    pinnedPublicKeys: resolvePinnedManifestKeys(options.pinnedPublicKeys),
    pinnedRekorLogs: resolvePinnedRekorLogs(options.pinnedRekorLogs),
    pinnedRekorLoggingKeys: resolvePinnedRekorLoggingKeys(options.pinnedRekorLoggingKeys),
    requireRekorCoolingOff: false,
    nowSeconds: options.nowSeconds,
    fetchImpl: options.fetchImpl,
    retryDelayMs: options.retryDelayMs,
    label: 'signed',
    createError: (msg, code, status) => new ConfidentialSecurityError(msg, code, status),
  });
}

/** Builds exact `TinfoilEhbpTransport.create` base options (no trailing `/v1` — SDK appends `/v1/*`). */
export function buildTinfoilTransportOptions(input: {
  proxyBaseUrl: string;
  workerProxyToken: string;
  sessionId: string;
}) {
  return {
    proxyURL: input.proxyBaseUrl.replace(/\/+$/, '').replace(/\/v1$/i, ''),
    workerProxyToken: input.workerProxyToken,
    sessionId: input.sessionId,
    models: DEFAULT_TINFOIL_MODELS,
  };
}

/** Lazily initializes `TinfoilEhbpProvider` and all modality adapters once `relay_ready` supplies proxy credentials. */
export class LazyTinfoilSuite {
  private token?: string;
  private proxyBaseUrl?: string;
  private initPromise?: Promise<{
    transport: TinfoilEhbpTransport;
    rawProvider: TinfoilEhbpProvider;
    provider: GuardedInferenceProvider;
    safety: TinfoilEhbpSafetyClassifier;
    embeddings: TinfoilEhbpEmbeddingProvider;
    media: TinfoilEhbpAttachmentAnalyzer;
    speechTranscriber: TinfoilEhbpSpeechTranscriber;
    speechSynthesizer: TinfoilEhbpSpeechSynthesizer;
  }>;

  constructor(
    private readonly sessionId: string,
    private readonly getExtraProtectedValues: () => readonly (string | undefined)[] = () => [],
  ) {}

  setRelayGrant(workerProxyToken: string, proxyBaseUrl: string): void {
    this.token = workerProxyToken;
    this.proxyBaseUrl = proxyBaseUrl;
  }

  async get() {
    if (!this.token || !this.proxyBaseUrl) {
      throw new ConfidentialSecurityError(
        'Relay proxy grant not yet received; refusing any fallback.',
        'CONFIDENTIAL_INFERENCE_UNAVAILABLE',
        503,
      );
    }
    if (!this.initPromise) {
      const baseOpts = buildTinfoilTransportOptions({
        proxyBaseUrl: this.proxyBaseUrl,
        workerProxyToken: this.token,
        sessionId: this.sessionId,
      });
      const token = this.token;
      this.initPromise = TinfoilEhbpTransport.create({
        ...baseOpts,
        workerProxyToken: () => this.token ?? token,
      })
        .then(transport => {
          const safety = new TinfoilEhbpSafetyClassifier({ transport });
          const rawProvider = new TinfoilEhbpProvider(transport);
          const protectedValues = () => [this.token, ...this.getExtraProtectedValues()];
          const provider = new GuardedInferenceProvider(rawProvider, safety, protectedValues);
          return {
            transport,
            rawProvider,
            provider,
            safety,
            embeddings: new TinfoilEhbpEmbeddingProvider({ transport }),
            media: new TinfoilEhbpAttachmentAnalyzer({ transport, safety }),
            speechTranscriber: new TinfoilEhbpSpeechTranscriber({
              transport,
              protectedValues,
            }),
            speechSynthesizer: new TinfoilEhbpSpeechSynthesizer({
              transport,
              maxAudioBytes: MAX_CONFIDENTIAL_BINARY_RPC_BYTES,
              protectedValues,
            }),
          };
        })
        .catch(err => {
          this.initPromise = undefined;
          throw err;
        });
    }
    return this.initPromise;
  }

  asInferenceProvider(): InferenceProvider {
    return {
      model: DEFAULT_TINFOIL_MODELS.chat,
      models: {
        chat: DEFAULT_TINFOIL_MODELS.chat,
        catalog: DEFAULT_TINFOIL_MODELS.catalog,
        appPlanning: DEFAULT_TINFOIL_MODELS.appPlanning,
        appCode: DEFAULT_TINFOIL_MODELS.appCode,
        webSearch: DEFAULT_TINFOIL_MODELS.webSearch,
      },
      guarded: true,
      run: async input => (await this.get()).provider.run(input),
      generate: async input => (await this.get()).provider.generate(input),
    };
  }

  asSpeechTranscriber(): Pick<SpeechTranscriptionProvider, 'transcribe'> {
    return {
      transcribe: async (input, opts) => (await this.get()).speechTranscriber.transcribe(input, opts),
    };
  }

  asSpeechSynthesizer(): Pick<SpeechSynthesisProvider, 'model' | 'defaultVoice' | 'voices' | 'synthesize'> {
    const model = DEFAULT_TINFOIL_MODELS.speechSynthesis;
    const catalog = resolveTtsVoiceCatalog(model);
    return {
      model,
      defaultVoice: catalog.defaultVoice,
      voices: catalog.voices,
      synthesize: async (input, opts) => (await this.get()).speechSynthesizer.synthesize(input, opts),
    };
  }

  async close(): Promise<void> {
    if (this.initPromise) {
      const suite = await this.initPromise.catch(() => undefined);
      await suite?.rawProvider.close().catch(() => {});
    }
    this.token = undefined;
    this.proxyBaseUrl = undefined;
    this.initPromise = undefined;
  }
}

export function normalizeLoopbackRpcPath(path: string): string {
  const withSlash = path.startsWith('/') ? path : `/${path}`;
  if (/^\/background(?:\/|\?|$)/.test(withSlash)) return `/api${withSlash}`;
  if (/^\/connectors(?:\/|\?|$)/.test(withSlash)) return `/api${withSlash}`;
  if (/^\/account\/overview(?:\?|$)/.test(withSlash)) return `/api${withSlash}`;
  if (/^\/inference\/(?:transcribe|speak)(?:\?|$)/.test(withSlash)) return `/api${withSlash}`;
  return withSlash;
}

/** Proxies `GET /api/account/overview` to `briand-private-api` `GET /v1/account/overview` with gateway auth. */
export function createAccountOverviewProxyHandler(options: {
  getUpstreamBaseUrl: () => string | undefined;
  getFallbackHeaders?: () => Record<string, string> | undefined;
  fetchImpl?: typeof fetch;
}): express.RequestHandler {
  const send = options.fetchImpl ?? fetch;
  return async (req, res, next) => {
    try {
      const base = options.getUpstreamBaseUrl()?.trim().replace(/\/+$/, '');
      if (!base) {
        res.status(503).json({ error: 'Account overview service is unavailable.', code: 'OVERVIEW_UNAVAILABLE' });
        return;
      }
      const headers = new Headers({ Accept: 'application/json' });
      const authHeader = req.get('authorization')?.trim();
      if (authHeader) {
        headers.set('Authorization', authHeader);
      } else {
        for (const [k, v] of Object.entries(options.getFallbackHeaders?.() ?? {})) {
          if (v) headers.set(k, v);
        }
      }
      const upstream = await send(`${base}/v1/account/overview`, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (upstream.type === 'opaqueredirect' || (upstream.status >= 300 && upstream.status < 400)) {
        await upstream.body?.cancel().catch(() => {});
        res
          .status(502)
          .json({ error: 'Account overview upstream returned a redirect.', code: 'OVERVIEW_UPSTREAM_ERROR' });
        return;
      }
      const payload = await readBoundedJson<unknown>(upstream, {
        maxBytes: 64 * 1024,
        missingBodyError: () => new TurnError(502, 'Account overview returned an empty response.'),
        tooLargeError: () => new TurnError(502, 'Account overview response exceeded size limit.'),
      });
      res.status(upstream.status).json(payload);
    } catch (err) {
      if (err instanceof TurnError) return next(err);
      res.status(502).json({ error: 'Could not reach account overview service.', code: 'OVERVIEW_UNAVAILABLE' });
    }
  };
}

export function createLoopbackErrorHandler(): (err: unknown, req: Request, res: Response, next: NextFunction) => void {
  return (err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof TurnError) {
      const code = (err as TurnError & { code?: unknown }).code;
      res.status(err.status).json({
        error: err.message,
        ...(typeof code === 'string' && code ? { code } : {}),
      });
      return;
    }
    if (err instanceof EntitlementError) {
      res.status(err.status).json({
        error: err.message,
        message: err.message,
        code: err.code,
        ...(err.bucket ? { bucket: err.bucket } : {}),
        ...(err.resetsAt ? { resetsAt: err.resetsAt } : {}),
      });
      return;
    }
    if (
      err instanceof ConfidentialSecurityError ||
      err instanceof KeyLockerError ||
      err instanceof SpeechTranscriptionError ||
      err instanceof SpeechSynthesisError
    ) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: 'Internal worker request failed.', code: 'INTERNAL_ERROR' });
  };
}

export const LOOPBACK_SECRET_HEADER = 'x-briand-loopback-secret';

export function createLoopbackSecretMiddleware(secret: string): express.RequestHandler {
  const expected = Buffer.from(secret, 'utf8');
  return (req, res, next) => {
    const presentedRaw = req.get(LOOPBACK_SECRET_HEADER);
    if (!presentedRaw) {
      res.status(401).json({ error: 'Unauthorized loopback request.', code: 'UNAUTHENTICATED' });
      return;
    }
    const presented = Buffer.from(presentedRaw, 'utf8');
    if (presented.byteLength !== expected.byteLength || !timingSafeEqual(presented, expected)) {
      res.status(401).json({ error: 'Unauthorized loopback request.', code: 'UNAUTHENTICATED' });
      return;
    }
    next();
  };
}

export async function readLoopbackBinaryRpcResponse(
  req: Pick<EncryptedRpcRequest, 'requestId' | 'path'>,
  res: globalThis.Response,
  respHeaders: Record<string, string>,
  options: {
    maxBytes?: number;
    rpcSignal?: AbortSignal;
  } = {},
): Promise<EncryptedRpcResponse> {
  const maxBytes = options.maxBytes ?? MAX_CONFIDENTIAL_BINARY_RPC_BYTES;
  const normalizedPath = normalizeLoopbackRpcPath(req.path);
  const isSpeakRoute = /^\/api\/inference\/speak(?:\?|$)/.test(normalizedPath);
  if (!res.body) {
    return {
      requestId: req.requestId,
      status: res.status,
      headers: respHeaders,
      bodyBase64: '',
    };
  }
  const rawContentLength = res.headers.get('content-length');
  const declaredLength = rawContentLength ? Number(rawContentLength) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await res.body.cancel().catch(() => {});
    return {
      requestId: req.requestId,
      status: 413,
      body: { code: 'RESPONSE_TOO_LARGE', error: 'Response exceeded maximum encrypted channel size.' },
    };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      if (!part.value || part.value.byteLength === 0) continue;
      totalBytes += part.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          requestId: req.requestId,
          status: 413,
          body: { code: 'RESPONSE_TOO_LARGE', error: 'Response exceeded maximum encrypted channel size.' },
        };
      }
      chunks.push(part.value);
    }
  } catch (err) {
    if (options.rpcSignal?.aborted) throw err;
    return {
      requestId: req.requestId,
      status: 503,
      body: isSpeakRoute
        ? { code: 'unavailable', error: 'Voice synthesis is temporarily unavailable. Please try again.' }
        : { code: 'STREAM_INTERRUPTED', error: 'Response stream was interrupted.' },
    };
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return {
    requestId: req.requestId,
    status: res.status,
    headers: respHeaders,
    bodyBase64: Buffer.concat(chunks, totalBytes).toString('base64'),
  };
}

export function createLoopbackAuth(getOwnerDid: () => string | undefined): OwnerAuth {
  const requireOwner = async () => {
    const owner = getOwnerDid();
    if (!owner) {
      throw new ConfidentialSecurityError('Worker session is not yet bound to an owner.', 'UNAUTHENTICATED', 401);
    }
    return owner;
  };
  return {
    account: () => getOwnerDid(),
    principal: () => getOwnerDid(),
    requireManagement: requireOwner,
  };
}

function logAudit(event: AuditEvent): void {
  // Operational metadata only — zero prompts, titles, URLs, records, keys, or raw exception text.
  console.log(JSON.stringify(event));
}

export function createBoundConfidentialDwnBackend(input: {
  getInner: () => ConfidentialDwnBackend | undefined;
  initializeSession: ConfidentialDwnBackend['initializeSession'];
  refreshSession?: ConfidentialDwnBackend['refreshSession'];
  verifyDeviceDelegate: ConfidentialDwnBackend['verifyDeviceDelegate'];
  probeRecordVersion: ConfidentialDwnBackend['probeRecordVersion'];
  zeroize: ConfidentialDwnBackend['zeroize'];
}): ConfidentialDwnBackend {
  return {
    supportsPreparedCheckpoint: true,
    initializeSession: input.initializeSession,
    ...(input.refreshSession ? { refreshSession: input.refreshSession } : {}),
    execute: (op, assertActive, hooks) => {
      const inner = input.getInner();
      if (!inner) throw new ConfidentialSecurityError('DWN backend not initialized.', 'NOT_READY', 503);
      return inner.execute(op, assertActive, hooks);
    },
    verifyDeviceDelegate: input.verifyDeviceDelegate,
    probeRecordVersion: input.probeRecordVersion,
    forget: (recordIds, jobIds) => {
      input.getInner()?.forget?.(recordIds, jobIds);
    },
    zeroize: input.zeroize,
  };
}

export function resolveConfidentialArtifactRootDir(sessionId: string): string {
  return join(process.env.BRIAND_SANDBOX_TMPFS_DIR || '/var/lib/briand', 'microapps', sessionId);
}

export interface WorkerRelayRuntimeConfig {
  braveApiKey?: string;
  vapidSecret?: string;
  externalMediaEnabled: boolean;
}

/**
 * Updates worker relay runtime configuration from a verified `relay_ready` frame.
 * Preserves RAM-only secret keys when omitted on reconnect while always taking the
 * relay's latest `externalMediaEnabled` capability decision (defaulting to `false`
 * when omitted by an older or rolled-back relay).
 */
export function applyRelayReadyToWorkerConfig(
  current: WorkerRelayRuntimeConfig,
  ready: Pick<RelayReadyMessage, 'braveApiKey' | 'vapidSecret' | 'externalMediaEnabled'>,
): WorkerRelayRuntimeConfig {
  const nextBraveKey = ready.braveApiKey?.trim();
  const nextVapidSecret = ready.vapidSecret?.trim();
  return {
    braveApiKey: nextBraveKey || current.braveApiKey,
    vapidSecret: nextVapidSecret || current.vapidSecret,
    externalMediaEnabled: ready.externalMediaEnabled === true,
  };
}

export async function runConfidentialWorkerMain(): Promise<void> {
  process.env.BRIAND_REQUIRE_STRONG_SANDBOX = '1';
  const meta = loadGuestInstanceMetadata(process.env.BRIAND_INSTANCE_METADATA_PATH || DEFAULT_INSTANCE_METADATA_PATH);
  const workDir = join(process.env.BRIAND_WORKER_TMPFS_DIR || '/run/briand-worker', meta.sessionId);
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const artifactRootDir = resolveConfidentialArtifactRootDir(meta.sessionId);
  mkdirSync(artifactRootDir, { recursive: true, mode: 0o700 });

  const quoteProvider: TdxQuoteProvider = createHardwareTsmQuoteProvider({
    loadCollateral: async quote => (await fetchIntelPcsCollateralForQuote(quote)).collateral,
    createError: (msg, code, status) => new ConfidentialSecurityError(msg, code, status),
  });

  if (process.env.BRIAND_MEASURE_ONLY === '1') {
    if (process.env.BRIAND_SMOKE_QUOTE === '1') {
      const smoke = await quoteProvider.getQuote(new Uint8Array(64));
      if (smoke.quote.byteLength < 636) {
        throw new ConfidentialSecurityError('Smoke quote shorter than 636 bytes.', 'SMOKE_QUOTE_INVALID', 500);
      }
      if (!smoke.ccel || smoke.ccel.byteLength === 0) {
        throw new ConfidentialSecurityError('Smoke CCEL missing or empty.', 'SMOKE_CCEL_MISSING', 500);
      }
      if (!smoke.collateral?.tcbInfo || smoke.collateral.tcbInfo.length <= 10) {
        throw new ConfidentialSecurityError('Smoke PCS collateral missing or empty.', 'SMOKE_PCS_INVALID', 500);
      }
      logAudit({
        event: 'worker_started',
        sessionId: meta.sessionId,
        ts: new Date().toISOString(),
        code: 'SMOKE_QUOTE_AND_PCS_OK',
      });
      return;
    }
    logAudit({
      event: 'worker_started',
      sessionId: meta.sessionId,
      ts: new Date().toISOString(),
      code: 'MEASURE_ONLY_BOOT_OK',
    });
    return;
  }

  let manifest: SignedReleaseManifest;
  try {
    manifest = await loadSignedReleaseManifest({
      manifestUrl: process.env.BRIAND_RELEASE_MANIFEST_URL,
      localPath: process.env.BRIAND_RELEASE_MANIFEST_PATH,
    });
  } catch (err) {
    logAudit({
      event: 'shutdown_started',
      sessionId: meta.sessionId,
      ts: new Date().toISOString(),
      code: err instanceof ConfidentialSecurityError ? err.code : 'RELEASE_MANIFEST_UNAVAILABLE',
    });
    process.exitCode = 1;
    return;
  }

  let relayConfig: WorkerRelayRuntimeConfig = { externalMediaEnabled: false };
  const tinfoil = new LazyTinfoilSuite(meta.sessionId, () => [relayConfig.braveApiKey, relayConfig.vapidSecret]);
  const braveSearch = new ConfidentialBraveWebSearch({
    getApiKey: () => relayConfig.braveApiKey,
  });
  const semanticIndex = new MemorySemanticIndex({
    provider: {
      model: DEFAULT_TINFOIL_MODELS.embeddings,
      embed: async (texts, opts) => (await tinfoil.get()).embeddings.embed(texts, opts),
    },
  });
  const sessionPool = new DelegatedDwnSessionPool({
    production: true,
    tempRootDir: join(workDir, 'delegate-pool'),
  });
  let currentSession: SealedDelegatedSessionPayload | undefined;
  let currentOwnerDid: string | undefined;
  let currentGrantGen = 1;
  let currentAllowed: string[] = [BRIAND_PRIVATE_PROTOCOL_URI];
  let innerDwn: ConfidentialDwnBackend | undefined;
  let loopbackServer: HttpServer | undefined;
  let loopbackUrl: string | undefined;

  const resolveScope = (allowed: readonly string[] | undefined, session: Record<string, unknown> | undefined) => {
    if (Array.isArray(allowed) && allowed.length > 0) return [...new Set(allowed)];
    const scope = (session as { scopeProtocols?: unknown } | undefined)?.scopeProtocols;
    return Array.isArray(scope) && scope.length > 0
      ? [...new Set(scope.filter((item): item is string => typeof item === 'string' && item.length > 0))]
      : [];
  };

  const verifyLiveDelegate = async (proof: Parameters<ConfidentialDwnBackend['verifyDeviceDelegate']>[0]) => {
    if (currentOwnerDid && proof.ownerDid !== currentOwnerDid) {
      return { valid: false as const, reason: 'wrong_owner' as const };
    }
    const scope = resolveScope(proof.allowedProtocols, proof.delegatedDwnSession);
    if (!scope.includes(BRIAND_PRIVATE_PROTOCOL_URI)) {
      return { valid: false as const, reason: 'missing_private_scope' as const };
    }
    let handle: Awaited<ReturnType<DelegatedDwnSessionPool['acquireHandle']>> | undefined;
    try {
      handle = await sessionPool.acquireHandle(
        {
          ownerDid: proof.ownerDid,
          contextId: `verify-${proof.deviceId}`,
          grantGeneration: currentGrantGen,
          allowedProtocols: scope,
          session: proof.delegatedDwnSession as unknown as SealedDelegatedSessionPayload,
          backgroundWrites: true,
        },
        { verify: true, retain: true },
      );
      const hasPrivateVault = await hasCurrentModuleGrants(
        handle.enbox,
        BRIAND_PRIVATE_PROTOCOL_URI,
        undefined,
        [DwnInterface.RecordsQuery, DwnInterface.RecordsRead, DwnInterface.RecordsWrite],
        true,
      );
      if (!hasPrivateVault) {
        return { valid: false as const, reason: 'missing_private_scope' as const };
      }
      const verifiedModules: string[] = [];
      for (const uri of scope) {
        if (uri === BRIAND_PRIVATE_PROTOCOL_URI) {
          verifiedModules.push(uri);
          continue;
        }
        const ok = await hasCurrentModuleGrants(
          handle.enbox,
          uri,
          undefined,
          [DwnInterface.RecordsQuery, DwnInterface.RecordsRead],
          false,
        );
        if (ok) verifiedModules.push(uri);
      }
      return { valid: true as const, modules: verifiedModules };
    } catch (err) {
      const revoked =
        (err instanceof MemoryMcpError && (err.code === 'REVOKED' || err.status === 401 || err.status === 403)) ||
        (err instanceof DwnResponseError && (err.status.code === 401 || err.status.code === 403));
      return { valid: false as const, reason: revoked ? ('revoked' as const) : ('unreachable' as const) };
    } finally {
      if (handle) sessionPool.releaseHandle(handle);
      await sessionPool.evictForConnector(proof.ownerDid, `verify-${proof.deviceId}`).catch(() => {});
    }
  };

  const probeLiveRecordVersion = async (module: string, path: string, recordId: string) => {
    if (!currentOwnerDid || !currentSession) return { status: 'unreachable' as const };
    const targetModule = module === BRIAND_PROTOCOL_URI ? BRIAND_PRIVATE_PROTOCOL_URI : module;
    let handle: Awaited<ReturnType<DelegatedDwnSessionPool['acquireHandle']>> | undefined;
    try {
      handle = await sessionPool.acquireHandle(
        {
          ownerDid: currentOwnerDid,
          contextId: BACKGROUND_CONTEXT_ID,
          grantGeneration: currentGrantGen,
          allowedProtocols: currentAllowed,
          session: currentSession,
          backgroundWrites: true,
        },
        { verify: false, retain: true },
      );
      const result = await handle.enbox.dwn.records.read({
        from: currentOwnerDid,
        filter: {
          recordId,
          module: targetModule,
          ...(path ? { modulePath: path } : {}),
        },
      });
      if (result.status.code === 404) return { status: 'missing' as const };
      if (result.status.code === 401 || result.status.code === 403) return { status: 'permission_denied' as const };
      if (result.status.code !== 200) return { status: 'unreachable' as const };
      if (result.record?.rawMessage?.descriptor?.method !== 'Write') return { status: 'missing' as const };
      return { status: 'exists' as const, cid: result.record.dataCid };
    } catch {
      return { status: 'unreachable' as const };
    } finally {
      if (handle) sessionPool.releaseHandle(handle);
    }
  };

  const dwnBackend = createBoundConfidentialDwnBackend({
    getInner: () => innerDwn,
    async initializeSession(credentials: ConfidentialSessionCredentials) {
      currentOwnerDid = credentials.ownerDid;
      currentGrantGen = credentials.grantGeneration;
      const scope = resolveScope(credentials.allowedProtocols, credentials.delegatedDwnSession);
      currentAllowed = scope.length ? scope : [BRIAND_PRIVATE_PROTOCOL_URI];
      currentSession = credentials.delegatedDwnSession as unknown as SealedDelegatedSessionPayload;
      innerDwn = createRamBackgroundDwnBackend({
        ownerDid: credentials.ownerDid,
        workDir,
        acquire: async (_op?: BackgroundDataOperation, verify = false) => {
          if (!currentOwnerDid || !currentSession) {
            throw new ConfidentialSecurityError('Delegated DWN session missing.', 'NO_DELEGATED_SESSION', 401);
          }
          const handle = await sessionPool.acquireHandle(
            {
              ownerDid: currentOwnerDid,
              contextId: BACKGROUND_CONTEXT_ID,
              grantGeneration: currentGrantGen,
              allowedProtocols: currentAllowed,
              session: currentSession,
              backgroundWrites: true,
            },
            { verify, retain: true },
          );
          return {
            enbox: handle.enbox,
            allowedModules: currentAllowed,
            release: () => sessionPool.releaseHandle(handle),
          };
        },
        verifyDeviceDelegate: verifyLiveDelegate,
        probeRecordVersion: probeLiveRecordVersion,
      });
    },
    async refreshSession(credentials: ConfidentialSessionCredentials) {
      if (!currentOwnerDid || credentials.ownerDid !== currentOwnerDid) {
        throw new ConfidentialSecurityError('Owner mismatch during permission refresh.', 'WRONG_OWNER', 403);
      }
      const checked = await verifyLiveDelegate({
        deviceId: 'refresh',
        ownerDid: credentials.ownerDid,
        delegateDid:
          (credentials.delegatedDwnSession as { delegatePortableDid?: { uri?: string } }).delegatePortableDid?.uri ??
          '',
        delegatedDwnSession: credentials.delegatedDwnSession,
        allowedProtocols: credentials.allowedProtocols,
        peerTimeSeconds: credentials.peerTimeSeconds,
        keyId: credentials.keyId,
        kUserProof: '',
      });
      if (!checked.valid || !checked.modules?.length) {
        throw new ConfidentialSecurityError('Could not verify refreshed permissions.', 'DEVICE_REVOKED', 403);
      }
      await sessionPool.evictForConnector(currentOwnerDid, BACKGROUND_CONTEXT_ID);
      currentGrantGen = Math.max(currentGrantGen + 1, credentials.grantGeneration);
      currentAllowed = [...checked.modules];
      currentSession = credentials.delegatedDwnSession as unknown as SealedDelegatedSessionPayload;
      return { modules: [...currentAllowed] };
    },
    verifyDeviceDelegate: verifyLiveDelegate,
    probeRecordVersion: probeLiveRecordVersion,
    async zeroize() {
      await innerDwn?.zeroize();
      innerDwn = undefined;
      await sessionPool.close();
      currentSession = undefined;
      currentOwnerDid = undefined;
    },
  });

  let speechControl: SpeechRouteControl | undefined;
  let loopbackSecret: string | undefined;
  let loopbackInitPromise: Promise<string> | undefined;
  const ensureLoopbackRouter = async (runtime: ConfidentialWorkerRuntime): Promise<string> => {
    if (loopbackUrl) return loopbackUrl;
    if (loopbackInitPromise) return loopbackInitPromise;
    const init = (async () => {
      const workspace = runtime.getWorkspace();
      if (!workspace) {
        throw new ConfidentialSecurityError('Workspace not initialized.', 'NOT_READY', 503);
      }
      const secret = randomBytes(32).toString('base64url');
      const app = express();
      app.use(createLoopbackSecretMiddleware(secret));
      const loopbackAuth = createLoopbackAuth(() => runtime.getOwnerDid());
      // Mount turn-based voice routes BEFORE broad JSON parsing so admitInFlight guards body allocation.
      speechControl = mountSpeechRoutes(app, {
        auth: loopbackAuth,
        speechTranscriber: tinfoil.asSpeechTranscriber(),
        speechSynthesizer: tinfoil.asSpeechSynthesizer(),
      });
      app.use(
        '/api/background',
        express.json({ limit: '16mb' }),
        createBackgroundRouter({
          // `background-routes.ts` invokes only `account`, `principal`, and `requireManagement`.
          auth: loopbackAuth,
          workspace,
          webPush: () => runtime.getWebPush(),
        }),
      );
      const mcpOrigin = (process.env.BRIAND_MCP_ORIGIN || 'https://private-mcp.briand.app').replace(/\/+$/, '');
      app.use(
        '/api/connectors',
        express.json({ limit: '2mb' }),
        createConfidentialConnectorsRouter({
          mcpOrigin,
          getOwnerDid: () => runtime.getOwnerDid(),
          getConnectorStore: () => runtime.getConnectorStore(),
          getWorkspace: () => runtime.getWorkspace(),
          buildWorkerEvidence: (challengeB, pkB) => runtime.buildWorkerEvidence(challengeB, pkB),
        }),
      );
      app.get(
        '/api/account/overview',
        createAccountOverviewProxyHandler({
          getUpstreamBaseUrl: () => runtime.getProxyBaseUrl(),
          getFallbackHeaders: () => {
            const tok = runtime.getWorkerProxyToken();
            return tok ? { Authorization: `Bearer ${tok}`, 'X-Briand-Session-Id': meta.sessionId } : undefined;
          },
        }),
      );
      // Key Locker proxy routes: forward browser attestation & HPKE-sealed actions verbatim to the VPC Key Locker
      // with owner-bound workerToken auth (retrying once on 401 after HA failover evicts the cached token).
      const klRouter = express.Router();
      const withKeyLockerAuth = async <T>(
        fn: (ctx: {
          kl: NonNullable<ReturnType<ConfidentialWorkerRuntime['getKeyLockerClient']>>;
          ownerDid: string;
          workerToken: string;
        }) => Promise<T>,
        retryOn401: boolean,
      ): Promise<T> => {
        const kl = runtime.getKeyLockerClient();
        const ownerDid = runtime.getOwnerDid();
        if (!kl) {
          throw new ConfidentialSecurityError(
            'Key Locker is not enabled on this deployment.',
            'KEY_LOCKER_DISABLED',
            503,
          );
        }
        if (!ownerDid) {
          throw new ConfidentialSecurityError('Workspace owner session is not bound.', 'NOT_READY', 401);
        }
        const run = async () => {
          const workerToken = await kl.ensureWorkerToken(ownerDid, (challengeB, keyLockerPkB) =>
            runtime.buildKeyLockerWorkerEvidence(challengeB, keyLockerPkB),
          );
          return fn({ kl, ownerDid, workerToken });
        };
        try {
          return await run();
        } catch (err) {
          if (
            retryOn401 &&
            typeof (err as { status?: unknown })?.status === 'number' &&
            (err as { status: number }).status === 401
          ) {
            return run();
          }
          throw err;
        }
      };
      klRouter.get('/status', async (_req, res, next) => {
        try {
          if (!runtime.getKeyLockerClient() || !runtime.getOwnerDid()) {
            res.json({ available: false, enrolled: false, zeroStorageOptOut: false, nextGrantGeneration: 1 });
            return;
          }
          const startEpoch = runtime.getKeyLockerEnrollmentEpoch();
          const status = await withKeyLockerAuth(
            ({ kl, ownerDid, workerToken }) => kl.getOwnerStatus({ ownerDid, workerToken }),
            true,
          );
          runtime.setKeyLockerEnrolled(Boolean(status.enrolled && !status.zeroStorageOptOut), {
            expectedEpoch: startEpoch,
          });
          res.json({ available: true, ...status });
        } catch (err) {
          next(err);
        }
      });
      klRouter.post('/attestation', async (req, res, next) => {
        try {
          const body = (req.body ?? {}) as { challengeB?: unknown; pkB?: unknown };
          if (typeof body.challengeB !== 'string' || typeof body.pkB !== 'string') {
            throw new ConfidentialSecurityError('challengeB and pkB are required.', 'INVALID_REQUEST', 400);
          }
          const challengeB = body.challengeB;
          const pkB = body.pkB;
          const att = await withKeyLockerAuth(
            ({ kl, workerToken }) => kl.fetchBrowserAttestation({ challengeB, pkB, workerToken }),
            true,
          );
          res.json(att);
        } catch (err) {
          next(err);
        }
      });
      let keyLockerActionChain: Promise<void> = Promise.resolve();
      const serializeKeyLockerAction = <T>(work: () => Promise<T>): Promise<T> => {
        const next = keyLockerActionChain.then(work, work);
        keyLockerActionChain = next.then(
          () => {},
          () => {},
        );
        return next;
      };
      klRouter.post('/action', async (req, res, next) => {
        try {
          const body = (req.body ?? {}) as { challengeB?: unknown; sealedAction?: unknown; senderAuth?: unknown };
          if (typeof body.challengeB !== 'string' || !body.sealedAction || typeof body.sealedAction !== 'object') {
            throw new ConfidentialSecurityError('challengeB and sealedAction are required.', 'INVALID_REQUEST', 400);
          }
          const challengeB = body.challengeB;
          const sealedAction = body.sealedAction as Parameters<
            NonNullable<ReturnType<ConfidentialWorkerRuntime['getKeyLockerClient']>>['forwardBrowserAction']
          >[0]['sealedAction'];
          const senderAuth = typeof body.senderAuth === 'string' && body.senderAuth ? body.senderAuth : undefined;
          const result = await serializeKeyLockerAction(async () => {
            try {
              if (runtime.isShuttingDown()) {
                throw new ConfidentialSecurityError('Worker is shutting down.', 'SHUTTING_DOWN', 503);
              }
              const forwarded = await withKeyLockerAuth(
                ({ kl, workerToken }) => kl.forwardBrowserAction({ challengeB, sealedAction, senderAuth, workerToken }),
                false,
              );
              const status = (forwarded as { status?: { enrolled?: boolean; zeroStorageOptOut?: boolean } })?.status;
              if (status && typeof status === 'object') {
                runtime.setKeyLockerEnrolled(Boolean(status.enrolled && !status.zeroStorageOptOut), {
                  clearIfUnenrolled: true,
                });
              } else {
                runtime.notifyKeyLockerActionCompleted();
              }
              return forwarded;
            } catch (err) {
              // On uncertain/ambiguous Key Locker outcomes (e.g. 503 REPLICATION_FENCE_FAILED where Referee may have
              // committed before the reply dropped), invalidate cached enrollment so wake sync reconciles cleanly.
              const errStatus = (err as { status?: unknown } | undefined)?.status;
              const errCode = (err as { code?: unknown } | undefined)?.code;
              if (
                errCode !== 'SHUTTING_DOWN' &&
                (errCode === 'REPLICATION_FENCE_FAILED' ||
                  (typeof errStatus === 'number' && errStatus >= 500) ||
                  typeof errStatus !== 'number')
              ) {
                runtime.notifyKeyLockerActionCompleted();
              }
              throw err;
            }
          });
          res.json(result);
        } catch (err) {
          next(err);
        }
      });
      app.use('/confidential/key-locker', express.json({ limit: '2mb' }), klRouter);
      app.use(createLoopbackErrorHandler());
      const srv = createServer(app);
      await new Promise<void>((resolveListen, rejectListen) => {
        srv.once('error', rejectListen);
        srv.listen(0, '127.0.0.1', () => resolveListen());
      });
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        throw new ConfidentialSecurityError('Failed to bind internal loopback router.', 'LOOPBACK_BIND_FAILED', 500);
      }
      loopbackSecret = secret;
      loopbackServer = srv;
      loopbackUrl = `http://127.0.0.1:${addr.port}`;
      return loopbackUrl;
    })();
    loopbackInitPromise = init;
    try {
      return await init;
    } catch (err) {
      if (loopbackInitPromise === init) loopbackInitPromise = undefined;
      throw err;
    }
  };

  let resolveShutdown: (() => void) | undefined;
  const shutdownPromise = new Promise<void>(resolve => {
    resolveShutdown = resolve;
  });
  // Referenced keep-alive timer guarantees Node does not exit 0 when outbound WS reconnects.
  const keepAliveTimer = setInterval(() => {}, 60_000);

  const relayOrigin = (process.env.BRIAND_RELAY_ORIGIN || DEFAULT_RELAY_ORIGIN).replace(/\/+$/, '');
  const siteOrigin = process.env.BRIAND_SITE_ORIGIN || 'https://private.briand.app';
  const mcpOrigin = (process.env.BRIAND_MCP_ORIGIN || 'https://private-mcp.briand.app').replace(/\/+$/, '');
  const mcpListenHost =
    process.env.BRIAND_MCP_LISTEN_HOST?.trim() ||
    (meta.internalIp && isPrivateIpv4(meta.internalIp) ? meta.internalIp : undefined);
  const mcpListenPort = Number(process.env.BRIAND_MCP_LISTEN_PORT || 9443);
  let mcpListenerStarted = false;

  const runtime = new ConfidentialWorkerRuntime({
    sessionId: meta.sessionId,
    instanceId: meta.instanceId,
    zone: meta.zone,
    imageBuildSha: process.env.ENBOX_BUILD_SHA || manifest.payload.buildFingerprint,
    relayUrl: `${relayOrigin}/v1/sessions/${encodeURIComponent(meta.sessionId)}/worker`,
    workDir,
    artifactRootDir,
    leaseDeadlineFilePath: process.env.BRIAND_LEASE_DEADLINE_FILE || '/run/briand-worker/lease-deadline',
    siteOrigin,
    manifest,
    quoteProvider,
    keepAlive: true,
    gcpPzid: {
      zone: meta.zone,
      instanceId: meta.instanceId,
      ...(meta.projectNumber ? { projectNumber: meta.projectNumber } : {}),
    },
    inferenceProvider: tinfoil.asInferenceProvider(),
    attachmentAnalyzer: {
      analyze: async (input, opts) => (await tinfoil.get()).media.analyze(input, opts),
    },
    safety: {
      check: async input => (await tinfoil.get()).safety.check(input),
    },
    semanticIndex,
    searchTools: () => [braveSearch.createTool()],
    dwnBackend,
    onCredentialsActivated: async () => {
      if (!mcpListenHost || mcpListenerStarted || runtime.isShuttingDown()) return;
      const expectedTrustRootsSha256 = (
        process.env.BRIAND_EXPECTED_TRUST_ROOTS_SHA256?.trim() || manifest.payload.trustRootsSha256
      ).toLowerCase();
      const verifierBackend = createWasmTdxVerifierBackend(loadTdxVerifierWasmBytes());
      const listener = new ConfidentialMcpTunnelListener({
        host: mcpListenHost,
        port: mcpListenPort,
        sessionId: meta.sessionId,
        siteOrigin,
        mcpOrigin,
        production: true,
        getOwnerDid: () => runtime.getOwnerDid(),
        getWorkerPublicKey: () => runtime.getWorkerPublicKey(),
        getWorkerPrivateKey: () => runtime.getWorkerPrivateKey(),
        buildWorkerEvidence: (challengeB, pkB) => runtime.buildWorkerEvidence(challengeB, pkB),
        getConnectorStore: () => runtime.getConnectorStore(),
        ensureConnectorsReady: () => runtime.ensureConnectorsReady(),
        isUnattendedWake: () => runtime.isUnattendedWakeActive(),
        getDwnBackend: () => runtime.getDwnBackend(),
        getWorkspace: () => runtime.getWorkspace(),
        getVersionSecret: () => {
          const derived = runtime.getKUserDerivedSecret('briand-mcp-version-v1');
          return derived ? Buffer.from(derived).toString('hex') : undefined;
        },
        getHandleSecret: () => runtime.getKUserDerivedSecret('briand-mcp-handles-v1'),
        safety: {
          check: async input => (await tinfoil.get()).safety.check({ ...input, isolateCache: true }),
        },
        semanticIndex,
        verifyIngressAttestation: createWorkerIngressAttestationVerifier({
          pinnedManifestKeys: resolvePinnedManifestKeys(),
          pinnedRekorLogs: resolvePinnedRekorLogs(),
          pinnedRekorLoggingKeys: resolvePinnedRekorLoggingKeys(),
          expectedTrustRootsSha256,
          verifierBackend,
        }),
        onMcpRequestStart: () => runtime.onMcpRequestStart(),
        onMcpAuthenticatedActivity: () => runtime.onMcpAuthenticatedActivity(),
        onMcpRequestEnd: () => runtime.onMcpRequestEnd(),
      });
      runtime.setMcpTunnelListener(listener);
      try {
        await listener.start();
        mcpListenerStarted = true;
      } catch (err) {
        runtime.setMcpTunnelListener(undefined);
        await listener.close().catch(() => {});
        throw err;
      }
    },
    onRelayReady: ready => {
      tinfoil.setRelayGrant(ready.workerProxyToken, ready.proxyBaseUrl);
      relayConfig = applyRelayReadyToWorkerConfig(relayConfig, ready);
    },
    getAuthorizedModules: () => currentAllowed,
    onEncryptedRpc: async (req: EncryptedRpcRequest, rpcSignal?: AbortSignal): Promise<EncryptedRpcResponse> => {
      const base = await ensureLoopbackRouter(runtime);
      const normalizedPath = normalizeLoopbackRpcPath(req.path);
      const targetUrl = `${base}${normalizedPath}`;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers ?? {})) {
        const lower = k.toLowerCase();
        if (lower !== 'x-briand-loopback-rpc-id' && lower !== LOOPBACK_SECRET_HEADER) {
          headers[k] = v;
        }
      }
      headers['x-briand-loopback-rpc-id'] = req.requestId;
      if (loopbackSecret) headers[LOOPBACK_SECRET_HEADER] = loopbackSecret;
      const rpcOwner = runtime.getOwnerDid();
      const onRpcAbort = () => {
        if (rpcOwner) speechControl?.abortRpc?.(rpcOwner, req.requestId);
      };
      rpcSignal?.addEventListener('abort', onRpcAbort, { once: true });
      let body: string | Uint8Array | undefined;
      if (req.body !== undefined) {
        if (req.bodyEncoding === 'base64' && typeof req.body === 'string') {
          body = Buffer.from(req.body, 'base64');
        } else if (req.bodyEncoding === 'text' && typeof req.body === 'string') {
          body = req.body;
        } else {
          body = JSON.stringify(req.body);
          if (!headers['content-type'] && !headers['Content-Type']) {
            headers['content-type'] = 'application/json';
          }
        }
      }
      try {
        const res = await fetch(targetUrl, {
          method: req.method,
          headers,
          ...(body !== undefined && req.method !== 'GET' && req.method !== 'HEAD' ? { body: body as BodyInit } : {}),
          redirect: 'manual',
          signal: rpcSignal ? AbortSignal.any([rpcSignal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
        });
        const respHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          respHeaders[k] = v;
        });
        const ct = res.headers.get('content-type') ?? '';
        if (ct.includes('application/json')) {
          const json = await res.json().catch(() => ({}));
          return { requestId: req.requestId, status: res.status, headers: respHeaders, body: json };
        }
        if (ct.startsWith('text/')) {
          return { requestId: req.requestId, status: res.status, headers: respHeaders, body: await res.text() };
        }
        return await readLoopbackBinaryRpcResponse(req, res, respHeaders, { rpcSignal });
      } catch (err) {
        if (rpcSignal?.aborted) throw err;
        if (/^\/api\/inference\/speak(?:\?|$)/.test(normalizedPath)) {
          return {
            requestId: req.requestId,
            status: 503,
            body: { code: 'unavailable', error: 'Voice synthesis is temporarily unavailable. Please try again.' },
          };
        }
        throw err;
      } finally {
        rpcSignal?.removeEventListener('abort', onRpcAbort);
      }
    },
    onAudit: logAudit,
    poweroff: async () => {
      clearInterval(keepAliveTimer);
      relayConfig = { externalMediaEnabled: false };
      loopbackSecret = undefined;
      speechControl?.abortAll();
      await tinfoil.close();
      loopbackServer?.closeAllConnections?.();
      loopbackServer?.close();
      resolveShutdown?.();
      // Exiting cleanly lets systemd `ExecStopPost=systemctl poweroff` terminate the TDX VM.
      process.exit(0);
    },
  });

  process.once('SIGTERM', () => {
    void runtime.initiateShutdown('explicit_stop');
  });
  process.once('SIGINT', () => {
    void runtime.initiateShutdown('explicit_stop');
  });

  await runtime.start();
  await shutdownPromise;
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  runConfidentialWorkerMain().catch(err => {
    const code = err instanceof ConfidentialSecurityError ? err.code : 'STARTUP_FAILED';
    const name = err instanceof Error && /^[A-Za-z0-9_]{1,48}$/.test(err.name) ? err.name : 'Error';
    console.error(JSON.stringify({ event: 'worker_fatal', code, name }));
    process.exit(1);
  });
}
