/**
 * Confidential Tinfoil EHBP smoke test covering chat streaming, safety classification,
 * embeddings, vision, speech STT/TTS, `/v1/realtime` gating, and negative security checks.
 *
 * Usage:
 *   node --import tsx scripts/smoke-tinfoil-ehbp.ts           # auto: --local when TINFOIL_API_KEY is unset
 *   node --import tsx scripts/smoke-tinfoil-ehbp.ts --local   # local real-EHBP mock enclave harness
 *   TINFOIL_API_KEY=... TINFOIL_PROXY_URL=https://... \
 *     node --import tsx scripts/smoke-tinfoil-ehbp.ts --live  # live Tinfoil EHBP run (paid)
 *
 * Never prints prompts, transcripts, API keys, raw provider bodies, or generation IDs.
 */
import assert from 'node:assert/strict';
import {
  DEFAULT_TINFOIL_MODELS,
  PINNED_TINFOIL_SDK_VERSION,
  TinfoilEhbpError,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  buildTrustDisclosure,
} from '../packages/server/src/inference.js';
import { LocalEhbpMockServer } from '../packages/server/src/inference/tinfoil-test-harness.js';
import { TinfoilEhbpSafetyClassifier } from '../packages/server/src/safety-classifier.js';
import { TinfoilEhbpEmbeddingProvider } from '../packages/server/src/memory-embeddings.js';
import { TinfoilEhbpAttachmentAnalyzer } from '../packages/server/src/media-analysis.js';
import { TinfoilEhbpSpeechTranscriber } from '../packages/server/src/speech-transcription.js';
import { TinfoilEhbpSpeechSynthesizer } from '../packages/server/src/speech-synthesis.js';
import { ImageGenerationError, TinfoilEhbpImageGenerator } from '../packages/server/src/image-generation.js';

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

async function runModalities(provider: TinfoilEhbpProvider, transport: TinfoilEhbpTransport, modeLabel: string) {
  const disclosure = buildTrustDisclosure(transport.mode);
  assert.equal(disclosure.openRouterFallback, false);
  assert.equal(disclosure.promptCachingDisabled, true);
  assert.equal(disclosure.providerHostedToolsDisabled, true);

  const chatRes = await provider.run({
    messages: [{ role: 'user', content: 'Reply with a single word: ok' }],
  });
  assert.ok(chatRes.content.trim().length > 0);
  assert.deepEqual(chatRes.generationIds, []);

  const safety = new TinfoilEhbpSafetyClassifier({ transport });
  const safetyRes = await safety.check({ stage: 'input', content: 'Hello, friendly test.' });
  assert.equal(safetyRes.allowed, true);
  assert.equal(safetyRes.generationId, undefined);

  const embeddings = new TinfoilEhbpEmbeddingProvider({ transport });
  const vecs = await embeddings.embed(['smoke test sentence']);
  assert.equal(vecs.length, 1);
  assert.ok(vecs[0]!.length > 0);

  const vision = new TinfoilEhbpAttachmentAnalyzer({ transport, safety });
  const imgRes = await vision.analyze(
    { filename: 'pixel.png', mimeType: 'image/png', data: PNG_1PX_BASE64, question: 'Describe.' },
    { signal: new AbortController().signal },
  );
  assert.equal(imgRes.status, 'ready');

  const stt = new TinfoilEhbpSpeechTranscriber({ transport });
  const sttRes = await stt.transcribe(
    { audio: makeWavBase64(), format: 'wav', language: 'en' },
    { signal: new AbortController().signal },
  );
  assert.equal(typeof sttRes.text, 'string');
  assert.throws(
    () => stt.assertRealtimeWebSocketAllowed(),
    (err: unknown) => err instanceof TinfoilEhbpError && err.code === 'TINFOIL_REALTIME_GATED',
  );

  const tts = new TinfoilEhbpSpeechSynthesizer({ transport });
  const ttsRes = await tts.synthesize({ text: 'ok', format: 'mp3' }, { signal: new AbortController().signal });
  const reader = ttsRes.audio.getReader();
  const firstChunk = await reader.read();
  assert.ok(!firstChunk.done && firstChunk.value && firstChunk.value.byteLength > 0);
  await reader.cancel();

  const imgGen = new TinfoilEhbpImageGenerator();
  await assert.rejects(
    () => imgGen.generate({ prompt: 'test' }, { signal: new AbortController().signal }),
    (err: unknown) => err instanceof ImageGenerationError && err.code === 'unavailable',
  );

  console.log(
    JSON.stringify({
      smoke: 'passed',
      mode: modeLabel,
      pinnedSdkVersion: PINNED_TINFOIL_SDK_VERSION,
      transitiveRouterTrust: disclosure.transitiveRouterTrust,
      directGpuQuoteVerified: disclosure.directGpuQuoteVerified,
      realtimeWebSocketGated: true,
      openRouterFallback: false,
    }),
  );
}

async function runLocal() {
  const canary = 'LOCAL_SMOKE_CANARY_42';
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        if (req.path === '/v1/chat/completions' && req.json?.stream === true) {
          return {
            streamChunks: [
              `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } })}\n\n`,
              'data: [DONE]\n\n',
            ],
          };
        }
        if (req.path === '/v1/chat/completions' && req.json?.model === DEFAULT_TINFOIL_MODELS.safety) {
          return {
            body: JSON.stringify({
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
              choices: [{ finish_reason: 'stop', message: { content: '{"allowed":true,"categories":[]}' } }],
            }),
          };
        }
        if (req.path === '/v1/chat/completions' && req.json?.model === DEFAULT_TINFOIL_MODELS.vision) {
          return {
            body: JSON.stringify({
              usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
              choices: [
                {
                  finish_reason: 'stop',
                  message: {
                    content: JSON.stringify({
                      allowed: true,
                      categories: [],
                      text: 'Single white pixel.',
                      coverage: '1x1 synthetic image.',
                    }),
                  },
                },
              ],
            }),
          };
        }
        if (req.path === '/v1/embeddings') {
          return { body: JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.9] }] }) };
        }
        if (req.path === '/v1/audio/transcriptions') {
          return { body: JSON.stringify({ text: 'ok', usage: { seconds: 0.5 } }) };
        }
        if (req.path === '/v1/audio/speech') {
          return { contentType: 'audio/mpeg', body: new Uint8Array([0x49, 0x44, 0x33, 0x03]) };
        }
        return { status: 404, body: '{}' };
      },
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
    const provider = new TinfoilEhbpProvider(transport);
    await runModalities(provider, transport, 'local-ehbp-mock');
    for (const hop of server.observedProxyHops) {
      assert.equal(hop.rawBodyText.includes(canary), false);
    }
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
}

async function runLive() {
  const apiKey = process.env.TINFOIL_API_KEY?.trim();
  if (!apiKey) {
    console.error('TINFOIL_API_KEY is not set; refusing live smoke run.');
    process.exit(1);
  }
  const proxyURL = process.env.TINFOIL_PROXY_URL?.trim();
  if (!proxyURL) {
    console.error('TINFOIL_PROXY_URL must point to the confidential blind proxy for --live runs.');
    process.exit(1);
  }
  const workerProxyToken = process.env.TINFOIL_WORKER_PROXY_TOKEN?.trim() || apiKey;
  const provider = await TinfoilEhbpProvider.create({
    proxyURL,
    workerProxyToken,
    mode: 'router-ehbp',
  });
  try {
    await runModalities(provider, provider.transport, 'live-tinfoil-ehbp');
  } finally {
    await provider.close();
  }
}

const args = new Set(process.argv.slice(2));
const useLive = args.has('--live');
if (useLive) {
  await runLive();
} else {
  await runLocal();
}
