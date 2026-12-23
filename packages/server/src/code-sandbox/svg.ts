import sharp from 'sharp';
import { sniffImageMimeType } from '@briand/shared/attachments';
import { MAX_CHART_DIMENSION, MAX_OUTPUT_FILE_BYTES, MAX_SVG_BYTES } from './types.js';

/** Validates generated or user-crafted SVG markup before passing it to libvips/sharp. */
export function sanitizeSvgForRaster(rawSvg: string): string {
  if (typeof rawSvg !== 'string' || !rawSvg.trim()) {
    throw new Error('SVG chart markup cannot be empty.');
  }
  if (Buffer.byteLength(rawSvg, 'utf8') > MAX_SVG_BYTES) {
    throw new Error('SVG chart markup exceeds the 512 KiB limit.');
  }
  const clean = rawSvg.trim();
  if (!/<svg\b/i.test(clean) || !/<\/svg>\s*$/i.test(clean)) {
    throw new Error('Chart markup must be a complete <svg>...</svg> document.');
  }
  const forbidden: Array<[RegExp, string]> = [
    [/<!doctype\b/i, 'DOCTYPE declarations are not allowed in SVGs.'],
    [/<!entity\b/i, 'XML entities are not allowed in SVGs.'],
    [/<script\b/i, 'Scripts are not allowed in SVGs.'],
    [/<foreignobject\b/i, 'foreignObject elements are not allowed in SVGs.'],
    [/\bon[a-z]+\s*=/i, 'Event handlers are not allowed in SVGs.'],
    [/javascript\s*:/i, 'javascript: URLs are not allowed in SVGs.'],
    [/data\s*:\s*text\/html/i, 'Embedded HTML URLs are not allowed in SVGs.'],
    [/(?:xlink:)?href\s*=\s*["']\s*(?:https?:|file:|ftp:|\/\/)/i, 'External href URLs are not allowed in SVGs.'],
    [/url\(\s*["']?\s*(?:https?:|file:|ftp:|\/\/)/i, 'External CSS url() references are not allowed in SVGs.'],
    [/<image\b/i, 'External or embedded <image> elements are not allowed in chart SVGs.'],
  ];
  for (const [pattern, reason] of forbidden) {
    if (pattern.test(clean)) throw new Error(reason);
  }
  return clean;
}

export async function rasterizeSvgToPng(svg: string): Promise<{ bytes: Buffer; width: number; height: number }> {
  const clean = sanitizeSvgForRaster(svg);
  const pngBytes = await sharp(Buffer.from(clean, 'utf8'), {
    density: 144,
    limitInputPixels: MAX_CHART_DIMENSION * MAX_CHART_DIMENSION,
  })
    .png({ compressionLevel: 9 })
    .toBuffer();

  if (!pngBytes.byteLength || pngBytes.byteLength > MAX_OUTPUT_FILE_BYTES) {
    throw new Error('Rasterized chart PNG exceeds size bounds.');
  }
  if (sniffImageMimeType(pngBytes) !== 'image/png') {
    throw new Error('Chart rasterization did not produce a valid PNG image.');
  }
  const meta = await sharp(pngBytes).metadata();
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  if (!width || !height || width > MAX_CHART_DIMENSION || height > MAX_CHART_DIMENSION) {
    throw new Error('Rasterized chart dimensions exceed bounds.');
  }
  return { bytes: pngBytes, width, height };
}
