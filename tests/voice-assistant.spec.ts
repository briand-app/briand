import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi } from './background-api-mock';
import { SpeechChunker, markdownToSpeechText, splitSpeechChunks } from '../apps/web/src/voice-speech';
import {
  AckPhrasePicker,
  classifyStatusLabel,
  classifyTranscriptIntent,
  TurnAcknowledgementCoordinator,
} from '../apps/web/src/voice-acknowledgement';

/** Build a real short 0.1s 16kHz mono WAV payload so Web Audio decodeAudioData / playback works cleanly. */
function makeSyntheticWavBytes(): Buffer {
  const sampleRate = 16000;
  const count = 1600;
  const dataBytes = count * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < count; i++) {
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.25;
    buf.writeInt16LE(Math.round(sample * 0x7fff), 44 + i * 2);
  }
  return buf;
}

async function installMockAudioAndMic(page: Page, options: { playbackMs?: number } = {}) {
  const { playbackMs = 150 } = options;
  await page.addInitScript(
    ({ playDelayMs }) => {
      const stoppedTracks: string[] = [];
      const playedSources: number[] = [];
      const thinkingOscillators: Array<{ freq: number; stopped: boolean }> = [];
      let stoppedPlaybackCount = 0;
      (window as any).__voiceAssistantTest = {
        stoppedTracks,
        playedSources,
        thinkingOscillators,
        get stoppedPlaybackCount() {
          return stoppedPlaybackCount;
        },
      };

      function makeSyntheticWav(): Uint8Array {
        const sampleRate = 16000;
        const count = 6400;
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
        for (let i = 0; i < count; i++) {
          const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.35;
          view.setInt16(44 + i * 2, Math.round(sample * 0x7fff), true);
        }
        return new Uint8Array(buf);
      }

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => {
            const track = {
              kind: 'audio',
              enabled: true,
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
        sampleRate = 16000;
        currentTime = 1.0;
        destination = {};
        resume() {
          return Promise.resolve();
        }
        close() {
          return Promise.resolve();
        }
        createGain() {
          return {
            gain: {
              value: 0.02,
              setValueAtTime() {},
              linearRampToValueAtTime() {},
              exponentialRampToValueAtTime() {},
              cancelScheduledValues() {},
            },
            connect() {},
          };
        }
        createBiquadFilter() {
          return {
            type: 'lowpass',
            frequency: { setValueAtTime() {} },
            connect() {},
          };
        }
        createOscillator() {
          const entry = { freq: 0, stopped: false };
          const osc = {
            type: 'sine',
            onended: null as (() => void) | null,
            frequency: {
              setValueAtTime(f: number) {
                entry.freq = f;
              },
            },
            connect() {},
            start() {
              thinkingOscillators.push(entry);
            },
            stop() {
              entry.stopped = true;
            },
          };
          return osc;
        }
        createBuffer(_ch: number, len: number, sr: number) {
          return {
            duration: len / sr,
            length: len,
            numberOfChannels: 1,
            sampleRate: sr,
            getChannelData: () => new Float32Array(len),
          };
        }
        createBufferSource() {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const node = {
            buffer: null as any,
            onended: null as (() => void) | null,
            connect() {},
            start() {
              const dur = node.buffer?.length <= 1 ? 1 : playDelayMs;
              if (dur > 1) playedSources.push(Date.now());
              timer = setTimeout(() => {
                node.onended?.();
              }, dur);
            },
            stop() {
              if (timer) clearTimeout(timer);
              stoppedPlaybackCount++;
            },
          };
          return node;
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        createAnalyser() {
          return {
            fftSize: 256,
            frequencyBinCount: 128,
            smoothingTimeConstant: 0.6,
            connect() {},
            getByteTimeDomainData(arr: Uint8Array) {
              // Quiet baseline so hands-free VAD does not auto-fire unexpectedly during deterministic tests
              arr.fill(128);
            },
            getByteFrequencyData(arr: Uint8Array) {
              arr.fill(0);
            },
          };
        }
        decodeAudioData(buf: ArrayBuffer) {
          // Return decoded buffer for TTS playback (audio/mpeg or audio/wav);
          // also provide non-silent samples for captured mic WAV (> 2000 bytes).
          const isCaptured = buf.byteLength > 4000;
          const len = isCaptured ? 6400 : 1600;
          const samples = new Float32Array(len);
          for (let i = 0; i < len; i++) samples[i] = Math.sin(i * 0.1) * 0.35;
          return Promise.resolve({
            duration: len / 16000,
            length: len,
            numberOfChannels: 1,
            sampleRate: 16000,
            getChannelData: () => samples,
          });
        }
      }
      (window as any).AudioContext = MockAudioContext;
    },
    { playDelayMs: playbackMs },
  );
}

const VOICES = [
  { id: 'en_paul_neutral', label: 'Paul', tone: 'Warm, natural', accent: 'US' },
  { id: 'gb_jane_neutral', label: 'Jane', tone: 'Clear, warm', accent: 'UK' },
];

async function setupVoiceAssistantFixture(
  page: Page,
  options: {
    speechReady?: boolean;
    ttsReady?: boolean;
    transcript?: string;
    answer?: string;
    playbackMs?: number;
  } = {},
) {
  const {
    speechReady = true,
    ttsReady = true,
    transcript = 'What is on my schedule tomorrow?',
    answer = 'You have a **design sync** at 10 AM and [lunch notes](https://example.com/lunch).',
    playbackMs = 150,
  } = options;

  await installMockAudioAndMic(page, { playbackMs });
  await mockBrowserData(page, { connected: true });

  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const wavPayload = makeSyntheticWavBytes();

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
          ttsReady,
          ...(ttsReady ? { ttsDefaultVoice: 'en_paul_neutral', ttsVoices: VOICES } : {}),
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/account/overview') {
        return json({
          accountId: 'did:jwk:user',
          mintUrl: 'https://mint.enbox.id',
          walletCreditsUrl: 'https://wallet.enbox.id/settings/credits',
          entitlements: null,
          llmUsage: {
            totalSpentMicros: 0,
            periodSpentMicros: 0,
            periodInputTokens: 0,
            periodOutputTokens: 0,
            periodCalls: 0,
            from: null,
            to: null,
            byPurpose: [],
          },
          workspace: {
            provisioned: true,
            provider: 'local',
            status: 'running',
            region: 'local',
            tier: null,
            vcpus: null,
            memoryMb: null,
            volumeGb: null,
            activeComputeSeconds: 0,
            activeHours: 0,
            activeStartedAt: null,
            updatedAt: null,
          },
          storage: { dwnNodes: [] },
        });
      }
      if (path === '/api/inference/transcribe') {
        return json({
          text: transcript,
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.4,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 20, cost: 0.0001 },
        });
      }
      if (path === '/api/inference/speak') {
        return route.fulfill({
          status: 200,
          contentType: 'audio/mpeg',
          body: wavPayload,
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
        return json({
          [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id),
        });
      }
      return json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  );

  await mockBackgroundApi(page, records, { requests, answer });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  return { records, requests };
}

test('Read Aloud cleans markdown, streams TTS via /api/inference/speak, and respects Settings voice choice', async ({
  page,
}) => {
  const mock = await setupVoiceAssistantFixture(page, { playbackMs: 600 });
  await page.goto('/');

  // Send a normal chat message first
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Check my schedule');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('design sync');

  const readBtn = page.getByRole('button', { name: 'Read aloud', exact: true });
  await expect(readBtn).toBeVisible();
  await readBtn.click();

  // Wait until actually speaking ("Stop") and verify active message highlight + cleaned markdown payload
  const stopBtn = page.getByRole('button', { name: 'Stop reading aloud', exact: true });
  await expect(stopBtn).toContainText('Stop');
  await expect(page.locator('.message-assistant.is-reading')).toHaveCount(1);
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(1);
  const speakReq = mock.requests.find(r => r.path === '/api/inference/speak');
  expect(speakReq!.body.voice).toBe('en_paul_neutral');
  expect(speakReq!.body.text).toContain('design sync');
  expect(speakReq!.body.text).toContain('lunch notes');
  expect(speakReq!.body.text).not.toContain('**');
  expect(speakReq!.body.text).not.toContain('https://');

  await stopBtn.click();
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__voiceAssistantTest.stoppedPlaybackCount)).toBeGreaterThanOrEqual(
    1,
  );

  // Open Settings, switch voice to Jane, preview it, then return to Chat and confirm Read Aloud uses Jane
  const openMenu = page.getByRole('button', { name: 'Open navigation' });
  if (await openMenu.isVisible()) await openMenu.click();
  await page.getByRole('button', { name: 'Settings and identity' }).click();
  const voiceSelect = page.getByLabel('Briand voice');
  await expect(voiceSelect).toBeVisible();
  await voiceSelect.selectOption('gb_jane_neutral');
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(2);
  const previewReq = mock.requests.filter(r => r.path === '/api/inference/speak').at(-1);
  expect(previewReq!.body.voice).toBe('gb_jane_neutral');

  if (await openMenu.isVisible()) await openMenu.click();
  await page
    .getByRole('button', { name: /Check my schedule/ })
    .first()
    .click();
  await page.getByRole('button', { name: 'Read aloud', exact: true }).click();
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(3);
  const secondReadReq = mock.requests.filter(r => r.path === '/api/inference/speak').at(-1);
  expect(secondReadReq!.body.voice).toBe('gb_jane_neutral');
});

test('Conversational Voice Mode records, submits voiceMode=true turn, speaks reply, switches voices, keeps dialog focus, and releases mic on close', async ({
  page,
}) => {
  const mock = await setupVoiceAssistantFixture(page, { playbackMs: 300 });
  await page.goto('/');

  // Empty draft swaps disabled Send arrow for primary Voice Mode trigger; typing swaps back to Send
  const voiceModeBtn = page.getByRole('button', { name: 'Start voice mode', exact: true });
  await expect(voiceModeBtn).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Draft');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  await expect(voiceModeBtn).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('');
  await expect(voiceModeBtn).toBeVisible();
  await voiceModeBtn.click();

  const dialog = page.getByRole('dialog', { name: 'Briand voice mode' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible();

  // Switch voice to Jane right inside Voice Mode
  await dialog.getByLabel('Briand voice').selectOption('gb_jane_neutral');

  // Commit spoken turn manually via primary Send button
  await page.waitForTimeout(300);
  await dialog.getByRole('button', { name: 'Send spoken turn', exact: true }).click();

  // Captions show clean spoken text (no raw markdown) and assistant.turn received voiceMode: true
  await expect(dialog.locator('.voice-caption-user')).toContainText('What is on my schedule tomorrow?');
  await expect(dialog.locator('.voice-caption-assistant')).toContainText('design sync');
  await expect(dialog.locator('.voice-caption-assistant')).not.toContainText('**');
  await expect(dialog.locator('.voice-caption-assistant')).not.toContainText('https://');

  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/background/jobs' && r.method === 'POST').length)
    .toBeGreaterThanOrEqual(1);
  const jobSubmit = mock.requests.find(r => r.path === '/api/background/jobs' && r.method === 'POST');
  expect(jobSubmit!.body.input.voiceMode).toBe(true);

  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/inference/speak').length)
    .toBeGreaterThanOrEqual(1);
  const speakReq = mock.requests.find(r => r.path === '/api/inference/speak');
  expect(speakReq!.body.voice).toBe('gb_jane_neutral');

  // After playback completes, returns to Listening… cleanly without stealing focus to the hidden composer
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible({ timeout: 5000 });
  const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
  expect(activeTag).not.toBe('TEXTAREA');

  // Closing releases mic tracks and leaves the persisted spoken turn visible in chat
  await dialog.getByRole('button', { name: 'End voice session', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__voiceAssistantTest.stoppedTracks.length)).toBeGreaterThanOrEqual(
    1,
  );
  await expect(page.locator('.message-assistant')).toContainText('design sync');
});

test('SpeechChunker and markdownToSpeechText bound chunk sizes and strip code blocks, lists, and markdown cleanly', () => {
  expect(markdownToSpeechText('Check `my_var_name` and foo_bar_baz with _italics_ and a<br/>b')).toBe(
    'Check my_var_name and foo_bar_baz with italics and a b',
  );
  expect(markdownToSpeechText('```ts\nconst x = 1;\n```')).toBe('I put the code in the chat for you.');

  // Long unpunctuated text (>4000 chars) stays strictly bounded <= 420 chars per chunk
  const chunker = new SpeechChunker();
  const huge = 'word '.repeat(1100);
  const emitted = [...chunker.push(huge), ...chunker.flush()];
  expect(emitted.length).toBeGreaterThan(10);
  for (const chunk of emitted) {
    expect(chunk.length).toBeLessThanOrEqual(420);
  }

  // Closed fenced code blocks and numbered lists do not leak raw syntax or stray "1."
  const mixed = new SpeechChunker();
  const mixedOut = [
    ...mixed.push('Here is the snippet:\n```ts\nconst a = 1.\n\nconst b = 2.\n```\n'),
    ...mixed.push('1. First item to remember.\n2. Second item with [docs](https://example.com/a_(b)).'),
    ...mixed.flush(),
  ].join(' ');
  expect(mixedOut).not.toContain('const a = 1');
  expect(mixedOut).not.toContain('I put the code in the chat for you.');
  expect(mixedOut).not.toMatch(/\b1\.\s/);
  expect(mixedOut).toContain('First item to remember');
  expect(mixedOut).toContain('docs');

  const split = splitSpeechChunks('First sentence here. Second sentence follows. Third sentence ends it.', 45);
  expect(split.every(c => c.length <= 45)).toBe(true);
});

test('hides Voice Mode trigger and Read Aloud when ttsReady is false', async ({ page }) => {
  await setupVoiceAssistantFixture(page, { speechReady: true, ttsReady: false });
  await page.goto('/');

  await expect(page.getByRole('button', { name: 'Dictate message', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Start voice mode', exact: true })).toHaveCount(0);

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('design sync');
  await expect(page.getByRole('button', { name: 'Read aloud', exact: true })).toHaveCount(0);
});

test('Voice Mode plays gentle thinking sound cue only on slower turns and stops cleanly when speaking starts', async ({
  page,
}) => {
  await installMockAudioAndMic(page, { playbackMs: 180 });
  await mockBrowserData(page, { connected: true });

  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const wavPayload = makeSyntheticWavBytes();
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>(resolve => {
    releaseTurn = resolve;
  });

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      const body = request.postData() ? request.postDataJSON() : undefined;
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
          ttsReady: true,
          ttsDefaultVoice: 'en_paul_neutral',
          ttsVoices: VOICES,
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/inference/transcribe') {
        return json({
          text: 'Check my schedule carefully',
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.2,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 15, cost: 0.0001 },
        });
      }
      if (path === '/api/inference/speak') {
        return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: wavPayload });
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
        return json({
          [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id),
        });
      }
      return json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  );

  // Hold the POST /api/background/jobs response briefly so thinking phase exceeds the 550ms onset delay
  await mockBackgroundApi(page, records, { answer: 'Your schedule looks clear tomorrow.' });
  await page.route('**/api/background/jobs', async route => {
    if (route.request().method() === 'POST') {
      await turnGate;
    }
    await route.fallback();
  });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Start voice mode', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Briand voice mode' });
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible();

  await page.waitForTimeout(250);
  await dialog.getByRole('button', { name: 'Send spoken turn', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Thinking…' })).toBeVisible();

  // Wait past the 550ms onset delay and confirm gentle low-register thinking tones started
  await expect
    .poll(() => page.evaluate(() => (window as any).__voiceAssistantTest.thinkingOscillators.length), { timeout: 2500 })
    .toBeGreaterThanOrEqual(2);

  // Release the turn; once speaking finishes and returns to Listening…, all oscillators are stopped
  releaseTurn();
  await expect(dialog.locator('.voice-caption-assistant')).toContainText('schedule looks clear');
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible({ timeout: 5000 });
  const allStopped = await page.evaluate(() =>
    (window as any).__voiceAssistantTest.thinkingOscillators.every((o: { stopped: boolean }) => o.stopped),
  );
  expect(allStopped).toBe(true);
});

test('Voice Mode streams live user caption while speaking and hands off directly to thinking on pause', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const state = { speaking: false };
    (window as any).__voiceModeStream = state;

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const track = {
            kind: 'audio',
            enabled: true,
            readyState: 'live',
            onended: null as (() => void) | null,
            stop() {
              this.readyState = 'ended';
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

    class StreamingVoiceModeAudioContext {
      state = 'running';
      sampleRate = 16000;
      currentTime = 1.0;
      destination = {};
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
      }
      createBuffer(_ch: number, len: number, sr: number) {
        return {
          duration: len / sr,
          length: len,
          numberOfChannels: 1,
          sampleRate: sr,
          getChannelData: () => new Float32Array(len),
        };
      }
      createBufferSource() {
        const node = {
          buffer: null as any,
          onended: null as (() => void) | null,
          connect() {},
          start() {
            setTimeout(() => node.onended?.(), 80);
          },
          stop() {},
        };
        return node;
      }
      createGain() {
        return {
          gain: {
            value: 0,
            setValueAtTime() {},
            linearRampToValueAtTime() {},
            exponentialRampToValueAtTime() {},
            cancelScheduledValues() {},
          },
          connect() {},
          disconnect() {},
        };
      }
      createBiquadFilter() {
        return { type: 'lowpass', frequency: { setValueAtTime() {} }, connect() {} };
      }
      createOscillator() {
        return { type: 'sine', onended: null, frequency: { setValueAtTime() {} }, connect() {}, start() {}, stop() {} };
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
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
          proc.onaudioprocess({ inputBuffer: { getChannelData: () => samples } });
        }, 120);
        return proc;
      }
      decodeAudioData() {
        return Promise.resolve({
          duration: 0.1,
          length: 1600,
          numberOfChannels: 1,
          sampleRate: 16000,
          getChannelData: () => new Float32Array(1600),
        });
      }
    }
    (window as any).AudioContext = StreamingVoiceModeAudioContext;
  });

  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const wavPayload = makeSyntheticWavBytes();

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
          speechReady: true,
          ttsReady: true,
          ttsDefaultVoice: 'en_paul_neutral',
          ttsVoices: VOICES,
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/inference/transcribe') {
        return json({
          text: 'How warm is Miami right now?',
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 14, cost: 0.0001 },
        });
      }
      if (path === '/api/inference/speak') {
        return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: wavPayload });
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
        return json({
          [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id),
        });
      }
      return json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  );
  await mockBackgroundApi(page, records, { requests, answer: 'Miami is around 80 degrees and sunny.' });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Start voice mode', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Briand voice mode' });
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible();

  // Start speaking -> switches to Hearing you… and populates user caption LIVE before pausing!
  await page.evaluate(() => {
    (window as any).__voiceModeStream.speaking = true;
  });
  await expect(dialog.getByRole('heading', { name: 'Hearing you…' })).toBeVisible({ timeout: 3000 });
  await expect(dialog.locator('.voice-caption-user')).toContainText('How warm is Miami right now?', { timeout: 4000 });

  // Pause -> hands-free auto-submits straight into assistant.turn and speaks reply!
  await page.evaluate(() => {
    (window as any).__voiceModeStream.speaking = false;
  });
  await expect(dialog.locator('.voice-caption-assistant')).toContainText('80 degrees and sunny', { timeout: 6000 });
  const jobSubmit = requests.find(r => r.path === '/api/background/jobs' && r.method === 'POST');
  expect(jobSubmit!.body.input.text).toBe('How warm is Miami right now?');
  expect(jobSubmit!.body.input.voiceMode).toBe(true);
});

test('VoiceAcknowledgementCoordinator skips fast turns, speaks varied context-aware cues, ignores plumbing, and caps follow-ups', async () => {
  // Status classification ignores internal plumbing and extracts trusted collection labels
  expect(classifyStatusLabel('Preparing request')).toBeNull();
  expect(classifyStatusLabel('Running safety checks')).toBeNull();
  expect(classifyStatusLabel('Thinking…')).toBeNull();
  expect(classifyStatusLabel('Searching the web')).toEqual({ category: 'web' });
  expect(classifyStatusLabel('Checking Calendar')).toEqual({ category: 'records', collection: 'Calendar' });
  expect(classifyStatusLabel('Saving to Stock Watchlists')).toEqual({
    category: 'saving',
    collection: 'Stock Watchlists',
  });
  expect(classifyStatusLabel('Analyzing results')).toEqual({ category: 'wrapping_up' });

  // Intent classification distinguishes live web, personal records, brainstorming, and quick trivia
  expect(classifyTranscriptIntent("What's the weather in Miami?").category).toBe('web');
  expect(classifyTranscriptIntent('What is on my calendar tomorrow?').category).toBe('records');
  expect(
    classifyTranscriptIntent("I'm going to Miami BitDevs tonight, what are some good topics I can think about?")
      .category,
  ).toBe('thinking');
  expect(classifyTranscriptIntent('What is the capital of France?').delayMs).toBeGreaterThanOrEqual(2000);

  // Picker never repeats the same phrase back-to-back
  const picker = new AckPhrasePicker(0);
  const firstWeb = picker.pick('web');
  const secondWeb = picker.pick('web');
  expect(firstWeb).not.toBe(secondWeb);
  expect(picker.pick('records', 'Calendar')).toContain('Calendar');

  // Coordinator stays completely silent when stopped before onset (fast turn)
  const fastSpoken: string[] = [];
  const fastCoord = new TurnAcknowledgementCoordinator({
    picker: new AckPhrasePicker(0),
    onSpeak: p => fastSpoken.push(p),
  });
  fastCoord.start("What's the weather in Miami?");
  fastCoord.stop();
  await new Promise(r => setTimeout(r, 900));
  expect(fastSpoken).toEqual([]);

  // Coordinator narrates live tool steps cleanly and enforces maxCuesPerTurn + spacing
  const liveSpoken: string[] = [];
  const liveCoord = new TurnAcknowledgementCoordinator({
    picker: new AckPhrasePicker(0),
    onSpeak: p => liveSpoken.push(p),
    statusDebounceMs: 30,
    followUpSpacingMs: 80,
    maxCuesPerTurn: 2,
  });
  liveCoord.start('Check my schedule');
  liveCoord.onStatus('Preparing request'); // ignored plumbing
  liveCoord.onStatus('Checking Calendar');
  await new Promise(r => setTimeout(r, 50));
  expect(liveSpoken.length).toBe(1);
  expect(liveSpoken[0]).toContain('Calendar');

  // Too soon -> suppressed by spacing
  liveCoord.onStatus('Analyzing results');
  await new Promise(r => setTimeout(r, 40));
  expect(liveSpoken.length).toBe(1);

  // After spacing window -> one calm wrap-up cue, then hard-capped at 2
  await new Promise(r => setTimeout(r, 60));
  liveCoord.onStatus('Analyzing results');
  await new Promise(r => setTimeout(r, 50));
  expect(liveSpoken.length).toBe(2);

  liveCoord.onStatus('Searching the web');
  await new Promise(r => setTimeout(r, 50));
  expect(liveSpoken.length).toBe(2);
  liveCoord.stop();
});

test('Voice Mode speaks an ephemeral acknowledgement during slow thinking without polluting captions or saved chat', async ({
  page,
}) => {
  await installMockAudioAndMic(page, { playbackMs: 120 });
  await mockBrowserData(page, { connected: true });

  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const speakBodies: Array<{ text: string; voice: string }> = [];
  const wavPayload = makeSyntheticWavBytes();
  let releaseTurn!: () => void;
  const turnGate = new Promise<void>(resolve => {
    releaseTurn = resolve;
  });

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const method = request.method();
      const body = request.postData() ? request.postDataJSON() : undefined;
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
          ttsReady: true,
          ttsDefaultVoice: 'en_paul_neutral',
          ttsVoices: VOICES,
        });
      }
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/inference/transcribe') {
        return json({
          text: "I'm going to Miami BitDevs tonight, what are some good topics I can think about?",
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 2.0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 20, cost: 0.0001 },
        });
      }
      if (path === '/api/inference/speak') {
        speakBodies.push({ text: body.text, voice: body.voice });
        return route.fulfill({ status: 200, contentType: 'audio/mpeg', body: wavPayload });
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
        return json({
          [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id),
        });
      }
      return json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  );

  await mockBackgroundApi(page, records, {
    answer: 'You could discuss silent payments, covenants, and Lightning liquidity.',
  });
  await page.route('**/api/background/jobs', async route => {
    if (route.request().method() === 'POST') {
      await turnGate;
    }
    await route.fallback();
  });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Start voice mode', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Briand voice mode' });
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible();

  await page.waitForTimeout(250);
  await dialog.getByRole('button', { name: 'Send spoken turn', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: 'Thinking…' })).toBeVisible();

  // Wait for the spoken acknowledgement during thinking
  await expect.poll(() => speakBodies.length, { timeout: 3000 }).toBeGreaterThanOrEqual(1);
  const ackPhrase = speakBodies[0].text;
  // Spoken acknowledgement stays in the muted detail line — NEVER in the assistant answer caption
  await expect(dialog.locator('.voice-mode-detail')).toContainText(ackPhrase);
  await expect(dialog.locator('.voice-caption-assistant')).toHaveCount(0);

  // Release the real turn -> Briand speaks the actual answer cleanly and returns to Listening…
  releaseTurn();
  await expect(dialog.locator('.voice-caption-assistant')).toContainText('silent payments, covenants', {
    timeout: 5000,
  });
  await expect(dialog.getByRole('heading', { name: 'Listening…' })).toBeVisible({ timeout: 5000 });
  expect(speakBodies.some(b => b.text.includes('silent payments'))).toBe(true);

  // Close Voice Mode and verify the saved chat message contains ONLY the real answer (never the ephemeral ack!)
  await dialog.getByRole('button', { name: 'End voice session', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('silent payments, covenants');
  await expect(page.locator('.message-assistant')).not.toContainText(ackPhrase);
});
