import type { Page } from '@playwright/test';
import { makeAccountOverview, mockBackgroundApi, mockStandardApiRoutes } from './background-api-mock';
import { mockBrowserData } from './browser-data-mock';

export const VOICES = [
  { id: 'en_paul_neutral', label: 'Paul', tone: 'Warm, natural', accent: 'US' },
  { id: 'gb_jane_neutral', label: 'Jane', tone: 'Clear, warm', accent: 'UK' },
];

/** Build a real short 0.1s 16kHz mono WAV payload so Web Audio decodeAudioData / playback works cleanly. */
export function makeSyntheticWavBytes(count = 1600, amplitude = 0.25): Buffer {
  const sampleRate = 16000;
  const dataBytes = count * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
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
    const sample = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude;
    buf.writeInt16LE(Math.round(sample * 0x7fff), 44 + i * 2);
  }
  return buf;
}

export interface VoiceAudioMockOptions {
  denyPermission?: boolean;
  emitVoice?: boolean;
  speaking?: boolean;
  playbackMs?: number;
  decodeAudio?: boolean;
  vad?: boolean;
}

export async function installVoiceAudioMock(page: Page, options: VoiceAudioMockOptions = {}) {
  const {
    denyPermission = false,
    emitVoice = true,
    speaking = false,
    playbackMs = 150,
    decodeAudio = true,
    vad = false,
  } = options;
  const wavBase64 = makeSyntheticWavBytes(6400, emitVoice ? 0.35 : 0).toString('base64');

  await page.addInitScript(
    ({ deny, initialSpeaking, playDelayMs, allowDecode, vadMode, wavB64 }) => {
      const stoppedTracks: string[] = [];
      const playedSources: number[] = [];
      const thinkingOscillators: Array<{ freq: number; stopped: boolean }> = [];
      let stoppedPlaybackCount = 0;
      const state = {
        stoppedTracks,
        playedSources,
        thinkingOscillators,
        recorderCount: 0,
        speaking: initialSpeaking,
        get stoppedPlaybackCount() {
          return stoppedPlaybackCount;
        },
      };
      (window as any).__voiceMock = state;

      const decodeWavBytes = () => Uint8Array.from(atob(wavB64), ch => ch.charCodeAt(0));
      const noop = () => {};

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: {
          getUserMedia: async () => {
            if (deny) throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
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
            return { getTracks: () => [track], getAudioTracks: () => [track] };
          },
        },
      });

      class MockMediaRecorder extends EventTarget {
        static isTypeSupported = (mime: string) => mime.includes('webm') || mime.includes('wav');
        state: 'inactive' | 'recording' = 'inactive';
        mimeType = 'audio/wav';
        ondataavailable: ((ev: { data: Blob }) => void) | null = null;
        start() {
          state.recorderCount++;
          this.state = 'recording';
        }
        stop() {
          if (this.state === 'inactive') return;
          this.state = 'inactive';
          this.ondataavailable?.({ data: new Blob([decodeWavBytes()], { type: 'audio/wav' }) });
          this.dispatchEvent(new Event('stop'));
        }
      }
      (window as any).MediaRecorder = MockMediaRecorder;

      class MockAudioContext {
        state = 'running';
        sampleRate = 16000;
        currentTime = 1.0;
        destination = {};
        resume = () => Promise.resolve();
        close = () => Promise.resolve();
        createGain = () => ({
          gain: {
            value: 0.02,
            setValueAtTime: noop,
            linearRampToValueAtTime: noop,
            exponentialRampToValueAtTime: noop,
            cancelScheduledValues: noop,
          },
          connect: noop,
        });
        createBiquadFilter = () => ({ type: 'lowpass', frequency: { setValueAtTime: noop }, connect: noop });
        createOscillator = () => {
          const entry = { freq: 0, stopped: false };
          return {
            type: 'sine',
            onended: null as (() => void) | null,
            frequency: {
              setValueAtTime: (f: number) => {
                entry.freq = f;
              },
            },
            connect: noop,
            start: () => thinkingOscillators.push(entry),
            stop: () => {
              entry.stopped = true;
            },
          };
        };
        createBuffer = (_ch: number, len: number, sr: number) => ({
          duration: len / sr,
          length: len,
          numberOfChannels: 1,
          sampleRate: sr,
          getChannelData: () => new Float32Array(len),
        });
        createBufferSource = () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const node = {
            buffer: null as any,
            onended: null as (() => void) | null,
            connect: noop,
            start() {
              const dur = node.buffer?.length <= 1 ? 1 : playDelayMs;
              if (dur > 1) playedSources.push(Date.now());
              timer = setTimeout(() => node.onended?.(), dur);
            },
            stop() {
              if (timer) clearTimeout(timer);
              stoppedPlaybackCount++;
            },
          };
          return node;
        };
        createMediaStreamSource = () => ({ connect: noop, disconnect: noop });
        createAnalyser = () => ({
          fftSize: vadMode ? 512 : 256,
          frequencyBinCount: vadMode ? 256 : 128,
          smoothingTimeConstant: vadMode ? 0.5 : 0.6,
          connect: noop,
          getByteTimeDomainData(arr: Uint8Array) {
            for (let i = 0; i < arr.length; i++) {
              arr[i] = state.speaking
                ? Math.round(128 + Math.sin(i * (vadMode ? 0.35 : 0.4)) * (vadMode ? 60 : 50))
                : 128;
            }
          },
          getByteFrequencyData(arr: Uint8Array) {
            arr.fill(0);
            if (state.speaking) {
              for (let i = 4; i < 60; i++) arr[i] = 180;
            }
          },
        });
        decodeAudioData(buf: ArrayBuffer) {
          if (!allowDecode) return Promise.reject(new Error('Use raw wav directly in mock'));
          const len = buf.byteLength > 4000 ? 6400 : 1600;
          const samples = Float32Array.from({ length: len }, (_, i) => Math.sin(i * 0.1) * 0.35);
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
    {
      deny: denyPermission,
      initialSpeaking: speaking,
      playDelayMs: playbackMs,
      allowDecode: decodeAudio,
      vadMode: vad,
      wavB64: wavBase64,
    },
  );
}

export async function setupVoiceFixture(
  page: Page,
  options: VoiceAudioMockOptions & {
    connected?: boolean;
    speechReady?: boolean;
    ttsReady?: boolean;
    transcript?: string;
    transcriptDuration?: number;
    transcribeStatus?: number;
    transcribeError?: { error: string; code?: string };
    answer?: string;
    holdTurnGate?: Promise<void>;
    onSpeak?: (body: { text: string; voice: string }) => void;
  } = {},
) {
  const {
    connected = true,
    speechReady = true,
    ttsReady,
    transcript = 'Summarize my tasks for this afternoon.',
    transcriptDuration = 1.2,
    transcribeStatus = 200,
    transcribeError,
    answer = 'Here is a summary of your afternoon tasks.',
    ...audioOptions
  } = options;

  await installVoiceAudioMock(page, audioOptions);
  await mockBrowserData(page, { connected });

  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const wavPayload = ttsReady ? makeSyntheticWavBytes() : undefined;

  await mockStandardApiRoutes(page, records, {
    requests,
    status: {
      speechReady,
      ...(ttsReady !== undefined ? { ttsReady } : {}),
      ...(ttsReady ? { ttsDefaultVoice: 'en_paul_neutral', ttsVoices: VOICES } : {}),
    },
    ...(ttsReady !== undefined
      ? {
          overview: makeAccountOverview({
            llmUsage: { from: null, to: null },
            workspace: { provisioned: true, provider: 'local', status: 'running', region: 'local' },
          }),
        }
      : {}),
    onRoute: async ({ route, path, body, json }) => {
      if (path === '/api/inference/transcribe') {
        if (transcribeStatus !== 200) {
          await json(transcribeError ?? { error: 'Voice transcription failed.' }, transcribeStatus);
          return true;
        }
        await json({
          text: transcript,
          model: 'mistralai/voxtral-mini-transcribe-3-0',
          durationSeconds: transcriptDuration,
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 20, cost: 0.0001 },
        });
        return true;
      }
      if (path === '/api/inference/speak') {
        options.onSpeak?.({ text: body.text, voice: body.voice });
        await route.fulfill({ status: 200, contentType: 'audio/mpeg', body: wavPayload ?? makeSyntheticWavBytes() });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ path, json }) => {
      await json({ error: `Unexpected endpoint ${path}` }, 500);
    },
  });

  await mockBackgroundApi(page, records, { requests, answer });
  if (options.holdTurnGate) {
    const gate = options.holdTurnGate;
    await page.route('**/api/background/jobs', async route => {
      if (route.request().method() === 'POST') await gate;
      await route.fallback();
    });
  }

  return { records, requests };
}
