import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_SPEECH_MODEL,
  MAX_SPEECH_BYTES,
  OpenRouterSpeechTranscriber,
  SpeechTranscriptionError,
  TinfoilEhbpSpeechTranscriber,
  validateSpeechInput,
} from './speech-transcription.js';
import { TinfoilEhbpTransport } from './inference.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import { EntitlementError } from './entitlement-ledger.js';

function makeWavBytes(sampleCount = 160): Buffer {
  const dataBytes = sampleCount * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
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
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function makeWebmBytes(): Buffer {
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]), Buffer.from('webm\x00\x00')]);
}

function makeMp4Bytes(): Buffer {
  const buf = Buffer.alloc(24);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'ascii');
  return buf;
}

function makeOggBytes(): Buffer {
  return Buffer.concat([Buffer.from('OggS', 'ascii'), Buffer.alloc(16)]);
}

function makeMp3Bytes(): Buffer {
  return Buffer.concat([Buffer.from('ID3', 'ascii'), Buffer.alloc(16)]);
}

test('validateSpeechInput accepts valid audio containers and rejects spoofed or invalid payloads', () => {
  assert.equal(validateSpeechInput({ audio: makeWavBytes().toString('base64'), format: 'wav' }).format, 'wav');
  assert.equal(validateSpeechInput({ audio: makeWebmBytes().toString('base64'), format: 'webm' }).format, 'webm');
  assert.equal(validateSpeechInput({ audio: makeMp4Bytes().toString('base64'), format: 'mp4' }).format, 'mp4');
  assert.equal(validateSpeechInput({ audio: makeMp4Bytes().toString('base64'), format: 'm4a' }).format, 'm4a');
  assert.equal(validateSpeechInput({ audio: makeOggBytes().toString('base64'), format: 'ogg' }).format, 'ogg');
  assert.equal(validateSpeechInput({ audio: makeMp3Bytes().toString('base64'), format: 'mp3' }).format, 'mp3');
  assert.equal(
    validateSpeechInput({ audio: makeWavBytes().toString('base64'), format: 'wav', language: 'en-US' }).language,
    'en-US',
  );

  // Spoofed magic bytes
  assert.throws(
    () =>
      validateSpeechInput({ audio: Buffer.from('not-a-wav-file-at-all-'.repeat(4)).toString('base64'), format: 'wav' }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'invalid-input' && err.status === 400,
  );
  // Unsupported format
  assert.throws(
    () => validateSpeechInput({ audio: makeWavBytes().toString('base64'), format: 'flac' as any }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'unsupported-media' && err.status === 400,
  );
  // Invalid language tag
  assert.throws(
    () => validateSpeechInput({ audio: makeWavBytes().toString('base64'), format: 'wav', language: 'en; DROP TABLE' }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'invalid-input',
  );
  // Oversized audio (> 6 MiB)
  const oversized = Buffer.alloc(MAX_SPEECH_BYTES + 16);
  oversized.write('RIFF', 0, 'ascii');
  oversized.write('WAVE', 8, 'ascii');
  assert.throws(
    () => validateSpeechInput({ audio: oversized.toString('base64'), format: 'wav' }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'invalid-input',
  );
});

test('OpenRouterSpeechTranscriber posts expected payload, maps mp4->m4a, and sanitizes output', async () => {
  const calls: Array<{ url: string; headers: Headers; body: any }> = [];
  const apiKey = 'sk-or-v1-supersecretkeyvalue123456';
  const transcriber = new OpenRouterSpeechTranscriber({
    apiKey,
    protectedValues: ['briand-internal-token-9876543210'],
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body)),
      });
      return new Response(
        JSON.stringify({
          text: `  Hello\u0000 world from ${apiKey} and briand-internal-token-9876543210!\nSecond line. `,
          usage: { seconds: 4.5, total_tokens: 42, cost: 0.00026 },
        }),
        { status: 200, headers: { 'content-type': 'application/json', 'x-generation-id': 'gen-stt-1' } },
      );
    },
  });

  const wavBase64 = makeWavBytes().toString('base64');
  const result = await transcriber.transcribe(
    { audio: wavBase64, format: 'wav', language: 'en-US' },
    { signal: new AbortController().signal },
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/audio/transcriptions');
  assert.equal(calls[0].headers.get('x-enbox-usage-purpose'), 'speech');
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${apiKey}`);
  assert.deepEqual(calls[0].body, {
    model: DEFAULT_SPEECH_MODEL,
    input_audio: { data: wavBase64, format: 'wav' },
    language: 'en',
  });
  assert.equal(result.model, DEFAULT_SPEECH_MODEL);
  assert.equal(result.durationSeconds, 4.5);
  assert.equal(result.usage.totalTokens, 42);
  assert.equal(result.usage.cost, 0.00026);
  assert.equal(result.text.includes(apiKey), false);
  assert.equal(result.text.includes('briand-internal-token-9876543210'), false);
  assert.equal(result.text.includes('\u0000'), false);
  assert.match(result.text, /^Hello world from/);
  assert.match(result.text, /\nSecond line\.$/);

  // Verify mp4 -> m4a provider mapping
  const mp4Base64 = makeMp4Bytes().toString('base64');
  await transcriber.transcribe({ audio: mp4Base64, format: 'mp4' }, { signal: new AbortController().signal });
  assert.equal(calls[1].body.input_audio.format, 'm4a');
});

test('OpenRouterSpeechTranscriber propagates EntitlementError and maps aborts/provider failures', async () => {
  const wavBase64 = makeWavBytes().toString('base64');
  const entitlementTranscriber = new OpenRouterSpeechTranscriber({
    apiKey: 'sk-test-key-1234567890',
    fetch: async () => {
      throw new EntitlementError('Out of credits', 402, 'LLM_CREDITS_REQUIRED');
    },
  });
  await assert.rejects(
    () =>
      entitlementTranscriber.transcribe({ audio: wavBase64, format: 'wav' }, { signal: new AbortController().signal }),
    (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'LLM_CREDITS_REQUIRED',
  );

  const failingTranscriber = new OpenRouterSpeechTranscriber({
    apiKey: 'sk-test-key-1234567890',
    fetch: async () => new Response(JSON.stringify({ error: { message: 'upstream error' } }), { status: 502 }),
  });
  await assert.rejects(
    () => failingTranscriber.transcribe({ audio: wavBase64, format: 'wav' }, { signal: new AbortController().signal }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'unavailable' && err.status === 503,
  );

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => failingTranscriber.transcribe({ audio: wavBase64, format: 'wav' }, { signal: aborted.signal }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'cancelled' && err.status === 408,
  );
});

test('TinfoilEhbpSpeechTranscriber propagates 402 LLM_CREDITS_REQUIRED as EntitlementError', async () => {
  const wavBase64 = makeWavBytes(80).toString('base64');
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => ({
        status: 402,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'LLM_CREDITS_REQUIRED', error: 'Add credits to continue.' }),
      }),
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      { proxyURL: server.proxyURL, workerProxyToken: 'worker-proxy-test-token', allowLoopbackProxyForTests: true },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const transcriber = new TinfoilEhbpSpeechTranscriber({ transport });
    await assert.rejects(
      () => transcriber.transcribe({ audio: wavBase64, format: 'wav' }, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'LLM_CREDITS_REQUIRED',
    );
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('TinfoilEhbpSpeechTranscriber dynamically redacts rotated protectedValues secrets', async () => {
  const wavBase64 = makeWavBytes(80).toString('base64');
  let activeProxyToken = 'worker-proxy-token-initial-0001';
  let activeBraveKey: string | undefined = 'brave-api-key-initial-0001';
  let nextTranscript = `Heard ${activeProxyToken} and ${activeBraveKey}`;
  const server = await LocalEhbpMockServer.start({
    expectedProxyToken: activeProxyToken,
    behavior: {
      handle: async () => ({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ text: nextTranscript, usage: { seconds: 1.2, total_tokens: 10 } }),
      }),
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      { proxyURL: server.proxyURL, workerProxyToken: activeProxyToken, allowLoopbackProxyForTests: true },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const transcriber = new TinfoilEhbpSpeechTranscriber({
      transport,
      protectedValues: () => [activeProxyToken, activeBraveKey],
    });
    const first = await transcriber.transcribe(
      { audio: wavBase64, format: 'wav' },
      { signal: new AbortController().signal },
    );
    assert.equal(first.text.includes(activeProxyToken), false);
    assert.equal(first.text.includes(activeBraveKey), false);

    // Rotate secrets without rebuilding the transcriber instance.
    activeProxyToken = 'worker-proxy-token-rotated-0002';
    activeBraveKey = 'brave-api-key-rotated-0002';
    nextTranscript = `Rotated ${activeProxyToken} and ${activeBraveKey} ok`;
    const second = await transcriber.transcribe(
      { audio: wavBase64, format: 'wav' },
      { signal: new AbortController().signal },
    );
    assert.equal(second.text.includes(activeProxyToken), false);
    assert.equal(second.text.includes(activeBraveKey), false);
    assert.match(second.text, /\[redacted\].*\[redacted\].*ok$/);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});
