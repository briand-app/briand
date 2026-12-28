import { isRecord } from '@briand/shared/record-schema';
import { EntitlementError } from './entitlement-ledger.js';
import { maybeThrowTinfoilEntitlementError, type TinfoilEhbpTransport } from './inference.js';
import { boundedStream, postOpenRouter } from './openrouter-http.js';
import { expandProtectedSecrets, redactProtectedSecrets } from './policy.js';

export const DEFAULT_TTS_MODEL = 'mistralai/voxtral-mini-tts-3-0';
export const DEFAULT_TTS_VOICE = 'en_paul_neutral';
export const MAX_TTS_CHARS = 4_000;
export const MAX_TTS_AUDIO_BYTES = 12 * 1024 * 1024;

const ENDPOINT = 'https://openrouter.ai/api/v1/audio/speech';
const FORMATS = new Set(['mp3', 'pcm', 'wav'] as const);
const VOICE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_AUDIO_CONTENT_TYPE =
  /^audio\/(?:mpeg|mp3|pcm|wav|x-wav|ogg|webm|aac|mp4|flac)(?:\s*;\s*[a-z0-9_-]{1,32}=[a-z0-9._-]{1,64}){0,4}$/i;

export type SpeechOutputFormat = 'mp3' | 'pcm' | 'wav';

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
  synthesize(input: SpeechSynthesisInput, options: { signal: AbortSignal }): Promise<SpeechSynthesisResult>;
}

const VOXTRAL_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'en_paul_neutral', label: 'Paul', tone: 'Warm, natural', accent: 'US' },
  { id: 'en_paul_cheerful', label: 'Paul (Bright)', tone: 'Upbeat', accent: 'US' },
  { id: 'gb_oliver_neutral', label: 'Oliver', tone: 'Calm, crisp', accent: 'UK' },
  { id: 'gb_jane_neutral', label: 'Jane', tone: 'Clear, warm', accent: 'UK' },
  { id: 'gb_jane_confident', label: 'Jane (Confident)', tone: 'Assured', accent: 'UK' },
  { id: 'fr_marie_neutral', label: 'Marie', tone: 'Natural', accent: 'FR' },
];

const TINFOIL_VOXTRAL_TTS_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'neutral_female', label: 'Neutral Female' },
  { id: 'neutral_male', label: 'Neutral Male' },
  { id: 'casual_female', label: 'Casual Female' },
  { id: 'casual_male', label: 'Casual Male' },
  { id: 'cheerful_female', label: 'Cheerful Female' },
  { id: 'ar_male', label: 'Arabic Male' },
  { id: 'de_female', label: 'German Female' },
  { id: 'de_male', label: 'German Male' },
  { id: 'es_female', label: 'Spanish Female' },
  { id: 'es_male', label: 'Spanish Male' },
  { id: 'fr_female', label: 'French Female' },
  { id: 'fr_male', label: 'French Male' },
  { id: 'hi_female', label: 'Hindi Female' },
  { id: 'hi_male', label: 'Hindi Male' },
  { id: 'it_female', label: 'Italian Female' },
  { id: 'it_male', label: 'Italian Male' },
  { id: 'nl_female', label: 'Dutch Female' },
  { id: 'nl_male', label: 'Dutch Male' },
  { id: 'pt_female', label: 'Portuguese Female' },
  { id: 'pt_male', label: 'Portuguese Male' },
];

const TINFOIL_QWEN3_TTS_VOICES: readonly SpeechVoiceOption[] = [
  { id: 'serena', label: 'Serena' },
  { id: 'aiden', label: 'Aiden' },
  { id: 'dylan', label: 'Dylan' },
  { id: 'eric', label: 'Eric' },
  { id: 'ono_anna', label: 'Ono Anna' },
  { id: 'ryan', label: 'Ryan' },
  { id: 'sohee', label: 'Sohee' },
  { id: 'uncle_fu', label: 'Uncle Fu' },
  { id: 'vivian', label: 'Vivian' },
];

export function resolveTtsVoiceCatalog(
  model: string,
  configuredDefaultVoice?: string,
): { voices: readonly SpeechVoiceOption[]; defaultVoice: string; enforceCatalog: boolean } {
  const customDefault = configuredDefaultVoice?.trim();
  const validCustom = customDefault && VOICE_ID_PATTERN.test(customDefault) ? customDefault : undefined;
  const normalizedModel = model.trim().toLowerCase();
  if (normalizedModel === 'voxtral-tts') {
    const defaultVoice = validCustom ?? TINFOIL_VOXTRAL_TTS_VOICES[0].id;
    const voices =
      validCustom && !TINFOIL_VOXTRAL_TTS_VOICES.some(v => v.id === validCustom)
        ? [{ id: validCustom, label: validCustom }, ...TINFOIL_VOXTRAL_TTS_VOICES]
        : TINFOIL_VOXTRAL_TTS_VOICES;
    return { voices, defaultVoice, enforceCatalog: true };
  }
  if (normalizedModel === 'qwen3-tts') {
    const defaultVoice = validCustom ?? TINFOIL_QWEN3_TTS_VOICES[0].id;
    const voices =
      validCustom && !TINFOIL_QWEN3_TTS_VOICES.some(v => v.id === validCustom)
        ? [{ id: validCustom, label: validCustom }, ...TINFOIL_QWEN3_TTS_VOICES]
        : TINFOIL_QWEN3_TTS_VOICES;
    return { voices, defaultVoice, enforceCatalog: true };
  }
  if (normalizedModel.includes('voxtral')) {
    const defaultVoice = validCustom ?? VOXTRAL_VOICES[0].id;
    const voices =
      validCustom && !VOXTRAL_VOICES.some(v => v.id === validCustom)
        ? [{ id: validCustom, label: validCustom }, ...VOXTRAL_VOICES]
        : VOXTRAL_VOICES;
    return { voices, defaultVoice, enforceCatalog: true };
  }
  const fallbackVoice = validCustom ?? DEFAULT_TTS_VOICE;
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
  if (
    !isRecord(input) ||
    Object.keys(input).some(key => !['text', 'voice', 'format', 'speed'].includes(key)) ||
    typeof input.text !== 'string'
  ) {
    throw new SpeechSynthesisError('invalid-input');
  }
  const cleaned = input.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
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
      if (!VOICE_ID_PATTERN.test(trimmed) || (options.allowedVoices && !options.allowedVoices.has(trimmed))) {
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

      const response = await postOpenRouter({
        endpoint: this.endpoint,
        apiKey: this.options.apiKey,
        title: 'Briand voice assistant',
        purpose: 'speech',
        signal,
        fetch: this.options.fetch,
        body: {
          model: this.model,
          input: validated.text,
          voice: validated.voice,
          response_format: validated.format,
          ...(validated.speed !== undefined && !this.model.toLowerCase().includes('voxtral')
            ? { speed: validated.speed }
            : {}),
        },
      });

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
      const toSpeechError = (error: unknown) =>
        error instanceof SpeechSynthesisError
          ? error
          : new SpeechSynthesisError(userSignal.aborted ? 'cancelled' : 'unavailable');
      return {
        audio: boundedStream(response.body, signal, MAX_TTS_AUDIO_BYTES, toSpeechError),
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

export interface TinfoilEhbpSpeechSynthesizerOptions {
  transport: TinfoilEhbpTransport;
  model?: string;
  defaultVoice?: string;
  timeoutMs?: number;
  maxAudioBytes?: number;
  protectedValues?: readonly (string | undefined)[] | (() => readonly (string | undefined)[]);
}

/**
 * Confidential text-to-speech over verified Tinfoil EHBP `/v1/audio/speech`.
 * Streams audio bytes strictly through RAM with zero logging or OpenRouter fallback.
 */
export class TinfoilEhbpSpeechSynthesizer implements SpeechSynthesisProvider {
  readonly model: string;
  readonly defaultVoice: string;
  readonly voices: readonly SpeechVoiceOption[];
  private readonly allowedVoices?: ReadonlySet<string>;
  private readonly staticExpandedSecrets: string[];
  private readonly getProtectedValues?: () => readonly (string | undefined)[];
  private readonly maxAudioBytes: number;

  constructor(private readonly options: TinfoilEhbpSpeechSynthesizerOptions) {
    this.model = options.model?.trim() || options.transport.models.speechSynthesis;
    const catalog = resolveTtsVoiceCatalog(this.model, options.defaultVoice);
    this.voices = catalog.voices;
    this.defaultVoice = catalog.defaultVoice;
    this.allowedVoices = catalog.enforceCatalog ? new Set(catalog.voices.map(v => v.id)) : undefined;
    if (typeof options.protectedValues === 'function') {
      this.staticExpandedSecrets = [];
      this.getProtectedValues = options.protectedValues;
    } else {
      this.staticExpandedSecrets = expandProtectedSecrets(options.protectedValues ?? []);
    }
    this.maxAudioBytes =
      typeof options.maxAudioBytes === 'number' && Number.isFinite(options.maxAudioBytes) && options.maxAudioBytes > 0
        ? Math.min(MAX_TTS_AUDIO_BYTES, Math.floor(options.maxAudioBytes))
        : MAX_TTS_AUDIO_BYTES;
  }

  private resolveExpandedSecrets(): readonly string[] {
    return this.getProtectedValues ? expandProtectedSecrets(this.getProtectedValues()) : this.staticExpandedSecrets;
  }

  async synthesize(
    input: SpeechSynthesisInput,
    { signal: userSignal }: { signal: AbortSignal },
  ): Promise<SpeechSynthesisResult> {
    if (userSignal.aborted) throw new SpeechSynthesisError('cancelled');
    const validated = validateSpeechSynthesisInput(input, {
      defaultVoice: this.defaultVoice,
      allowedVoices: this.allowedVoices,
      expandedSecrets: this.resolveExpandedSecrets(),
    });
    const signal = AbortSignal.any([userSignal, AbortSignal.timeout(this.options.timeoutMs ?? 30_000)]);

    try {
      const explicitFormat = input.format !== undefined;
      const response = await this.options.transport.postJson(
        '/v1/audio/speech',
        {
          model: this.model,
          input: validated.text,
          voice: validated.voice,
          ...(explicitFormat ? { response_format: validated.format } : {}),
          ...(validated.speed !== undefined && !this.model.toLowerCase().includes('voxtral')
            ? { speed: validated.speed }
            : {}),
        },
        { signal },
      );

      if (!response.ok) {
        await maybeThrowTinfoilEntitlementError(response);
        void response.body?.cancel().catch(() => {});
        throw new Error('Confidential speech synthesis failed');
      }
      const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
      const declaredLength = Number(response.headers.get('content-length'));
      if (
        !response.body ||
        !contentType.startsWith('audio/') ||
        (Number.isFinite(declaredLength) && declaredLength > this.maxAudioBytes)
      ) {
        void response.body?.cancel().catch(() => {});
        throw new Error('Confidential speech synthesis failed');
      }
      const rawContentType = response.headers.get('content-type')?.trim() ?? '';
      const fullContentType =
        rawContentType.length <= 128 && SAFE_AUDIO_CONTENT_TYPE.test(rawContentType)
          ? rawContentType
          : !explicitFormat || validated.format === 'wav'
            ? 'audio/wav'
            : validated.format === 'pcm'
              ? 'audio/pcm'
              : 'audio/mpeg';
      const toSpeechError = (error: unknown) =>
        error instanceof SpeechSynthesisError
          ? error
          : new SpeechSynthesisError(userSignal.aborted ? 'cancelled' : 'unavailable');
      return {
        audio: boundedStream(response.body, signal, this.maxAudioBytes, toSpeechError),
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
