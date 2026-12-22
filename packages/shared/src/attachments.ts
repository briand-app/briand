export const MAX_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_BACKGROUND_ATTACHMENT_BYTES = 12 * 1024 * 1024;
export const MAX_ATTACHMENTS_TOTAL_BYTES = 30 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = MAX_ATTACHMENTS_TOTAL_BYTES;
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
export interface AttachmentAnalysis {
  status: 'ready' | 'blocked' | 'unsupported' | 'failed';
  text?: string;
  coverage?: string;
  model?: string;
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
export function isImageAttachment(mimeType: string) {
  return ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(attachmentMimeType(mimeType));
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
/** Durable messages contain references and bounded analysis, never payloads,
 * object URLs, external URLs, or caller-selected DWN destinations. */
export function sanitizeAttachmentRefs(value: unknown): AttachmentRef[] {
  if (!Array.isArray(value)) return [];
  const result: AttachmentRef[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const item of value.slice(0, 20)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (
      !validAttachmentId(entry.recordId) ||
      seen.has(entry.recordId) ||
      typeof entry.filename !== 'string' ||
      typeof entry.mimeType !== 'string' ||
      typeof entry.size !== 'number' ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > MAX_ATTACHMENT_BYTES ||
      total + entry.size > MAX_ATTACHMENTS_TOTAL_BYTES
    )
      continue;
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
      }
    }
    result.push(ref);
    seen.add(ref.recordId);
    total += ref.size;
    if (result.length === MAX_ATTACHMENTS) break;
  }
  return result;
}
export function validateAttachmentBatch(files: readonly { size: number }[]): void {
  if (files.length > MAX_ATTACHMENTS) throw new Error(`Attach at most ${MAX_ATTACHMENTS} files to a message.`);
  if (files.some(file => !Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_ATTACHMENT_BYTES))
    throw new Error('Each attachment must be at most 25 MiB.');
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_ATTACHMENTS_TOTAL_BYTES)
    throw new Error('Attachments must total at most 30 MiB per message.');
}
