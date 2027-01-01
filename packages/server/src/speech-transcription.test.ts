import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SPEECH_BYTES,
  SpeechTranscriptionError,
  TinfoilEhbpSpeechTranscriber,
  validateSpeechInput,
} from './speech-transcription.js';
import { TinfoilEhbpTransport } from './inference.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import { EntitlementError } from './http-error.js';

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

  assert.throws(
    () =>
      validateSpeechInput({ audio: Buffer.from('not-a-wav-file-at-all-'.repeat(4)).toString('base64'), format: 'wav' }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'invalid-input' && err.status === 400,
  );
  assert.throws(
    () => validateSpeechInput({ audio: makeWavBytes().toString('base64'), format: 'flac' as any }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'unsupported-media' && err.status === 400,
  );
  assert.throws(
    () => validateSpeechInput({ audio: makeWavBytes().toString('base64'), format: 'wav', language: 'en; DROP TABLE' }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'invalid-input',
  );
  const oversized = Buffer.alloc(MAX_SPEECH_BYTES + 16);
  oversized.write('RIFF', 0, 'ascii');
  oversized.write('WAVE', 8, 'ascii');
  assert.throws(
    () => validateSpeechInput({ audio: oversized.toString('base64'), format: 'wav' }),
    (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'invalid-input',
  );
});

test('TinfoilEhbpSpeechTranscriber propagates 402 WEEKLY_LIMIT_REACHED as structured EntitlementError and maps aborts/failures', async () => {
  const wavBase64 = makeWavBytes(80).toString('base64');
  let mode: '402' | '502' = '402';
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () =>
        mode === '402'
          ? {
              status: 402,
              contentType: 'application/json',
              body: JSON.stringify({
                code: 'WEEKLY_LIMIT_REACHED',
                bucket: 'private_ai',
                resetsAt: '2027-01-08T00:00:00.000Z',
                isFinalWeek: false,
              }),
            }
          : {
              status: 502,
              contentType: 'application/json',
              body: JSON.stringify({ error: { message: 'upstream error' } }),
            },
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
      (err: unknown) =>
        err instanceof EntitlementError &&
        err.status === 402 &&
        err.code === 'WEEKLY_LIMIT_REACHED' &&
        err.bucket === 'private_ai' &&
        err.resetsAt === '2027-01-08T00:00:00.000Z',
    );

    mode = '502';
    await assert.rejects(
      () => transcriber.transcribe({ audio: wavBase64, format: 'wav' }, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'unavailable' && err.status === 503,
    );

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => transcriber.transcribe({ audio: wavBase64, format: 'wav' }, { signal: aborted.signal }),
      (err: unknown) => err instanceof SpeechTranscriptionError && err.code === 'cancelled' && err.status === 408,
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
