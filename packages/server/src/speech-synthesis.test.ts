import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  MAX_TTS_CHARS,
  SpeechSynthesisError,
  TinfoilEhbpSpeechSynthesizer,
  resolveTtsVoiceCatalog,
  validateSpeechSynthesisInput,
} from './speech-synthesis.js';
import { EntitlementError } from './http-error.js';
import { TinfoilEhbpProvider, TinfoilEhbpTransport } from './inference.js';
import { LocalEhbpMockServer } from './inference/tinfoil-test-harness.js';
import { validateBackgroundChat } from './chat/index.js';

function streamFromChunks(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

async function readStream(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  const reader = stream.getReader();
  const out: Uint8Array[] = [];
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    out.push(part.value);
  }
  return Buffer.concat(out);
}

test('resolveTtsVoiceCatalog resolves Tinfoil Voxtral, Qwen3, and custom overrides', () => {
  const tinfoilVoxtral = resolveTtsVoiceCatalog(DEFAULT_TTS_MODEL);
  assert.equal(tinfoilVoxtral.defaultVoice, DEFAULT_TTS_VOICE);
  assert.equal(tinfoilVoxtral.defaultVoice, 'neutral_female');
  assert.equal(tinfoilVoxtral.voices.length, 20);
  assert.equal(tinfoilVoxtral.enforceCatalog, true);
  assert.equal(
    tinfoilVoxtral.voices.some(v => v.id === 'en_paul_neutral'),
    false,
  );

  const voxtralCustom = resolveTtsVoiceCatalog(DEFAULT_TTS_MODEL, 'casual_male');
  assert.equal(voxtralCustom.defaultVoice, 'casual_male');
  assert.equal(voxtralCustom.enforceCatalog, true);

  const custom = resolveTtsVoiceCatalog('custom/self-hosted-tts', 'briand_warm');
  assert.equal(custom.defaultVoice, 'briand_warm');
  assert.equal(custom.enforceCatalog, false);

  const tinfoilQwen = resolveTtsVoiceCatalog('qwen3-tts');
  assert.equal(tinfoilQwen.defaultVoice, 'serena');
  assert.equal(tinfoilQwen.voices.length, 9);
  assert.equal(tinfoilQwen.enforceCatalog, true);
  assert.ok(tinfoilQwen.voices.some(v => v.id === 'vivian'));
});

test('validateSpeechSynthesisInput enforces exact fields, bounds, voice allowlist, and secret redaction', () => {
  const allowed = new Set(['neutral_female', 'casual_male']);
  const ok = validateSpeechSynthesisInput(
    { text: 'Hello\u0000 world with SECRET_KEY_123456', voice: 'casual_male', format: 'mp3', speed: 1.1 },
    { defaultVoice: 'neutral_female', allowedVoices: allowed, expandedSecrets: ['SECRET_KEY_123456'] },
  );
  assert.equal(ok.voice, 'casual_male');
  assert.equal(ok.format, 'mp3');
  assert.equal(ok.speed, 1.1);

  const wavOk = validateSpeechSynthesisInput(
    { text: 'Native wav test', format: 'wav', voice: 'neutral_female' },
    { defaultVoice: 'neutral_female', allowedVoices: new Set(['neutral_female']) },
  );
  assert.equal(wavOk.format, 'wav');
  assert.equal(wavOk.voice, 'neutral_female');
  assert.ok(!ok.text.includes('SECRET_KEY_123456'));
  assert.ok(!ok.text.includes('\u0000'));

  const builtinRedacted = validateSpeechSynthesisInput(
    { text: 'Key sk-or-v1-abcdef1234567890 here' },
    { defaultVoice: 'neutral_female' },
  );
  assert.ok(!builtinRedacted.text.includes('sk-or-v1-abcdef1234567890'));

  for (const bad of [
    { text: '' },
    { text: '   ' },
    { text: 'a'.repeat(MAX_TTS_CHARS + 1) },
    { text: 'hello', extra: 1 } as any,
    { text: 'hello', format: 'flac' as any },
    { text: 'hello', speed: 5 },
    { text: 'hello', speed: 0.1 },
  ]) {
    assert.throws(
      () => validateSpeechSynthesisInput(bad, { defaultVoice: 'neutral_female', allowedVoices: allowed }),
      SpeechSynthesisError,
    );
  }

  assert.throws(
    () =>
      validateSpeechSynthesisInput(
        { text: 'hello', voice: 'attacker_voice' },
        { defaultVoice: 'neutral_female', allowedVoices: allowed },
      ),
    (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unsupported-voice' && err.status === 400,
  );
});

test('validateBackgroundChat and TinfoilEhbpProvider adapt prompt only when voiceMode is true', async () => {
  const valid = validateBackgroundChat({
    text: 'What is on my schedule?',
    conversationKey: 'a'.repeat(24),
    voiceMode: true,
  });
  assert.equal(valid.voiceMode, true);
  assert.throws(() => validateBackgroundChat({ text: 'Hi', conversationKey: 'a'.repeat(24), voiceMode: 'yes' }));

  const seenSystemPrompts: string[] = [];
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        const messages = (req.json?.messages ?? []) as Array<{ content: string }>;
        seenSystemPrompts.push(messages[0]?.content ?? '');
        return {
          status: 200,
          contentType: 'text/event-stream',
          body: 'data: {"id":"gen-voice-prompt","choices":[{"delta":{"content":"You have two meetings tomorrow."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        };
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
    const provider = new TinfoilEhbpProvider(transport);
    await provider.run({ messages: [{ role: 'user', content: 'Hello' }], voiceMode: false });
    await provider.run({ messages: [{ role: 'user', content: 'Hello' }], voiceMode: true });
    assert.ok(!seenSystemPrompts[0].includes('live voice mode'));
    assert.ok(seenSystemPrompts[1].includes('live voice mode'));
    assert.ok(seenSystemPrompts[1].includes('avoid markdown headings'));
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('TinfoilEhbpSpeechSynthesizer uses voxtral-tts presets, omits response_format by default (audio/wav), and forwards explicit format', async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  let nextContentType = 'audio/x-custom-untrusted; bad="1"';
  const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary');
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async req => {
        if (req.json) seenBodies.push(req.json);
        return { contentType: nextContentType, body: wavBytes };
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
    const synth = new TinfoilEhbpSpeechSynthesizer({ transport });
    assert.equal(synth.model, 'voxtral-tts');
    assert.equal(synth.defaultVoice, 'neutral_female');

    const nativeRes = await synth.synthesize({ text: 'Hello native wav.' }, { signal: new AbortController().signal });
    assert.equal(nativeRes.contentType, 'audio/wav');
    assert.equal(seenBodies[0]?.response_format, undefined);
    assert.equal(seenBodies[0]?.voice, 'neutral_female');
    await readStream(nativeRes.audio);

    nextContentType = 'audio/mpeg';
    const mp3Res = await synth.synthesize(
      { text: 'Hello explicit mp3.', voice: 'casual_male', format: 'mp3' },
      { signal: new AbortController().signal },
    );
    assert.equal(mp3Res.contentType, 'audio/mpeg');
    assert.equal(seenBodies[1]?.response_format, 'mp3');
    assert.equal(seenBodies[1]?.voice, 'casual_male');
    await readStream(mp3Res.audio);

    await assert.rejects(
      () =>
        synth.synthesize({ text: 'Wrong voice.', voice: 'en_paul_neutral' }, { signal: new AbortController().signal }),
      (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unsupported-voice',
    );
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('TinfoilEhbpSpeechSynthesizer propagates 402 WEEKLY_LIMIT_REACHED as structured EntitlementError', async () => {
  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => ({
        status: 402,
        contentType: 'application/json',
        body: JSON.stringify({
          code: 'WEEKLY_LIMIT_REACHED',
          bucket: 'private_ai',
          resetsAt: '2027-01-08T00:00:00.000Z',
          isFinalWeek: true,
        }),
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
    const synth = new TinfoilEhbpSpeechSynthesizer({ transport });
    await assert.rejects(
      () => synth.synthesize({ text: 'Hello allowance.' }, { signal: new AbortController().signal }),
      (err: unknown) =>
        err instanceof EntitlementError &&
        err.status === 402 &&
        err.code === 'WEEKLY_LIMIT_REACHED' &&
        err.bucket === 'private_ai' &&
        err.isFinalWeek === true,
    );
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('TinfoilEhbpSpeechSynthesizer enforces custom maxAudioBytes for declared and streamed audio', async () => {
  const fakeTransport = {
    models: { speechSynthesis: 'voxtral-tts' },
    postJson: async () =>
      new Response(streamFromChunks([new Uint8Array(64)]), {
        status: 200,
        headers: { 'content-type': 'audio/wav', 'content-length': '2048' },
      }),
  } as unknown as TinfoilEhbpTransport;
  const declaredSynth = new TinfoilEhbpSpeechSynthesizer({ transport: fakeTransport, maxAudioBytes: 512 });
  await assert.rejects(
    () => declaredSynth.synthesize({ text: 'Too big declared.' }, { signal: new AbortController().signal }),
    (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unavailable',
  );

  const server = await LocalEhbpMockServer.start({
    behavior: {
      handle: async () => ({
        status: 200,
        contentType: 'audio/wav',
        streamChunks: [Buffer.alloc(384, 0x41), Buffer.alloc(384, 0x42)],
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
    const synth = new TinfoilEhbpSpeechSynthesizer({ transport, maxAudioBytes: 512 });
    const streamed = await synth.synthesize({ text: 'Too big streamed.' }, { signal: new AbortController().signal });
    await assert.rejects(
      () => readStream(streamed.audio),
      (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unavailable',
    );
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});

test('TinfoilEhbpSpeechSynthesizer dynamically redacts rotated protectedValues secrets before sealing', async () => {
  const seenInputs: string[] = [];
  let activeProxyToken = 'worker-proxy-tts-initial-0001';
  let activeBraveKey: string | undefined = 'brave-tts-secret-initial-0001';
  const wavBytes = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary');
  const server = await LocalEhbpMockServer.start({
    expectedProxyToken: activeProxyToken,
    behavior: {
      handle: async req => {
        if (typeof req.json?.input === 'string') seenInputs.push(req.json.input);
        return { contentType: 'audio/wav', body: wavBytes };
      },
    },
  });
  let transport: TinfoilEhbpTransport | undefined;
  try {
    transport = await TinfoilEhbpTransport.createWithClientFactoryForTests(
      { proxyURL: server.proxyURL, workerProxyToken: activeProxyToken, allowLoopbackProxyForTests: true },
      ({ guardedFetch, proxyHref, verificationCheck }) =>
        server.createUnderlyingClient({ guardedFetch, proxyHref, verificationCheck }),
    );
    const synth = new TinfoilEhbpSpeechSynthesizer({
      transport,
      protectedValues: () => [activeProxyToken, activeBraveKey],
    });
    const r1 = await synth.synthesize(
      { text: `Say ${activeProxyToken} and ${activeBraveKey}` },
      { signal: new AbortController().signal },
    );
    await readStream(r1.audio);
    assert.equal(seenInputs[0]?.includes(activeProxyToken), false);
    assert.equal(seenInputs[0]?.includes(activeBraveKey), false);

    activeProxyToken = 'worker-proxy-tts-rotated-0002';
    activeBraveKey = 'brave-tts-secret-rotated-0002';
    const r2 = await synth.synthesize(
      { text: `Say ${activeProxyToken} and ${activeBraveKey} cleanly` },
      { signal: new AbortController().signal },
    );
    await readStream(r2.audio);
    assert.equal(seenInputs[1]?.includes(activeProxyToken), false);
    assert.equal(seenInputs[1]?.includes(activeBraveKey), false);
    assert.match(seenInputs[1] ?? '', /\[redacted\].*\[redacted\].*cleanly$/);
  } finally {
    await transport?.close().catch(() => {});
    await server.stop();
  }
});
