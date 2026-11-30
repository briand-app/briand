import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi } from './background-api-mock';
import {
  downsampleTo16k,
  joinTranscriptParts,
  LiveSpeechTranscriber,
  PcmResampler,
} from '../apps/web/src/voice-pcm-stream';

async function installMockMic(
  page: Page,
  options: { denyPermission?: boolean; emitVoice?: boolean } = {},
) {
  const { denyPermission = false, emitVoice = true } = options;
  await page.addInitScript(
    ({ deny, audible }) => {
      const stoppedTracks: string[] = [];
      (window as any).__voiceTest = { stoppedTracks, recorderCount: 0 };

      // Build a real 0.4s 16kHz mono WAV tone so decodeAudioData + silence checks succeed cleanly.
      function makeSyntheticWav(): Uint8Array {
        const sampleRate = 16000;
        const count = 6400; // 0.4s
        const dataBytes = count * 2;
        const buf = new ArrayBuffer(44 + dataBytes);
        const view = new DataView(buf);
        const write = (off: number, s: string) => {
          for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
        };
        write(0, 'RIFF');
        view.setUint32(4, 36 + dataBytes, true);
        write(8, 'WAVE');
        write(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, sampleRate, true);
        view.setUint32(28, sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        write(36, 'data');
        view.setUint32(40, dataBytes, true);
        let offset = 44;
        for (let i = 0; i < count; i++) {
          const sample = audible ? Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.4 : 0;
          view.setInt16(offset, Math.round(sample * 0x7fff), true);
          offset += 2;
        }
        return new Uint8Array(buf);
      }

      const fakeMediaDevices = {
        getUserMedia: async () => {
          if (deny) {
            const err = new Error('Permission denied');
            err.name = 'NotAllowedError';
            throw err;
          }
          const track = {
            kind: 'audio',
            readyState: 'live',
            onended: null as (() => void) | null,
            stop() {
              if (this.readyState !== 'ended') {
                this.readyState = 'ended';
                stoppedTracks.push('stopped');
              }
            },
          };
          return {
            getTracks: () => [track],
            getAudioTracks: () => [track],
          };
        },
      };
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: fakeMediaDevices,
      });

      class MockMediaRecorder extends EventTarget {
        static isTypeSupported(mime: string) {
          return mime.includes('webm') || mime.includes('wav');
        }
        state: 'inactive' | 'recording' = 'inactive';
        mimeType = 'audio/wav';
        ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        start() {
          (window as any).__voiceTest.recorderCount++;
          this.state = 'recording';
        }
        stop() {
          if (this.state === 'inactive') return;
          this.state = 'inactive';
          const wav = makeSyntheticWav();
          const blob = new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
          this.ondataavailable?.({ data: blob });
          this.dispatchEvent(new Event('stop'));
        }
      }
      (window as any).MediaRecorder = MockMediaRecorder;

      class MockAudioContext {
        state = 'running';
        resume() {
          return Promise.resolve();
        }
        close() {
          return Promise.resolve();
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        createAnalyser() {
          return {
            fftSize: 256,
            smoothingTimeConstant: 0.6,
            getByteTimeDomainData(arr: Uint8Array) {
              for (let i = 0; i < arr.length; i++) {
                arr[i] = audible ? Math.round(128 + Math.sin(i * 0.4) * 50) : 128;
              }
            },
          };
        }
        decodeAudioData() {
          return Promise.reject(new Error('Use raw wav directly in mock'));
        }
      }
      (window as any).AudioContext = MockAudioContext;
    },
    { deny: denyPermission, audible: emitVoice },
  );
}

async function setupVoiceFixture(
  page: Page,
  options: {
    speechReady?: boolean;
    connected?: boolean;
    transcript?: string;
    transcribeStatus?: number;
    transcribeError?: { error: string; code?: string };
    denyPermission?: boolean;
    emitVoice?: boolean;
  } = {},
) {
  const {
    speechReady = true,
    connected = true,
    transcript = 'Summarize my tasks for this afternoon.',
    transcribeStatus = 200,
    transcribeError,
    denyPermission = false,
    emitVoice = true,
  } = options;

  await installMockMic(page, { denyPermission, emitVoice });
  await mockBrowserData(page, { connected });

  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      const body = request.postData() ? request.postDataJSON() : undefined;
      requests.push({ path, method, body });
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
          speechReady,
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/inference/transcribe') {
        if (transcribeStatus !== 200) {
          return json(transcribeError ?? { error: 'Voice transcription failed.' }, transcribeStatus);
        }
        return json({
          text: transcript,
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.2,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 18, cost: 0.0001 },
        });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      const recordPath = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (recordPath) {
        const [, type, id] = recordPath;
        const collection = records[type];
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const record = { ...body.data, id: `${type}-${collection.length + 1}` };
          collection.push(record);
          return json({ record });
        }
        if (method === 'PATCH') {
          const record = collection.find(item => item.id === id);
          Object.assign(record, body.changes);
          return json({ record });
        }
      }
      const history = /^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/.exec(path);
      if (history) {
        const [, id, kind] = history;
        return json({ [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id) });
      }
      return json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  );

  await mockBackgroundApi(page, records, {
    requests,
    answer: 'Here is a summary of your afternoon tasks.',
  });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  return { records, requests };
}

test('ChatGPT-style voice dictation records with live waveform, inserts into composer, and sends normally', async ({ page }) => {
  const mock = await setupVoiceFixture(page);
  await page.goto('/');

  const textbox = page.getByRole('textbox', { name: 'Message Briand' });
  await textbox.fill('Hey Briand,');

  const micButton = page.getByRole('button', { name: 'Dictate message', exact: true });
  await expect(micButton).toBeVisible();
  await micButton.click();

  // Recording state replaces composer bottom with live waveform + Cancel (X) + Finish (Check)
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cancel dictation', exact: true })).toBeVisible();
  const finishButton = page.getByRole('button', { name: 'Finish dictation', exact: true });
  await expect(finishButton).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toHaveCount(0);

  // Brief recording duration before finishing
  await page.waitForTimeout(300);
  await finishButton.click();

  // Transcript inserted cleanly with smart space padding; mic track stopped
  await expect(textbox).toHaveValue('Hey Briand, Summarize my tasks for this afternoon.');
  const stoppedCount = await page.evaluate(() => (window as any).__voiceTest.stoppedTracks.length);
  expect(stoppedCount).toBe(1);

  const transcribeReq = mock.requests.find(r => r.path === '/api/inference/transcribe' && r.method === 'POST');
  expect(transcribeReq).toBeDefined();
  expect(transcribeReq!.body.format).toBe('wav');
  expect(typeof transcribeReq!.body.audio).toBe('string');
  expect(transcribeReq!.body.audio.length).toBeGreaterThan(100);

  // Normal Send turn works identically to typed text
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('Here is a summary of your afternoon tasks.');
});

test('cancelling dictation via button or Escape stops mic tracks without calling transcribe', async ({ page }) => {
  const mock = await setupVoiceFixture(page);
  await page.goto('/');

  const textbox = page.getByRole('textbox', { name: 'Message Briand' });
  await textbox.fill('Keep this draft');

  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel dictation', exact: true }).click();

  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  await expect(textbox).toHaveValue('Keep this draft');
  expect(mock.requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(0);
  expect(await page.evaluate(() => (window as any).__voiceTest.stoppedTracks.length)).toBe(1);

  // Also test Escape cancellation
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__voiceTest.stoppedTracks.length)).toBe(2);
});

test('surfaces microphone permission denial clearly without losing draft and hides mic when speechReady is false', async ({ page }) => {
  await setupVoiceFixture(page, { denyPermission: true });
  await page.goto('/');

  const textbox = page.getByRole('textbox', { name: 'Message Briand' });
  await textbox.fill('Existing note');
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();

  await expect(page.locator('.voice-notice')).toContainText('Microphone access is blocked');
  await expect(textbox).toHaveValue('Existing note');

  await page.getByRole('button', { name: 'Dismiss voice notice', exact: true }).click();
  await expect(page.locator('.voice-notice')).toHaveCount(0);
});

test('hides microphone button when speechReady is false on the server', async ({ page }) => {
  await setupVoiceFixture(page, { speechReady: false });
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toHaveCount(0);
});

test('LiveSpeechTranscriber downsamples cleanly at 44.1/48kHz, self-corrects early partials from sample 0, and finalizes in 0ms when caught up', async () => {
  // Exact fractional decimation at 48 kHz and stateful 44.1 kHz across chunk boundaries
  const src48 = new Float32Array(4800).fill(0.5);
  const down48 = downsampleTo16k(src48, 48_000);
  expect(down48.length).toBe(1600);
  expect(down48[0]).toBeCloseTo(0.5, 4);

  const resampler44 = new PcmResampler(44_100, 16_000);
  let total44 = 0;
  for (let i = 0; i < 10; i++) {
    const out = resampler44.push(new Float32Array(2048).fill(0.25));
    total44 += out.length;
    if (out.length) expect(out[0]).toBeCloseTo(0.25, 4);
  }
  expect(total44).toBeGreaterThanOrEqual(7420);
  expect(total44).toBeLessThanOrEqual(7440);

  // Overlap deduplication removes boundary duplicates and stray partial periods
  expect(
    joinTranscriptParts(
      'What is the weather in Miami.',
      'in Miami today and tomorrow?',
    ),
  ).toBe('What is the weather in Miami today and tomorrow?');
  expect(joinTranscriptParts('Hello world', 'how are you?')).toBe('Hello world how are you?');

  // LiveSpeechTranscriber keeps full audio from sample 0 (even after a brief 500ms breath pause!)
  // so an early garbled partial self-corrects completely instead of freezing a bad prefix.
  const partials: string[] = [];
  const calls: Array<{ durationMs: number; replace?: boolean }> = [];
  const replies = [
    'When the man',
    "I'm going to Miami BitDevs tonight, what are some good topics?",
  ];
  const streamer = new LiveSpeechTranscriber({
    chunkIntervalMs: 500,
    clausePauseMs: 300,
    transcribe: async (audio, _signal, opts) => {
      calls.push({ durationMs: audio.durationMs, replace: opts?.replace });
      return replies.shift() ?? "I'm going to Miami BitDevs tonight, what are some good topics?";
    },
    onPartial: text => partials.push(text),
  });

  const makeSpeech = (ms: number) => {
    const out = new Float32Array(Math.round(16 * ms));
    for (let i = 0; i < out.length; i++) out[i] = Math.sin(i * 0.15) * 0.35;
    return out;
  };

  // Push 600 ms of speech -> early garbled partial arrives
  streamer.pushSamples(makeSpeech(600), true, 1000);
  await new Promise(r => setTimeout(r, 20));
  expect(partials).toEqual(['When the man']);
  expect(calls.length).toBe(1);
  expect(calls[0].replace).toBe(true);

  // Brief 400ms breath pause + second clause -> full audio from sample 0 is sent and self-corrects!
  streamer.tick(false, 1400);
  streamer.pushSamples(makeSpeech(700), true, 1700);
  await new Promise(r => setTimeout(r, 20));
  expect(partials.at(-1)).toBe("I'm going to Miami BitDevs tonight, what are some good topics?");
  expect(calls.length).toBe(2);
  expect(calls[1].durationMs).toBeGreaterThanOrEqual(1200);

  // Finalize after speech already caught up -> 0 extra STT calls and clean self-corrected text!
  const finalText = await streamer.finalize();
  expect(finalText).toBe("I'm going to Miami BitDevs tonight, what are some good topics?");
  expect(calls.length).toBe(2);
  streamer.dispose();
});

test('streaming composer dictation populates the prompt live while speaking, restores draft on cancel, and auto-submits on pause', async ({ page }) => {
  // Install PCM-streaming mock mic with controllable speaking/paused state
  await page.addInitScript(() => {
    const stoppedTracks: string[] = [];
    const state = { speaking: true, stoppedTracks };
    (window as any).__streamVoice = state;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const track = {
            kind: 'audio',
            readyState: 'live',
            onended: null as (() => void) | null,
            stop() {
              if (this.readyState !== 'ended') {
                this.readyState = 'ended';
                stoppedTracks.push('stopped');
              }
            },
          };
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
      },
    });

    class MockMediaRecorder extends EventTarget {
      static isTypeSupported(mime: string) {
        return mime.includes('webm') || mime.includes('wav');
      }
      state: 'inactive' | 'recording' = 'inactive';
      mimeType = 'audio/wav';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        this.dispatchEvent(new Event('stop'));
      }
    }
    (window as any).MediaRecorder = MockMediaRecorder;

    class StreamingMockAudioContext {
      state = 'running';
      sampleRate = 16000;
      destination = {};
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createGain() {
        return { gain: { value: 0 }, connect() {}, disconnect() {} };
      }
      createAnalyser() {
        return {
          fftSize: 512,
          frequencyBinCount: 256,
          smoothingTimeConstant: 0.5,
          connect() {},
          getByteTimeDomainData(arr: Uint8Array) {
            for (let i = 0; i < arr.length; i++) {
              arr[i] = state.speaking ? Math.round(128 + Math.sin(i * 0.35) * 60) : 128;
            }
          },
          getByteFrequencyData(arr: Uint8Array) {
            arr.fill(0);
            if (state.speaking) {
              for (let i = 4; i < 60; i++) arr[i] = 180;
            }
          },
        };
      }
      createScriptProcessor(bufferSize: number) {
        const proc: any = {
          onaudioprocess: null as ((ev: any) => void) | null,
          connect() {},
          disconnect() {
            clearInterval(timer);
          },
        };
        const timer = setInterval(() => {
          if (!proc.onaudioprocess) return;
          const samples = new Float32Array(bufferSize);
          if (state.speaking) {
            for (let i = 0; i < samples.length; i++) {
              samples[i] = Math.sin(i * 0.15) * 0.35;
            }
          }
          proc.onaudioprocess({
            inputBuffer: { getChannelData: () => samples },
          });
        }, 120);
        return proc;
      }
    }
    (window as any).AudioContext = StreamingMockAudioContext;
  });

  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const requests: Array<{ path: string; method: string; body: any; url: string }> = [];
  let sttCalls = 0;

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request();
      const urlObj = new URL(request.url());
      const path = urlObj.pathname;
      const method = request.method();
      const body = request.postData() ? request.postDataJSON() : undefined;
      requests.push({ path, method, body, url: request.url() });
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
          speechReady: true,
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/inference/transcribe') {
        sttCalls++;
        const text =
          sttCalls === 1
            ? 'What is the weather'
            : 'What is the weather in Miami today?';
        return json({
          text,
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 15, cost: 0.0001 },
        });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      const recordPath = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (recordPath) {
        const [, type, id] = recordPath;
        const collection = records[type];
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const record = { ...body.data, id: `${type}-${collection.length + 1}` };
          collection.push(record);
          return json({ record });
        }
        if (method === 'PATCH') {
          const record = collection.find(item => item.id === id);
          Object.assign(record, body.changes);
          return json({ record });
        }
      }
      const history = /^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/.exec(path);
      if (history) {
        const [, id, kind] = history;
        return json({ [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id) });
      }
      return json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  );
  await mockBackgroundApi(page, records, {
    requests,
    answer: 'It is sunny and 78 degrees in Miami today.',
  });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  await page.goto('/');
  const textbox = page.getByRole('textbox', { name: 'Message Briand' });

  // 1) Start dictating with an existing draft, verify live words populate BEFORE stopping, then cancel restores original draft
  await textbox.fill('Existing note');
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(textbox).toHaveValue(/Existing note What is the weather/, { timeout: 4000 });
  await expect(page.locator('.voice-waveform')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel dictation', exact: true }).click();
  await expect(textbox).toHaveValue('Existing note');

  // 2) Clear draft, start dictating again, see prompt populate live, then pause -> auto-submits!
  await textbox.fill('');
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(textbox).toHaveValue(/What is the weather in Miami today\?/, { timeout: 4000 });
  // Simulate user pausing (silence)
  await page.evaluate(() => {
    (window as any).__streamVoice.speaking = false;
  });

  // Pause triggers automatic submission without clicking Finish or Send
  await expect(page.locator('.message-assistant')).toContainText('sunny and 78 degrees in Miami', { timeout: 6000 });
  expect(requests.some(r => r.path === '/api/inference/transcribe' && r.url.includes('replace=1'))).toBe(true);
});
