import { EntitlementError } from './entitlement-ledger.js';
import { expandProtectedSecrets, redactProtectedSecrets } from './policy.js';

export const DEFAULT_TTS_MODEL = 'mistralai/voxtral-mini-tts-3-0';
export const DEFAULT_TTS_VOICE = 'en_paul_neutral';
export const MAX_TTS_CHARS = 4_000;
export const MAX_TTS_AUDIO_BYTES = 12 * 1024 * 1024;

const ENDPOINT = 'https://openrouter.ai/api/v1/audio/speech';
const FORMATS = new Set(['mp3', 'pcm'] as const);
const VOICE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_AUDIO_CONTENT_TYPE =
  /^audio\/(?:mpeg|mp3|pcm|wav|x-wav|ogg|webm|aac|mp4|flac)(?:\s*;\s*[a-z0-9_-]{1,32}=[a-z0-9._-]{1,64}){0,4}$/i;

export type SpeechOutputFormat = 'mp3' | 'pcm';

export interface SpeechVoiceOption {
  id: string;
  label: string;
  tone?: string;
  accent?: string;
}

export interface SpeechSynthesisInput {
  text: string;
  voice?: string;
  format?: SpeechOutputFormat;
  speed?: number;
}

export interface SpeechSynthesisResult {
  audio: ReadableStream<Uint8Array>;
  contentType: string;
  model: string;
  voice: string;
}

/** Provider seam so OpenRouter TTS can be swapped for attested Tinfoil EHBP
 * synthesis without changing routes, auth, metering, or browser playback. */
export interface SpeechSynthesisProvider {
  readonly model: string;
  readonly defaultVoice: string;
  readonly voices: readonly SpeechVoiceOption[];
  synthesize(
    input: SpeechSynthesisInput,
    options: { signal: AbortSignal },
  ): Promise<SpeechSynthesisResult>;
}

const VOXTRAL_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'en_paul_neutral', label: 'Paul', tone: 'Warm, natural', accent: 'US' },
  { id: 'en_paul_cheerful', label: 'Paul (Bright)', tone: 'Upbeat', accent: 'US' },
  { id: 'gb_oliver_neutral', label: 'Oliver', tone: 'Calm, crisp', accent: 'UK' },
  { id: 'gb_jane_neutral', label: 'Jane', tone: 'Clear, warm', accent: 'UK' },
  { id: 'gb_jane_confident', label: 'Jane (Confident)', tone: 'Assured', accent: 'UK' },
  { id: 'fr_marie_neutral', label: 'Marie', tone: 'Natural', accent: 'FR' },
];

const KOKORO_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'af_heart', label: 'Heart', tone: 'Warm, expressive', accent: 'US' },
  { id: 'af_bella', label: 'Bella', tone: 'Friendly', accent: 'US' },
  { id: 'af_sky', label: 'Sky', tone: 'Light, clear', accent: 'US' },
  { id: 'am_michael', label: 'Michael', tone: 'Calm, steady', accent: 'US' },
  { id: 'bf_emma', label: 'Emma', tone: 'Crisp', accent: 'UK' },
  { id: 'bm_george', label: 'George', tone: 'Measured', accent: 'UK' },
];

const ORPHEUS_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'tara', label: 'Tara', tone: 'Conversational', accent: 'US' },
  { id: 'leo', label: 'Leo', tone: 'Warm', accent: 'US' },
  { id: 'mia', label: 'Mia', tone: 'Bright', accent: 'US' },
  { id: 'dan', label: 'Dan', tone: 'Steady', accent: 'US' },
];

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export function modelSupportsSpeed(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.includes('kokoro') || lower.includes('orpheus') || lower.includes('csm') || lower.includes('gpt-4o');
}

export function resolveTtsVoiceCatalog(
  model: string,
  configuredDefaultVoice?: string,
): { voices: readonly SpeechVoiceOption[]; defaultVoice: string; enforceCatalog: boolean } {
  const lower = model.toLowerCase();
  const customDefault = configuredDefaultVoice?.trim();
  const base: readonly SpeechVoiceOption[] | undefined = lower.includes('voxtral')
    ? VOXTRAL_VOICES
    : lower.includes('kokoro')
      ? KOKORO_VOICES
      : lower.includes('orpheus')
        ? ORPHEUS_VOICES
        : undefined;

  if (base) {
    if (customDefault && VOICE_ID_PATTERN.test(customDefault)) {
      const hasPreset = base.some(v => v.id === customDefault);
      return {
        voices: hasPreset ? base : [{ id: customDefault, label: customDefault }, ...base],
        defaultVoice: customDefault,
        enforceCatalog: true,
      };
    }
    return { voices: base, defaultVoice: base[0].id, enforceCatalog: true };
  }

  const fallbackVoice = customDefault && VOICE_ID_PATTERN.test(customDefault) ? customDefault : DEFAULT_TTS_VOICE;
  return {
    voices: [{ id: fallbackVoice, label: fallbackVoice }],
    defaultVoice: fallbackVoice,
    enforceCatalog: false,
  };
}

export class SpeechSynthesisError extends Error {
  constructor(
    public code: 'invalid-input' | 'unsupported-voice' | 'unavailable' | 'cancelled',
    public status = code === 'cancelled' ? 408 : code === 'unavailable' ? 503 : 400,
  ) {
    super(
      code === 'cancelled'
        ? 'Voice playback was stopped.'
        : code === 'unavailable'
          ? 'Voice synthesis is temporarily unavailable. Please try again.'
          : code === 'unsupported-voice'
            ? 'Choose a supported Briand voice.'
            : `Provide speakable text of 1–${MAX_TTS_CHARS} characters.`,
    );
  }
}

export function validateSpeechSynthesisInput(
  input: SpeechSynthesisInput,
  options: {
    defaultVoice: string;
    allowedVoices?: ReadonlySet<string>;
    expandedSecrets?: readonly string[];
  },
): {
  text: string;
  voice: string;
  format: SpeechOutputFormat;
  speed?: number;
} {
  if (!isObject(input) || Object.keys(input).some(key => !['text', 'voice', 'format', 'speed'].includes(key))) {
    throw new SpeechSynthesisError('invalid-input');
  }
  if (typeof input.text !== 'string') {
    throw new SpeechSynthesisError('invalid-input');
  }
  const cleaned = input.text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  const redacted = redactProtectedSecrets(cleaned, options.expandedSecrets ?? []).trim();
  if (!redacted.length || redacted.length > MAX_TTS_CHARS) {
    throw new SpeechSynthesisError('invalid-input');
  }

  let format: SpeechOutputFormat = 'mp3';
  if (input.format !== undefined) {
    if (typeof input.format !== 'string' || !FORMATS.has(input.format as SpeechOutputFormat)) {
      throw new SpeechSynthesisError('invalid-input');
    }
    format = input.format as SpeechOutputFormat;
  }

  let voice = options.defaultVoice;
  if (input.voice !== undefined) {
    if (typeof input.voice !== 'string') throw new SpeechSynthesisError('unsupported-voice');
    const trimmed = input.voice.trim();
    if (trimmed) {
      if (!VOICE_ID_PATTERN.test(trimmed)) throw new SpeechSynthesisError('unsupported-voice');
      if (options.allowedVoices && !options.allowedVoices.has(trimmed)) {
        throw new SpeechSynthesisError('unsupported-voice');
      }
      voice = trimmed;
    }
  }

  let speed: number | undefined;
  if (input.speed !== undefined) {
    if (typeof input.speed !== 'number' || !Number.isFinite(input.speed) || input.speed < 0.25 || input.speed > 4) {
      throw new SpeechSynthesisError('invalid-input');
    }
    speed = Math.round(input.speed * 100) / 100;
  }

  return { text: redacted, voice, format, ...(speed !== undefined ? { speed } : {}) };
}

async function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void operation.catch(() => {});
    throw signal.reason;
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function boundedAudioStream(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  userSignal: AbortSignal,
  maxBytes: number,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let totalBytes = 0;
  let closed = false;
  const toSpeechError = (error: unknown) =>
    error instanceof SpeechSynthesisError
      ? error
      : new SpeechSynthesisError(userSignal.aborted ? 'cancelled' : 'unavailable');
  const cleanup = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', onAbort);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  };
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const onAbort = () => {
    try {
      streamController?.error(toSpeechError(signal.reason));
    } catch {}
    cleanup();
  };
  signal.addEventListener('abort', onAbort, { once: true });

  return new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      if (signal.aborted) onAbort();
    },
    async pull(controller) {
      try {
        const part = await abortable(reader.read(), signal);
        if (closed) return;
        if (part.done) {
          controller.close();
          cleanup();
          return;
        }
        totalBytes += part.value.byteLength;
        if (totalBytes > maxBytes) {
          const err = new SpeechSynthesisError('unavailable');
          controller.error(err);
          cleanup();
          return;
        }
        controller.enqueue(part.value);
      } catch (error) {
        if (!closed) {
          try {
            controller.error(toSpeechError(error));
          } catch {}
          cleanup();
        }
      }
    },
    cancel() {
      cleanup();
    },
  });
}

export interface OpenRouterSpeechSynthesizerOptions {
  apiKey: string;
  model?: string;
  defaultVoice?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  protectedValues?: readonly string[];
  endpoint?: string;
}

/** Transient text-to-speech via OpenRouter's /api/v1/audio/speech.
 * Streams audio bytes straight through RAM without logging or persistence. */
export class OpenRouterSpeechSynthesizer implements SpeechSynthesisProvider {
  readonly model: string;
  readonly defaultVoice: string;
  readonly voices: readonly SpeechVoiceOption[];
  private readonly allowedVoices?: ReadonlySet<string>;
  private readonly endpoint: string;
  private readonly expandedSecrets: string[];

  constructor(private readonly options: OpenRouterSpeechSynthesizerOptions) {
    this.model = options.model?.trim() || DEFAULT_TTS_MODEL;
    const catalog = resolveTtsVoiceCatalog(this.model, options.defaultVoice);
    this.voices = catalog.voices;
    this.defaultVoice = catalog.defaultVoice;
    this.allowedVoices = catalog.enforceCatalog ? new Set(catalog.voices.map(v => v.id)) : undefined;
    this.endpoint = options.endpoint || ENDPOINT;
    this.expandedSecrets = expandProtectedSecrets([options.apiKey, ...(options.protectedValues ?? [])]);
  }

  async synthesize(
    input: SpeechSynthesisInput,
    { signal: userSignal }: { signal: AbortSignal },
  ): Promise<SpeechSynthesisResult> {
    if (userSignal.aborted) throw new SpeechSynthesisError('cancelled');
    const validated = validateSpeechSynthesisInput(input, {
      defaultVoice: this.defaultVoice,
      allowedVoices: this.allowedVoices,
      expandedSecrets: this.expandedSecrets,
    });
    const signal = AbortSignal.any([userSignal, AbortSignal.timeout(this.options.timeoutMs ?? 30_000)]);

    try {
      if (!this.options.apiKey) throw new Error('No speech synthesis provider configured');
      signal.throwIfAborted();

      const payload: Record<string, unknown> = {
        model: this.model,
        input: validated.text,
        voice: validated.voice,
        response_format: validated.format,
        ...(validated.speed !== undefined && modelSupportsSpeed(this.model) ? { speed: validated.speed } : {}),
      };

      const response = await abortable(
        (this.options.fetch ?? fetch)(this.endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.options.apiKey}`,
            'X-Title': 'Briand voice assistant',
            'x-enbox-usage-purpose': 'speech',
          },
          body: JSON.stringify(payload),
        }),
        signal,
      );

      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
      const declaredLength = Number(response.headers.get('content-length'));
      if (
        !response.ok ||
        !response.body ||
        !contentType.startsWith('audio/') ||
        (Number.isFinite(declaredLength) && declaredLength > MAX_TTS_AUDIO_BYTES)
      ) {
        void response.body?.cancel().catch(() => {});
        throw new Error('Speech synthesis provider failed');
      }

      const rawContentType = response.headers.get('content-type')?.trim() ?? '';
      const fullContentType =
        rawContentType.length <= 128 && SAFE_AUDIO_CONTENT_TYPE.test(rawContentType)
          ? rawContentType
          : validated.format === 'pcm'
            ? 'audio/pcm'
            : 'audio/mpeg';
      return {
        audio: boundedAudioStream(response.body, signal, userSignal, MAX_TTS_AUDIO_BYTES),
        contentType: fullContentType,
        model: this.model,
        voice: validated.voice,
      };
    } catch (error) {
      if (error instanceof EntitlementError || error instanceof SpeechSynthesisError) throw error;
      throw new SpeechSynthesisError(userSignal.aborted ? 'cancelled' : 'unavailable');
    }
  }
}
