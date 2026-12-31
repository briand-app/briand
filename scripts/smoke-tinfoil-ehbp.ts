/**
 * Confidential Tinfoil EHBP smoke test covering chat streaming, safety classification,
 * embeddings, vision, speech STT/TTS, `/v1/realtime` gating, and negative security checks.
 *
 * Usage:
 *   node --import tsx scripts/smoke-tinfoil-ehbp.ts
 *     # auto: runs --local mock EHBP harness
 *   node --import tsx scripts/smoke-tinfoil-ehbp.ts --local
 *     # explicit local real-EHBP mock enclave harness (no API key required)
 *   TINFOIL_API_KEY=... node --import tsx scripts/smoke-tinfoil-ehbp.ts --live
 *     # starts an ephemeral 127.0.0.1 blind HTTP proxy injecting TINFOIL_API_KEY
 *     # upstream to https://inference.tinfoil.sh (never places TINFOIL_API_KEY
 *     # inside TinfoilEhbpTransport)
 *   TINFOIL_PROXY_URL=https://... TINFOIL_WORKER_PROXY_TOKEN=... \
 *     node --import tsx scripts/smoke-tinfoil-ehbp.ts --live
 *     # uses an external blind proxy with a short-lived worker bearer token
 *
 * Never prints prompts, transcripts, API keys, raw provider bodies, or generation IDs.
 */
import assert from 'node:assert/strict';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';
import {
  APPROVED_BLIND_PROXY_PATHS,
  DEFAULT_TINFOIL_MODELS,
  EHBP_ENCAPSULATED_KEY_HEADER,
  EHBP_RESPONSE_NONCE_HEADER,
  ENCLAVE_URL_HEADER,
  PINNED_TINFOIL_SDK_VERSION,
  TinfoilEhbpError,
  TinfoilEhbpProvider,
  TinfoilEhbpTransport,
  buildTrustDisclosure,
  canonicalTinfoilRouterOrigin,
} from '../packages/server/src/inference.js';
import { LocalEhbpMockServer } from '../packages/server/src/inference/tinfoil-test-harness.js';
import { TinfoilEhbpSafetyClassifier } from '../packages/server/src/safety-classifier.js';
import { TinfoilEhbpEmbeddingProvider } from '../packages/server/src/memory-embeddings.js';
import { TinfoilEhbpAttachmentAnalyzer } from '../packages/server/src/media-analysis.js';
import { TinfoilEhbpSpeechTranscriber } from '../packages/server/src/speech-transcription.js';
import { TinfoilEhbpSpeechSynthesizer } from '../packages/server/src/speech-synthesis.js';
import { ImageGenerationError, TinfoilEhbpImageGenerator } from '../packages/server/src/image-generation.js';

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc ^= data[i]!;
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function makePng32Base64(): string {
  const width = 32;
  const height = 32;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((1 + width * 3) * height, 0);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter type None
    for (let x = 0; x < width; x += 1) {
      const px = rowStart + 1 + x * 3;
      raw[px] = 0x3b;
      raw[px + 1] = 0x82;
      raw[px + 2] = 0xf6;
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return png.toString('base64');
}

const PNG_32PX_BASE64 = makePng32Base64();

/** 0.5 s of valid 16 kHz, 16-bit mono PCM silence (44-byte RIFF header + 16,000 data bytes). */
function makeWavBase64(): string {
  const dataBytes = 16_000;
  const buf = Buffer.alloc(44 + dataBytes, 0);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16_000, 24);
  buf.writeUInt32LE(32_000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString('base64');
}

async function runModalities(provider: TinfoilEhbpProvider, transport: TinfoilEhbpTransport, modeLabel: string) {
  const disclosure = buildTrustDisclosure(transport.mode);
  assert.equal(disclosure.openRouterFallback, false);
  assert.equal(disclosure.promptCaching, 'session-isolated');
  assert.equal(disclosure.providerHostedToolsDisabled, true);

  const chatRes = await provider.run({
    messages: [{ role: 'user', content: 'Reply with a single word: ok' }],
  });
  assert.ok(chatRes.content.trim().length > 0);
  assert.deepEqual(chatRes.generationIds, []);
  console.log(`[smoke] pass chat (${provider.model})`);

  const fastChatRes = await provider.run({
    messages: [{ role: 'user', content: 'Reply with a single word: ok' }],
    disableReasoning: true,
  });
  assert.ok(fastChatRes.content.trim().length > 0);
  assert.deepEqual(fastChatRes.generationIds, []);
  console.log(`[smoke] pass chat-no-reasoning (${provider.model})`);

  const appCodeRes = await provider.run({
    modelOverride: provider.models.appCode,
    messages: [{ role: 'user', content: 'Reply with a single word: ok' }],
  });
  assert.ok(appCodeRes.content.trim().length > 0);
  assert.deepEqual(appCodeRes.generationIds, []);
  console.log(`[smoke] pass appCode (${provider.models.appCode})`);

  const webSearchRes = await provider.run({
    modelOverride: provider.models.webSearch,
    messages: [{ role: 'user', content: 'Reply with a single word: ok' }],
  });
  assert.ok(webSearchRes.content.trim().length > 0);
  assert.deepEqual(webSearchRes.generationIds, []);
  console.log(`[smoke] pass webSearch (${provider.models.webSearch})`);

  const safety = new TinfoilEhbpSafetyClassifier({ transport });
  const safetyRes = await safety.check({ stage: 'input', content: 'Hello, friendly test.' });
  assert.equal(safetyRes.allowed, true);
  assert.equal(safetyRes.generationId, undefined);
  console.log(`[smoke] pass safety (${safety.model})`);

  const embeddings = new TinfoilEhbpEmbeddingProvider({ transport });
  const vecs = await embeddings.embed(['smoke test sentence']);
  assert.equal(vecs.length, 1);
  assert.ok(vecs[0]!.length > 0);
  console.log(`[smoke] pass embeddings (${embeddings.model})`);

  const vision = new TinfoilEhbpAttachmentAnalyzer({ transport, safety });
  const imgRes = await vision.analyze(
    { filename: 'square.png', mimeType: 'image/png', data: PNG_32PX_BASE64, question: 'Describe.' },
    { signal: new AbortController().signal },
  );
  assert.equal(imgRes.status, 'ready');
  console.log(`[smoke] pass vision (${vision.model})`);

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
  console.log(`[smoke] pass speech-stt (${stt.model})`);

  const tts = new TinfoilEhbpSpeechSynthesizer({ transport });
  const ttsRes = await tts.synthesize({ text: 'ok' }, { signal: new AbortController().signal });
  const reader = ttsRes.audio.getReader();
  const firstChunk = await reader.read();
  assert.ok(!firstChunk.done && firstChunk.value && firstChunk.value.byteLength > 0);
  await reader.cancel();
  console.log(`[smoke] pass speech-tts (${tts.model}, ${tts.defaultVoice})`);

  const imgGen = new TinfoilEhbpImageGenerator();
  await assert.rejects(
    () => imgGen.generate({ prompt: 'test' }, { signal: new AbortController().signal }),
    (err: unknown) => err instanceof ImageGenerationError && err.code === 'unavailable',
  );
  console.log('[smoke] pass image-generation-gated');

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
  const seenStreamingModels: string[] = [];
  const seenStreamingEfforts: Array<unknown> = [];
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        if (req.path === '/v1/chat/completions' && req.json?.stream === true) {
          seenStreamingModels.push(String(req.json?.model ?? ''));
          seenStreamingEfforts.push(req.json?.reasoning_effort);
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
          assert.equal(req.json?.model, DEFAULT_TINFOIL_MODELS.speechSynthesis);
          assert.equal(req.json?.voice, 'neutral_female');
          assert.equal(req.json?.response_format, undefined);
          return { contentType: 'audio/wav', body: Buffer.from(makeWavBase64(), 'base64') };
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
    assert.deepEqual(seenStreamingModels, [
      DEFAULT_TINFOIL_MODELS.chat,
      DEFAULT_TINFOIL_MODELS.chat,
      DEFAULT_TINFOIL_MODELS.appCode,
      DEFAULT_TINFOIL_MODELS.webSearch,
    ]);
    assert.deepEqual(seenStreamingEfforts, [undefined, 'none', undefined, undefined]);
    for (const hop of server.observedProxyHops) {
      assert.equal(hop.rawBodyText.includes(canary), false);
    }
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
}

const APPROVED_PROXY_PATH_SET: ReadonlySet<string> = new Set(APPROVED_BLIND_PROXY_PATHS);
const EPHEMERAL_PROXY_PREFIX = '/tinfoil';

function bearerEquals(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue?.startsWith('Bearer ')) return false;
  const actual = Buffer.from(headerValue.slice(7), 'utf8');
  const expected = Buffer.from(expectedToken, 'utf8');
  return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}

/**
 * Starts an ephemeral loopback-only blind HTTP proxy that holds `TINFOIL_API_KEY`
 * outside `TinfoilEhbpTransport`, enforces the exact 4 approved paths and
 * `Ehbp-Encapsulated-Key`, refuses redirects, forwards opaque EHBP ciphertext to
 * `https://inference.tinfoil.sh`, and preserves `ehbp-response-nonce` back.
 */
export async function startEphemeralBlindProxy(options: {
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
      if (!bearerEquals(req.headers.authorization, options.workerProxyToken)) {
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
        /%2e|%2f|%5c|%00/i.test(rawUrl)
      ) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_not_allowed' }));
        return;
      }
      if (!rawUrl.startsWith(`${EPHEMERAL_PROXY_PREFIX}/`)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_not_allowed' }));
        return;
      }
      const apiPath = rawUrl.slice(EPHEMERAL_PROXY_PREFIX.length);
      const approvedPath = APPROVED_BLIND_PROXY_PATHS.find(p => p === apiPath);
      if (!approvedPath || !APPROVED_PROXY_PATH_SET.has(approvedPath)) {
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

      if (upstreamRes.status >= 400) {
        console.error(
          JSON.stringify({ event: 'blind_proxy_upstream_error', path: apiPath, status: upstreamRes.status }),
        );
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
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind ephemeral blind proxy.');
  }
  return {
    proxyURL: `http://127.0.0.1:${address.port}${EPHEMERAL_PROXY_PREFIX}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

async function runLive() {
  const proxyURL = process.env.TINFOIL_PROXY_URL?.trim();
  if (proxyURL) {
    const workerProxyToken = process.env.TINFOIL_WORKER_PROXY_TOKEN?.trim();
    if (!workerProxyToken) {
      console.error('TINFOIL_WORKER_PROXY_TOKEN is required when TINFOIL_PROXY_URL is set.');
      process.exit(1);
    }
    const provider = await TinfoilEhbpProvider.create({
      proxyURL,
      workerProxyToken,
      mode: 'router-ehbp',
    });
    try {
      await runModalities(provider, provider.transport, 'live-tinfoil-ehbp-proxy');
    } finally {
      await provider.close();
    }
    return;
  }

  const apiKey = process.env.TINFOIL_API_KEY?.trim();
  if (!apiKey) {
    console.error('Set TINFOIL_API_KEY (or TINFOIL_PROXY_URL + TINFOIL_WORKER_PROXY_TOKEN) for --live runs.');
    process.exit(1);
  }
  const workerProxyToken = randomBytes(32).toString('base64url');
  const proxy = await startEphemeralBlindProxy({ apiKey, workerProxyToken });
  let provider: TinfoilEhbpProvider | undefined;
  try {
    provider = await TinfoilEhbpProvider.create({
      proxyURL: proxy.proxyURL,
      workerProxyToken,
      mode: 'router-ehbp',
      allowLoopbackProxyForTests: true,
    });
    await runModalities(provider, provider.transport, 'live-tinfoil-ehbp-ephemeral-proxy');
  } finally {
    await provider?.close().catch(() => {});
    await proxy.close();
  }
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  const args = new Set(process.argv.slice(2));
  const useLive = args.has('--live');
  if (useLive) {
    await runLive();
  } else {
    await runLocal();
  }
}
