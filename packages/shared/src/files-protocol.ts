import { isRecord, type ProtocolBundle } from './record-schema.js';

/** Canonical Enbox Files module URI (2-record protocol: `file` JSON metadata + immutable `file/content` encrypted bytes). */
export const FILES_PROTOCOL_URI = 'https://enbox.id/modules/files/v1';

/** Only safe raster image MIME types may render inline in `<img>` elements; SVG, HTML, PDF, and all other files must download only. */
export const SAFE_INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function isSafeInlineImageMime(mediaType?: string): boolean {
  if (!mediaType) return false;
  const normalized = mediaType.split(';')[0].trim().toLowerCase();
  return SAFE_INLINE_IMAGE_MIMES.has(normalized);
}

/** Only validated MP4 and WebM video MIME types may render inline in `<video>` elements or use the scoped promoted video cap. */
export const SAFE_INLINE_VIDEO_MIMES = new Set(['video/mp4', 'video/webm']);

export function isSafeInlineVideoMime(mediaType?: string): boolean {
  if (!mediaType) return false;
  const normalized = mediaType.split(';')[0].trim().toLowerCase();
  return SAFE_INLINE_VIDEO_MIMES.has(normalized);
}

/** Max binary file size accepted over background worker RPC (16 MiB). */
export const MAX_BACKGROUND_FILE_BYTES = 16 * 1024 * 1024;

/** Scoped max binary file size strictly for promoted validated videos (`video/mp4`, `video/webm`) (25 MiB). */
export const MAX_PROMOTED_VIDEO_FILE_BYTES = 25 * 1024 * 1024;

export interface PortableFileRef {
  recordId: string;
  contentRecordId: string;
  moduleUri: typeof FILES_PROTOCOL_URI;
  modulePath: 'file';
  contextId: string;
  name: string;
  mediaType: string;
  byteLength: number;
  sha256: string;
}

export function normalizePortableFileSha256(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Verifies that a returned `file/content` child record belongs to the selected `file` metadata record:
 * - `id` matches `expected.contentRecordId` (when specified)
 * - `parentId` (direct or in `rawMessage.descriptor`) matches `expected.fileRecordId`
 * - `contextId` (when expected or present on the child) matches `expected.contextId` (or `fileRecordId`) directly
 *   or as `${expectedContextId}/${contentRecord.id}`
 * - optional `module` / `modulePath` (when present) match `files/v1` `file/content`
 */
export function matchesPortableFileContentIdentity(
  contentRecord: unknown,
  expected: {
    fileRecordId: string;
    contextId?: string;
    contentRecordId?: string;
  },
): boolean {
  if (!isRecord(contentRecord)) return false;
  const contentId =
    typeof contentRecord.id === 'string' && contentRecord.id.trim() ? contentRecord.id.trim() : undefined;
  if (expected.contentRecordId && contentId !== expected.contentRecordId) return false;

  const rawMessage = isRecord(contentRecord.rawMessage) ? contentRecord.rawMessage : undefined;
  const rawDescriptor = rawMessage && isRecord(rawMessage.descriptor) ? rawMessage.descriptor : undefined;

  const directModule =
    typeof contentRecord.module === 'string' && contentRecord.module.trim() ? contentRecord.module.trim() : undefined;
  const rawModule =
    rawDescriptor && typeof rawDescriptor.module === 'string' && rawDescriptor.module.trim()
      ? rawDescriptor.module.trim()
      : undefined;
  if ((directModule && directModule !== FILES_PROTOCOL_URI) || (rawModule && rawModule !== FILES_PROTOCOL_URI)) {
    return false;
  }

  const directModulePath =
    typeof contentRecord.modulePath === 'string' && contentRecord.modulePath.trim()
      ? contentRecord.modulePath.trim()
      : undefined;
  const rawModulePath =
    rawDescriptor && typeof rawDescriptor.modulePath === 'string' && rawDescriptor.modulePath.trim()
      ? rawDescriptor.modulePath.trim()
      : undefined;
  if (
    (directModulePath && directModulePath !== 'file/content') ||
    (rawModulePath && rawModulePath !== 'file/content')
  ) {
    return false;
  }

  const directParentId =
    typeof contentRecord.parentId === 'string' && contentRecord.parentId.trim()
      ? contentRecord.parentId.trim()
      : undefined;
  const rawParentId =
    rawDescriptor && typeof rawDescriptor.parentId === 'string' && rawDescriptor.parentId.trim()
      ? rawDescriptor.parentId.trim()
      : undefined;
  if (directParentId && rawParentId && directParentId !== rawParentId) return false;
  const parentId = directParentId ?? rawParentId;
  if (!parentId || parentId !== expected.fileRecordId) return false;

  const directContextId =
    typeof contentRecord.contextId === 'string' && contentRecord.contextId.trim()
      ? contentRecord.contextId.trim()
      : undefined;
  const rawContextId =
    rawMessage && typeof rawMessage.contextId === 'string' && rawMessage.contextId.trim()
      ? rawMessage.contextId.trim()
      : undefined;
  if (directContextId && rawContextId && directContextId !== rawContextId) return false;
  const childContextId = directContextId ?? rawContextId;

  const expectedContextId = expected.contextId?.trim() || undefined;
  if (expectedContextId) {
    if (!childContextId) return false;
    const matchesDirect = childContextId === expectedContextId;
    const matchesChild = contentId !== undefined && childContextId === `${expectedContextId}/${contentId}`;
    if (!matchesDirect && !matchesChild) return false;
  } else if (childContextId) {
    const matchesDirect = childContextId === expected.fileRecordId;
    const matchesChild = contentId !== undefined && childContextId === `${expected.fileRecordId}/${contentId}`;
    if (!matchesDirect && !matchesChild) return false;
  }

  return true;
}

const FILE_LINK_FIELD_RE =
  /^(?:sources|files|file|attachments?|documents?|receiptFile|documentFile|geometryFile|photos?|images?|scans?|evidence|manuals?)$/i;

/**
 * Detect whether a module's JSON Schemas declare file/evidence `RecordReference` links
 * (used to auto-attach hidden platform module `files/v1` in wallet approvals and app manifests).
 */
export function moduleUsesFileLinks(bundle: Pick<ProtocolBundle, 'schemas'>): boolean {
  const visit = (node: unknown, fieldName: string | undefined, depth: number): boolean => {
    if (depth > 14 || !node || typeof node !== 'object') return false;
    const obj = node as Record<string, unknown>;
    if (
      typeof obj.description === 'string' &&
      /files\/v1|file record|uploaded file|receipt image|document scan/i.test(obj.description)
    ) {
      return true;
    }
    if (isRecord(obj.properties) && Object.hasOwn(obj.properties, 'recordId')) {
      if (fieldName && FILE_LINK_FIELD_RE.test(fieldName)) return true;
      const modProp = obj.properties.moduleUri;
      if (
        isRecord(modProp) &&
        (modProp.const === FILES_PROTOCOL_URI ||
          (Array.isArray(modProp.enum) && modProp.enum.includes(FILES_PROTOCOL_URI)))
      ) {
        return true;
      }
    }
    if (
      typeof obj.$ref === 'string' &&
      /RecordReference/i.test(obj.$ref) &&
      fieldName &&
      FILE_LINK_FIELD_RE.test(fieldName)
    ) {
      return true;
    }
    if (isRecord(obj.properties)) {
      for (const [k, v] of Object.entries(obj.properties)) {
        if (visit(v, k, depth + 1)) return true;
      }
    }
    if (obj.items !== undefined) {
      if (visit(obj.items, fieldName, depth + 1)) return true;
    }
    for (const kw of ['allOf', 'anyOf', 'oneOf'] as const) {
      if (Array.isArray(obj[kw]) && (obj[kw] as unknown[]).some(branch => visit(branch, fieldName, depth + 1))) {
        return true;
      }
    }
    return false;
  };
  return Object.values(bundle.schemas ?? {}).some(schema => visit(schema, undefined, 0));
}

function isRecordReferenceNode(node: unknown, fieldName: string, depth = 0, seen = new WeakSet<object>()): boolean {
  if (depth > 12 || !node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  try {
    const obj = node as Record<string, unknown>;
    if (typeof obj.$ref === 'string' && /RecordReference/i.test(obj.$ref)) return true;
    if (isRecord(obj.properties) && Object.hasOwn(obj.properties, 'recordId')) {
      const modProp = obj.properties.moduleUri;
      if (isRecord(modProp)) {
        if (modProp.const === FILES_PROTOCOL_URI) return true;
        if (Array.isArray(modProp.enum) && modProp.enum.includes(FILES_PROTOCOL_URI)) return true;
        if (modProp.const !== undefined && modProp.const !== FILES_PROTOCOL_URI) return false;
        if (Array.isArray(modProp.enum) && !modProp.enum.includes(FILES_PROTOCOL_URI)) return false;
      }
      return FILE_LINK_FIELD_RE.test(fieldName) || Object.hasOwn(obj.properties, 'moduleUri');
    }
    return (['anyOf', 'oneOf', 'allOf'] as const).some(
      kw =>
        Array.isArray(obj[kw]) &&
        (obj[kw] as unknown[]).some(branch => isRecordReferenceNode(branch, fieldName, depth + 1, seen)),
    );
  } finally {
    seen.delete(node);
  }
}

/**
 * Checks whether `fieldName` on a target record JSON Schema is a schema-approved
 * `RecordReference` field eligible for linking an owner-approved Enbox File.
 */
export function schemaAllowsFileReference(schema: unknown, fieldName: string): { allowed: boolean; isArray: boolean } {
  if (!fieldName || !isRecord(schema) || !isRecord(schema.properties)) {
    return { allowed: false, isArray: false };
  }
  const prop = schema.properties[fieldName];
  if (!isRecord(prop)) return { allowed: false, isArray: false };
  if (prop.type === 'array' || prop.items !== undefined) {
    return isRecordReferenceNode(prop.items, fieldName)
      ? { allowed: true, isArray: true }
      : { allowed: false, isArray: true };
  }
  return isRecordReferenceNode(prop, fieldName)
    ? { allowed: true, isArray: false }
    : { allowed: false, isArray: false };
}

const PRIORITY_FILE_FIELDS = [
  'receiptFile',
  'documentFile',
  'sources',
  'files',
  'attachments',
  'file',
  'documents',
  'photos',
  'images',
  'scans',
  'evidence',
];

function schemaPinsFilesProtocol(node: unknown, depth = 0): boolean {
  if (depth > 8 || !node || typeof node !== 'object') return false;
  const obj = node as Record<string, unknown>;
  if (isRecord(obj.properties)) {
    const modProp = obj.properties.moduleUri;
    if (isRecord(modProp)) {
      if (modProp.const === FILES_PROTOCOL_URI) return true;
      if (Array.isArray(modProp.enum) && modProp.enum.includes(FILES_PROTOCOL_URI)) return true;
    }
  }
  if (obj.items !== undefined && schemaPinsFilesProtocol(obj.items, depth + 1)) return true;
  for (const kw of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(obj[kw]) && (obj[kw] as unknown[]).some(branch => schemaPinsFilesProtocol(branch, depth + 1))) {
      return true;
    }
  }
  return false;
}

/**
 * Lists top-level schema properties that accept a Files `RecordReference`,
 * restricted to file-specific field names or schemas that explicitly pin `files/v1`,
 * ordered with common receipt/document/evidence fields first.
 */
export function findFileReferenceFields(schema: unknown): Array<{ field: string; isArray: boolean }> {
  if (!isRecord(schema) || !isRecord(schema.properties)) return [];
  const matches: Array<{ field: string; isArray: boolean }> = [];
  for (const [field, propSchema] of Object.entries(schema.properties)) {
    const check = schemaAllowsFileReference(schema, field);
    if (!check.allowed) continue;
    if (!FILE_LINK_FIELD_RE.test(field) && !schemaPinsFilesProtocol(propSchema)) continue;
    matches.push({ field, isArray: check.isArray });
  }
  const rank = (field: string) => {
    const lower = field.toLowerCase();
    const idx = PRIORITY_FILE_FIELDS.findIndex(name => name.toLowerCase() === lower);
    return idx >= 0 ? idx : PRIORITY_FILE_FIELDS.length;
  };
  return matches.sort((a, b) => rank(a.field) - rank(b.field) || a.field.localeCompare(b.field));
}
