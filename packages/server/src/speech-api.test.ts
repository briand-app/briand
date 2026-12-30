import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { mountSpeechRoutes } from './app/speech-routes.js';
import { createLoopbackErrorHandler } from './confidential-worker-main.js';
import { EntitlementError, type OwnerAuth } from './http-error.js';
import type { SpeechTranscriptionInput, SpeechTranscriptionResult } from './speech-transcription.js';
import {
  SpeechSynthesisError,
  type SpeechSynthesisInput,
  type SpeechSynthesisResult,
  type SpeechVoiceOption,
} from './speech-synthesis.js';
import { until } from './test-support/background-workspace-harness.js';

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
  model: 'voxtral-small',
  durationSeconds: 3.4,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 34 },
};

const sampleVoices: readonly SpeechVoiceOption[] = [
  { id: 'neutral_female', label: 'Neutral Female' },
  { id: 'casual_male', label: 'Casual Male' },
];
const sampleAudio = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x10, 0x20, 0x30]);

async function harness(
  options: {
    transcribe?: (input: SpeechTranscriptionInput, ctx: { signal: AbortSignal }) => Promise<SpeechTranscriptionResult>;
    synthesize?: (input: SpeechSynthesisInput, ctx: { signal: AbortSignal }) => Promise<SpeechSynthesisResult>;
  } = {},
) {
  const app = express();
  const auth: OwnerAuth = {
    account: req => req.get('x-test-owner')?.trim() || undefined,
    principal: req => req.get('x-test-owner')?.trim() || undefined,
    requireManagement: async req => {
      const id = req.get('x-test-owner')?.trim();
      if (!id) throw new Error('Unauthenticated');
      return id;
    },
  };
  const control = mountSpeechRoutes(app, {
    auth,
    speechTranscriber: options.transcribe ? { transcribe: options.transcribe } : undefined,
    speechSynthesizer: options.synthesize
      ? {
          model: 'voxtral-tts',
          defaultVoice: 'neutral_female',
          voices: sampleVoices,
          synthesize: options.synthesize,
        }
      : undefined,
  });
  app.use(createLoopbackErrorHandler());
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const request = (path: string, body: unknown, owner?: string) =>
    fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(owner ? { 'x-test-owner': owner } : {}),
      },
      body: JSON.stringify(body),
    });

  return {
    control,
    request,
    close: async () => {
      control.abortAll();
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test('speech transcription requires verified owner auth, exact fields, and propagates 402 EntitlementError from blind proxy', async () => {
  let called = 0;
  let throwQuota = false;
  const h = await harness({
    transcribe: async () => {
      called++;
      if (throwQuota) throw new EntitlementError('Add credits to continue.', 402, 'LLM_CREDITS_REQUIRED');
      return sampleResult;
    },
  });
  try {
    assert.equal((await h.request('/api/inference/transcribe', sampleInput)).status, 401);
    assert.equal(called, 0);

    for (const body of [
      { ...sampleInput, model: 'attacker/model' },
      { ...sampleInput, endpoint: 'http://127.0.0.1' },
      [],
      { audio: '', format: 'wav' },
    ]) {
      assert.equal((await h.request('/api/inference/transcribe', body, 'did:jwk:owner1')).status, 400);
    }
    assert.equal(called, 0);

    const response = await h.request('/api/inference/transcribe', sampleInput, 'did:jwk:owner1');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), sampleResult);
    assert.equal(called, 1);

    throwQuota = true;
    const blocked = await h.request('/api/inference/transcribe', sampleInput, 'did:jwk:owner1');
    assert.equal(blocked.status, 402);
    assert.equal(((await blocked.json()) as { code: string }).code, 'LLM_CREDITS_REQUIRED');
  } finally {
    await h.close();
  }
});

test('speech endpoint reports 503 when not configured and bounds oversized bodies cleanly', async () => {
  const unconfigured = await harness();
  try {
    assert.equal((await unconfigured.request('/api/inference/transcribe', sampleInput, 'did:jwk:owner1')).status, 503);
    assert.equal((await unconfigured.request('/api/inference/speak', { text: 'Hi' }, 'did:jwk:owner1')).status, 503);
  } finally {
    await unconfigured.close();
  }

  let length = 0;
  const configured = await harness({
    transcribe: async input => {
      length = input.audio.length;
      return sampleResult;
    },
  });
  try {
    const bigAudio = 'A'.repeat(400_000);
    assert.equal(
      (await configured.request('/api/inference/transcribe', { audio: bigAudio, format: 'wav' }, 'did:jwk:owner1'))
        .status,
      200,
    );
    assert.equal(length, bigAudio.length);

    // Oversized speech body (>9 MiB) returns 500/413 and releases its admission slot cleanly
    const tooLarge = await configured.request(
      '/api/inference/transcribe',
      { audio: 'A'.repeat(10 * 1024 * 1024), format: 'wav' },
      'did:jwk:owner1',
    );
    assert.ok(tooLarge.status >= 400);
    assert.equal((await configured.request('/api/inference/transcribe', sampleInput, 'did:jwk:owner1')).status, 200);
  } finally {
    await configured.close();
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
    const first = h.request('/api/inference/transcribe', sampleInput, 'did:jwk:u0');
    await until(() => releases.length === 1, 'first transcription to start', 3000, 5);
    assert.equal((await h.request('/api/inference/transcribe', sampleInput, 'did:jwk:u0')).status, 409);

    const others = [
      h.request('/api/inference/transcribe', sampleInput, 'did:jwk:u1'),
      h.request('/api/inference/transcribe', sampleInput, 'did:jwk:u2'),
      h.request('/api/inference/transcribe', sampleInput, 'did:jwk:u3'),
    ];
    await until(() => releases.length === 4, 'four transcriptions to start', 3000, 5);
    assert.equal((await h.request('/api/inference/transcribe', sampleInput, 'did:jwk:u4')).status, 503);

    for (const release of releases) release();
    for (const pending of [first, ...others]) assert.equal((await pending).status, 200);
    await until(() => h.control.activeInFlightCount() === 0, 'speech idle', 2000, 5);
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
    const firstPromise = h.request('/api/inference/transcribe?replace=1', sampleInput, 'did:jwk:owner1');
    await until(() => calls === 1, 'first transcription call', 3000, 5);

    const replacement = await h.request('/api/inference/transcribe?replace=1', sampleInput, 'did:jwk:owner1');
    assert.equal(replacement.status, 200);
    assert.equal(((await replacement.json()) as { text: string }).text, 'fresh final transcript');
    assert.equal(firstAborted, true, 'stale in-flight request for the same owner should be aborted on replace=1');
    await firstPromise;
  } finally {
    releaseFirst?.();
    await h.close();
  }
});

test('speak endpoint enforces auth, exact fields, streams audio, bounds concurrency, and returns JSON 503 on pre-first-chunk errors', async () => {
  const received: SpeechSynthesisInput[] = [];
  const h = await harness({
    synthesize: async input => {
      received.push(input);
      if (input.text === 'boom') {
        return {
          model: 'voxtral-tts',
          voice: 'neutral_female',
          contentType: 'audio/mpeg',
          audio: new ReadableStream<Uint8Array>({
            pull() {
              throw new SpeechSynthesisError('unavailable');
            },
          }),
        };
      }
      if (input.text === 'empty') {
        return {
          model: 'voxtral-tts',
          voice: 'neutral_female',
          contentType: 'audio/mpeg',
          audio: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
        };
      }
      return {
        model: 'voxtral-tts',
        voice: input.voice ?? 'neutral_female',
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
    assert.equal((await h.request('/api/inference/speak', { text: 'Hello' })).status, 401);
    for (const bad of [
      { text: '' },
      { text: 'Hello', model: 'bad' },
      { text: 'Hello', speed: 9 },
      { text: 'Hello', format: 'wav' },
    ]) {
      assert.equal((await h.request('/api/inference/speak', bad, 'did:jwk:owner1')).status, 400);
    }
    assert.equal(received.length, 0);

    const ok = await h.request(
      '/api/inference/speak',
      { text: 'Hello from Briand.', voice: 'casual_male' },
      'did:jwk:owner1',
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'audio/mpeg');
    assert.match(ok.headers.get('cache-control') || '', /no-store/);
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), sampleAudio);

    const errRes = await h.request('/api/inference/speak', { text: 'boom' }, 'did:jwk:owner1');
    assert.equal(errRes.status, 503);
    assert.equal(((await errRes.json()) as { code: string }).code, 'unavailable');

    const emptyRes = await h.request('/api/inference/speak', { text: 'empty' }, 'did:jwk:owner1');
    assert.equal(emptyRes.status, 503);
  } finally {
    await h.close();
  }

  const releases: Array<() => void> = [];
  const bounded = await harness({
    synthesize: async () => {
      await new Promise<void>(resolve => releases.push(resolve));
      return {
        model: 'voxtral-tts',
        voice: 'neutral_female',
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
    const first = bounded.request('/api/inference/speak', { text: 'First.' }, 'did:jwk:a0');
    const second = bounded.request('/api/inference/speak', { text: 'Second.' }, 'did:jwk:a0');
    await until(() => releases.length === 2, 'two speak requests to start', 3000, 5);
    const capped = await bounded.request('/api/inference/speak', { text: 'Third.' }, 'did:jwk:a0');
    assert.equal(capped.status, 429);
    assert.equal(capped.headers.get('retry-after'), '1');

    const moreReqs = [
      bounded.request('/api/inference/speak', { text: 'A1' }, 'did:jwk:a1'),
      bounded.request('/api/inference/speak', { text: 'A2' }, 'did:jwk:a1'),
      bounded.request('/api/inference/speak', { text: 'B1' }, 'did:jwk:a2'),
      bounded.request('/api/inference/speak', { text: 'B2' }, 'did:jwk:a2'),
      bounded.request('/api/inference/speak', { text: 'C1' }, 'did:jwk:a3'),
      bounded.request('/api/inference/speak', { text: 'C2' }, 'did:jwk:a3'),
    ];
    await until(() => releases.length === 8, 'eight speak requests to start', 3000, 5);
    assert.equal((await bounded.request('/api/inference/speak', { text: 'Overflow' }, 'did:jwk:a4')).status, 503);

    for (const release of releases) release();
    for (const pending of [first, second, ...moreReqs]) assert.equal((await pending).status, 200);
    await until(() => bounded.control.activeInFlightCount() === 0, 'tts idle', 2000, 5);
  } finally {
    for (const release of releases) release();
    await bounded.close();
  }
});
