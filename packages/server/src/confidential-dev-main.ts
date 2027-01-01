import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountOverviewResponse, MediaImpactPct, UsageBucketSnapshot } from '@briand/shared/account-overview';
import type { BackgroundDataOperation } from '@briand/shared/background-data';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import {
  computeGcpMrOwner,
  signReleaseManifest,
  type PinnedManifestPublicKey,
  type ReleaseManifestPayload,
  type SignedReleaseManifest,
} from '@briand/shared/confidential-attestation';
import {
  computeMediaImpactPct,
  enumerateValidExternalMediaQuotes,
  mediaQuoteImpactKey,
} from '@briand/shared/external-media';
import { BACKGROUND_CONTEXT_ID } from '@briand/shared/workspace-protocol';
import { DwnInterface } from '@enbox/agent';
import { DwnResponseError } from '@enbox/api';
import express from 'express';
import { WebSocketServer, type WebSocket } from 'ws';
import { mountSpeechRoutes, type SpeechRouteControl } from './app/speech-routes.js';
import { createBackgroundRouter } from './background-routes.js';
import { SoftwareFixtureQuoteProvider } from './confidential-attestation-provider.js';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  ConfidentialSecurityError,
  type ConfidentialSessionCredentials,
  type RelayToWorkerMessage,
  type WorkerToRelayMessage,
} from './confidential-contracts.js';
import type { WebSocketConstructor, WebSocketLike } from './confidential-relay-client.js';
import {
  LOOPBACK_SECRET_HEADER,
  createBoundConfidentialDwnBackend,
  createLoopbackAuth,
  createLoopbackErrorHandler,
  createLoopbackSecretMiddleware,
  normalizeLoopbackRpcPath,
  readLoopbackBinaryRpcResponse,
} from './confidential-worker-main.js';
import {
  ConfidentialWorkerRuntime,
  createRamBackgroundDwnBackend,
  type ConfidentialDwnBackend,
  type EncryptedRpcRequest,
  type EncryptedRpcResponse,
} from './confidential-worker-runtime.js';
import {
  APPROVED_BLIND_PROXY_PATHS,
  DEFAULT_TINFOIL_MODELS,
  EHBP_ENCAPSULATED_KEY_HEADER,
  EHBP_RESPONSE_NONCE_HEADER,
  ENCLAVE_URL_HEADER,
  ensureMeteringContext,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  canonicalTinfoilRouterOrigin,
  type InferenceProvider,
} from './inference/index.js';
import { MemoryMcpError } from './mcp/server/types.js';
import {
  DelegatedDwnSessionPool,
  hasCurrentModuleGrants,
  type SealedDelegatedSessionPayload,
} from './mcp/stores/index.js';
import { TinfoilEhbpAttachmentAnalyzer } from './media-analysis.js';
import { MemorySemanticIndex, TinfoilEhbpEmbeddingProvider } from './memory-embeddings.js';
import { GuardedInferenceProvider } from './policy.js';
import { TinfoilEhbpSafetyClassifier } from './safety-classifier.js';
import {
  resolveTtsVoiceCatalog,
  TinfoilEhbpSpeechSynthesizer,
  type SpeechSynthesisProvider,
} from './speech-synthesis.js';
import { TinfoilEhbpSpeechTranscriber, type SpeechTranscriptionProvider } from './speech-transcription.js';

const DEV_MR_TD = '11'.repeat(48);
const DEV_GCP_PZID = { projectNumber: '1', zone: 'us-central1-a', instanceId: '1' } as const;
const DEV_TRUST_ROOTS = 'ee'.repeat(32);
const DEV_DM_VERITY = 'ff'.repeat(32);
const DEV_BUILD_FINGERPRINT = 'confidential-dev-local';
const DEV_LEASE_TTL_MS = 60 * 60_000;
const DEV_COOKIE_NAME = 'briand_dev_session';

export function assertConfidentialDevAllowed(options?: { env?: NodeJS.ProcessEnv; roleFileExists?: boolean }): void {
  const env = options?.env ?? process.env;
  const roleExists = options?.roleFileExists ?? existsSync('/etc/briand/role');
  if (env.NODE_ENV === 'production' || env.BRIAND_CONF_ENV === 'production' || roleExists) {
    throw new ConfidentialSecurityError(
      'confidential-dev-main.ts is strictly forbidden in production or provisioned confidential VMs.',
      'DEV_RUNNER_FORBIDDEN',
      403,
    );
  }
}

export interface DevAttestationConfig {
  devMockAttestation: true;
  channel: 'private-dev';
  manifestKey: PinnedManifestPublicKey;
  mrTd: string;
  mrOwner: string;
  buildFingerprint: string;
  imageBuildTimeSeconds: number;
}

interface DevAuthSession {
  token: string;
  ownerDid: string;
  principal: string;
  workspaceId: string;
  expiresAt: string;
}

interface DevQueueJobRecord {
  jobId: string;
  submission?: unknown;
  checkpointSeq: number;
  checkpoint_ct?: unknown;
  result?: unknown;
  error?: unknown;
  events: unknown[];
}

interface DevSessionEntry {
  sessionId: string;
  workspaceId: string;
  workDir: string;
  leaseExpiresAtMs: number;
  runtime: ConfidentialWorkerRuntime;
  browsers: Map<string, WebSocket>;
  deliverToWorker: (msg: RelayToWorkerMessage) => void;
  close: () => Promise<void>;
}

function encodeDevJwt(workspace: string, deviceId: string): string {
  const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ workspace, deviceId })).toString('base64url');
  const s = randomBytes(16).toString('base64url');
  return `${h}.${p}.${s}`;
}

function parseDevToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const tok = auth.slice('Bearer '.length).trim();
    if (tok) return tok;
  }
  const cookie = req.headers.cookie;
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === DEV_COOKIE_NAME) {
        const val = decodeURIComponent(part.slice(idx + 1).trim());
        if (val) return val;
      }
    }
  }
  return undefined;
}

async function createDevAttestationBundle(): Promise<{
  manifest: SignedReleaseManifest;
  config: DevAttestationConfig;
}> {
  const keyPair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as CryptoKeyPair;
  const pubJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as {
    kty: 'OKP';
    crv: 'Ed25519';
    x: string;
  };
  const keyId = `briand-dev-${randomBytes(6).toString('hex')}`;
  const devMrOwner = await computeGcpMrOwner(DEV_GCP_PZID);
  const nowSec = Math.floor(Date.now() / 1000);
  const imageBuildTimeSeconds = nowSec - 60;
  const payload: ReleaseManifestPayload = {
    schemaVersion: 1,
    releaseId: `dev-${nowSec}`,
    channel: 'private-dev',
    role: 'worker',
    imageBuildTimeSeconds,
    expiresAtSeconds: nowSec + 86_400 * 7,
    measurements: {
      mrTd: DEV_MR_TD,
      expectedCmdline: 'console=null panic=1 briand.role=worker',
      expectedDmVerityRootHash: DEV_DM_VERITY,
      allowedMrOwners: [devMrOwner],
      allowedGcpZones: [DEV_GCP_PZID.zone],
    },
    tdAttributesPolicy: {
      requireDebugOff: true,
      requirePerfmonOff: true,
      requireSeptVeDisable: true,
      rejectMigratable: true,
    },
    trustRootsSha256: DEV_TRUST_ROOTS,
    secureBootMode: 'off',
    buildFingerprint: DEV_BUILD_FINGERPRINT,
  };
  const manifest = await signReleaseManifest(payload, keyPair.privateKey, keyId);
  return {
    manifest,
    config: {
      devMockAttestation: true,
      channel: 'private-dev',
      manifestKey: { keyId, publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x } },
      mrTd: DEV_MR_TD,
      mrOwner: devMrOwner,
      buildFingerprint: DEV_BUILD_FINGERPRINT,
      imageBuildTimeSeconds,
    },
  };
}

function createDevOfflineInference(): InferenceProvider {
  const model = 'briand-dev-stub';
  const replyFor = (text: string) =>
    `[Local Confidential Dev Stub] Received (${text.slice(0, 120)}). Set TINFOIL_API_KEY to use live Tinfoil EHBP inference.`;
  return {
    model,
    models: { chat: model, catalog: model, appPlanning: model, appCode: model, webSearch: model },
    guarded: true,
    async run(input) {
      const last = [...(input.messages ?? [])].reverse().find(m => m.role === 'user')?.content ?? '';
      const content = replyFor(last);
      input.onEvent?.({ type: 'delta', content });
      return {
        content,
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model,
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
        toolRuns: [],
      };
    },
    async generate(input) {
      return {
        content: input.prompt.includes('JSON') ? '{}' : replyFor(input.prompt),
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        model,
        finishReason: 'stop',
      };
    },
  };
}

const APPROVED_DEV_PROXY_PATH_SET: ReadonlySet<string> = new Set(APPROVED_BLIND_PROXY_PATHS);
const DEV_EPHEMERAL_PROXY_PREFIX = '/tinfoil';

function devBearerEquals(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue?.startsWith('Bearer ')) return false;
  const actual = Buffer.from(headerValue.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

/**
 * Ephemeral loopback-only HTTP blind proxy for local dev (`127.0.0.1:0`) when
 * `TINFOIL_API_KEY` is configured without `TINFOIL_PROXY_URL`. Mirrors
 * `scripts/smoke-tinfoil-ehbp.ts`: enforces approved paths, `Ehbp-Encapsulated-Key`,
 * canonical `X-Tinfoil-Enclave-Url` routing, and zero redirect following.
 */
export async function startDevTinfoilBlindProxy(options: {
  apiKey: string;
  workerProxyToken: string;
  upstreamOrigin?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ proxyURL: string; close: () => Promise<void> }> {
  const send = options.fetchImpl ?? fetch;

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'method_not_allowed' }));
        return;
      }
      if (!devBearerEquals(req.headers.authorization, options.workerProxyToken)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const rawUrl = req.url ?? '';
      if (
        rawUrl.includes('?') ||
        rawUrl.includes('#') ||
        rawUrl.includes('..') ||
        rawUrl.includes('\\') ||
        rawUrl.includes('//') ||
        /%2e|%2f|%5c|%00/i.test(rawUrl) ||
        !rawUrl.startsWith(`${DEV_EPHEMERAL_PROXY_PREFIX}/`)
      ) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_not_allowed' }));
        return;
      }
      const apiPath = rawUrl.slice(DEV_EPHEMERAL_PROXY_PREFIX.length);
      const approvedPath = APPROVED_BLIND_PROXY_PATHS.find(p => p === apiPath);
      if (!approvedPath || !APPROVED_DEV_PROXY_PATH_SET.has(approvedPath)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_not_allowed' }));
        return;
      }
      const encKey = req.headers[EHBP_ENCAPSULATED_KEY_HEADER];
      if (typeof encKey !== 'string' || !encKey.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing_ehbp_encapsulated_key' }));
        return;
      }
      const enclaveUrl = req.headers[ENCLAVE_URL_HEADER];
      if (
        typeof enclaveUrl !== 'string' ||
        enclaveUrl.length > 512 ||
        /[\r\n,\s\\]/.test(enclaveUrl) ||
        enclaveUrl.includes('?') ||
        enclaveUrl.includes('#') ||
        /%2e|%2f|%5c|%00/i.test(enclaveUrl)
      ) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'enclave_url_not_allowed' }));
        return;
      }
      let parsedEnclave: URL;
      try {
        parsedEnclave = new URL(enclaveUrl);
      } catch {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'enclave_url_not_allowed' }));
        return;
      }
      const authorityEnd = enclaveUrl.indexOf('/', 8);
      const rawAuthority = enclaveUrl.slice(8, authorityEnd === -1 ? undefined : authorityEnd);
      if (
        parsedEnclave.protocol !== 'https:' ||
        parsedEnclave.username !== '' ||
        parsedEnclave.password !== '' ||
        parsedEnclave.port !== '' ||
        parsedEnclave.search !== '' ||
        parsedEnclave.hash !== '' ||
        rawAuthority.includes(':') ||
        rawAuthority.includes('@') ||
        (parsedEnclave.pathname !== '/' && parsedEnclave.pathname !== approvedPath)
      ) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'enclave_url_not_allowed' }));
        return;
      }
      const targetOrigin = canonicalTinfoilRouterOrigin(parsedEnclave.hostname.toLowerCase());
      if (!targetOrigin) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'enclave_url_not_allowed' }));
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBytes = Buffer.concat(chunks);

      const upstreamHeaders = new Headers({
        Authorization: `Bearer ${options.apiKey}`,
        [ENCLAVE_URL_HEADER]: targetOrigin,
        [EHBP_ENCAPSULATED_KEY_HEADER]: encKey,
      });
      const contentType = req.headers['content-type'];
      if (typeof contentType === 'string' && contentType) {
        upstreamHeaders.set('Content-Type', contentType);
      }
      const accept = req.headers.accept;
      if (typeof accept === 'string' && accept) {
        upstreamHeaders.set('Accept', accept);
      }

      const upstreamBase = options.upstreamOrigin ?? targetOrigin;
      const upstreamRes = await send(`${upstreamBase}${approvedPath}`, {
        method: 'POST',
        headers: upstreamHeaders,
        body: bodyBytes,
        redirect: 'manual',
      });

      if (upstreamRes.type === 'opaqueredirect' || (upstreamRes.status >= 300 && upstreamRes.status < 400)) {
        await upstreamRes.body?.cancel().catch(() => {});
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'redirect_refused' }));
        return;
      }

      const responseHeaders: Record<string, string> = {};
      const resContentType = upstreamRes.headers.get('content-type');
      if (resContentType) responseHeaders['Content-Type'] = resContentType;
      const responseNonce = upstreamRes.headers.get(EHBP_RESPONSE_NONCE_HEADER);
      if (responseNonce) responseHeaders[EHBP_RESPONSE_NONCE_HEADER] = responseNonce;

      res.writeHead(upstreamRes.status, responseHeaders);
      if (!upstreamRes.body) {
        res.end();
        return;
      }
      const reader = upstreamRes.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) res.write(value);
        }
      } finally {
        reader.releaseLock();
      }
      res.end();
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
      }
      res.end(JSON.stringify({ error: 'proxy_error' }));
    }
  };

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind dev ephemeral Tinfoil blind proxy.');
  }
  return {
    proxyURL: `http://127.0.0.1:${address.port}${DEV_EPHEMERAL_PROXY_PREFIX}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function createDevTinfoilInference(
  apiKey: string,
  sessionId: string,
  proxyUrlOverride?: string,
  workerProxyTokenOverride?: string,
) {
  let suitePromise:
    | Promise<{
        provider: GuardedInferenceProvider;
        rawProvider: TinfoilEhbpProvider;
        safety: TinfoilEhbpSafetyClassifier;
        embeddings: TinfoilEhbpEmbeddingProvider;
        media: TinfoilEhbpAttachmentAnalyzer;
        speechTranscriber: TinfoilEhbpSpeechTranscriber;
        speechSynthesizer: TinfoilEhbpSpeechSynthesizer;
        closeProxy?: () => Promise<void>;
      }>
    | undefined;
  const get = () => {
    if (!suitePromise) {
      suitePromise = (async () => {
        let ephemeralProxy: { proxyURL: string; close: () => Promise<void> } | undefined;
        let proxyURL = proxyUrlOverride?.trim().replace(/\/+$/, '') || '';
        let workerProxyToken = workerProxyTokenOverride?.trim() || apiKey;
        if (!proxyURL) {
          workerProxyToken = randomBytes(32).toString('base64url');
          ephemeralProxy = await startDevTinfoilBlindProxy({ apiKey, workerProxyToken });
          proxyURL = ephemeralProxy.proxyURL;
        }
        try {
          const transport = await TinfoilEhbpTransport.create({
            proxyURL,
            workerProxyToken,
            sessionId,
            models: DEFAULT_TINFOIL_MODELS,
            allowLoopbackProxyForTests: true,
          });
          const safety = new TinfoilEhbpSafetyClassifier({ transport });
          const rawProvider = new TinfoilEhbpProvider(transport);
          const protectedVals = () => [apiKey, workerProxyToken];
          const provider = new GuardedInferenceProvider(rawProvider, safety, protectedVals);
          return {
            provider,
            rawProvider,
            safety,
            embeddings: new TinfoilEhbpEmbeddingProvider({ transport }),
            media: new TinfoilEhbpAttachmentAnalyzer({ transport, safety }),
            speechTranscriber: new TinfoilEhbpSpeechTranscriber({ transport, protectedValues: protectedVals }),
            speechSynthesizer: new TinfoilEhbpSpeechSynthesizer({ transport, protectedValues: protectedVals }),
            closeProxy: ephemeralProxy?.close,
          };
        } catch (err) {
          await ephemeralProxy?.close().catch(() => {});
          throw err;
        }
      })().catch(err => {
        suitePromise = undefined;
        throw err;
      });
    }
    return suitePromise;
  };
  const provider: InferenceProvider = {
    model: DEFAULT_TINFOIL_MODELS.chat,
    models: {
      chat: DEFAULT_TINFOIL_MODELS.chat,
      catalog: DEFAULT_TINFOIL_MODELS.catalog,
      appPlanning: DEFAULT_TINFOIL_MODELS.appPlanning,
      appCode: DEFAULT_TINFOIL_MODELS.appCode,
      webSearch: DEFAULT_TINFOIL_MODELS.webSearch,
    },
    guarded: true,
    run: async input => (await get()).provider.run(input),
    generate: async input => (await get()).provider.generate(input),
  };
  const ttsCatalog = resolveTtsVoiceCatalog(DEFAULT_TINFOIL_MODELS.speechSynthesis);
  const speechTranscriber: Pick<SpeechTranscriptionProvider, 'transcribe'> = {
    transcribe: async (input, opts) =>
      ensureMeteringContext({ taskId: `stt-${randomUUID()}`, category: 'interactive', singleCall: true }, async () =>
        (await get()).speechTranscriber.transcribe(input, opts),
      ),
  };
  const speechSynthesizer: Pick<SpeechSynthesisProvider, 'model' | 'defaultVoice' | 'voices' | 'synthesize'> = {
    model: DEFAULT_TINFOIL_MODELS.speechSynthesis,
    defaultVoice: ttsCatalog.defaultVoice,
    voices: ttsCatalog.voices,
    synthesize: async (input, opts) =>
      ensureMeteringContext({ taskId: `tts-${randomUUID()}`, category: 'interactive', singleCall: true }, async () =>
        (await get()).speechSynthesizer.synthesize(input, opts),
      ),
  };
  return {
    provider,
    speechTranscriber,
    speechSynthesizer,
    attachmentAnalyzer: {
      analyze: async (i: Parameters<TinfoilEhbpAttachmentAnalyzer['analyze']>[0], o: { signal: AbortSignal }) =>
        (await get()).media.analyze(i, o),
    },
    safety: { check: async (i: Parameters<TinfoilEhbpSafetyClassifier['check']>[0]) => (await get()).safety.check(i) },
    semanticIndex: new MemorySemanticIndex({
      provider: {
        model: DEFAULT_TINFOIL_MODELS.embeddings,
        embed: async (texts, opts) => (await get()).embeddings.embed(texts, opts),
      },
    }),
    close: async () => {
      const s = await suitePromise?.catch(() => undefined);
      await s?.rawProvider.close().catch(() => {});
      await s?.closeProxy?.().catch(() => {});
    },
  };
}

export interface ConfidentialDevServerHandle {
  url: string;
  wsUrl: string;
  port: number;
  attestationConfig: DevAttestationConfig;
  close: () => Promise<void>;
}

export async function startConfidentialDevServer(options?: {
  port?: number;
  host?: string;
  env?: NodeJS.ProcessEnv;
  roleFileExists?: boolean;
}): Promise<ConfidentialDevServerHandle> {
  assertConfidentialDevAllowed({ env: options?.env, roleFileExists: options?.roleFileExists });
  const env = options?.env ?? process.env;
  const host = options?.host ?? '127.0.0.1';
  const requestedPort = options?.port ?? Number(env.PORT || 3001);
  const { manifest, config: attestationConfig } = await createDevAttestationBundle();

  const authSessions = new Map<string, DevAuthSession>();
  const keyLockerPolicies = new Map<string, { zeroStorageOptOut: boolean }>();
  const queueJobs = new Map<string, DevQueueJobRecord>();
  const sessions = new Map<string, DevSessionEntry>();
  const activeSessionByWorkspace = new Map<string, string>();
  const creatingSessionByWorkspace = new Map<string, Promise<DevSessionEntry>>();
  const rootTmpDir = join(tmpdir(), `briand-conf-dev-${randomBytes(6).toString('hex')}`);
  mkdirSync(rootTmpDir, { recursive: true, mode: 0o700 });

  const app = express();
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Briand-Session-Id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
  app.use(express.json({ limit: '16mb' }));

  const resolveAuth = (req: express.Request): DevAuthSession | undefined => {
    const tok = parseDevToken(req);
    return tok ? authSessions.get(tok) : undefined;
  };
  const resolveWorkspace = (req: express.Request): string => resolveAuth(req)?.workspaceId ?? 'dev_workspace_default';

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true, devMockAttestation: true });
  });

  app.get('/api/dev/attestation-config', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(attestationConfig);
  });

  app.get('/api/status', (req, res) => {
    const session = resolveAuth(req);
    res.json({
      ok: true,
      inferenceReady: true,
      speechReady: Boolean(env.TINFOIL_API_KEY?.trim()),
      mcpReady: false,
      authenticated: true,
      devMockAttestation: true,
      ...(session
        ? {
            principal: session.principal,
            ownerDid: session.ownerDid,
            canManageWorkspace: true,
            expiresAt: session.expiresAt,
          }
        : {}),
    });
  });

  app.post('/api/auth/challenge', (req, res) => {
    const origin =
      typeof req.headers.origin === 'string' && req.headers.origin ? req.headers.origin : 'http://localhost:5173';
    res.json({
      id: randomBytes(24).toString('base64url'),
      nonce: randomBytes(32).toString('base64url'),
      audience: origin,
      expiresAt: new Date(Date.now() + 2 * 60_000).toISOString(),
    });
  });

  app.post('/api/auth/session', (req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const ownerDid =
      typeof body.ownerDid === 'string' && body.ownerDid
        ? body.ownerDid
        : typeof body.did === 'string' && body.did
          ? body.did
          : 'did:jwk:dev-owner';
    const principal = typeof body.delegateDid === 'string' && body.delegateDid ? body.delegateDid : ownerDid;
    const workspaceId = `dev_ws_${Buffer.from(ownerDid).toString('base64url').slice(0, 24)}`;
    const token = encodeDevJwt(workspaceId, `dev_${randomBytes(6).toString('hex')}`);
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    authSessions.set(token, { token, ownerDid, principal, workspaceId, expiresAt });
    res.setHeader('Set-Cookie', `${DEV_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/`);
    res.json({ authenticated: true, ownerDid, principal, canManageWorkspace: true, expiresAt, token });
  });

  app.get('/api/auth/session', (req, res) => {
    const session = resolveAuth(req);
    if (!session) {
      res.json({ authenticated: false });
      return;
    }
    res.json({
      authenticated: true,
      ownerDid: session.ownerDid,
      principal: session.principal,
      canManageWorkspace: true,
      expiresAt: session.expiresAt,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const tok = parseDevToken(req);
    if (tok) authSessions.delete(tok);
    res.setHeader('Set-Cookie', `${DEV_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
    res.json({ authenticated: false });
  });

  const devMediaImpactPct: Record<string, MediaImpactPct> = {};
  for (const quote of enumerateValidExternalMediaQuotes()) {
    const key = mediaQuoteImpactKey(
      quote.kind,
      quote.model,
      quote.resolution,
      quote.durationSeconds,
      quote.generateAudio,
    );
    if (!Object.hasOwn(devMediaImpactPct, key)) {
      devMediaImpactPct[key] = computeMediaImpactPct(
        quote.estimatedMicroUsd,
        quote.ceilingMicroUsd,
        quote.kind === 'image' ? 3_750_000 : 7_500_000,
      );
    }
  }

  app.get('/api/account/overview', (req, res) => {
    const accountId = resolveWorkspace(req);
    const activeId = activeSessionByWorkspace.get(accountId);
    const active = activeId ? sessions.get(activeId) : undefined;
    const running = Boolean(active && !active.runtime.isShuttingDown());
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const resetsAt = new Date(nowMs + 7 * 86_400_000).toISOString();
    const aiExpiresAt = new Date(nowMs + 13 * 7 * 86_400_000).toISOString();
    const vmSeatExpiresAt = new Date(nowMs + 365 * 86_400_000).toISOString();
    const availableBucket = (): UsageBucketSnapshot => ({
      percentUsed: 0,
      admissionState: 'available',
      hasPendingHold: false,
      resetsAt,
      isFinalWeek: false,
    });
    const overview: AccountOverviewResponse = {
      accountId,
      mintUrl: '',
      walletUrl: '',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt,
      plan: {
        label: 'Early Access (Local Dev)',
        aiActive: true,
        aiExpiresAt,
        weeksRemaining: 13,
        totalWeeks: 13,
        currentWeek: 1,
        cycleResetsAt: resetsAt,
        isFinalWeek: false,
        buckets: {
          privateAi: availableBucket(),
          imageGen: availableBucket(),
          videoGen: availableBucket(),
        },
        mediaImpactPct: devMediaImpactPct,
      },
      workspace: {
        provisioned: running,
        status: running ? 'running' : 'not_provisioned',
        region: 'local-dev',
        activeComputeSeconds: 0,
        updatedAt: nowIso,
      },
    };
    res.json(overview);
  });

  let boundPort = requestedPort;
  const startDevWorkerSession = async (workspaceId: string): Promise<DevSessionEntry> => {
    const sessionId = `dev_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const workDir = join(rootTmpDir, sessionId);
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const leaseExpiresAtMs = Date.now() + DEV_LEASE_TTL_MS;
    const browsers = new Map<string, WebSocket>();
    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    let workerClosed = false;

    const deliverToWorker = (msg: RelayToWorkerMessage) => {
      if (workerClosed) return;
      for (const cb of listeners.message ?? []) cb({ data: JSON.stringify(msg) });
    };

    const virtualSocket: WebSocketLike = {
      readyState: 0,
      send(raw: string) {
        const msg = JSON.parse(raw) as WorkerToRelayMessage;
        if (msg.type === 'worker_hello') {
          queueMicrotask(() => {
            deliverToWorker({
              type: 'worker_session_token',
              v: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId,
              workerReconnectToken: `dev_reconnect_${randomBytes(16).toString('hex')}`,
            });
            deliverToWorker({
              type: 'relay_ready',
              v: CONFIDENTIAL_CHANNEL_VERSION,
              sessionId,
              workerProxyToken: `dev_proxy_${randomBytes(16).toString('hex')}`,
              proxyBaseUrl: `http://${host}:${boundPort}`,
              maxSpendMicroUsd: 999_000_000,
              leaseExpiresAtMs,
            });
          });
          return;
        }
        if (msg.type === 'worker_attestation' || msg.type === 'ciphertext_frame') {
          const target = browsers.get(msg.deviceId);
          if (target && target.readyState === target.OPEN) target.send(raw);
          return;
        }
        if (msg.type === 'ping') {
          deliverToWorker({ type: 'pong', v: CONFIDENTIAL_CHANNEL_VERSION, ts: msg.ts });
        }
      },
      close() {
        workerClosed = true;
        (this as { readyState: number }).readyState = 3;
        for (const cb of listeners.close ?? []) cb({ code: 1000 });
      },
      addEventListener(type, listener) {
        listeners[type] ??= [];
        listeners[type].push(listener);
      },
    };
    const VirtualWebSocket: WebSocketConstructor = class {
      constructor() {
        queueMicrotask(() => {
          if (workerClosed) return;
          (virtualSocket as { readyState: number }).readyState = 1;
          for (const cb of listeners.open ?? []) cb({});
        });
        return virtualSocket as unknown as InstanceType<WebSocketConstructor>;
      }
    } as unknown as WebSocketConstructor;

    const apiKey = env.TINFOIL_API_KEY?.trim();
    const tinfoilDev = apiKey
      ? createDevTinfoilInference(apiKey, sessionId, env.TINFOIL_PROXY_URL, env.TINFOIL_WORKER_PROXY_TOKEN)
      : undefined;
    const offline = tinfoilDev ? undefined : createDevOfflineInference();
    const sessionPool = new DelegatedDwnSessionPool({
      production: false,
      tempRootDir: join(workDir, 'delegate-pool'),
    });
    let currentSession: SealedDelegatedSessionPayload | undefined;
    let currentOwnerDid: string | undefined;
    let currentGrantGen = 1;
    let currentAllowed: string[] = [BRIAND_PRIVATE_PROTOCOL_URI];
    let innerDwn: ConfidentialDwnBackend | undefined;
    let loopbackServer: HttpServer | undefined;
    let loopbackUrl: string | undefined;
    let loopbackSecret: string | undefined;
    let loopbackInitPromise: Promise<string> | undefined;
    let speechControl: SpeechRouteControl | undefined;

    const verifyDevDelegate: ConfidentialDwnBackend['verifyDeviceDelegate'] = async proof => {
      if (currentOwnerDid && proof.ownerDid !== currentOwnerDid) {
        return { valid: false, reason: 'wrong_owner' };
      }
      const scope = proof.allowedProtocols?.length
        ? [...new Set(proof.allowedProtocols)]
        : [BRIAND_PRIVATE_PROTOCOL_URI];
      if (!scope.includes(BRIAND_PRIVATE_PROTOCOL_URI)) {
        return { valid: false, reason: 'missing_private_scope' };
      }
      const payload = proof.delegatedDwnSession as unknown as SealedDelegatedSessionPayload;
      if (!payload?.delegatePortableDid || !payload?.delegateGrants?.length) {
        return { valid: true, modules: scope };
      }
      let handle: Awaited<ReturnType<DelegatedDwnSessionPool['acquireHandle']>> | undefined;
      try {
        handle = await sessionPool.acquireHandle(
          {
            ownerDid: proof.ownerDid,
            contextId: `verify-${proof.deviceId}`,
            grantGeneration: currentGrantGen,
            allowedProtocols: scope,
            session: payload,
            backgroundWrites: true,
          },
          { verify: true, retain: true },
        );
        const ok = await hasCurrentModuleGrants(
          handle.enbox,
          BRIAND_PRIVATE_PROTOCOL_URI,
          undefined,
          [DwnInterface.RecordsQuery, DwnInterface.RecordsRead, DwnInterface.RecordsWrite],
          true,
        );
        return ok ? { valid: true, modules: scope } : { valid: false, reason: 'missing_private_scope' };
      } catch (err) {
        const revoked =
          (err instanceof MemoryMcpError && (err.code === 'REVOKED' || err.status === 401 || err.status === 403)) ||
          (err instanceof DwnResponseError && (err.status.code === 401 || err.status.code === 403));
        return { valid: false, reason: revoked ? 'revoked' : 'unreachable' };
      } finally {
        if (handle) sessionPool.releaseHandle(handle);
        await sessionPool.evictForConnector(proof.ownerDid, `verify-${proof.deviceId}`).catch(() => {});
      }
    };

    const dwnBackend = createBoundConfidentialDwnBackend({
      getInner: () => innerDwn,
      async initializeSession(credentials: ConfidentialSessionCredentials) {
        currentOwnerDid = credentials.ownerDid;
        currentGrantGen = credentials.grantGeneration;
        currentAllowed = credentials.allowedProtocols.length
          ? [...new Set(credentials.allowedProtocols)]
          : [BRIAND_PRIVATE_PROTOCOL_URI];
        currentSession = credentials.delegatedDwnSession as unknown as SealedDelegatedSessionPayload;
        if (!currentSession?.delegatePortableDid || !currentSession?.delegateGrants?.length) {
          innerDwn = {
            initializeSession: async () => {},
            verifyDeviceDelegate: verifyDevDelegate,
            execute: async op =>
              op.operation === 'status' ? { ready: true, modules: [...currentAllowed] } : { records: [] },
            probeRecordVersion: async () => ({ status: 'missing' }),
            zeroize: async () => {},
          };
          return;
        }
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
          verifyDeviceDelegate: verifyDevDelegate,
          probeRecordVersion: async () => ({ status: 'missing' }),
        });
      },
      async refreshSession(credentials: ConfidentialSessionCredentials) {
        if (!currentOwnerDid || credentials.ownerDid !== currentOwnerDid) {
          throw new ConfidentialSecurityError('Owner mismatch during permission refresh.', 'WRONG_OWNER', 403);
        }
        const checked = await verifyDevDelegate({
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
      verifyDeviceDelegate: verifyDevDelegate,
      probeRecordVersion: async (module, path, recordId) => {
        if (!currentOwnerDid || !currentSession?.delegatePortableDid) return { status: 'missing' };
        const target = module === BRIAND_PROTOCOL_URI ? BRIAND_PRIVATE_PROTOCOL_URI : module;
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
          const r = await handle.enbox.dwn.records.read({
            from: currentOwnerDid,
            filter: { recordId, module: target, ...(path ? { modulePath: path } : {}) },
          });
          if (r.status.code === 404) return { status: 'missing' };
          if (r.status.code === 401 || r.status.code === 403) return { status: 'permission_denied' };
          if (r.status.code !== 200) return { status: 'unreachable' };
          if (r.record?.rawMessage?.descriptor?.method !== 'Write') return { status: 'missing' };
          return { status: 'exists', cid: r.record.dataCid };
        } catch {
          return { status: 'unreachable' };
        } finally {
          if (handle) sessionPool.releaseHandle(handle);
        }
      },
      async zeroize() {
        await innerDwn?.zeroize();
        innerDwn = undefined;
        await sessionPool.close();
        currentSession = undefined;
        currentOwnerDid = undefined;
      },
    });

    const ensureLoopback = async (rt: ConfidentialWorkerRuntime): Promise<string> => {
      if (loopbackUrl) return loopbackUrl;
      if (loopbackInitPromise) return loopbackInitPromise;
      const init = (async () => {
        const workspace = rt.getWorkspace();
        if (!workspace) throw new ConfidentialSecurityError('Workspace not initialized.', 'NOT_READY', 503);
        const secret = randomBytes(32).toString('base64url');
        const innerApp = express();
        innerApp.use(createLoopbackSecretMiddleware(secret));
        const auth = createLoopbackAuth(() => rt.getOwnerDid());
        speechControl = mountSpeechRoutes(innerApp, {
          auth,
          speechTranscriber: tinfoilDev?.speechTranscriber,
          speechSynthesizer: tinfoilDev?.speechSynthesizer,
        });
        innerApp.use('/api/background', express.json({ limit: '16mb' }), createBackgroundRouter({ auth, workspace }));
        innerApp.use(createLoopbackErrorHandler());
        const srv = createServer(innerApp);
        await new Promise<void>((res, rej) => {
          srv.once('error', rej);
          srv.listen(0, '127.0.0.1', () => res());
        });
        const addr = srv.address();
        if (!addr || typeof addr === 'string') {
          srv.close();
          throw new Error('Failed to bind dev loopback router.');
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

    const runtime = new ConfidentialWorkerRuntime({
      sessionId,
      instanceId: `dev-${sessionId}`,
      zone: DEV_GCP_PZID.zone,
      gcpPzid: { ...DEV_GCP_PZID },
      imageBuildSha: DEV_BUILD_FINGERPRINT,
      relayUrl: `ws://127.0.0.1:${boundPort || 3001}/v1/sessions/${encodeURIComponent(sessionId)}/worker`,
      workDir,
      manifest,
      quoteProvider: new SoftwareFixtureQuoteProvider({
        allowTestFixture: true,
        mrTdHex: DEV_MR_TD,
        mrOwnerHex: attestationConfig.mrOwner,
      }),
      inferenceProvider: tinfoilDev ? tinfoilDev.provider : offline!,
      ...(tinfoilDev
        ? {
            attachmentAnalyzer: tinfoilDev.attachmentAnalyzer,
            safety: tinfoilDev.safety,
            semanticIndex: tinfoilDev.semanticIndex,
          }
        : {}),
      dwnBackend,
      getAuthorizedModules: () => currentAllowed,
      webSocketCtor: VirtualWebSocket,
      hardening: { env: {}, requireTmpfs: false, requireMetadataBlocked: false },
      onEncryptedRpc: async (req: EncryptedRpcRequest, rpcSignal?: AbortSignal): Promise<EncryptedRpcResponse> => {
        const base = await ensureLoopback(runtime);
        const normalizedPath = normalizeLoopbackRpcPath(req.path);
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers ?? {})) {
          const low = k.toLowerCase();
          if (low !== 'x-briand-loopback-rpc-id' && low !== LOOPBACK_SECRET_HEADER) headers[k] = v;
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
          if (req.bodyEncoding === 'base64' && typeof req.body === 'string') body = Buffer.from(req.body, 'base64');
          else if (req.bodyEncoding === 'text' && typeof req.body === 'string') body = req.body;
          else {
            body = JSON.stringify(req.body);
            if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
          }
        }
        try {
          const res = await fetch(`${base}${normalizedPath}`, {
            method: req.method,
            headers,
            ...(body !== undefined && req.method !== 'GET' && req.method !== 'HEAD' ? { body: body as BodyInit } : {}),
            redirect: 'manual',
            signal: rpcSignal
              ? AbortSignal.any([rpcSignal, AbortSignal.timeout(120_000)])
              : AbortSignal.timeout(120_000),
          });
          const respHeaders: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            respHeaders[k] = v;
          });
          const ct = res.headers.get('content-type') ?? '';
          if (ct.includes('application/json')) {
            return {
              requestId: req.requestId,
              status: res.status,
              headers: respHeaders,
              body: await res.json().catch(() => ({})),
            };
          }
          if (ct.startsWith('text/')) {
            return { requestId: req.requestId, status: res.status, headers: respHeaders, body: await res.text() };
          }
          return await readLoopbackBinaryRpcResponse(req, res, respHeaders, { rpcSignal });
        } finally {
          rpcSignal?.removeEventListener('abort', onRpcAbort);
        }
      },
      poweroff: async () => {
        loopbackSecret = undefined;
        speechControl?.abortAll();
        await tinfoilDev?.close();
        loopbackServer?.closeAllConnections?.();
        loopbackServer?.close();
        for (const ws of browsers.values()) {
          try {
            ws.send(
              JSON.stringify({
                type: 'session_terminated',
                v: CONFIDENTIAL_CHANNEL_VERSION,
                sessionId,
                reason: 'stopped',
              }),
            );
            ws.close(1000, 'terminated');
          } catch {}
        }
        browsers.clear();
        sessions.delete(sessionId);
        if (activeSessionByWorkspace.get(workspaceId) === sessionId) activeSessionByWorkspace.delete(workspaceId);
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      },
    });
    await runtime.start();

    const entry: DevSessionEntry = {
      sessionId,
      workspaceId,
      workDir,
      leaseExpiresAtMs,
      runtime,
      browsers,
      deliverToWorker,
      close: async () => {
        await runtime.initiateShutdown('explicit_stop');
      },
    };
    sessions.set(sessionId, entry);
    activeSessionByWorkspace.set(workspaceId, sessionId);
    return entry;
  };

  const getOrCreateWorkspaceSession = async (workspaceId: string, forceNew: boolean): Promise<DevSessionEntry> => {
    if (!forceNew) {
      const existingId = activeSessionByWorkspace.get(workspaceId);
      const existing = existingId ? sessions.get(existingId) : undefined;
      if (existing && !existing.runtime.isShuttingDown()) return existing;
      const pending = creatingSessionByWorkspace.get(workspaceId);
      if (pending) return pending;
    }
    const previousPending = creatingSessionByWorkspace.get(workspaceId);
    const createPromise = (async () => {
      if (previousPending) {
        await previousPending.catch(() => undefined);
      }
      const priorId = activeSessionByWorkspace.get(workspaceId);
      const prior = priorId ? sessions.get(priorId) : undefined;
      if (prior && !prior.runtime.isShuttingDown()) {
        if (!forceNew) return prior;
        await prior.close();
      }
      return startDevWorkerSession(workspaceId);
    })();
    creatingSessionByWorkspace.set(workspaceId, createPromise);
    try {
      return await createPromise;
    } finally {
      if (creatingSessionByWorkspace.get(workspaceId) === createPromise) {
        creatingSessionByWorkspace.delete(workspaceId);
      }
    }
  };

  app.post('/v1/sessions', async (req, res, next) => {
    try {
      const workspaceId = resolveWorkspace(req);
      const forceNew = Boolean((req.body as { forceNew?: unknown } | undefined)?.forceNew);
      const entry = await getOrCreateWorkspaceSession(workspaceId, forceNew);
      res.status(201).json({
        sessionId: entry.sessionId,
        state: 'active',
        status: 'active',
        browserWsUrl: `/v1/sessions/${encodeURIComponent(entry.sessionId)}/browser`,
        leaseExpiresAtMs: entry.leaseExpiresAtMs,
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/sessions/:id/status', (req, res) => {
    const entry = sessions.get(req.params.id);
    if (!entry || entry.runtime.isShuttingDown()) {
      res.status(404).json({ error: 'Session not found.', code: 'SESSION_NOT_FOUND' });
      return;
    }
    res.json({
      sessionId: entry.sessionId,
      state: 'active',
      status: 'active',
      browserWsUrl: `/v1/sessions/${encodeURIComponent(entry.sessionId)}/browser`,
      leaseExpiresAtMs: entry.leaseExpiresAtMs,
    });
  });

  app.delete('/v1/sessions/:id', async (req, res) => {
    const entry = sessions.get(req.params.id);
    if (entry) await entry.close();
    res.json({ terminated: true });
  });

  app.get('/v1/queue/jobs', (req, res) => {
    const hasCheckpoint = req.query.hasCheckpoint === '1' || req.query.hasCheckpoint === 'true';
    const items = [...queueJobs.values()].filter(j => (!hasCheckpoint ? true : Boolean(j.checkpoint_ct)));
    res.json({ jobs: items });
  });
  app.post('/v1/queue/jobs', (req, res) => {
    const envelope = req.body?.envelope ?? req.body?.submission;
    const envelopeJobId =
      envelope && typeof envelope === 'object' && typeof (envelope as { jobId?: unknown }).jobId === 'string'
        ? (envelope as { jobId: string }).jobId
        : undefined;
    const jobId = envelopeJobId || `qjob_${randomBytes(8).toString('hex')}`;
    const rec: DevQueueJobRecord = { jobId, submission: envelope, checkpointSeq: 0, events: [] };
    queueJobs.set(jobId, rec);
    res.status(201).json({ jobId, ok: true });
  });
  app.delete('/v1/queue/jobs/:jobId', (req, res) => {
    queueJobs.delete(req.params.jobId);
    res.json({ ok: true });
  });
  app.put('/v1/queue/jobs/:jobId/checkpoint', (req, res) => {
    const jobId = req.params.jobId;
    const rec = queueJobs.get(jobId) ?? { jobId, checkpointSeq: 0, events: [] };
    rec.checkpointSeq = Number(req.body?.checkpointSeq ?? rec.checkpointSeq + 1);
    rec.checkpoint_ct = req.body?.envelope;
    queueJobs.set(jobId, rec);
    res.json({ ok: true });
  });
  app.post('/v1/queue/jobs/:jobId/checkpoint/confirm', (req, res) => {
    const rec = queueJobs.get(req.params.jobId);
    if (rec && Number(req.body?.checkpointSeq) >= rec.checkpointSeq) rec.checkpoint_ct = undefined;
    res.json({ ok: true });
  });
  app.put('/v1/queue/jobs/:jobId/result', (req, res) => {
    const jobId = req.params.jobId;
    const rec = queueJobs.get(jobId) ?? { jobId, checkpointSeq: 0, events: [] };
    rec.result = req.body?.envelope;
    rec.checkpoint_ct = undefined;
    queueJobs.set(jobId, rec);
    res.json({ ok: true });
  });
  app.put('/v1/queue/jobs/:jobId/error', (req, res) => {
    const jobId = req.params.jobId;
    const rec = queueJobs.get(jobId) ?? { jobId, checkpointSeq: 0, events: [] };
    rec.error = req.body?.envelope;
    queueJobs.set(jobId, rec);
    res.json({ ok: true });
  });
  app.post('/v1/queue/jobs/:jobId/events', (req, res) => {
    const jobId = req.params.jobId;
    const rec = queueJobs.get(jobId) ?? { jobId, checkpointSeq: 0, events: [] };
    rec.events.push(req.body?.envelope);
    queueJobs.set(jobId, rec);
    res.status(201).json({ ok: true });
  });
  app.post('/v1/queue/purge', (_req, res) => {
    queueJobs.clear();
    res.json({ ok: true });
  });
  app.get('/v1/queue/stream', (req, res) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Connection', 'keep-alive');
    res.write(': connected\n\n');
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 25_000);
    keepalive.unref?.();
    req.on('close', () => clearInterval(keepalive));
  });

  app.get('/v1/account/key-locker-policy', (req, res) => {
    const policy = keyLockerPolicies.get(resolveWorkspace(req)) ?? { zeroStorageOptOut: false };
    res.json(policy);
  });
  app.put('/v1/account/key-locker-policy', (req, res) => {
    const policy = { zeroStorageOptOut: Boolean(req.body?.zeroStorageOptOut) };
    keyLockerPolicies.set(resolveWorkspace(req), policy);
    res.json(policy);
  });
  app.put('/v1/account/wake-schedule', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(createLoopbackErrorHandler());

  const server = createServer(app);
  const wss = new WebSocketServer({
    noServer: true,
    handleProtocols: protocols =>
      protocols.has('briand-v1') ? 'briand-v1' : (protocols.values().next().value ?? false),
  });

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', `http://${host}`).pathname;
    const match = /^\/v1\/sessions\/([^/]+)\/browser$/.exec(pathname);
    if (!match) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    const sessionId = decodeURIComponent(match[1]!);
    const entry = sessions.get(sessionId);
    if (!entry || entry.runtime.isShuttingDown()) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      let boundDeviceId: string | undefined;
      ws.on('message', rawData => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(String(rawData)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed.type === 'ping') {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', v: CONFIDENTIAL_CHANNEL_VERSION, ts: parsed.ts ?? Date.now() }));
          }
          return;
        }
        if (parsed.type === 'browser_hello' || parsed.type === 'browser_join') {
          const deviceId =
            typeof parsed.deviceId === 'string' && parsed.deviceId
              ? parsed.deviceId
              : `dev_${randomBytes(6).toString('hex')}`;
          boundDeviceId = deviceId;
          entry.browsers.set(deviceId, ws);
          entry.deliverToWorker({
            type: entry.runtime.getOwnerDid() ? 'browser_join' : 'browser_hello',
            v: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: entry.sessionId,
            deviceId,
            challengeB: String(parsed.challengeB ?? ''),
            pkB: String(parsed.pkB ?? ''),
            clientTimeMs: typeof parsed.clientTimeMs === 'number' ? parsed.clientTimeMs : Date.now(),
          });
          return;
        }
        if (parsed.type === 'ciphertext_frame' && boundDeviceId) {
          entry.deliverToWorker({
            type: 'ciphertext_frame',
            v: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: entry.sessionId,
            deviceId: boundDeviceId,
            frame: parsed.frame as Extract<RelayToWorkerMessage, { type: 'ciphertext_frame' }>['frame'],
          });
        }
      });
      ws.on('close', () => {
        if (!boundDeviceId || entry.browsers.get(boundDeviceId) !== ws) return;
        entry.browsers.delete(boundDeviceId);
        entry.deliverToWorker({
          type: 'device_disconnected',
          v: CONFIDENTIAL_CHANNEL_VERSION,
          sessionId: entry.sessionId,
          deviceId: boundDeviceId,
          remainingDevices: entry.browsers.size,
        });
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    server.close();
    throw new Error('Failed to bind confidential dev server.');
  }
  boundPort = addr.port;

  return {
    url: `http://${host}:${boundPort}`,
    wsUrl: `ws://${host}:${boundPort}`,
    port: boundPort,
    attestationConfig,
    async close() {
      await Promise.allSettled([...sessions.values()].map(s => s.close()));
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await rm(rootTmpDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  startConfidentialDevServer()
    .then(handle => {
      console.log(
        `[briand:confidential-dev] listening on ${handle.url} (devMockAttestation=true, speechReady=${Boolean(process.env.TINFOIL_API_KEY?.trim())})`,
      );
      const stop = () => {
        void handle.close().finally(() => process.exit(0));
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    })
    .catch(err => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
