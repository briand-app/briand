import { isSafeInlineImageMime, isSafeInlineVideoMime } from './files-protocol.js';

export const MAX_ATTACHMENTS = 4;
export const MAX_ASSISTANT_ATTACHMENTS = 16;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_BACKGROUND_ATTACHMENT_BYTES = 12 * 1024 * 1024;
export const MAX_BACKGROUND_VIDEO_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 30 * 1024 * 1024;
export const MAX_ATTACHMENT_ANALYSIS_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENT_TEXT_CHARS = 20_000;
export const MAX_CODE_TEXT_ATTACHMENT_BYTES = 2 * 1024 * 1024;
export const ALLOWED_BACKGROUND_TEXT_MIMES = [
  'text/csv',
  'text/plain',
  'text/markdown',
  'text/calendar',
  'application/json',
] as const;
export type SupportedImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export type SupportedVideoMimeType = 'video/mp4' | 'video/webm';
export interface AttachmentAnalysisUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
}
interface AttachmentAnalysis {
  status: 'ready' | 'blocked' | 'unsupported' | 'failed';
  text?: string;
  coverage?: string;
  model?: string;
  usage?: AttachmentAnalysisUsage;
}
export interface AttachmentRef {
  recordId: string;
  filename: string;
  mimeType: string;
  size: number;
  sha256?: string;
  pendingSync?: boolean;
  analysis?: AttachmentAnalysis;
}
export function sniffImageMimeType(bytes: Uint8Array): SupportedImageMimeType | undefined {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 137 &&
    bytes[1] === 80 &&
    bytes[2] === 78 &&
    bytes[3] === 71 &&
    bytes[4] === 13 &&
    bytes[5] === 10 &&
    bytes[6] === 26 &&
    bytes[7] === 10
  )
    return 'image/png';
  if (bytes.byteLength >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 82 &&
    bytes[1] === 73 &&
    bytes[2] === 70 &&
    bytes[3] === 70 &&
    bytes[8] === 87 &&
    bytes[9] === 69 &&
    bytes[10] === 66 &&
    bytes[11] === 80
  )
    return 'image/webp';
  if (bytes.byteLength >= 6) {
    const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  return undefined;
}

const MP4_VIDEO_MAJOR_BRANDS = new Set([
  'isom',
  'iso2',
  'iso3',
  'iso4',
  'iso5',
  'iso6',
  'mp41',
  'mp42',
  'avc1',
  'mp4v',
  'M4V ',
  'f4v ',
  'dash',
  'msdh',
  'msix',
]);
const NON_VIDEO_ISOBMFF_MAJOR_BRANDS = new Set([
  'avif',
  'avis',
  'heic',
  'heix',
  'hevc',
  'hevx',
  'mif1',
  'msf1',
  'miaf',
  'M4A ',
  'M4B ',
  'M4P ',
]);
const MP4_VIDEO_COMPAT_BRANDS = new Set(['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'mp4v', 'M4V ']);

function readEbmlVint(
  bytes: Uint8Array,
  offset: number,
  maskLeadingBit: boolean,
): { value: number; length: number } | undefined {
  if (offset >= bytes.byteLength) return undefined;
  const first = bytes[offset];
  if (first === 0) return undefined;
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    length += 1;
    mask >>= 1;
  }
  if (length > 8 || offset + length > bytes.byteLength) return undefined;
  let value = maskLeadingBit ? first & (mask - 1) : first;
  let allOnes = maskLeadingBit && (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = bytes[offset + i];
    if (allOnes && byte !== 0xff) allOnes = false;
    value = value * 256 + byte;
  }
  if (maskLeadingBit && allOnes) return undefined;
  return Number.isSafeInteger(value) ? { value, length } : undefined;
}

function isMp4Video(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) return false;
  if (bytes[4] !== 0x66 || bytes[5] !== 0x74 || bytes[6] !== 0x79 || bytes[7] !== 0x70) return false;
  const boxSize = ((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3];
  if (boxSize < 16 || boxSize > bytes.byteLength || boxSize > 4096 || boxSize % 4 !== 0) return false;
  const majorBrand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  if (NON_VIDEO_ISOBMFF_MAJOR_BRANDS.has(majorBrand)) return false;
  if (MP4_VIDEO_MAJOR_BRANDS.has(majorBrand)) return true;
  for (let pos = 16; pos + 4 <= boxSize; pos += 4) {
    const compat = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    if (MP4_VIDEO_COMPAT_BRANDS.has(compat)) return true;
  }
  return false;
}

function isWebmVideo(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) return false;
  const headerSize = readEbmlVint(bytes, 4, true);
  if (!headerSize || headerSize.value <= 0 || headerSize.value > 4096) return false;
  const headerEnd = 4 + headerSize.length + headerSize.value;
  if (headerEnd > bytes.byteLength) return false;
  let pos = 4 + headerSize.length;
  while (pos < headerEnd) {
    const id = readEbmlVint(bytes, pos, false);
    if (!id || id.length > 4) return false;
    pos += id.length;
    const size = readEbmlVint(bytes, pos, true);
    if (!size) return false;
    pos += size.length;
    if (pos + size.value > headerEnd) return false;
    if (id.value === 0x4282) {
      return (
        size.value === 4 &&
        bytes[pos] === 0x77 &&
        bytes[pos + 1] === 0x65 &&
        bytes[pos + 2] === 0x62 &&
        bytes[pos + 3] === 0x6d
      );
    }
    pos += size.value;
  }
  return false;
}

/** Sniffs validated MP4 (`video/mp4`) or WebM (`video/webm`) video headers strictly from container magic bytes. */
export function sniffVideoMimeType(bytes: Uint8Array): SupportedVideoMimeType | undefined {
  if (isMp4Video(bytes)) return 'video/mp4';
  if (isWebmVideo(bytes)) return 'video/webm';
  return undefined;
}
export function attachmentFilename(value: unknown): string {
  const text = typeof value === 'string' ? (value.split(/[/\\]/).at(-1) ?? '') : '';
  const safe = text
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 200);
  return !safe || safe === '.' || safe === '..' ? 'attachment' : safe;
}
export function attachmentMimeType(value: unknown): string {
  const mime = typeof value === 'string' ? value.split(';', 1)[0].trim().toLowerCase() : '';
  return mime.length <= 200 && /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+*-]*$/.test(mime)
    ? mime
    : 'application/octet-stream';
}
/** Validates a UTF-8 plain-data text attachment for background DWN storage, returning its normalized safe MIME type. */
export function validateBackgroundTextAttachment(
  bytes: Uint8Array,
  claimedMime: string,
  filename: string,
): string | undefined {
  if (!bytes.byteLength || bytes.byteLength > MAX_BACKGROUND_ATTACHMENT_BYTES || bytes.includes(0)) return undefined;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const safeName = attachmentFilename(filename).toLowerCase();
  if (/\.(?:html?|xhtml|svg|m?js|cjs|jsx|tsx?|wasm|exe|bat|cmd|sh|ps1)$/i.test(safeName)) return undefined;
  const normalized = attachmentMimeType(claimedMime);
  if (
    [
      'text/html',
      'application/xhtml+xml',
      'image/svg+xml',
      'application/javascript',
      'text/javascript',
      'application/ecmascript',
    ].includes(normalized)
  )
    return undefined;
  const extMatch = /\.([a-z0-9]{1,10})$/.exec(safeName)?.[1];
  const byExt: Record<string, string> = {
    csv: 'text/csv',
    json: 'application/json',
    md: 'text/markdown',
    markdown: 'text/markdown',
    ics: 'text/calendar',
    txt: 'text/plain',
    tsv: 'text/plain',
  };
  const mapped = extMatch ? byExt[extMatch] : undefined;
  if (mapped) {
    if (
      normalized !== 'application/octet-stream' &&
      !(ALLOWED_BACKGROUND_TEXT_MIMES as readonly string[]).includes(normalized) &&
      normalized !== 'text/tab-separated-values' &&
      normalized !== 'text/x-markdown'
    ) {
      return undefined;
    }
    return mapped;
  }
  if ((ALLOWED_BACKGROUND_TEXT_MIMES as readonly string[]).includes(normalized)) return normalized;
  if (normalized === 'text/tab-separated-values') return 'text/plain';
  if (normalized === 'text/x-markdown') return 'text/markdown';
  return undefined;
}
export function isImageAttachment(mimeType: string): boolean {
  return isSafeInlineImageMime(attachmentMimeType(mimeType));
}
export function isVideoAttachment(mimeType: string): boolean {
  return isSafeInlineVideoMime(attachmentMimeType(mimeType));
}
export function isTextAttachment(mimeType: string, filename = '') {
  const mime = attachmentMimeType(mimeType);
  return (
    mime.startsWith('text/') ||
    [
      'application/json',
      'application/xml',
      'application/yaml',
      'application/x-yaml',
      'application/toml',
      'application/javascript',
    ].includes(mime) ||
    (mime === 'application/octet-stream' &&
      /\.(?:txt|md|markdown|csv|tsv|json|jsonl|log|yaml|yml|toml|ini|xml|css|js|jsx|ts|tsx|py|sh|sql)$/i.test(filename))
  );
}
export function validAttachmentId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9_-]+$/.test(value);
}
/** Deletion checks every recognizable reference, including malformed display
 * metadata, so a truncated UI projection cannot make a shared file look orphaned. */
export function attachmentRecordIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.flatMap(item =>
            item && typeof item === 'object' && validAttachmentId(item.recordId) ? [item.recordId] : [],
          ),
        ),
      ]
    : [];
}
export function sanitizeAttachmentAnalysisUsage(value: unknown): AttachmentAnalysisUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const nonNegInt = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 && Number.isSafeInteger(Math.floor(v))
      ? Math.floor(v)
      : undefined;
  const promptTokens = nonNegInt(raw.promptTokens);
  const completionTokens = nonNegInt(raw.completionTokens);
  const totalTokens = nonNegInt(raw.totalTokens);
  if (promptTokens === undefined || completionTokens === undefined || totalTokens === undefined) return undefined;
  const cachedPromptTokens = nonNegInt(raw.cachedPromptTokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(cachedPromptTokens !== undefined ? { cachedPromptTokens: Math.min(cachedPromptTokens, promptTokens) } : {}),
  };
}
function sanitizeSingleAttachmentRef(item: unknown): AttachmentRef | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const entry = item as Record<string, unknown>;
  if (
    !validAttachmentId(entry.recordId) ||
    typeof entry.filename !== 'string' ||
    typeof entry.mimeType !== 'string' ||
    typeof entry.size !== 'number' ||
    !Number.isSafeInteger(entry.size) ||
    entry.size < 0 ||
    entry.size > MAX_ATTACHMENT_BYTES
  )
    return undefined;
  const ref: AttachmentRef = {
    recordId: entry.recordId,
    filename: attachmentFilename(entry.filename),
    mimeType: attachmentMimeType(entry.mimeType),
    size: entry.size,
  };
  if (typeof entry.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(entry.sha256))
    ref.sha256 = entry.sha256.toLowerCase();
  if (typeof entry.pendingSync === 'boolean') ref.pendingSync = entry.pendingSync;
  if (entry.analysis && typeof entry.analysis === 'object' && !Array.isArray(entry.analysis)) {
    const analysis = entry.analysis as Record<string, unknown>;
    if (['ready', 'blocked', 'unsupported', 'failed'].includes(String(analysis.status))) {
      ref.analysis = { status: analysis.status as AttachmentAnalysis['status'] };
      if (analysis.status === 'ready' && typeof analysis.text === 'string')
        ref.analysis.text = analysis.text.slice(0, MAX_ATTACHMENT_TEXT_CHARS);
      if (typeof analysis.coverage === 'string') ref.analysis.coverage = analysis.coverage.slice(0, 500);
      if (typeof analysis.model === 'string') ref.analysis.model = analysis.model.slice(0, 200);
      const usage = sanitizeAttachmentAnalysisUsage(analysis.usage);
      if (usage) ref.analysis.usage = usage;
    }
  }
  return ref;
}

function sanitizeAttachmentRefsBounded(value: unknown, maxCount: number, maxScan?: number): AttachmentRef[] {
  if (!Array.isArray(value) || !value.length || maxCount <= 0) return [];
  const result: AttachmentRef[] = [];
  const seen = new Set<string>();
  let total = 0;
  const items = maxScan !== undefined ? value.slice(0, maxScan) : value;
  for (const item of items) {
    const ref = sanitizeSingleAttachmentRef(item);
    if (!ref || seen.has(ref.recordId) || total + ref.size > MAX_ATTACHMENTS_TOTAL_BYTES) continue;
    result.push(ref);
    seen.add(ref.recordId);
    total += ref.size;
    if (result.length >= maxCount) break;
  }
  return result;
}

/** Durable messages contain references and bounded analysis, never payloads,
 * object URLs, external URLs, or caller-selected DWN destinations. */
export function sanitizeAttachmentRefs(value: unknown): AttachmentRef[] {
  return sanitizeAttachmentRefsBounded(value, MAX_ATTACHMENTS, 20);
}

/** Sanitizes assistant/message attachments up to `MAX_ASSISTANT_ATTACHMENTS` (16)
 * without truncating files 5–16, while preserving the 30 MiB per-message aggregate cap. */
export function sanitizeAssistantAttachmentRefs(value: unknown, maxCount = MAX_ASSISTANT_ATTACHMENTS): AttachmentRef[] {
  const limit = Number.isFinite(maxCount) ? Math.max(0, Math.floor(maxCount)) : MAX_ASSISTANT_ATTACHMENTS;
  return sanitizeAttachmentRefsBounded(value, limit, Math.max(64, limit * 4));
}
export function validateAttachmentBatch(files: readonly { size: number }[]): void {
  if (files.length > MAX_ATTACHMENTS) throw new Error(`Attach at most ${MAX_ATTACHMENTS} files to a message.`);
  if (files.some(file => !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_ATTACHMENT_BYTES))
    throw new Error('Each attachment must be at most 25 MiB.');
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENTS_TOTAL_BYTES)
    throw new Error('Attachments must total at most 30 MiB per message.');
}
