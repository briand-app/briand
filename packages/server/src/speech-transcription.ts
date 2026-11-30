import type { Usage } from './inference.js';
import { EntitlementError } from './entitlement-ledger.js';
import { expandProtectedSecrets, redactProtectedSecrets } from './policy.js';

export const DEFAULT_SPEECH_MODEL = 'mistralai/voxtral-mini-transcribe-3-0';
export const MAX_SPEECH_BYTES = 6 * 1024 * 1024;
export const MAX_TRANSCRIPT_CHARS = 24_000;

const ENDPOINT = 'https://openrouter.ai/api/v1/audio/transcriptions';
const MAX_RESPONSE_BYTES = 131_072;
const FORMATS = new Set(['wav', 'webm', 'mp4', 'm4a', 'ogg', 'mp3'] as const);
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

export type SpeechAudioFormat = 'wav' | 'webm' | 'mp4' | 'm4a' | 'ogg' | 'mp3';

export interface SpeechTranscriptionInput {
  audio: string;
  format: SpeechAudioFormat;
  language?: string;
}

export interface SpeechTranscriptionResult {
  text: string;
  model: string;
  durationSeconds?: number;
  usage: Usage;
}

/** Provider seam so OpenRouter can be swapped for attested Tinfoil EHBP
 * transcription without changing routes, auth, metering, or browser capture. */
export interface SpeechTranscriptionProvider {
  readonly model: string;
  transcribe(
    input: SpeechTranscriptionInput,
    options: { signal: AbortSignal },
  ): Promise<SpeechTranscriptionResult>;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const zero = (): Usage => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
const finite = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

function usageOf(value: unknown): Usage {
  if (!isObject(value)) return zero();
  const promptTokens = finite(value.prompt_tokens);
  const completionTokens = finite(value.completion_tokens);
  const totalTokens = finite(value.total_tokens) || promptTokens + completionTokens;
  const cost = typeof value.cost === 'number' && Number.isFinite(value.cost) && value.cost >= 0
    ? value.cost
    : undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cost !== undefined ? { cost } : {}),
  };
}

export class SpeechTranscriptionError extends Error {
  constructor(
    public code: 'invalid-input' | 'unsupported-media' | 'unavailable' | 'cancelled',
    public usage: Usage = zero(),
    public status = code === 'cancelled' ? 408 : code === 'unavailable' ? 503 : 400,
  ) {
    super(
      code === 'cancelled'
        ? 'Voice transcription was stopped.'
        : code === 'unavailable'
          ? 'Voice transcription is temporarily unavailable. Please try again.'
          : code === 'unsupported-media'
            ? 'Unsupported audio format. Record with wav, webm, mp4, m4a, ogg, or mp3.'
            : 'Provide a valid audio recording of at most 6 MiB.',
    );
  }
}

export function validateSpeechInput(input: SpeechTranscriptionInput): {
  bytes: Buffer;
  format: SpeechAudioFormat;
  language?: string;
} {
  if (!isObject(input) || Object.keys(input).some(key => !['audio', 'format', 'language'].includes(key))) {
    throw new SpeechTranscriptionError('invalid-input');
  }
  if (typeof input.format !== 'string' || !FORMATS.has(input.format as SpeechAudioFormat)) {
    throw new SpeechTranscriptionError('unsupported-media');
  }
  const format = input.format as SpeechAudioFormat;
  let language: string | undefined;
  if (input.language !== undefined) {
    if (typeof input.language !== 'string') throw new SpeechTranscriptionError('invalid-input');
    const trimmed = input.language.trim();
    if (trimmed) {
      if (!LANGUAGE_PATTERN.test(trimmed)) throw new SpeechTranscriptionError('invalid-input');
      language = trimmed;
    }
  }
  const maxBase64Length = Math.ceil(MAX_SPEECH_BYTES / 3) * 4;
  if (
    typeof input.audio !== 'string' ||
    !input.audio.length ||
    input.audio.length > maxBase64Length ||
    input.audio.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(input.audio)
  ) {
    throw new SpeechTranscriptionError('invalid-input');
  }
  const bytes = Buffer.from(input.audio, 'base64');
  if (!bytes.length || bytes.length > MAX_SPEECH_BYTES || bytes.toString('base64') !== input.audio) {
    throw new SpeechTranscriptionError('invalid-input');
  }

  let matches = false;
  if (format === 'wav') {
    matches =
      bytes.length >= 44 &&
      bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WAVE';
  } else if (format === 'webm') {
    matches =
      bytes.length >= 8 &&
      bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) &&
      bytes.subarray(4, Math.min(bytes.length, 4096)).includes(Buffer.from('webm'));
  } else if (format === 'mp4' || format === 'm4a') {
    matches =
      bytes.length >= 16 &&
      bytes.toString('ascii', 4, 8) === 'ftyp' &&
      bytes.readUInt32BE(0) >= 16 &&
      bytes.readUInt32BE(0) <= bytes.length;
  } else if (format === 'ogg') {
    matches = bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'OggS';
  } else if (format === 'mp3') {
    matches =
      bytes.length >= 4 &&
      (bytes.toString('ascii', 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0));
  }
  if (!matches) throw new SpeechTranscriptionError('invalid-input');

  return { bytes, format, ...(language ? { language } : {}) };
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

async function readJsonResponse(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error('Missing transcription response body');
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    throw new Error('Oversized transcription response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      const part = await abortable(reader.read(), signal);
      bytes += part.value?.byteLength || 0;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('Oversized transcription response');
      text += decoder.decode(part.value, { stream: !part.done });
      if (part.done) break;
    }
    return JSON.parse(text);
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}

function sanitizeTranscript(raw: string, expandedSecrets: readonly string[]): string {
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  const redacted = expandedSecrets.length ? redactProtectedSecrets(cleaned, expandedSecrets) : cleaned;
  return redacted.length > MAX_TRANSCRIPT_CHARS ? redacted.slice(0, MAX_TRANSCRIPT_CHARS) : redacted;
}

export interface OpenRouterSpeechTranscriberOptions {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  protectedValues?: readonly string[];
  endpoint?: string;
}

/** Transient speech-to-text via OpenRouter's /api/v1/audio/transcriptions.
 * Audio bytes remain strictly in RAM and are never logged or persisted. */
export class OpenRouterSpeechTranscriber implements SpeechTranscriptionProvider {
  readonly model: string;
  private readonly endpoint: string;
  private readonly expandedSecrets: string[];

  constructor(private readonly options: OpenRouterSpeechTranscriberOptions) {
    this.model = options.model?.trim() || DEFAULT_SPEECH_MODEL;
    this.endpoint = options.endpoint || ENDPOINT;
    this.expandedSecrets = expandProtectedSecrets([options.apiKey, ...(options.protectedValues ?? [])]);
  }

  async transcribe(
    input: SpeechTranscriptionInput,
    { signal: userSignal }: { signal: AbortSignal },
  ): Promise<SpeechTranscriptionResult> {
    if (userSignal.aborted) throw new SpeechTranscriptionError('cancelled');
    const validated = validateSpeechInput(input);
    const signal = AbortSignal.any([userSignal, AbortSignal.timeout(this.options.timeoutMs ?? 30_000)]);
    let usage = zero();

    try {
      if (!this.options.apiKey) throw new Error('No speech transcription provider configured');
      signal.throwIfAborted();

      const providerFormat = validated.format === 'mp4' ? 'm4a' : validated.format;
      const payload: Record<string, unknown> = {
        model: this.model,
        input_audio: {
          data: input.audio,
          format: providerFormat,
        },
        ...(validated.language ? { language: validated.language.split('-')[0] } : {}),
      };

      const response = await abortable(
        (this.options.fetch ?? fetch)(this.endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.options.apiKey}`,
            'X-Title': 'Briand speech dictation',
            'x-enbox-usage-purpose': 'speech',
          },
          body: JSON.stringify(payload),
        }),
        signal,
      );

      const body = await readJsonResponse(response, signal);
      signal.throwIfAborted();

      if (!isObject(body)) throw new Error('Invalid transcription response');
      usage = usageOf(body.usage);
      if (!response.ok || body.error || typeof body.text !== 'string') {
        throw new Error('Transcription provider failed');
      }

      const text = sanitizeTranscript(body.text, this.expandedSecrets);
      const secondsRaw = isObject(body.usage) ? body.usage.seconds : undefined;
      const durationSeconds =
        typeof secondsRaw === 'number' && Number.isFinite(secondsRaw) && secondsRaw >= 0
          ? secondsRaw
          : undefined;
      const actualModel =
        typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 200) : this.model;

      return {
        text,
        model: actualModel,
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        usage,
      };
    } catch (error) {
      if (error instanceof EntitlementError || error instanceof SpeechTranscriptionError) throw error;
      throw new SpeechTranscriptionError(userSignal.aborted ? 'cancelled' : 'unavailable', usage);
    }
  }
}
