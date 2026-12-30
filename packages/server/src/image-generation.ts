import type { SupportedImageMimeType } from '@briand/shared/attachments';
import { zeroUsage, type Usage } from './http-utils.js';

export const IMAGE_ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;
export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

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

/**
 * Confidential image-generation gate: Tinfoil does not currently qualify an image-generation
 * model under EHBP. Strictly fails closed with zero network call and zero OpenRouter fallback.
 */
export class TinfoilEhbpImageGenerator implements ImageGenerator {
  readonly model = 'unqualified-confidential-image-generation';

  async generate(_input: ImageGenerationRequest, context: { signal: AbortSignal }): Promise<ImageGenerationResult> {
    if (context.signal.aborted) {
      throw new ImageGenerationError('Image generation was cancelled.', 'cancelled', 408);
    }
    throw new ImageGenerationError(
      'Confidential image generation is not yet available through verified Tinfoil endpoints.',
      'unavailable',
      503,
    );
  }
}
