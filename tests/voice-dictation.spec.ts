import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi, mockStandardApiRoutes } from './background-api-mock';

async function installMockMic(page: Page, options: { denyPermission?: boolean; emitVoice?: boolean } = {}) {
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

  await mockStandardApiRoutes(page, records, {
    requests,
    status: { speechReady },
    onRoute: async ({ path, json }) => {
      if (path === '/api/inference/transcribe') {
        if (transcribeStatus !== 200) {
          await json(transcribeError ?? { error: 'Voice transcription failed.' }, transcribeStatus);
          return true;
        }
        await json({
          text: transcript,
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.2,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 18, cost: 0.0001 },
        });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ path, json }) => {
      await json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  });

  await mockBackgroundApi(page, records, {
    requests,
    answer: 'Here is a summary of your afternoon tasks.',
  });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  return { records, requests };
}

test('ChatGPT-style voice dictation records with live waveform, inserts into composer, and sends normally', async ({
  page,
}) => {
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

test('surfaces microphone permission denial clearly without losing draft and hides mic when speechReady is false', async ({
  page,
}) => {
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

test('hands-free dictation transcribes once on pause and auto-submits cleanly', async ({ page }) => {
  await page.addInitScript(() => {
    const state = { speaking: true };
    (window as any).__pauseVoice = state;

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
        view.setInt16(44 + i * 2, Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.4 * 0x7fff), true);
      }
      return new Uint8Array(buf);
    }

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: async () => {
          const track = {
            kind: 'audio',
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
        if (this.state === 'inactive') return;
        this.state = 'inactive';
        const wav = makeSyntheticWav();
        this.ondataavailable?.({ data: new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' }) });
        this.dispatchEvent(new Event('stop'));
      }
    }
    (window as any).MediaRecorder = MockMediaRecorder;

    class PauseMockAudioContext {
      state = 'running';
      sampleRate = 16000;
      resume() {
        return Promise.resolve();
      }
      close() {
        return Promise.resolve();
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
      decodeAudioData() {
        return Promise.reject(new Error('Use raw wav directly in mock'));
      }
    }
    (window as any).AudioContext = PauseMockAudioContext;
  });

  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];

  await mockStandardApiRoutes(page, records, {
    requests,
    status: { speechReady: true },
    onRoute: async ({ path, json }) => {
      if (path === '/api/inference/transcribe') {
        await json({
          text: 'What is the weather in Miami today?',
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: 1.0,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 15, cost: 0.0001 },
        });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ path, json }) => {
      await json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  });
  await mockBackgroundApi(page, records, {
    requests,
    answer: 'It is sunny and 78 degrees in Miami today.',
  });
  await page.route('**/api/background/session*', route => route.fulfill({ json: { ready: true, modules: [] } }));
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));

  await page.goto('/');
  await page.getByRole('button', { name: 'Dictate message', exact: true }).click();
  await expect(page.locator('.voice-waveform')).toBeVisible();
  // Speak past minSpeechMs (350ms), then pause -> single transcribe call and auto-submit!
  await page.waitForTimeout(550);
  expect(requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(0);
  await page.evaluate(() => {
    (window as any).__pauseVoice.speaking = false;
  });

  await expect(page.locator('.message-assistant')).toContainText('sunny and 78 degrees in Miami', { timeout: 6000 });
  expect(requests.filter(r => r.path === '/api/inference/transcribe')).toHaveLength(1);
});
