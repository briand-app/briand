import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TTS_MODEL,
  DEFAULT_TTS_VOICE,
  MAX_TTS_AUDIO_BYTES,
  MAX_TTS_CHARS,
  OpenRouterSpeechSynthesizer,
  SpeechSynthesisError,
  resolveTtsVoiceCatalog,
  validateSpeechSynthesisInput,
} from './speech-synthesis.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter, withUsageScope } from './usage-meter.js';
import { validateBackgroundChat } from './background-chat.js';
import { OpenRouterClient } from './inference.js';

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

test('resolveTtsVoiceCatalog resolves model-specific open-weight catalogs and custom overrides', () => {
  const voxtral = resolveTtsVoiceCatalog(DEFAULT_TTS_MODEL);
  assert.equal(voxtral.defaultVoice, DEFAULT_TTS_VOICE);
  assert.equal(voxtral.enforceCatalog, true);
  assert.ok(voxtral.voices.some(v => v.id === 'gb_jane_neutral'));

  const kokoro = resolveTtsVoiceCatalog('hexgrad/kokoro-82m', 'bm_george');
  assert.equal(kokoro.defaultVoice, 'bm_george');
  assert.ok(kokoro.voices.some(v => v.id === 'af_heart'));

  const custom = resolveTtsVoiceCatalog('custom/self-hosted-tts', 'briand_warm');
  assert.equal(custom.defaultVoice, 'briand_warm');
  assert.equal(custom.enforceCatalog, false);
});

test('validateSpeechSynthesisInput enforces exact fields, bounds, voice allowlist, and secret redaction', () => {
  const allowed = new Set(['en_paul_neutral', 'gb_jane_neutral']);
  const ok = validateSpeechSynthesisInput(
    { text: 'Hello\u0000 world with SECRET_KEY_123456', voice: 'gb_jane_neutral', format: 'mp3', speed: 1.1 },
    { defaultVoice: 'en_paul_neutral', allowedVoices: allowed, expandedSecrets: ['SECRET_KEY_123456'] },
  );
  assert.equal(ok.voice, 'gb_jane_neutral');
  assert.equal(ok.format, 'mp3');
  assert.equal(ok.speed, 1.1);
  assert.ok(!ok.text.includes('SECRET_KEY_123456'));
  assert.ok(!ok.text.includes('\u0000'));

  // Built-in OpenRouter key redaction applies even when expandedSecrets is omitted
  const builtinRedacted = validateSpeechSynthesisInput(
    { text: 'Key sk-or-v1-abcdef1234567890 here' },
    { defaultVoice: 'en_paul_neutral' },
  );
  assert.ok(!builtinRedacted.text.includes('sk-or-v1-abcdef1234567890'));

  for (const bad of [
    { text: '' },
    { text: '   ' },
    { text: 'a'.repeat(MAX_TTS_CHARS + 1) },
    { text: 'hello', extra: 1 } as any,
    { text: 'hello', format: 'wav' as any },
    { text: 'hello', speed: 5 },
    { text: 'hello', speed: 0.1 },
  ]) {
    assert.throws(
      () => validateSpeechSynthesisInput(bad, { defaultVoice: 'en_paul_neutral', allowedVoices: allowed }),
      SpeechSynthesisError,
    );
  }

  assert.throws(
    () =>
      validateSpeechSynthesisInput(
        { text: 'hello', voice: 'attacker_voice' },
        { defaultVoice: 'en_paul_neutral', allowedVoices: allowed },
      ),
    (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unsupported-voice' && err.status === 400,
  );
});

test('OpenRouterSpeechSynthesizer streams audio, omits unsupported speed for Voxtral, and forwards speed for Kokoro', async () => {
  const seenBodies: Array<Record<string, unknown>> = [];
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02, 0x03]);
  const mockFetch: typeof fetch = async (_url, init) => {
    seenBodies.push(JSON.parse(String(init?.body)));
    assert.equal(new Headers(init?.headers).get('x-enbox-usage-purpose'), 'speech');
    return new Response(streamFromChunks([fakeMp3.subarray(0, 4), fakeMp3.subarray(4)]), {
      status: 200,
      headers: { 'content-type': 'audio/mpeg', 'x-generation-id': 'gen-tts-test123' },
    });
  };

  const voxtral = new OpenRouterSpeechSynthesizer({ apiKey: 'test-key-12345678', fetch: mockFetch });
  const res1 = await voxtral.synthesize(
    { text: 'Hello from Briand.', speed: 1.2 },
    { signal: new AbortController().signal },
  );
  assert.equal(res1.model, DEFAULT_TTS_MODEL);
  assert.equal(res1.voice, DEFAULT_TTS_VOICE);
  assert.equal(res1.contentType, 'audio/mpeg');
  assert.deepEqual(await readStream(res1.audio), fakeMp3);
  assert.equal(seenBodies[0].speed, undefined);

  const kokoro = new OpenRouterSpeechSynthesizer({
    apiKey: 'test-key-12345678',
    model: 'hexgrad/kokoro-82m',
    fetch: mockFetch,
  });
  const res2 = await kokoro.synthesize(
    { text: 'Faster reply.', voice: 'af_heart', speed: 1.25 },
    { signal: new AbortController().signal },
  );
  assert.deepEqual(await readStream(res2.audio), fakeMp3);
  assert.equal(seenBodies[1].speed, 1.25);
  assert.equal(seenBodies[1].voice, 'af_heart');
});

test('OpenRouterSpeechSynthesizer rejects non-audio responses, oversized bodies, and aborts cleanly', async () => {
  const synthJsonError = new OpenRouterSpeechSynthesizer({
    apiKey: 'test-key-12345678',
    fetch: async () =>
      new Response(JSON.stringify({ error: 'PRIVATE_PROVIDER_ERR' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  await assert.rejects(
    synthJsonError.synthesize({ text: 'Hi' }, { signal: new AbortController().signal }),
    (err: unknown) =>
      err instanceof SpeechSynthesisError &&
      err.code === 'unavailable' &&
      !err.message.includes('PRIVATE_PROVIDER_ERR'),
  );

  const synthOversized = new OpenRouterSpeechSynthesizer({
    apiKey: 'test-key-12345678',
    fetch: async () =>
      new Response(streamFromChunks([new Uint8Array(10)]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg', 'content-length': String(MAX_TTS_AUDIO_BYTES + 1) },
      }),
  });
  await assert.rejects(
    synthOversized.synthesize({ text: 'Hi' }, { signal: new AbortController().signal }),
    (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unavailable',
  );

  // Chunked stream exceeding MAX_TTS_AUDIO_BYTES without Content-Length errors with SpeechSynthesisError and cancels upstream
  let upstreamCancelled = false;
  const synthOversizedStream = new OpenRouterSpeechSynthesizer({
    apiKey: 'test-key-12345678',
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(MAX_TTS_AUDIO_BYTES / 2 + 1024));
            controller.enqueue(new Uint8Array(MAX_TTS_AUDIO_BYTES / 2 + 1024));
          },
          cancel() {
            upstreamCancelled = true;
          },
        }),
        { status: 200, headers: { 'content-type': 'audio/mpeg' } },
      ),
  });
  const bigRes = await synthOversizedStream.synthesize({ text: 'Hi' }, { signal: new AbortController().signal });
  await assert.rejects(
    readStream(bigRes.audio),
    (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'unavailable' && err.status === 503,
  );
  assert.equal(upstreamCancelled, true);

  // Unexpected/malformed audio content-type falls back safely to audio/mpeg
  const synthWeirdMime = new OpenRouterSpeechSynthesizer({
    apiKey: 'test-key-12345678',
    fetch: async () =>
      new Response(streamFromChunks([new Uint8Array([1, 2, 3])]), {
        status: 200,
        headers: { 'content-type': 'audio/x-untrusted; weird="value"' },
      }),
  });
  const weirdRes = await synthWeirdMime.synthesize({ text: 'Hi' }, { signal: new AbortController().signal });
  assert.equal(weirdRes.contentType, 'audio/mpeg');
  await readStream(weirdRes.audio);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    synthJsonError.synthesize({ text: 'Hi' }, { signal: aborted.signal }),
    (err: unknown) => err instanceof SpeechSynthesisError && err.code === 'cancelled' && err.status === 408,
  );
});

test('UsageMeter streams binary audio/mpeg cleanly, reconciles OpenRouter api_type=tts with nullable generation_time, and flags missing generation IDs as unknown', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const audioBytes = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  let postCount = 0;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test-key-12345678',
    fetch: async (input, init) => {
      if (init?.method === 'GET') {
        assert.match(String(input), /\/generation\?id=gen-1735000001-abc123$/);
        return new Response(
          JSON.stringify({
            data: {
              id: 'gen-1735000001-abc123',
              api_type: 'tts',
              model: DEFAULT_TTS_MODEL,
              provider_name: 'Mistral',
              total_cost: 0.00045,
              finish_reason: null,
              generation_time: null,
              latency: 180,
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        );
      }
      postCount++;
      return new Response(streamFromChunks([audioBytes]), {
        status: 200,
        headers: {
          'content-type': 'audio/mpeg',
          ...(postCount === 1 ? { 'x-generation-id': 'gen-1735000001-abc123' } : {}),
        },
      });
    },
  });

  try {
    const synth = new OpenRouterSpeechSynthesizer({ apiKey: 'test-key-12345678', fetch: meter.fetch });
    const out = await withUsageScope(
      { accountId: 'did:example:tts', operationId: 'op-tts-1', purpose: 'speech' },
      async () => {
        const res = await synth.synthesize(
          { text: 'Check my calendar for tomorrow.' },
          { signal: new AbortController().signal },
        );
        return readStream(res.audio);
      },
    );
    assert.deepEqual(out, audioBytes);
    await meter.drain();

    let rows = ledger.list('did:example:tts').entries;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].purpose, 'speech');
    assert.equal(rows[0].status, 'completed');
    assert.equal(rows[0].generationId, 'gen-1735000001-abc123');
    assert.equal(rows[0].reconciliation, 'pending');

    await meter.reconcileOnce();
    rows = ledger.list('did:example:tts').entries;
    assert.equal(rows[0].reconciliation, 'reconciled');
    assert.equal(rows[0].reportedCostDecimal, '0.00045');
    assert.equal(ledger.accountSpentMicros('did:example:tts'), 450);

    // Binary audio response without X-Generation-Id must be marked 'unknown', never completed at $0
    await withUsageScope(
      { accountId: 'did:example:tts-noid', operationId: 'op-tts-2', purpose: 'speech' },
      async () => {
        const res = await synth.synthesize({ text: 'No generation header.' }, { signal: new AbortController().signal });
        return readStream(res.audio);
      },
    );
    await meter.drain();
    const noIdRows = ledger.list('did:example:tts-noid').entries;
    assert.equal(noIdRows.length, 1);
    assert.equal(noIdRows[0].status, 'unknown');
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('validateBackgroundChat and OpenRouterClient adapt prompt only when voiceMode is true', async () => {
  const valid = validateBackgroundChat({
    text: 'What is on my schedule?',
    conversationKey: 'a'.repeat(24),
    voiceMode: true,
  });
  assert.equal(valid.voiceMode, true);
  assert.throws(() => validateBackgroundChat({ text: 'Hi', conversationKey: 'a'.repeat(24), voiceMode: 'yes' }));

  const seenSystemPrompts: string[] = [];
  const client = new OpenRouterClient({
    apiKey: 'test-key-12345678',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      seenSystemPrompts.push(body.messages[0].content);
      return new Response(
        'data: {"id":"gen-voice-prompt","choices":[{"delta":{"content":"You have two meetings tomorrow."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });

  await client.run({ messages: [{ role: 'user', content: 'Hello' }], voiceMode: false });
  await client.run({ messages: [{ role: 'user', content: 'Hello' }], voiceMode: true });
  assert.ok(!seenSystemPrompts[0].includes('live voice mode'));
  assert.ok(seenSystemPrompts[1].includes('live voice mode'));
  assert.ok(seenSystemPrompts[1].includes('avoid markdown headings'));
});
