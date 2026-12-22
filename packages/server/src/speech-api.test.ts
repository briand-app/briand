import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter } from './usage-meter.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import type { SpeechTranscriptionInput, SpeechTranscriptionResult } from './speech-transcription.js';
import {
  OpenRouterSpeechSynthesizer,
  SpeechSynthesisError,
  type SpeechSynthesisInput,
  type SpeechSynthesisResult,
  type SpeechVoiceOption,
} from './speech-synthesis.js';

function makeWavBase64(sampleCount = 160): string {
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
  return buf.toString('base64');
}

const sampleInput: SpeechTranscriptionInput = { audio: makeWavBase64(), format: 'wav' };
const sampleResult: SpeechTranscriptionResult = {
  text: 'Remind me to book flights to Lisbon tomorrow.',
  model: 'mistralai/voxtral-mini-transcribe-3-0',
  durationSeconds: 3.4,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 34, cost: 0.0002 },
};

const sampleVoices: readonly SpeechVoiceOption[] = [
  { id: 'en_paul_neutral', label: 'Paul', tone: 'Warm, natural', accent: 'US' },
  { id: 'gb_jane_neutral', label: 'Jane', tone: 'Clear, warm', accent: 'UK' },
];
const sampleAudio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x10, 0x20, 0x30]);

async function harness(
  options: {
    transcribe?: (input: SpeechTranscriptionInput, ctx: { signal: AbortSignal }) => Promise<SpeechTranscriptionResult>;
    synthesize?: (input: SpeechSynthesisInput, ctx: { signal: AbortSignal }) => Promise<SpeechSynthesisResult>;
    usageLedger?: UsageLedger;
    entitlementLedger?: EntitlementLedger;
  } = {},
) {
  const auth = new InferenceAuth({ audience: 'http://localhost:5173' });
  const app = createApp({
    auth,
    origin: 'http://localhost:5173',
    usageLedger: options.usageLedger,
    entitlementLedger: options.entitlementLedger,
    speechTranscriber: options.transcribe ? { transcribe: options.transcribe } : undefined,
    speechSynthesizer: options.synthesize
      ? {
          model: 'mistralai/voxtral-mini-tts-3-0',
          defaultVoice: 'en_paul_neutral',
          voices: sampleVoices,
          synthesize: options.synthesize,
        }
      : undefined,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  async function browser() {
    let cookie = '';
    const keys = generateKeyPairSync('ed25519');
    const delegateDid =
      'did:jwk:' + Buffer.from(JSON.stringify(keys.publicKey.export({ format: 'jwk' }))).toString('base64url');
    const account = await syntheticAccountGrant(delegateDid);
    const request = async (path: string, body?: unknown, extraHeaders?: Record<string, string>) => {
      const response = await fetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          origin: 'http://localhost:5173',
          'content-type': 'application/json',
          ...(cookie ? { cookie } : {}),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const set = response.headers.getSetCookie().find(value => value.startsWith('enbox_inference_v2='));
      if (set) cookie = set.split(';')[0];
      return response;
    };
    const login = async () => {
      const challenge = await (await request('/api/auth/challenge', {})).json();
      const proof = await syntheticAccountProof(challenge, delegateDid, account, async data =>
        sign(null, data, keys.privateKey),
      );
      assert.equal((await request('/api/auth/session', proof)).status, 200);
    };
    return { request, login, owner: account.ownerDid };
  }

  return {
    app,
    browser,
    close: async () => {
      app.locals.closeInference();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    },
  };
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Test operation did not start.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('speech transcription requires verified account auth, exact fields, and exposes speechReady in status', async () => {
  let called = 0;
  const h = await harness({
    transcribe: async () => {
      called++;
      return sampleResult;
    },
  });
  try {
    const browser = await h.browser();
    const status = await (await browser.request('/api/status')).json();
    assert.equal(status.speechReady, true);
    assert.equal((await browser.request('/api/inference/transcribe', sampleInput)).status, 401);
    assert.equal(called, 0);

    await browser.login();
    // Mismatched X-Enbox-Owner must be rejected before dispatch
    assert.equal(
      (await browser.request('/api/inference/transcribe', sampleInput, { 'X-Enbox-Owner': 'did:jwk:other' })).status,
      401,
    );
    for (const body of [
      { ...sampleInput, model: 'attacker/model' },
      { ...sampleInput, endpoint: 'http://127.0.0.1' },
      [],
      { audio: '', format: 'wav' },
    ]) {
      assert.equal((await browser.request('/api/inference/transcribe', body)).status, 400);
    }
    assert.equal(called, 0);

    const response = await browser.request('/api/inference/transcribe', sampleInput);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), sampleResult);
    assert.equal(called, 1);
    assert.match(response.headers.get('cache-control') || '', /no-store/);
    assert.match(response.headers.get('permissions-policy') || '', /microphone=\(self\)/);
  } finally {
    await h.close();
  }
});

test('speech endpoint reports 503 and speechReady=false when not configured', async () => {
  const h = await harness();
  try {
    const browser = await h.browser();
    const status = await (await browser.request('/api/status')).json();
    assert.equal(status.speechReady, false);
    await browser.login();
    assert.equal((await browser.request('/api/inference/transcribe', sampleInput)).status, 503);
  } finally {
    await h.close();
  }
});

test('speech endpoint enforces entitlements and isolates its 9 MiB body limit from ordinary inference', async () => {
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
  let length = 0;
  const h = await harness({
    usageLedger,
    entitlementLedger,
    transcribe: async input => {
      length = input.audio.length;
      return sampleResult;
    },
  });
  try {
    const browser = await h.browser();
    await browser.login();

    // No credits yet -> 402 LLM_CREDITS_REQUIRED
    const blocked = await browser.request('/api/inference/transcribe', sampleInput);
    assert.equal(blocked.status, 402);
    assert.equal((await blocked.json()).code, 'LLM_CREDITS_REQUIRED');

    // Grant credits -> allowed, including multi-megabyte audio payloads
    entitlementLedger.adminAdjustAccount(browser.owner, { llmUsdCents: 50, notes: 'test' });
    const bigAudio = 'A'.repeat(400_000);
    assert.equal((await browser.request('/api/inference/transcribe', { audio: bigAudio, format: 'wav' })).status, 200);
    assert.equal(length, bigAudio.length);

    // Ordinary inference keeps its small 256kb body limit
    assert.equal(
      (await browser.request('/api/inference', { messages: [{ role: 'user', content: bigAudio }] })).status,
      413,
    );
    // Oversized speech body (>9 MiB) returns 413 and releases its admission slot cleanly
    assert.equal(
      (await browser.request('/api/inference/transcribe', { audio: 'A'.repeat(10 * 1024 * 1024), format: 'wav' }))
        .status,
      413,
    );
    assert.equal((await browser.request('/api/inference/transcribe', sampleInput)).status, 200);
  } finally {
    await h.close();
    entitlementLedger.close();
    usageLedger.close();
  }
});

test('speech concurrency is bounded per account (1) and globally (4) before processing bodies', async () => {
  const releases: Array<() => void> = [];
  const h = await harness({
    transcribe: async () => {
      await new Promise<void>(resolve => releases.push(resolve));
      return sampleResult;
    },
  });
  try {
    const browsers = await Promise.all([h.browser(), h.browser(), h.browser(), h.browser(), h.browser()]);
    await Promise.all(browsers.map(b => b.login()));

    const first = browsers[0].request('/api/inference/transcribe', sampleInput);
    await until(() => releases.length === 1);
    assert.equal((await browsers[0].request('/api/inference/transcribe', sampleInput)).status, 409);

    const others = [
      browsers[1].request('/api/inference/transcribe', sampleInput),
      browsers[2].request('/api/inference/transcribe', sampleInput),
      browsers[3].request('/api/inference/transcribe', sampleInput),
    ];
    await until(() => releases.length === 4);
    assert.equal((await browsers[4].request('/api/inference/transcribe', sampleInput)).status, 503);

    for (const release of releases) release();
    for (const pending of [first, ...others]) assert.equal((await pending).status, 200);
    assert.equal(await h.app.locals.waitForIdle(1000), true);
  } finally {
    for (const release of releases) release();
    await h.close();
  }
});

test('POST /api/inference/transcribe?replace=1 preempts a stale in-flight stream partial for the same owner', async () => {
  let calls = 0;
  let firstAborted = false;
  let releaseFirst!: () => void;
  const h = await harness({
    transcribe: async (_body, { signal }) => {
      calls++;
      if (calls === 1) {
        await new Promise<void>(resolve => {
          releaseFirst = resolve;
          signal.addEventListener(
            'abort',
            () => {
              firstAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { ...sampleResult, text: 'stale partial' };
      }
      return { ...sampleResult, text: 'fresh final transcript' };
    },
  });
  try {
    const browser = await h.browser();
    await browser.login();

    const firstPromise = browser.request('/api/inference/transcribe?replace=1', sampleInput);
    await until(() => calls === 1);

    const replacement = await browser.request('/api/inference/transcribe?replace=1', sampleInput);
    assert.equal(replacement.status, 200);
    assert.equal(((await replacement.json()) as { text: string }).text, 'fresh final transcript');
    assert.equal(firstAborted, true, 'stale in-flight request for the same owner should be aborted on replace=1');
    await firstPromise;
  } finally {
    releaseFirst?.();
    await h.close();
  }
});

test('speech calls record purpose=speech usage and cost without persisting audio bytes', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'synthetic-key-1234567890',
    fetch: async () =>
      new Response(
        JSON.stringify({
          text: 'Private dictated note',
          usage: { seconds: 6.2, total_tokens: 72, cost: 0.00036 },
        }),
        { headers: { 'content-type': 'application/json', 'x-generation-id': 'gen-speech-http' } },
      ),
  });
  const h = await harness({
    usageLedger: ledger,
    transcribe: async body => {
      const response = await meter.fetch('https://openrouter.ai/api/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'x-enbox-usage-purpose': 'speech' },
        body: JSON.stringify({
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          input_audio: { data: body.audio, format: 'wav' },
        }),
      });
      await response.json();
      return sampleResult;
    },
  });
  try {
    const browser = await h.browser();
    await browser.login();
    assert.equal((await browser.request('/api/inference/transcribe', sampleInput)).status, 200);
    await meter.drain();

    const rows = ledger.list(browser.owner).entries;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].purpose, 'speech');
    assert.equal(rows[0].generationId, 'gen-speech-http');
    assert.equal(rows[0].reportedCostDecimal, '0.00036');
    assert.equal(ledger.accountSpentMicros(browser.owner), 360);
    assert.equal(JSON.stringify(rows).includes(sampleInput.audio), false);
    assert.equal(JSON.stringify(rows).includes('Private dictated note'), false);
  } finally {
    await h.close();
    await meter.close();
    ledger.close();
  }
});

test('speak endpoint enforces auth, exact fields, entitlements, exposes tts status, and streams audio', async () => {
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
  const received: SpeechSynthesisInput[] = [];
  const h = await harness({
    usageLedger,
    entitlementLedger,
    synthesize: async input => {
      received.push(input);
      return {
        model: 'mistralai/voxtral-mini-tts-3-0',
        voice: input.voice ?? 'en_paul_neutral',
        contentType: 'audio/mpeg',
        audio: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(sampleAudio.subarray(0, 4));
            controller.enqueue(sampleAudio.subarray(4));
            controller.close();
          },
        }),
      };
    },
  });
  try {
    const browser = await h.browser();
    const status = await (await browser.request('/api/status')).json();
    assert.equal(status.ttsReady, true);
    assert.equal(status.ttsDefaultVoice, 'en_paul_neutral');
    assert.equal(status.ttsVoices.length, 2);

    assert.equal((await browser.request('/api/inference/speak', { text: 'Hello' })).status, 401);
    await browser.login();
    assert.equal(
      (await browser.request('/api/inference/speak', { text: 'Hello' }, { 'X-Enbox-Owner': 'did:jwk:other' })).status,
      401,
    );

    // No credits yet -> 402
    assert.equal((await browser.request('/api/inference/speak', { text: 'Hello' })).status, 402);

    entitlementLedger.adminAdjustAccount(browser.owner, { llmUsdCents: 50, notes: 'test' });
    for (const bad of [
      { text: '' },
      { text: 'Hello', model: 'bad' },
      { text: 'Hello', speed: 9 },
      { text: 'Hello', format: 'wav' },
    ]) {
      assert.equal((await browser.request('/api/inference/speak', bad)).status, 400);
    }
    assert.equal(received.length, 0);

    const ok = await browser.request('/api/inference/speak', { text: 'Hello from Briand.', voice: 'gb_jane_neutral' });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'audio/mpeg');
    assert.match(ok.headers.get('cache-control') || '', /no-store/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), sampleAudio);
    assert.deepEqual(received, [{ text: 'Hello from Briand.', voice: 'gb_jane_neutral' }]);
  } finally {
    await h.close();
    entitlementLedger.close();
    usageLedger.close();
  }
});

test('speak endpoint returns 503 when unconfigured and bounds concurrency to 2 per account', async () => {
  const unconfigured = await harness();
  try {
    const browser = await unconfigured.browser();
    const status = await (await browser.request('/api/status')).json();
    assert.equal(status.ttsReady, false);
    await browser.login();
    assert.equal((await browser.request('/api/inference/speak', { text: 'Hi' })).status, 503);
  } finally {
    await unconfigured.close();
  }

  const releases: Array<() => void> = [];
  const h = await harness({
    synthesize: async () => {
      await new Promise<void>(resolve => releases.push(resolve));
      return {
        model: 'mistralai/voxtral-mini-tts-3-0',
        voice: 'en_paul_neutral',
        contentType: 'audio/mpeg',
        audio: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(sampleAudio);
            controller.close();
          },
        }),
      };
    },
  });
  try {
    const browser = await h.browser();
    await browser.login();
    const first = browser.request('/api/inference/speak', { text: 'First sentence.' });
    const second = browser.request('/api/inference/speak', { text: 'Second sentence.' });
    await until(() => releases.length === 2);
    // 3rd concurrent clip for same account is rejected with 429 and Retry-After
    const capped = await browser.request('/api/inference/speak', { text: 'Third sentence.' });
    assert.equal(capped.status, 429);
    assert.equal(capped.headers.get('retry-after'), '1');

    // Fill remaining 6 global slots across 3 more accounts -> 9th request rejected with 503
    const others = await Promise.all([h.browser(), h.browser(), h.browser(), h.browser()]);
    await Promise.all(others.map(b => b.login()));
    const moreReqs = [
      others[0].request('/api/inference/speak', { text: 'A1' }),
      others[0].request('/api/inference/speak', { text: 'A2' }),
      others[1].request('/api/inference/speak', { text: 'B1' }),
      others[1].request('/api/inference/speak', { text: 'B2' }),
      others[2].request('/api/inference/speak', { text: 'C1' }),
      others[2].request('/api/inference/speak', { text: 'C2' }),
    ];
    await until(() => releases.length === 8);
    assert.equal((await others[3].request('/api/inference/speak', { text: 'Overflow' })).status, 503);

    for (const release of releases) release();
    for (const pending of [first, second, ...moreReqs]) assert.equal((await pending).status, 200);
    assert.equal(await h.app.locals.waitForIdle(1000), true);
  } finally {
    for (const release of releases) release();
    await h.close();
  }
});

test('speak endpoint returns JSON 503 on pre-first-chunk errors or empty audio and wires cleanly with OpenRouterSpeechSynthesizer + UsageMeter', async () => {
  const failing = await harness({
    synthesize: async input => ({
      model: 'mistralai/voxtral-mini-tts-3-0',
      voice: 'en_paul_neutral',
      contentType: 'audio/mpeg',
      audio:
        input.text === 'empty'
          ? new ReadableStream<Uint8Array>({
              start(controller) {
                controller.close();
              },
            })
          : new ReadableStream<Uint8Array>({
              pull() {
                throw new SpeechSynthesisError('unavailable');
              },
            }),
    }),
  });
  try {
    const browser = await failing.browser();
    await browser.login();

    const errRes = await browser.request('/api/inference/speak', { text: 'boom' });
    assert.equal(errRes.status, 503);
    assert.match(errRes.headers.get('content-type') || '', /application\/json/);
    const errBody = await errRes.json();
    assert.equal(errBody.code, 'unavailable');

    const emptyRes = await browser.request('/api/inference/speak', { text: 'empty' });
    assert.equal(emptyRes.status, 503);
    assert.match(emptyRes.headers.get('content-type') || '', /application\/json/);
  } finally {
    await failing.close();
  }

  // End-to-end route -> OpenRouterSpeechSynthesizer -> UsageMeter -> UsageLedger
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger: usageLedger,
    apiKey: 'synthetic-key-1234567890',
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(sampleAudio);
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'audio/mpeg', 'x-generation-id': 'gen-tts-e2e-1' } },
      ),
  });
  const synth = new OpenRouterSpeechSynthesizer({ apiKey: 'synthetic-key-1234567890', fetch: meter.fetch });
  const e2e = await harness({
    usageLedger,
    synthesize: (input, ctx) => synth.synthesize(input, ctx),
  });
  try {
    const browser = await e2e.browser();
    await browser.login();
    const res = await browser.request('/api/inference/speak', { text: 'Private spoken reply.' });
    assert.equal(res.status, 200);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), sampleAudio);
    await meter.drain();

    const rows = usageLedger.list(browser.owner).entries;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].purpose, 'speech');
    assert.equal(rows[0].status, 'completed');
    assert.equal(rows[0].generationId, 'gen-tts-e2e-1');
    assert.equal(JSON.stringify(rows).includes('Private spoken reply.'), false);
  } finally {
    await e2e.close();
    await meter.close();
    usageLedger.close();
  }
});
