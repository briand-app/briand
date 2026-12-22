import {
  MAX_ATTACHMENT_ANALYSIS_BYTES,
  MAX_BACKGROUND_ATTACHMENT_BYTES,
  sniffImageMimeType,
  type SupportedImageMimeType,
} from '@briand/shared/attachments';
import { EntitlementError } from './entitlement-ledger.js';
import { addUsage, type Usage } from './inference.js';
import { SafetyClassifierError, type SafetyChecker } from './safety-classifier.js';

export const DEFAULT_IMAGE_MODEL = 'google/gemini-3.1-flash-image';
export const IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_PROMPT_CHARS = 4000;
const MAX_IMAGE_RESPONSE_BYTES = 20 * 1024 * 1024;
const DATA_IMAGE_URI_PATTERN = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i;
const INLINE_DATA_IMAGE_PATTERN = /data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=]+)/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const zeroUsage = (): Usage => ({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
const finite = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
const usageOf = (value: unknown): Usage => {
  if (!isRecord(value)) return zeroUsage();
  const promptTokens = finite(value.prompt_tokens);
  const completionTokens = finite(value.completion_tokens);
  const totalTokens = finite(value.total_tokens) || promptTokens + completionTokens;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(typeof value.cost === 'number' && Number.isFinite(value.cost) && value.cost >= 0 ? { cost: value.cost } : {}),
  };
};

export interface ImageGenerationRequest {
  prompt: string;
  aspectRatio?: ImageAspectRatio;
  referenceImage?: { mimeType: 'image/png' | 'image/jpeg' | 'image/webp'; data: string };
}

export interface ImageGenerationResult {
  bytes: Uint8Array;
  mimeType: SupportedImageMimeType;
  model: string;
  caption?: string;
  usage: Usage;
}

export interface ImageGenerator {
  readonly model: string;
  generate(input: ImageGenerationRequest, context: { signal: AbortSignal }): Promise<ImageGenerationResult>;
}

export type ImageGenerationErrorCode = 'invalid-input' | 'policy-blocked' | 'unavailable' | 'cancelled';

export class ImageGenerationError extends Error {
  constructor(
    message: string,
    public readonly code: ImageGenerationErrorCode = 'unavailable',
    public readonly status = code === 'cancelled'
      ? 408
      : code === 'policy-blocked'
        ? 403
        : code === 'invalid-input'
          ? 400
          : 502,
    public readonly usage: Usage = zeroUsage(),
  ) {
    super(message);
    this.name = 'ImageGenerationError';
  }
}

export interface OpenRouterImageGeneratorOptions {
  apiKey: string;
  model?: string;
  fetch?: typeof fetch;
  safety?: SafetyChecker;
  timeoutMs?: number;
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

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<Record<string, unknown>> {
  if (!response.body) throw new Error('Missing image generation response.');
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_RESPONSE_BYTES) {
    void response.body.cancel().catch(() => {});
    throw new Error('Image generation response exceeded size limit.');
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
      bytes += part.value?.byteLength ?? 0;
      if (bytes > MAX_IMAGE_RESPONSE_BYTES) throw new Error('Image generation response exceeded size limit.');
      text += decoder.decode(part.value, { stream: !part.done });
      if (part.done) break;
    }
    const parsed = JSON.parse(text);
    if (!isRecord(parsed)) throw new Error('Invalid image generation response.');
    return parsed;
  } finally {
    signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
}

function decodeBase64DataUrlOrRaw(value: string): string | undefined {
  const clean = value.trim();
  const match = DATA_IMAGE_URI_PATTERN.exec(clean);
  if (match) return match[1].replace(/\s+/g, '');
  return undefined;
}

function extractGeneratedPayload(message: Record<string, unknown>): { base64?: string; caption?: string } {
  let base64: string | undefined;
  const captions: string[] = [];

  if (Array.isArray(message.images)) {
    for (const item of message.images) {
      if (typeof item === 'string') {
        base64 = decodeBase64DataUrlOrRaw(item);
        if (base64) break;
        continue;
      }
      if (!isRecord(item)) continue;
      const urlCandidate =
        (isRecord(item.image_url) && typeof item.image_url.url === 'string' && item.image_url.url) ||
        (isRecord(item.imageUrl) && typeof item.imageUrl.url === 'string' && item.imageUrl.url) ||
        (typeof item.url === 'string' ? item.url : undefined);
      if (urlCandidate) {
        base64 = decodeBase64DataUrlOrRaw(urlCandidate);
        if (base64) break;
      }
      if (typeof item.b64_json === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(item.b64_json)) {
        base64 = item.b64_json.replace(/\s+/g, '');
        break;
      }
    }
  }

  if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (typeof part === 'string') {
        if (part.trim()) captions.push(part.trim());
        continue;
      }
      if (!isRecord(part)) continue;
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        captions.push(part.text.trim());
        continue;
      }
      if (!base64) {
        const urlCandidate =
          (isRecord(part.image_url) && typeof part.image_url.url === 'string' && part.image_url.url) ||
          (isRecord(part.imageUrl) && typeof part.imageUrl.url === 'string' && part.imageUrl.url) ||
          (typeof part.url === 'string' ? part.url : undefined);
        if (urlCandidate) {
          base64 = decodeBase64DataUrlOrRaw(urlCandidate);
          if (base64) continue;
        }
        const inline = isRecord(part.inline_data)
          ? part.inline_data
          : isRecord(part.inlineData)
            ? part.inlineData
            : undefined;
        if (inline && typeof inline.data === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(inline.data)) {
          base64 = inline.data.replace(/\s+/g, '');
        }
      }
    }
  } else if (typeof message.content === 'string' && message.content.trim()) {
    const inlineMatch = !base64 ? INLINE_DATA_IMAGE_PATTERN.exec(message.content) : null;
    if (inlineMatch) {
      base64 = inlineMatch[1];
    } else {
      captions.push(message.content.trim());
    }
  }

  const caption = captions.join(' ').trim().slice(0, 500) || undefined;
  return { ...(base64 ? { base64 } : {}), ...(caption ? { caption } : {}) };
}

/**
 * Generates an image via OpenRouter Chat Completions (`modalities: ['image', 'text']`)
 * through the metered fetch pipeline, returning validated image bytes only.
 */
export class OpenRouterImageGenerator implements ImageGenerator {
  readonly model: string;
  private readonly protectedValues: string[];

  constructor(private readonly options: OpenRouterImageGeneratorOptions) {
    this.model = options.model || DEFAULT_IMAGE_MODEL;
    this.protectedValues =
      options.apiKey.length >= 16
        ? [options.apiKey, Buffer.from(options.apiKey).toString('base64'), Buffer.from(options.apiKey).toString('hex')]
        : [];
  }

  async generate(
    input: ImageGenerationRequest,
    { signal: userSignal }: { signal: AbortSignal },
  ): Promise<ImageGenerationResult> {
    let usage = zeroUsage();
    if (userSignal.aborted) {
      throw new ImageGenerationError('Image generation was cancelled.', 'cancelled', 408, usage);
    }
    const prompt = typeof input?.prompt === 'string' ? input.prompt.trim() : '';
    if (!prompt || prompt.length > MAX_PROMPT_CHARS) {
      throw new ImageGenerationError(
        `Provide an image prompt of at most ${MAX_PROMPT_CHARS} characters.`,
        'invalid-input',
        400,
        usage,
      );
    }
    if (input.aspectRatio !== undefined && !IMAGE_ASPECT_RATIOS.includes(input.aspectRatio)) {
      throw new ImageGenerationError('Unsupported image aspect ratio.', 'invalid-input', 400, usage);
    }
    if (input.referenceImage !== undefined) {
      const ref = input.referenceImage;
      if (
        !isRecord(ref) ||
        !['image/png', 'image/jpeg', 'image/webp'].includes(ref.mimeType) ||
        typeof ref.data !== 'string' ||
        !ref.data.length ||
        ref.data.length > Math.ceil(MAX_ATTACHMENT_ANALYSIS_BYTES / 3) * 4 + 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(ref.data)
      ) {
        throw new ImageGenerationError(
          'Reference image must be a valid PNG, JPEG, or WebP attachment.',
          'invalid-input',
          400,
          usage,
        );
      }
      const refBytes = Buffer.from(ref.data, 'base64');
      if (
        !refBytes.length ||
        refBytes.length > MAX_ATTACHMENT_ANALYSIS_BYTES ||
        sniffImageMimeType(refBytes) !== ref.mimeType
      ) {
        throw new ImageGenerationError(
          'Reference image bytes do not match a supported image format.',
          'invalid-input',
          400,
          usage,
        );
      }
    }

    const hasSecret = (text: string) => this.protectedValues.some(secret => text.includes(secret));
    if (hasSecret(prompt)) {
      throw new ImageGenerationError(
        'This image prompt was blocked by hosted safety checks.',
        'policy-blocked',
        403,
        usage,
      );
    }

    const signal = AbortSignal.any([userSignal, AbortSignal.timeout(this.options.timeoutMs ?? 90_000)]);

    try {
      if (this.options.safety) {
        try {
          const decision = await abortable(
            this.options.safety.check({
              stage: 'input',
              intent: 'generate_image',
              content: { request: prompt },
              signal,
            }),
            signal,
          );
          usage = addUsage(usage, decision.usage);
          if (!decision.allowed) {
            throw new ImageGenerationError(
              'That image request did not pass the hosted safety policy.',
              'policy-blocked',
              403,
              usage,
            );
          }
        } catch (error) {
          if (error instanceof ImageGenerationError || error instanceof EntitlementError) throw error;
          if (error instanceof SafetyClassifierError) {
            usage = addUsage(usage, error.usage);
          }
          throw new ImageGenerationError(
            'Safety checks are unavailable right now. Please try again.',
            'unavailable',
            503,
            usage,
          );
        }
      }

      if (!this.options.apiKey) {
        throw new ImageGenerationError('Image generation is not configured.', 'unavailable', 503, usage);
      }
      signal.throwIfAborted();

      const messageContent = input.referenceImage
        ? [
            { type: 'text', text: prompt },
            {
              type: 'image_url',
              image_url: { url: `data:${input.referenceImage.mimeType};base64,${input.referenceImage.data}` },
            },
          ]
        : prompt;

      const response = await abortable(
        (this.options.fetch ?? fetch)(ENDPOINT, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.options.apiKey}`,
            'X-Title': 'Briand image generation',
            'x-enbox-usage-purpose': 'media',
          },
          body: JSON.stringify({
            model: this.model,
            modalities: ['image', 'text'],
            stream: false,
            ...(input.aspectRatio ? { image_config: { aspect_ratio: input.aspectRatio } } : {}),
            messages: [{ role: 'user', content: messageContent }],
          }),
        }),
        signal,
      );

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 402 || response.status === 429) {
          throw new ImageGenerationError(
            'Image generation quota or rate limit was reached. Please try again shortly.',
            'unavailable',
            response.status,
            usage,
          );
        }
        throw new ImageGenerationError(
          'The image provider could not generate an image right now.',
          'unavailable',
          502,
          usage,
        );
      }

      const body = await readBoundedJson(response, signal);
      usage = addUsage(usage, usageOf(body.usage));
      signal.throwIfAborted();

      if (body.error) {
        throw new ImageGenerationError('The image provider returned an error.', 'unavailable', 502, usage);
      }

      const choice = Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0] : undefined;
      if (choice?.finish_reason === 'content_filter') {
        throw new ImageGenerationError(
          'The image request was filtered by the provider safety policy.',
          'policy-blocked',
          403,
          usage,
        );
      }
      const assistantMessage = choice && isRecord(choice.message) ? choice.message : undefined;
      if (!assistantMessage || assistantMessage.refusal) {
        throw new ImageGenerationError(
          assistantMessage?.refusal
            ? 'The image provider declined to generate that image.'
            : 'The image provider returned no image.',
          assistantMessage?.refusal ? 'policy-blocked' : 'unavailable',
          assistantMessage?.refusal ? 403 : 502,
          usage,
        );
      }

      const extracted = extractGeneratedPayload(assistantMessage);
      if (!extracted.base64) {
        throw new ImageGenerationError('The provider did not return an image attachment.', 'unavailable', 502, usage);
      }
      const decoded = Buffer.from(extracted.base64, 'base64');
      if (!decoded.byteLength || decoded.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES) {
        throw new ImageGenerationError(
          'The generated image exceeded the supported size limit.',
          'unavailable',
          502,
          usage,
        );
      }
      const detectedMime = sniffImageMimeType(decoded);
      if (!detectedMime) {
        throw new ImageGenerationError('The provider returned invalid image bytes.', 'unavailable', 502, usage);
      }

      const safeCaption = extracted.caption && !hasSecret(extracted.caption) ? extracted.caption : undefined;
      return {
        bytes: new Uint8Array(decoded),
        mimeType: detectedMime,
        model: typeof body.model === 'string' && body.model ? body.model : this.model,
        ...(safeCaption ? { caption: safeCaption } : {}),
        usage,
      };
    } catch (error) {
      if (error instanceof ImageGenerationError || error instanceof EntitlementError) throw error;
      if (userSignal.aborted) {
        throw new ImageGenerationError('Image generation was cancelled.', 'cancelled', 408, usage);
      }
      throw new ImageGenerationError(
        'Image generation could not complete. Please try again.',
        'unavailable',
        503,
        usage,
      );
    }
  }
}
