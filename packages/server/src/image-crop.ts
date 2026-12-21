import sharp from 'sharp';
import { attachmentFilename } from '@briand/shared/attachments';

/** Normalized 0..1000 bounding box [ymin, xmin, ymax, xmax] framing a portrait photo. */
export interface PortraitBox {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}

export interface CroppedPortrait {
  bytes: Uint8Array;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
}

const MIN_NORM_SPAN = 40;
const MAX_NORM_SPAN = 850;
const MIN_NORM_RATIO = 0.18;
const MAX_NORM_RATIO = 3.5;
const MIN_PIXEL_DIM = 32;
const MIN_PIXEL_ASPECT = 0.3;
const MAX_PIXEL_ASPECT = 2.5;

export function isValidPortraitBox(value: unknown): value is PortraitBox {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  const { ymin, xmin, ymax, xmax } = candidate;
  if (
    typeof ymin !== 'number' ||
    !Number.isFinite(ymin) ||
    typeof xmin !== 'number' ||
    !Number.isFinite(xmin) ||
    typeof ymax !== 'number' ||
    !Number.isFinite(ymax) ||
    typeof xmax !== 'number' ||
    !Number.isFinite(xmax)
  ) {
    return false;
  }
  if (ymin < 0 || xmin < 0 || ymax > 1000 || xmax > 1000 || ymin >= ymax || xmin >= xmax) {
    return false;
  }
  const width = xmax - xmin;
  const height = ymax - ymin;
  if (width < MIN_NORM_SPAN || width > MAX_NORM_SPAN || height < MIN_NORM_SPAN || height > MAX_NORM_SPAN) {
    return false;
  }
  const ratio = width / height;
  return ratio >= MIN_NORM_RATIO && ratio <= MAX_NORM_RATIO;
}

export function portraitFilename(sourceFilename: string, documentType?: string): string {
  const safeSource = attachmentFilename(sourceFilename);
  const stem = safeSource.replace(/\.[^.]+$/, '') || 'identity-document';
  const suffix =
    documentType && /^[a-z0-9-]+$/i.test(documentType) ? `${documentType.toLowerCase()}-portrait` : 'portrait';
  const prefix = stem.toLowerCase().includes('portrait') ? stem : `${stem}-${suffix}`;
  return attachmentFilename(`${prefix.slice(0, 140)}.jpg`);
}

/**
 * Applies EXIF orientation before cropping the normalized 0..1000 portrait box
 * with modest padding, encoding a standalone JPEG suitable for DWN storage.
 */
export async function cropNormalizedPortrait(
  imageBytes: Uint8Array,
  box: PortraitBox,
  options: { padFraction?: number } = {},
): Promise<CroppedPortrait> {
  if (!isValidPortraitBox(box)) {
    throw new Error('Invalid normalized portrait bounding box.');
  }
  const rotated = await sharp(imageBytes).rotate().toBuffer({ resolveWithObject: true });
  const imgW = rotated.info.width;
  const imgH = rotated.info.height;
  if (!imgW || !imgH || imgW < MIN_PIXEL_DIM || imgH < MIN_PIXEL_DIM) {
    throw new Error('Source image is too small for portrait extraction.');
  }

  const rawLeft = Math.floor((box.xmin / 1000) * imgW);
  const rawTop = Math.floor((box.ymin / 1000) * imgH);
  const rawRight = Math.ceil((box.xmax / 1000) * imgW);
  const rawBottom = Math.ceil((box.ymax / 1000) * imgH);
  const rawWidth = Math.max(1, rawRight - rawLeft);
  const rawHeight = Math.max(1, rawBottom - rawTop);

  const padFraction =
    typeof options.padFraction === 'number' && Number.isFinite(options.padFraction)
      ? Math.max(0, Math.min(0.2, options.padFraction))
      : 0.05;
  const padX = Math.round(rawWidth * padFraction);
  const padY = Math.round(rawHeight * padFraction);

  const left = Math.max(0, rawLeft - padX);
  const top = Math.max(0, rawTop - padY);
  const right = Math.min(imgW, rawRight + padX);
  const bottom = Math.min(imgH, rawBottom + padY);
  const width = right - left;
  const height = bottom - top;

  if (width < MIN_PIXEL_DIM || height < MIN_PIXEL_DIM) {
    throw new Error('Cropped portrait region is smaller than the minimum supported dimensions.');
  }
  const aspect = width / height;
  if (aspect < MIN_PIXEL_ASPECT || aspect > MAX_PIXEL_ASPECT) {
    throw new Error('Cropped portrait region has an invalid aspect ratio.');
  }

  const cropped = await sharp(rotated.data)
    .extract({ left, top, width, height })
    .jpeg({ quality: 92, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });

  return {
    bytes: new Uint8Array(cropped.data),
    mimeType: 'image/jpeg',
    width: cropped.info.width,
    height: cropped.info.height,
  };
}
