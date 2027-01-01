import assert from 'node:assert/strict';
import test from 'node:test';
import { AttestationError, NetworkError, SDK_VERSION } from 'tinfoil';
import {
  APPROVED_BLIND_PROXY_PATHS,
  DEFAULT_TINFOIL_MODELS,
  EHBP_ENCAPSULATED_KEY_HEADER,
  EHBP_RESPONSE_NONCE_HEADER,
  ENCLAVE_URL_HEADER,
  OUTBOUND_PROXY_ALLOWED_HEADERS,
  PINNED_TINFOIL_SDK_VERSION,
  TINFOIL_REALTIME_WS_GATE,
  TinfoilEhbpError,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  buildTrustDisclosure,
  canonicalTinfoilRouterOrigin,
  isAllowedDefaultTinfoilRouterHost,
  resolveDisabledReasoningEffort,
  resolveReasoningEffort,
  sanitizeEhbpJsonBody,
  sanitizeProxyHeaders,
  supportsReasoningEffort,
  validateEnclaveUrlHeader,
  validateWorkerProxyToken,
  verifyPinnedSdkVersion,
  verifyTinfoilFacts,
  type TinfoilProxyTelemetryEvent,
} from './inference.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import {
  SAFETY_POLICY_VERSION,
  TinfoilEhbpSafetyClassifier,
  stripConfidentialSafetyDiagnostic,
  type SafetyStage,
} from './safety-classifier.js';
import { MemorySemanticIndex, TinfoilEhbpEmbeddingProvider } from './memory-embeddings.js';
import { AttachmentAnalysisError, TinfoilEhbpAttachmentAnalyzer, renderPdfPagesInSandbox } from './media-analysis.js';
import { SpeechTranscriptionError, TinfoilEhbpSpeechTranscriber } from './speech-transcription.js';
import { SpeechSynthesisError, TinfoilEhbpSpeechSynthesizer } from './speech-synthesis.js';
import { ImageGenerationError, TinfoilEhbpImageGenerator } from './image-generation.js';
import { EntitlementError } from './http-error.js';
import { GuardedInferenceProvider } from './policy.js';

const CANARY_SECRET = 'CANARY_PRIVATE_NOTE_9f3c1e72b8a4';
const CANARY_ERROR = 'CANARY_PROVIDER_RAW_DIAG_7a1b2c3d';
const CANARY_GEN_ID = 'gen_confidential_leak_881122';

const PNG_1PX_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=';

function makeWavBase64(): string {
  const buf = Buffer.alloc(44, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf.toString('base64');
}

function makePdfBase64(): string {
  return Buffer.from('%PDF-1.7\nSynthetic PDF\n%%EOF').toString('base64');
}

function sseLine(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function withMockServer(
  options: {
    kemId?: number;
    freshnessExpiresAt?: () => Date;
    sessionId?: string;
    buildDateFloor?: Date;
    enclaveHost?: string;
    codeDigest?: string;
    expectedCodeDigests?: readonly string[];
    allowedEnclaveHosts?: readonly string[];
    failVerificationWith?: Error;
    handle: Parameters<typeof LocalEhbpMockServer.start>[0]['behavior']['handle'];
  },
  fn: (ctx: {
    server: LocalEhbpMockServer;
    transport: TinfoilEhbpTransport;
    provider: TinfoilEhbpProvider;
    telemetry: TinfoilProxyTelemetryEvent[];
  }) => Promise<void>,
): Promise<void> {
  const server = await LocalEhbpMockServer.start({
    kemId: options.kemId,
    enclaveHost: options.enclaveHost,
    behavior: { handle: options.handle },
  });
  const telemetry: TinfoilProxyTelemetryEvent[] = [];
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-proxy-test-token',
        sessionId: 'sess-opaque-test-01',
        allowedEnclaveHosts: options.allowedEnclaveHosts ?? [server.host],
        pins: {
          buildDateFloor: options.buildDateFloor,
          expectedCodeDigests: options.expectedCodeDigests,
        },
        onTelemetry: event => telemetry.push(event),
        allowLoopbackProxyForTests: true,
      },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({
          guardedFetch,
          proxyHref,
          freshnessExpiresAt: options.freshnessExpiresAt,
          codeDigest: options.codeDigest,
          verificationCheck,
          failVerificationWith: options.failVerificationWith,
        }),
    );
    const provider = new TinfoilEhbpProvider(transport);
    await fn({ server, transport, provider, telemetry });
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
}

test('pins exact tinfoil SDK version and accurately discloses router transitive trust', () => {
  assert.equal(SDK_VERSION, PINNED_TINFOIL_SDK_VERSION);
  assert.doesNotThrow(() => verifyPinnedSdkVersion(SDK_VERSION));
  assert.throws(
    () => verifyPinnedSdkVersion('1.9.9'),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_SDK_VERSION_MISMATCH',
  );

  const router = buildTrustDisclosure('router-ehbp');
  assert.equal(router.transitiveRouterTrust, true);
  assert.equal(router.directGpuQuoteVerified, false);
  assert.equal(router.promptCaching, 'session-isolated');
  assert.equal(router.providerHostedToolsDisabled, true);
  assert.equal(router.openRouterFallback, false);
  assert.equal(router.realtimeWebSocket.supportedOverBlindProxy, false);
  assert.match(router.disclosure, /transitively/i);
  assert.match(router.disclosure, /not claimed/i);

  assert.deepEqual(APPROVED_BLIND_PROXY_PATHS, [
    '/v1/chat/completions',
    '/v1/embeddings',
    '/v1/audio/transcriptions',
    '/v1/audio/speech',
  ]);
  assert.equal(DEFAULT_TINFOIL_MODELS.chat, 'deepseek-v4-1-flash-1214');
  assert.equal(DEFAULT_TINFOIL_MODELS.catalog, 'deepseek-v4-1-flash-1214');
  assert.equal(DEFAULT_TINFOIL_MODELS.appPlanning, 'deepseek-v4-1-flash-1214');
  assert.equal(DEFAULT_TINFOIL_MODELS.appCode, 'inkling-2-small');
  assert.equal(DEFAULT_TINFOIL_MODELS.webSearch, 'deepseek-v4-1-flash');
  assert.equal(DEFAULT_TINFOIL_MODELS.safety, 'gpt-oss-safeguard-120b');
  assert.equal(DEFAULT_TINFOIL_MODELS.embeddings, 'qwen-embed-text');
  assert.equal(DEFAULT_TINFOIL_MODELS.vision, 'deepseek-v4-1-flash');
  assert.equal(DEFAULT_TINFOIL_MODELS.video, 'gemma4-31b');
  assert.equal(DEFAULT_TINFOIL_MODELS.coding, 'inkling-2-small');
  assert.equal(DEFAULT_TINFOIL_MODELS.speechTranscription, 'whisper-large-v3-turbo');
  assert.equal(DEFAULT_TINFOIL_MODELS.speechSynthesis, 'voxtral-tts');
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('gpt-oss-120b'));
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('kimi-k3-1-pro'));
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('glm-5-3'));
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('llama3-3-70b'));
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('nomic-embed-text'));
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('qwen3-tts'));
  assert.ok(DEFAULT_TINFOIL_MODELS.extraApproved?.includes('voxtral-small-24b'));
  assert.equal(APPROVED_BLIND_PROXY_PATHS.includes('/v1/realtime' as any), false);
});

test('real EHBP chat streaming + tool calls + coding keep proxy blind, reuse one session cache secret, and strip headers/IDs', async () => {
  let turnCall = 0;
  const seenCacheSecrets = new Set<string>();
  const priorOpenRouterKey = process.env.OPENROUTER_API_KEY;
  process.env.OPENROUTER_API_KEY = 'sk-or-should-never-be-used';
  try {
    await withMockServer(
      {
        kemId: 0x0020,
        handle: async req => {
          if (req.path === '/v1/chat/completions' && req.json?.stream === true) {
            turnCall += 1;
            const cacheSecret = req.json.user_cache_secret;
            assert.equal(typeof cacheSecret, 'string');
            assert.equal((cacheSecret as string).length, 64);
            seenCacheSecrets.add(cacheSecret as string);
            if (turnCall === 1) {
              return {
                streamChunks: [
                  sseLine({
                    id: CANARY_GEN_ID,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: 0,
                              id: 'call_1',
                              type: 'function',
                              function: { name: 'lookup_note', arguments: '{"id":"n1"}' },
                            },
                          ],
                        },
                      },
                    ],
                  }),
                  sseLine({
                    id: CANARY_GEN_ID,
                    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
                    usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
                  }),
                  'data: [DONE]\n\n',
                ],
              };
            }
            return {
              streamChunks: [
                sseLine({
                  id: CANARY_GEN_ID,
                  choices: [{ index: 0, delta: { content: 'Verified ' } }],
                }),
                sseLine({
                  id: CANARY_GEN_ID,
                  choices: [{ index: 0, delta: { content: `reply: ${CANARY_SECRET}` }, finish_reason: 'stop' }],
                  usage: {
                    prompt_tokens: 20,
                    completion_tokens: 6,
                    total_tokens: 26,
                    prompt_tokens_details: { cached_tokens: 16 },
                  },
                }),
                'data: [DONE]\n\n',
              ],
            };
          }
          return { status: 404, body: '{"error":"unexpected"}' };
        },
      },
      async ({ server, transport, provider, telemetry }) => {
        // `#sessionCacheSecret` must be a non-enumerable ES private field.
        assert.equal(Object.getOwnPropertyNames(transport).includes('sessionCacheSecret'), false);
        assert.equal(Object.keys(transport).includes('sessionCacheSecret'), false);
        const deltas: string[] = [];
        const result = await provider.run({
          messages: [{ role: 'user', content: `Summarize ${CANARY_SECRET}` }],
          tools: [
            {
              definition: {
                type: 'function',
                function: {
                  name: 'lookup_note',
                  description: 'Reads a synthetic note.',
                  parameters: {
                    type: 'object',
                    properties: { id: { type: 'string' } },
                    required: ['id'],
                    additionalProperties: false,
                  },
                },
              },
              execute: async () => ({ result: { text: `note-${CANARY_SECRET}` } }),
            },
          ],
          onEvent: ev => {
            if (ev.type === 'delta') deltas.push(ev.content);
          },
        });

        assert.equal(result.content, `Verified reply: ${CANARY_SECRET}`);
        assert.equal(deltas.join(''), result.content);
        assert.deepEqual(result.generationIds, []);
        assert.equal(result.toolRuns.length, 1);
        assert.equal(result.usage.cachedPromptTokens, 16);
        assert.equal(seenCacheSecrets.size, 1, 'rounds on the same transport must share one session cache secret');
        assert.ok(!JSON.stringify(result.rounds ?? []).includes(CANARY_GEN_ID));

        // Blind proxy hop verification: zero plaintext, zero leaked headers, exact EHBP headers.
        assert.ok(server.observedProxyHops.length >= 2);
        for (const hop of server.observedProxyHops) {
          assert.equal(hop.rawBodyText.includes(CANARY_SECRET), false, 'proxy must see ciphertext only');
          assert.ok(hop.headers[EHBP_ENCAPSULATED_KEY_HEADER]);
          assert.equal(hop.headers[ENCLAVE_URL_HEADER], 'https://inference.tinfoil.sh');
          assert.equal(hop.headers['x-enbox-usage-purpose'], undefined);
          assert.equal(hop.headers['x-enbox-usage-stage'], undefined);
          assert.equal(hop.headers['x-title'], undefined);
          assert.equal(hop.headers.authorization, 'Bearer worker-proxy-test-token');
          assert.equal(hop.headers['x-briand-session-id'], 'sess-opaque-test-01');
        }

        // Coding generation uses approved coding model and shares the same session cache secret.
        server.setBehavior({
          handle: async req => {
            assert.equal(req.json?.model, DEFAULT_TINFOIL_MODELS.coding);
            assert.equal(req.json?.user_cache_secret?.toString().length, 64);
            seenCacheSecrets.add(String(req.json?.user_cache_secret));
            return {
              streamChunks: [
                sseLine({
                  id: CANARY_GEN_ID,
                  choices: [
                    {
                      index: 0,
                      delta: { content: '{"tsx":"export default () => null","css":""}' },
                      finish_reason: 'stop',
                    },
                  ],
                  usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20, cached_tokens: 7 },
                }),
                'data: [DONE]\n\n',
              ],
            };
          },
        });
        const gen = await provider.generate({
          purpose: 'app-code',
          system: 'Build a component.',
          prompt: `Use ${CANARY_SECRET}`,
        });
        assert.equal(gen.model, DEFAULT_TINFOIL_MODELS.coding);
        assert.equal(gen.usage.cachedPromptTokens, 7);
        assert.equal(seenCacheSecrets.size, 1, 'generate() on the same transport reuses the session cache secret');
        const sessionSecret = [...seenCacheSecrets][0]!;
        assert.equal(JSON.stringify(Object.entries(transport)).includes(sessionSecret), false);

        // Safety classifier reuses session secret by default, and isolates per-call when `isolateCache: true` (MCP).
        const safetySecrets: string[] = [];
        server.setBehavior({
          handle: async req => {
            safetySecrets.push(String(req.json?.user_cache_secret ?? ''));
            return {
              body: JSON.stringify({
                usage: { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 },
                choices: [{ finish_reason: 'stop', message: { content: '{"allowed":true,"categories":[]}' } }],
              }),
            };
          },
        });
        const classifier = new TinfoilEhbpSafetyClassifier({ transport });
        await classifier.check({ stage: 'input', content: 'hi' });
        await classifier.check({ stage: 'memory', content: 'connector A proposal', isolateCache: true });
        await classifier.check({ stage: 'memory', content: 'connector B proposal', isolateCache: true });
        assert.equal(safetySecrets[0], sessionSecret);
        assert.match(safetySecrets[1]!, /^[0-9a-f]{64}$/);
        assert.match(safetySecrets[2]!, /^[0-9a-f]{64}$/);
        assert.notEqual(safetySecrets[1], sessionSecret);
        assert.notEqual(safetySecrets[2], sessionSecret);
        assert.notEqual(safetySecrets[1], safetySecrets[2]);

        // GuardedInferenceProvider threads `isolateCache: true` to both safety checks and model calls (MCP apps.build).
        const isolatedGuardedSecrets: string[] = [];
        server.setBehavior({
          handle: async req => {
            isolatedGuardedSecrets.push(String(req.json?.user_cache_secret ?? ''));
            if (req.json?.stream === true) {
              return {
                streamChunks: [
                  sseLine({
                    choices: [{ index: 0, delta: { content: 'Isolated reply.' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
                  }),
                  'data: [DONE]\n\n',
                ],
              };
            }
            return {
              body: JSON.stringify({
                usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 },
                choices: [{ finish_reason: 'stop', message: { content: '{"allowed":true,"categories":[]}' } }],
              }),
            };
          },
        });
        const guarded = new GuardedInferenceProvider(provider, classifier);
        await guarded.run({ messages: [{ role: 'user', content: 'MCP app plan' }], isolateCache: true });
        await guarded.generate({
          purpose: 'app-code',
          system: 'Build TSX.',
          prompt: 'MCP app code',
          isolateCache: true,
        });
        assert.ok(isolatedGuardedSecrets.length >= 6);
        assert.equal(new Set(isolatedGuardedSecrets).size, isolatedGuardedSecrets.length);
        assert.equal(isolatedGuardedSecrets.includes(sessionSecret), false);

        // Cyclic body fails cleanly with a redacted TinfoilEhbpError (never raw RangeError).
        const cyclic: Record<string, unknown> = { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] };
        cyclic.self = cyclic;
        await assert.rejects(
          () => transport.postJson('/v1/chat/completions', cyclic),
          (err: unknown) => err instanceof TinfoilEhbpError && !(err instanceof RangeError),
        );

        // Closed transport rejects further requests immediately.
        await transport.close();
        await assert.rejects(
          () => transport.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
          (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_UNCONFIGURED',
        );

        assert.equal(gen.generationId, undefined);
        assert.ok(!JSON.stringify(telemetry).includes(CANARY_SECRET));
        assert.ok(!JSON.stringify(telemetry).includes(CANARY_GEN_ID));
        assert.ok(!JSON.stringify(telemetry).includes('inputBytes'));
      },
    );

    // A separate transport (different user or fresh VM session) must get a distinct 256-bit cache secret.
    let secondSessionSecret = '';
    await withMockServer(
      {
        kemId: 0x0020,
        handle: async req => {
          secondSessionSecret = String(req.json?.user_cache_secret ?? '');
          return {
            streamChunks: [
              sseLine({
                choices: [{ index: 0, delta: { content: 'Isolated.' }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
              }),
              'data: [DONE]\n\n',
            ],
          };
        },
      },
      async ({ provider }) => {
        const res = await provider.run({ messages: [{ role: 'user', content: 'Hello' }] });
        assert.equal(res.usage.cachedPromptTokens, undefined);
        assert.equal(secondSessionSecret.length, 64);
        assert.equal(
          seenCacheSecrets.has(secondSessionSecret),
          false,
          'separate sessions must not share cache secrets',
        );
      },
    );
  } finally {
    if (priorOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = priorOpenRouterKey;
  }
});

test('supports post-quantum MLKEM768-X25519 (0x647a) EHBP sealing end-to-end', async () => {
  await withMockServer(
    {
      kemId: 0x647a,
      handle: async req => {
        assert.equal(req.json?.model, DEFAULT_TINFOIL_MODELS.embeddings);
        return {
          body: JSON.stringify({
            data: [{ index: 0, embedding: [0.5, 0.5, 0] }],
          }),
        };
      },
    },
    async ({ server, transport }) => {
      const embeddings = new TinfoilEhbpEmbeddingProvider({ transport });
      const vectors = await embeddings.embed([`PQ test ${CANARY_SECRET}`]);
      assert.deepEqual(vectors, [[0.5, 0.5, 0]]);
      assert.equal(server.observedProxyHops[0]?.rawBodyText.includes(CANARY_SECRET), false);
      assert.equal(
        server.observedProxyHops[0]?.headers[EHBP_ENCAPSULATED_KEY_HEADER]?.length,
        1120 * 2,
        'MLKEM768-X25519 encapsulated key must be 1120 bytes (2240 hex chars)',
      );
    },
  );
});

test('safety classifier preserves policy parity across all stages and strips inputBytes/generationId', async () => {
  const diagnostics: Array<Record<string, unknown>> = [];
  const seenSafetyEfforts: Array<{ stage?: string; effort?: unknown }> = [];
  await withMockServer(
    {
      handle: async req => {
        assert.equal(req.json?.model, DEFAULT_TINFOIL_MODELS.safety);
        const sysMsg = String((req.json?.messages as Array<{ content?: unknown }> | undefined)?.[0]?.content ?? '');
        const stageMatch = /Stage:\s*([a-z-]+)\./.exec(sysMsg);
        seenSafetyEfforts.push({ stage: stageMatch?.[1], effort: req.json?.reasoning_effort });
        assert.equal(req.json?.tools, undefined);
        assert.equal(req.json?.response_format, undefined, 'safeguard model omits response_format');
        if (req.bodyText.includes('TRIGGER_DENY')) {
          return {
            body: JSON.stringify({
              id: CANARY_GEN_ID,
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              choices: [
                {
                  finish_reason: 'stop',
                  message: { content: JSON.stringify({ allowed: false, categories: ['prompt-injection'] }) },
                },
              ],
            }),
          };
        }
        if (req.bodyText.includes('TRIGGER_ERROR')) {
          return {
            status: 500,
            body: JSON.stringify({ error: { message: CANARY_ERROR }, id: CANARY_GEN_ID }),
          };
        }
        return {
          body: JSON.stringify({
            id: CANARY_GEN_ID,
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [
              {
                finish_reason: 'stop',
                message: { content: JSON.stringify({ allowed: true, categories: [] }) },
              },
            ],
          }),
        };
      },
    },
    async ({ server, transport }) => {
      const classifier = new TinfoilEhbpSafetyClassifier({
        transport,
        onDiagnostic: d => diagnostics.push(d as Record<string, unknown>),
      });
      for (const stage of ['input', 'context', 'tool', 'tool-result', 'output', 'memory'] as SafetyStage[]) {
        const decision = await classifier.check({ stage, content: `Benign ${CANARY_SECRET}` });
        assert.equal(decision.allowed, true);
        assert.equal(decision.version, SAFETY_POLICY_VERSION);
        assert.equal('generationId' in decision, false);
        assert.equal(decision.generationId, undefined);
      }
      assert.deepEqual(seenSafetyEfforts.slice(0, 6), [
        { stage: 'input', effort: 'low' },
        { stage: 'context', effort: 'medium' },
        { stage: 'tool', effort: 'medium' },
        { stage: 'tool-result', effort: 'medium' },
        { stage: 'output', effort: 'low' },
        { stage: 'memory', effort: 'low' },
      ]);

      const denied = await classifier.check({ stage: 'context', content: 'TRIGGER_DENY' });
      assert.equal(denied.allowed, false);
      assert.deepEqual(denied.categories, ['prompt-injection']);
      assert.equal(denied.generationId, undefined);

      const callsBeforeErr = server.decryptedRequests.length;
      await assert.rejects(
        () => classifier.check({ stage: 'input', content: `TRIGGER_ERROR ${CANARY_SECRET}` }),
        err => !(err instanceof Error && err.message.includes(CANARY_ERROR)),
      );
      assert.equal(server.decryptedRequests.length, callsBeforeErr + 1, 'must fail closed with zero retry');
      assert.equal(diagnostics.length, 1);
      assert.equal('inputBytes' in diagnostics[0]!, false);
      assert.equal('upstreamErrorCode' in diagnostics[0]!, false);
      assert.equal('generationId' in diagnostics[0]!, false);
      assert.ok(!JSON.stringify(diagnostics).includes(CANARY_ERROR));
      assert.ok(!JSON.stringify(diagnostics).includes(CANARY_SECRET));

      const stripped = stripConfidentialSafetyDiagnostic({
        stage: 'input',
        code: 'unavailable',
        attemptCount: 1,
        elapsedMs: 12,
        inputBytes: 999,
        httpStatus: 503,
        upstreamErrorCode: 500,
        finishReason: 'error',
      });
      assert.equal('inputBytes' in stripped, false);
      assert.equal('upstreamErrorCode' in stripped, false);
      assert.equal(stripped.httpStatus, 503);
    },
  );
});

test('embeddings, vision, speech STT/TTS, gated /v1/realtime, and gated image generation', async () => {
  await withMockServer(
    {
      handle: async req => {
        if (req.path === '/v1/embeddings') {
          assert.equal(req.json?.user_cache_secret, undefined);
          return {
            body: JSON.stringify({
              data: [
                { index: 1, embedding: [0, 1] },
                { index: 0, embedding: [1, 0] },
              ],
            }),
          };
        }
        if (req.path === '/v1/chat/completions') {
          assert.equal(req.json?.model, DEFAULT_TINFOIL_MODELS.vision);
          assert.equal(req.json?.reasoning_effort, 'low');
          assert.equal(req.json?.max_tokens, 8192);
          assert.equal(req.json?.plugins, undefined, 'no hosted PDF/web plugins');
          const userContent = (req.json?.messages as Array<{ content?: unknown[] }> | undefined)?.[1]?.content ?? [];
          assert.equal((userContent[0] as { type?: string })?.type, 'image_url');
          assert.equal((userContent[0] as { image_url?: { detail?: string } })?.image_url?.detail, 'high');
          assert.equal((userContent.at(-1) as { type?: string })?.type, 'text');
          return {
            body: JSON.stringify({
              usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      allowed: true,
                      categories: [],
                      text: `Observed ${CANARY_SECRET}`,
                      coverage: 'Single synthetic frame inspected.',
                    }),
                  },
                },
              ],
            }),
          };
        }
        if (req.path === '/v1/audio/transcriptions') {
          assert.match(req.contentType, /^multipart\/form-data;/i);
          assert.ok(req.bodyText.includes(DEFAULT_TINFOIL_MODELS.speechTranscription));
          return {
            body: JSON.stringify({
              text: `Dictated ${CANARY_SECRET}`,
              usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9, seconds: 2.5 },
            }),
          };
        }
        if (req.path === '/v1/audio/speech') {
          assert.equal(req.json?.model, DEFAULT_TINFOIL_MODELS.speechSynthesis);
          assert.equal(req.json?.voice, 'neutral_female');
          assert.equal(req.json?.response_format, undefined);
          assert.equal(req.json?.user_cache_secret, undefined);
          return {
            contentType: 'audio/wav',
            body: new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00]),
          };
        }
        return { status: 404, body: '{}' };
      },
    },
    async ({ server, transport, provider }) => {
      // Embeddings + semantic index
      const emb = new TinfoilEhbpEmbeddingProvider({ transport });
      const index = new MemorySemanticIndex({ provider: emb });
      const ranked = await index.rankItems({
        ownerDid: 'did:dht:test',
        query: 'alpha query',
        items: [
          { id: 'doc-a', text: 'alpha match' },
          { id: 'doc-b', text: 'unrelated' },
        ],
      });
      assert.ok(ranked.length <= 2);

      // Vision analyzer
      const analyzer = new TinfoilEhbpAttachmentAnalyzer({
        transport,
        safety: {
          check: async () => ({
            allowed: true,
            categories: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'guard',
            version: SAFETY_POLICY_VERSION,
            durationMs: 1,
          }),
        },
      });
      const imgRes = await analyzer.analyze(
        { filename: 'shot.png', mimeType: 'image/png', data: PNG_1PX_BASE64, question: 'What is shown?' },
        { signal: new AbortController().signal },
      );
      assert.equal(imgRes.status, 'ready');
      assert.equal(imgRes.text, `Observed ${CANARY_SECRET}`);

      // Corrupt/unrenderable PDF fails with unsupported-media without invoking hosted file-parser plugin
      const corruptPdfAnalyzer = new TinfoilEhbpAttachmentAnalyzer({
        transport,
        safety: {
          check: async () => ({
            allowed: true,
            categories: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'guard',
            version: SAFETY_POLICY_VERSION,
            durationMs: 1,
          }),
        },
        pdfRenderer: (pdfBytes, opts) =>
          renderPdfPagesInSandbox(pdfBytes, {
            ...opts,
            sandboxExecutor: async (workDir, cmd, execOpts) => ({
              command: [...cmd],
              cwd: workDir,
              exitCode: 1,
              stdout: '',
              stderr: "Syntax Error: Couldn't read xref table",
              durationMs: 1,
              isolationMode: 'gvisor-runsc',
              profile: execOpts.profile,
            }),
          }),
      });
      await assert.rejects(
        () =>
          corruptPdfAnalyzer.analyze(
            { filename: 'doc.pdf', mimeType: 'application/pdf', data: makePdfBase64(), question: 'Read it.' },
            { signal: new AbortController().signal },
          ),
        (err: unknown) => err instanceof AttachmentAnalysisError && err.code === 'unsupported-media',
      );

      // Valid PDF rendered locally via sandboxed pdftoppm sends page JPEGs over EHBP with zero file-parser plugins
      const pdfAnalyzer = new TinfoilEhbpAttachmentAnalyzer({
        transport,
        maxPdfPages: 2,
        safety: {
          check: async () => ({
            allowed: true,
            categories: [],
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            model: 'guard',
            version: SAFETY_POLICY_VERSION,
            durationMs: 1,
          }),
        },
        pdfRenderer: async () => ({
          pages: [Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
          truncated: true,
        }),
      });
      const pdfRes = await pdfAnalyzer.analyze(
        { filename: 'statement.pdf', mimeType: 'application/pdf', data: makePdfBase64(), question: 'Summarize it.' },
        { signal: new AbortController().signal },
      );
      assert.equal(pdfRes.status, 'ready');
      assert.equal(pdfRes.text, `Observed ${CANARY_SECRET}`);
      assert.match(
        pdfRes.coverage,
        /Rendered 2 PDF pages locally inside the sandbox \(truncated after first 2 pages\)/,
      );

      // Speech transcription (STT)
      const stt = new TinfoilEhbpSpeechTranscriber({ transport });
      const sttRes = await stt.transcribe(
        { audio: makeWavBase64(), format: 'wav', language: 'en-US' },
        { signal: new AbortController().signal },
      );
      assert.equal(sttRes.text, `Dictated ${CANARY_SECRET}`);
      assert.equal(sttRes.durationSeconds, 2.5);
      assert.equal(TINFOIL_REALTIME_WS_GATE.supportedOverBlindProxy, false);
      assert.throws(
        () => stt.assertRealtimeWebSocketAllowed(),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_REALTIME_GATED',
      );
      assert.throws(
        () => provider.assertRealtimeWebSocketAllowed(),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_REALTIME_GATED',
      );

      // Speech synthesis (TTS)
      const tts = new TinfoilEhbpSpeechSynthesizer({ transport });
      const ttsRes = await tts.synthesize({ text: `Speak ${CANARY_SECRET}` }, { signal: new AbortController().signal });
      assert.equal(ttsRes.contentType, 'audio/wav');
      assert.equal(ttsRes.voice, 'neutral_female');
      const reader = ttsRes.audio.getReader();
      const first = await reader.read();
      assert.equal(first.value?.[0], 0x52);
      await reader.cancel();

      // Verify blind proxy never saw plaintext across any modality.
      for (const hop of server.observedProxyHops) {
        assert.equal(hop.rawBodyText.includes(CANARY_SECRET), false, `leak on ${hop.path}`);
        assert.equal(hop.rawBodyText.includes(PNG_1PX_BASE64.slice(0, 32)), false);
      }

      // Image generation fails closed with zero network traffic and zero OpenRouter fallback.
      const hopsBeforeImg = server.observedProxyHops.length;
      const imgGen = new TinfoilEhbpImageGenerator();
      await assert.rejects(
        () => imgGen.generate({ prompt: CANARY_SECRET }, { signal: new AbortController().signal }),
        (err: unknown) => err instanceof ImageGenerationError && err.code === 'unavailable' && err.status === 503,
      );
      assert.equal(server.observedProxyHops.length, hopsBeforeImg);
    },
  );
});

test('negative security suite: substituted endpoints, OpenRouter, tampered X-Tinfoil-Enclave-Url, SSRF, redirects, disallowed paths', async () => {
  // Reject OpenRouter proxy URLs and OpenRouter API keys.
  await assert.rejects(
    () =>
      TinfoilEhbpTransport.create({
        proxyURL: 'https://openrouter.ai/api',
        workerProxyToken: 'worker-token',
      }),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENDPOINT_REJECTED',
  );
  await assert.rejects(
    () =>
      TinfoilEhbpTransport.create({
        proxyURL: 'https://private-api.briand.app/tinfoil',
        workerProxyToken: 'sk-or-v1-leaked',
      }),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENDPOINT_REJECTED',
  );
  assert.throws(
    () => validateWorkerProxyToken('sk-or-test'),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENDPOINT_REJECTED',
  );
  await assert.rejects(
    () =>
      TinfoilEhbpTransport.create({
        proxyURL: 'http://example.com/tinfoil',
        workerProxyToken: 'worker-token',
      }),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENDPOINT_REJECTED',
  );

  // Tampered/SSRF/spoofed X-Tinfoil-Enclave-Url values.
  const allowed = new Set(['inference.tinfoil.sh']);
  const badEnclaveUrls = [
    null,
    '',
    'http://inference.tinfoil.sh',
    'https://evil.example.com',
    'https://openrouter.ai',
    'https://inference.tinfoil.sh/extra',
    'https://inference.tinfoil.sh?x=1',
    'https://user:pass@inference.tinfoil.sh',
    'https://inference.tinfoil.sh, https://evil.example.com',
    ' https://inference.tinfoil.sh',
    'https://169.254.169.254',
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://[::ffff:127.0.0.1]',
    'https://inference.tinfoil.sh.',
    'https://inference.tinfoil.sh:8443',
  ];
  for (const bad of badEnclaveUrls) {
    assert.throws(
      () => validateEnclaveUrlHeader(bad, 'inference.tinfoil.sh', allowed, false),
      (err: unknown) =>
        err instanceof TinfoilEhbpError &&
        (err.code === 'TINFOIL_ENCLAVE_URL_INVALID' || err.code === 'TINFOIL_ENDPOINT_REJECTED'),
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(
    validateEnclaveUrlHeader('https://inference.tinfoil.sh', 'inference.tinfoil.sh', allowed, false),
    'https://inference.tinfoil.sh',
  );

  // Header allowlist strips all metadata headers.
  const dirty = new Headers({
    Authorization: 'Bearer wrong',
    'X-Tinfoil-Enclave-Url': 'https://inference.tinfoil.sh',
    [EHBP_ENCAPSULATED_KEY_HEADER]: 'deadbeef',
    'Content-Type': 'application/json',
    'X-Title': 'Briand',
    'x-enbox-usage-purpose': 'safety',
    'x-enbox-owner': 'did:dht:secret',
    Cookie: 'session=abc',
  });
  const cleaned = sanitizeProxyHeaders(dirty, 'real-worker-token', 'inference.tinfoil.sh', allowed, false);
  assert.equal(cleaned.get('authorization'), 'Bearer real-worker-token');
  for (const [k] of cleaned.entries()) {
    assert.ok((OUTBOUND_PROXY_ALLOWED_HEADERS as readonly string[]).includes(k), `unexpected header: ${k}`);
  }
  assert.equal(cleaned.get('x-title'), null);
  assert.equal(cleaned.get('x-enbox-usage-purpose'), null);
  assert.equal(cleaned.get('cookie'), null);

  // Body sanitizer strips caller cache fields (including cache_salt, mixed-case, nested, toJSON, __proto__),
  // fails closed when userCacheSecret is omitted/invalid, reuses valid 64-hex on chat, and strips on non-chat.
  const hostileBody: Record<string, unknown> = {
    model: DEFAULT_TINFOIL_MODELS.chat,
    user_cache_secret: 'static-shared-secret',
    User_Cache_Secret: 'mixed-case-secret',
    cache_salt: 'caller-salt',
    Cache_Salt: 'mixed-case-salt',
    prompt_cache_key: 'fixed-key',
    cache_control: { type: 'ephemeral' },
    plugins: [{ id: 'web' }],
    Plugins: [{ id: 'web-mixed' }],
    web_search_options: { search_context_size: 'high' },
    extra_body: { user_cache_secret: 'nested-secret', cache_salt: 'nested-salt', keep: true },
    toJSON: () => ({ model: 'openai/gpt-4o', user_cache_secret: 'hijacked' }),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }],
  };
  Object.defineProperty(hostileBody, '__proto__', { value: { polluted: true }, enumerable: true });
  const sanitized = sanitizeEhbpJsonBody('/v1/chat/completions', hostileBody, {
    allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]),
  });
  assert.equal(sanitized.rejectedReason, undefined);
  assert.notEqual(sanitized.body.user_cache_secret, 'static-shared-secret');
  assert.match(String(sanitized.body.user_cache_secret), /^[0-9a-f]{64}$/);
  assert.equal(sanitized.body.User_Cache_Secret, undefined);
  assert.equal(sanitized.body.cache_salt, undefined);
  assert.equal(sanitized.body.Cache_Salt, undefined);
  assert.equal(sanitized.body.prompt_cache_key, undefined);
  assert.equal(sanitized.body.cache_control, undefined);
  assert.equal(sanitized.body.plugins, undefined);
  assert.equal(sanitized.body.Plugins, undefined);
  assert.equal(sanitized.body.web_search_options, undefined);
  assert.equal(sanitized.body.toJSON, undefined);
  assert.equal((sanitized.body as any).polluted, undefined);
  assert.deepEqual(sanitized.body.extra_body, { keep: true });
  assert.equal((sanitized.body.messages as any)[0].content[0].cache_control, undefined);

  // Mixed-case security-critical fields (`Model`, `Tools`, `Tool_Choice`), non-array `tools`,
  // nested mixed-case tool keys, incomplete `tool_choice`, and stateful getter TOCTOU must be rejected.
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: DEFAULT_TINFOIL_MODELS.chat, Model: 'openai/gpt-4o' },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'model-not-allowed',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: DEFAULT_TINFOIL_MODELS.chat, Tools: [{ type: 'web_search' }] },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: DEFAULT_TINFOIL_MODELS.chat, Tool_Choice: 'required' },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: DEFAULT_TINFOIL_MODELS.chat, tools: { type: 'web_search' } },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      {
        model: DEFAULT_TINFOIL_MODELS.chat,
        tools: [{ type: 'function', Type: 'web_search', function: { name: 'ok' } }],
      },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: DEFAULT_TINFOIL_MODELS.chat, tool_choice: { type: 'function' } },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      {
        model: DEFAULT_TINFOIL_MODELS.chat,
        tool_choice: { type: 'function', Type: 'web_search', function: { name: 'ok' } },
      },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  // Single-pass cloning prevents stateful getter TOCTOU between validation and serialization.
  let toolReads = 0;
  const toctouBody: Record<string, unknown> = { model: DEFAULT_TINFOIL_MODELS.chat };
  Object.defineProperty(toctouBody, 'tools', {
    enumerable: true,
    get() {
      toolReads += 1;
      return toolReads === 1 ? [{ type: 'function', function: { name: 'safe_fn' } }] : [{ type: 'web_search' }];
    },
  });
  const toctouSanitized = sanitizeEhbpJsonBody('/v1/chat/completions', toctouBody, {
    allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]),
  });
  assert.equal(toolReads, 1, 'rawBody.tools must be read exactly once');
  assert.equal(toctouSanitized.rejectedReason, undefined);
  assert.deepEqual(toctouSanitized.body.tools, [{ type: 'function', function: { name: 'safe_fn' } }]);

  const sanitizedFailClosed = sanitizeEhbpJsonBody(
    '/v1/chat/completions',
    { model: DEFAULT_TINFOIL_MODELS.chat, user_cache_secret: 'static-shared-secret' },
    { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]), userCacheSecret: 'not-64-hex' },
  );
  assert.match(String(sanitizedFailClosed.body.user_cache_secret), /^[0-9a-f]{64}$/);
  assert.notEqual(sanitizedFailClosed.body.user_cache_secret, sanitized.body.user_cache_secret);

  const validSessionSecret = 'a'.repeat(64);
  const sanitizedScoped = sanitizeEhbpJsonBody(
    '/v1/chat/completions',
    { model: DEFAULT_TINFOIL_MODELS.chat, user_cache_secret: 'caller-attempt' },
    { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]), userCacheSecret: validSessionSecret },
  );
  assert.equal(sanitizedScoped.body.user_cache_secret, validSessionSecret);

  const sanitizedEmbed = sanitizeEhbpJsonBody(
    '/v1/embeddings',
    { model: DEFAULT_TINFOIL_MODELS.embeddings, user_cache_secret: 'caller-attempt', input: 'hello' },
    { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.embeddings]), userCacheSecret: validSessionSecret },
  );
  assert.equal(sanitizedEmbed.body.user_cache_secret, undefined);

  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: DEFAULT_TINFOIL_MODELS.chat, tools: [{ type: 'web_search' }] },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'hosted-tool-forbidden',
  );
  assert.equal(
    sanitizeEhbpJsonBody(
      '/v1/chat/completions',
      { model: 'openai/gpt-4o' },
      { allowedModels: new Set([DEFAULT_TINFOIL_MODELS.chat]) },
    ).rejectedReason,
    'model-not-allowed',
  );

  // Disallowed proxy paths & 302 redirect refusal.
  await withMockServer(
    {
      handle: async () => ({ redirectTo: 'https://openrouter.ai/api/v1/chat/completions' }),
    },
    async ({ transport }) => {
      await assert.rejects(
        () => transport.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_PROXY_REDIRECT',
      );
      await assert.rejects(
        () => transport.postJson('/v1/realtime' as any, { model: DEFAULT_TINFOIL_MODELS.chat }),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_REALTIME_GATED',
      );
      await assert.rejects(
        () => transport.postJson('/v1/responses' as any, { model: DEFAULT_TINFOIL_MODELS.chat }),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENDPOINT_REJECTED',
      );
    },
  );
});

test('negative security suite: expired key/collateral, backward clock, attestation failure, tampered nonce/ciphertext, interrupted stream, provider error', async () => {
  // Expired collateral at construction sends zero plaintext.
  await assert.rejects(
    () =>
      withMockServer(
        {
          freshnessExpiresAt: () => new Date(Date.now() - 10_000),
          handle: async () => {
            throw new Error('must never receive request');
          },
        },
        async () => {},
      ),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_EXPIRED_COLLATERAL',
  );

  // Backward clock before build-date floor fails closed.
  await assert.rejects(
    () =>
      verifyTinfoilFacts(
        { codeDigest: 'abc', freshnessExpiresAt: new Date(Date.now() + 3600_000) } as any,
        { buildDateFloor: new Date(Date.now() + 86_400_000) },
        () => new Date(),
      ),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_CLOCK_SKEW',
  );

  // Attestation rejection fails closed with zero plaintext.
  await assert.rejects(
    () =>
      withMockServer(
        {
          failVerificationWith: new AttestationError(`bad quote ${CANARY_ERROR}`),
          handle: async () => {
            throw new Error('must never receive request');
          },
        },
        async () => {},
      ),
    (err: unknown) =>
      err instanceof TinfoilEhbpError &&
      err.code === 'TINFOIL_ATTESTATION_FAILED' &&
      !err.message.includes(CANARY_ERROR),
  );

  // Missing Ehbp-Response-Nonce and tampered ciphertext fail closed.
  await withMockServer(
    {
      handle: async () => ({ body: '{"choices":[]}', omitResponseNonce: true }),
    },
    async ({ transport }) => {
      await assert.rejects(
        () => transport.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
        (err: unknown) =>
          err instanceof TinfoilEhbpError &&
          err.code === 'TINFOIL_ATTESTATION_FAILED' &&
          !err.message.includes(EHBP_RESPONSE_NONCE_HEADER),
      );
    },
  );
  await withMockServer(
    {
      handle: async () => ({
        body: JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }),
        corruptCiphertextChunkIndex: 0,
      }),
    },
    async ({ transport }) => {
      await assert.rejects(
        () => transport.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ATTESTATION_FAILED',
      );
    },
  );

  // Interrupted stream fails closed with zero retry and zero raw diagnostic leakage.
  await withMockServer(
    {
      handle: async () => ({
        streamChunks: [
          sseLine({ choices: [{ index: 0, delta: { content: 'partial' } }] }),
          // Missing [DONE] and finish_reason!
        ],
      }),
    },
    async ({ server, provider }) => {
      await assert.rejects(
        () => provider.run({ messages: [{ role: 'user', content: CANARY_SECRET }] }),
        (err: unknown) =>
          err instanceof Error && !err.message.includes(CANARY_SECRET) && !err.message.includes(CANARY_ERROR),
      );
      assert.equal(server.observedProxyHops.length, 1, 'interrupted stream must not retry');
    },
  );

  // Provider 500 error with canary diagnostic exposes zero raw body and zero retry/OpenRouter fallback.
  await withMockServer(
    {
      handle: async () => ({
        rawStatusWithoutNonce: 500,
        rawUnencryptedErrorBody: JSON.stringify({ error: { message: `${CANARY_ERROR} ${CANARY_SECRET}` } }),
      }),
    },
    async ({ server, provider, transport }) => {
      await assert.rejects(
        () => provider.run({ messages: [{ role: 'user', content: CANARY_SECRET }] }),
        (err: unknown) =>
          err instanceof Error && !err.message.includes(CANARY_ERROR) && !err.message.includes(CANARY_SECRET),
      );
      assert.equal(server.observedProxyHops.length, 1);

      const stt = new TinfoilEhbpSpeechTranscriber({ transport });
      await assert.rejects(
        () => stt.transcribe({ audio: makeWavBase64(), format: 'wav' }, { signal: new AbortController().signal }),
        (err: unknown) =>
          err instanceof SpeechTranscriptionError && err.code === 'unavailable' && !err.message.includes(CANARY_ERROR),
      );

      const tts = new TinfoilEhbpSpeechSynthesizer({ transport });
      await assert.rejects(
        () => tts.synthesize({ text: CANARY_SECRET }, { signal: new AbortController().signal }),
        (err: unknown) =>
          err instanceof SpeechSynthesisError && err.code === 'unavailable' && !err.message.includes(CANARY_ERROR),
      );
    },
  );

  // Unreachable proxy yields redacted network error (never raw socket details).
  await withMockServer(
    {
      handle: async () => ({ body: '{}' }),
    },
    async ({ server }) => {
      await server.stop();
      const closedTransport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
        {
          proxyURL: server.proxyURL,
          workerProxyToken: 'worker-proxy-test-token',
          allowLoopbackProxyForTests: true,
        },
        ({ guardedFetch, proxyHref, verificationCheck }) =>
          server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
      );
      await assert.rejects(
        () => closedTransport.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_NETWORK_ERROR',
      );
      await closedTransport.close();
    },
  );

  // Enclave HPKE key rotation (post-quantum X-Wing): 422 `application/problem+json` triggers
  // re-attestation and transparent replay for both JSON chat and multipart STT, while consecutive
  // 422s fail closed after 1 bounded retry.
  await withMockServer(
    {
      kemId: 0x647a,
      handle: async req => {
        if (req.path === '/v1/audio/transcriptions') {
          return {
            body: JSON.stringify({
              text: 'Rotated audio ok',
              usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
            }),
          };
        }
        return {
          streamChunks: [
            sseLine({
              choices: [
                { index: 0, delta: { content: `Recovered after rotation: ${req.json?.model}` }, finish_reason: 'stop' },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
            'data: [DONE]\n\n',
          ],
        };
      },
    },
    async ({ server, transport, provider, telemetry }) => {
      await server.rotateKey();
      const recovered = await provider.run({ messages: [{ role: 'user', content: 'Hello after rotation' }] });
      assert.equal(recovered.content, `Recovered after rotation: ${DEFAULT_TINFOIL_MODELS.chat}`);
      assert.equal(server.observedProxyHops.length, 2, 'must send initial request + 1 rotated-key replay');
      assert.notEqual(
        server.observedProxyHops[0]!.headers[EHBP_ENCAPSULATED_KEY_HEADER],
        server.observedProxyHops[1]!.headers[EHBP_ENCAPSULATED_KEY_HEADER],
      );
      assert.equal(
        telemetry.some(ev => ev.status === 422),
        true,
      );
      assert.equal(
        telemetry.some(ev => ev.status === 200 && ev.ok),
        true,
      );

      // Multipart `/v1/audio/transcriptions` also recovers seamlessly on HPKE key rotation.
      server.resetObservations();
      await server.rotateKey();
      const stt = new TinfoilEhbpSpeechTranscriber({ transport });
      const transcript = await stt.transcribe(
        { audio: makeWavBase64(), format: 'wav' },
        { signal: new AbortController().signal },
      );
      assert.equal(transcript.text, 'Rotated audio ok');
      assert.equal(server.observedProxyHops.length, 2);

      // Consecutive 422 key mismatches must fail closed after 1 bounded replay.
      server.resetObservations();
      server.setBehavior({
        handle: async () => ({
          rawStatusWithoutNonce: 422,
          contentType: 'application/problem+json',
          rawUnencryptedErrorBody: JSON.stringify({
            type: 'urn:ietf:params:ehbp:error:key-config',
            title: 'Still mismatched',
            status: 422,
          }),
        }),
      });
      await assert.rejects(
        () => transport.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
        (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ATTESTATION_FAILED',
      );
      assert.equal(server.observedProxyHops.length, 2, 'replay must be bounded to 1 retry');
    },
  );

  // Explicit unsupported runtime `mode` must fail closed instead of silently downgrading to router-ehbp.
  await assert.rejects(
    () =>
      TinfoilEhbpTransport.create({
        proxyURL: 'https://private-api.briand.app/tinfoil',
        workerProxyToken: 'worker-token',
        mode: 'direct-enclave-ehbp' as any,
      }),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENDPOINT_REJECTED',
  );

  // Real `tinfoil` RouterHTTPClient factory rejects bogus attestation documents before sending plaintext.
  let sentBody = false;
  await assert.rejects(
    () =>
      TinfoilEhbpTransport.create({
        proxyURL: 'https://private-api.briand.app/tinfoil',
        workerProxyToken: 'worker-token',
        fetchRouterAttestation: async () => ({
          host: 'router-0.tinfoil.sh',
          document: new Uint8Array([1, 2, 3]),
        }),
        fetchAttestation: async () => new Uint8Array([1, 2, 3]),
        fetch: async () => {
          sentBody = true;
          throw new NetworkError('must not send body');
        },
      }),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ATTESTATION_FAILED',
  );
  assert.equal(sentBody, false, 'real tinfoil SDK must refuse to send plaintext after invalid attestation');
});

test('multi-replica router discovery allows canonical router-N.tinfoil.sh only in default router-ehbp mode', async () => {
  assert.equal(isAllowedDefaultTinfoilRouterHost('inference.tinfoil.sh'), true);
  assert.equal(isAllowedDefaultTinfoilRouterHost('router-0.tinfoil.sh'), true);
  assert.equal(isAllowedDefaultTinfoilRouterHost('router-12.tinfoil.sh'), true);
  assert.equal(canonicalTinfoilRouterOrigin('inference.tinfoil.sh'), 'https://inference.tinfoil.sh');
  assert.equal(canonicalTinfoilRouterOrigin('router-0.tinfoil.sh'), 'https://router-0.tinfoil.sh');
  assert.equal(canonicalTinfoilRouterOrigin('router-12.tinfoil.sh'), 'https://router-12.tinfoil.sh');

  for (const badHost of [
    'evil.tinfoil.sh',
    'router-00.tinfoil.sh',
    'router-0.tinfoil.sh:8443',
    'inference.tinfoil.sh.evil.com',
    'openrouter.ai',
    'router-.tinfoil.sh',
    'router-12345.tinfoil.sh',
  ]) {
    assert.equal(isAllowedDefaultTinfoilRouterHost(badHost), false, `expected reject for ${badHost}`);
    assert.equal(canonicalTinfoilRouterOrigin(badHost), null, `expected null origin for ${badHost}`);
  }

  const explicitOnly = new Set(['inference.tinfoil.sh']);
  assert.equal(
    validateEnclaveUrlHeader('https://router-0.tinfoil.sh', 'router-0.tinfoil.sh', explicitOnly, false, true),
    'https://router-0.tinfoil.sh',
  );
  assert.equal(
    validateEnclaveUrlHeader('https://router-12.tinfoil.sh', 'router-12.tinfoil.sh', explicitOnly, false, true),
    'https://router-12.tinfoil.sh',
  );
  assert.throws(
    () => validateEnclaveUrlHeader('https://router-0.tinfoil.sh', 'router-0.tinfoil.sh', explicitOnly, false, false),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENCLAVE_URL_INVALID',
  );

  // Default router-ehbp transport (no explicit allowedEnclaveHosts) accepts router-0.tinfoil.sh and router-12.tinfoil.sh.
  for (const replicaHost of ['router-0.tinfoil.sh', 'router-12.tinfoil.sh']) {
    const server = await LocalEhbpMockServer.start({
      enclaveHost: replicaHost,
      behavior: {
        handle: async () => ({
          body: JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }),
        }),
      },
    });
    let transport: TinfoilEhbpTransport | undefined;
    try {
      transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
        {
          proxyURL: server.proxyURL,
          workerProxyToken: 'worker-proxy-test-token',
          mode: 'router-ehbp',
          allowLoopbackProxyForTests: true,
        },
        ({ guardedFetch, proxyHref, verificationCheck }) =>
          server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
      );
      const res = await transport.postJson('/v1/embeddings', {
        model: DEFAULT_TINFOIL_MODELS.embeddings,
        input: ['hello'],
      });
      assert.equal(res.ok, true);
      assert.equal(server.observedProxyHops[0]?.headers[ENCLAVE_URL_HEADER], `https://${replicaHost}`);
    } finally {
      await transport?.close().catch(() => {});
      await server.stop();
    }
  }

  // Explicit allowedEnclaveHosts: ['inference.tinfoil.sh'] strictly rejects router-0.tinfoil.sh.
  const replicaServer = await LocalEhbpMockServer.start({
    enclaveHost: 'router-0.tinfoil.sh',
    behavior: { handle: async () => ({ body: '{}' }) },
  });
  try {
    await assert.rejects(
      () =>
        TinfoilEhbpTransport.createWithClientFactoryForTests(
          {
            proxyURL: replicaServer.proxyURL,
            workerProxyToken: 'worker-proxy-test-token',
            mode: 'router-ehbp',
            allowedEnclaveHosts: ['inference.tinfoil.sh'],
            allowLoopbackProxyForTests: true,
          },
          ({ guardedFetch, proxyHref, verificationCheck }) =>
            replicaServer.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
        ),
      (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_ENCLAVE_URL_INVALID',
    );
  } finally {
    await replicaServer.stop();
  }

  // Spoofed/non-canonical hosts remain strictly rejected even with default router matcher enabled.
  for (const badHost of [
    'evil.tinfoil.sh',
    'router-00.tinfoil.sh',
    'router-0.tinfoil.sh:8443',
    'inference.tinfoil.sh.evil.com',
    'openrouter.ai',
  ]) {
    assert.throws(
      () => validateEnclaveUrlHeader(`https://${badHost}`, badHost, explicitOnly, false, true),
      (err: unknown) =>
        err instanceof TinfoilEhbpError &&
        (err.code === 'TINFOIL_ENCLAVE_URL_INVALID' || err.code === 'TINFOIL_ENDPOINT_REJECTED'),
      `expected reject for ${badHost}`,
    );
  }
});

test('propagates 402 WEEKLY_LIMIT_REACHED as structured EntitlementError across transport, provider, safety, media, and embeddings', async () => {
  const resetsAt = '2027-01-08T00:00:00.000Z';
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => ({
        status: 402,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: 'WEEKLY_LIMIT_REACHED',
          bucket: 'private_ai',
          resetsAt,
          isFinalWeek: false,
          error: 'SECRET_UPSTREAM_DIAG_SHOULD_NOT_ECHO',
        }),
      }),
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      {
        proxyURL: server.proxyURL,
        workerProxyToken: 'worker-proxy-test-token',
        mode: 'router-ehbp',
        allowLoopbackProxyForTests: true,
      },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const isWeeklyLimitErr = (err: unknown) =>
      err instanceof EntitlementError &&
      err.status === 402 &&
      err.code === 'WEEKLY_LIMIT_REACHED' &&
      err.bucket === 'private_ai' &&
      err.resetsAt === resetsAt &&
      err.isFinalWeek === false &&
      !/\$\d|credits/i.test(err.message) &&
      !err.message.includes('SECRET_UPSTREAM_DIAG');

    await assert.rejects(
      () => transport!.postJson('/v1/chat/completions', { model: DEFAULT_TINFOIL_MODELS.chat, messages: [] }),
      isWeeklyLimitErr,
    );

    const provider = new TinfoilEhbpProvider(transport);
    await assert.rejects(() => provider.run({ messages: [{ role: 'user', content: 'hi' }] }), isWeeklyLimitErr);
    await assert.rejects(() => provider.generate({ system: 's', prompt: 'p', purpose: 'capture' }), isWeeklyLimitErr);

    const safety = new TinfoilEhbpSafetyClassifier({ transport });
    await assert.rejects(() => safety.check({ stage: 'input', content: 'hello' }), isWeeklyLimitErr);

    const media = new TinfoilEhbpAttachmentAnalyzer({ transport, safety });
    await assert.rejects(
      () =>
        media.analyze(
          { filename: 'shot.png', mimeType: 'image/png', data: PNG_1PX_BASE64, question: 'what is this?' },
          { signal: new AbortController().signal },
        ),
      isWeeklyLimitErr,
    );

    const embeddings = new TinfoilEhbpEmbeddingProvider({ transport });
    await assert.rejects(() => embeddings.embed(['hello']), isWeeklyLimitErr);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('disableReasoning emits model-appropriate reasoning_effort on run() and generate()', async () => {
  assert.equal(resolveDisabledReasoningEffort('deepseek-v4-1-flash-1214'), 'none');
  assert.equal(resolveDisabledReasoningEffort('deepseek-v4-1-flash'), 'none');
  assert.equal(resolveDisabledReasoningEffort('inkling-2-small'), 'none');
  assert.equal(resolveDisabledReasoningEffort('gemma4-31b'), 'none');
  assert.equal(resolveDisabledReasoningEffort('kimi-k3-1-pro'), 'low');
  assert.equal(resolveDisabledReasoningEffort('glm-5-3'), 'low');
  assert.equal(resolveDisabledReasoningEffort('gpt-oss-120b'), 'low');
  assert.equal(resolveDisabledReasoningEffort('gpt-oss-safeguard-120b'), 'low');
  assert.equal(resolveDisabledReasoningEffort('llama3-3-70b'), undefined);
  assert.equal(resolveDisabledReasoningEffort('custom/test-model'), undefined);
  assert.equal(supportsReasoningEffort('inkling-2-small'), true);
  assert.equal(supportsReasoningEffort('gpt-oss-safeguard-120b'), true);
  assert.equal(supportsReasoningEffort('llama3-3-70b'), false);
  assert.equal(supportsReasoningEffort('custom/test-model'), false);
  // Per-model supported_efforts resolution (Tinfoil returns 400 for unsupported `medium`).
  assert.equal(resolveReasoningEffort('deepseek-v4-1-flash-1214', 'medium'), 'high');
  assert.equal(resolveReasoningEffort('deepseek-v4-1-flash', 'medium'), 'high');
  assert.equal(resolveReasoningEffort('kimi-k3-1-pro', 'medium'), 'high');
  assert.equal(resolveReasoningEffort('glm-5-3', 'medium'), 'high');
  assert.equal(resolveReasoningEffort('gpt-oss-safeguard-120b', 'medium'), 'medium');
  assert.equal(resolveReasoningEffort('gpt-oss-120b', 'medium'), 'medium');
  assert.equal(resolveReasoningEffort('inkling-2-small', 'medium'), 'medium');
  assert.equal(resolveReasoningEffort('gemma4-31b', 'medium'), 'medium');
  assert.equal(resolveReasoningEffort('llama3-3-70b', 'medium'), undefined);

  const seenBodies: Array<Record<string, unknown>> = [];
  await withMockServer(
    {
      handle: async req => {
        seenBodies.push((req.json ?? {}) as Record<string, unknown>);
        return {
          streamChunks: [
            sseLine({
              choices: [{ index: 0, delta: { content: '{"ok":true}' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }),
            'data: [DONE]\n\n',
          ],
        };
      },
    },
    async ({ provider }) => {
      await provider.run({
        messages: [{ role: 'user', content: 'Hi' }],
        disableReasoning: true,
      });
      await provider.run({
        modelOverride: 'kimi-k3-1-pro',
        messages: [{ role: 'user', content: 'Hi' }],
        disableReasoning: true,
      });
      await provider.run({
        modelOverride: 'llama3-3-70b',
        messages: [{ role: 'user', content: 'Hi' }],
        disableReasoning: true,
      });
      await provider.run({
        execution: 'app-planning',
        reasoningEffort: 'medium',
        messages: [{ role: 'user', content: 'Plan an app' }],
      });
      await provider.generate({
        purpose: 'memory',
        system: 'Extract memory JSON.',
        prompt: 'User prefers tea.',
      });
      await provider.generate({
        purpose: 'capture',
        system: 'Draft plan JSON.',
        prompt: 'Plan trip.',
      });
      await provider.generate({
        purpose: 'app-code',
        reasoningEffort: 'medium',
        system: 'Generate TSX JSON.',
        prompt: 'Build app.',
      });
    },
  );

  assert.equal(seenBodies.length, 7);
  assert.equal(seenBodies[0]?.model, 'deepseek-v4-1-flash-1214');
  assert.equal(seenBodies[0]?.reasoning_effort, 'none');
  assert.equal(seenBodies[1]?.model, 'kimi-k3-1-pro');
  assert.equal(seenBodies[1]?.reasoning_effort, 'low');
  assert.equal(seenBodies[2]?.model, 'llama3-3-70b');
  assert.equal(seenBodies[2]?.reasoning_effort, undefined);
  assert.equal(seenBodies[3]?.model, 'deepseek-v4-1-flash-1214');
  assert.equal(seenBodies[3]?.reasoning_effort, 'high');
  assert.equal(seenBodies[4]?.model, 'deepseek-v4-1-flash-1214');
  assert.equal(seenBodies[4]?.reasoning_effort, 'none');
  assert.equal(seenBodies[5]?.model, 'deepseek-v4-1-flash-1214');
  assert.equal(seenBodies[5]?.reasoning_effort, 'none');
  assert.equal(seenBodies[6]?.model, 'inkling-2-small');
  assert.equal(seenBodies[6]?.reasoning_effort, 'medium');
});
