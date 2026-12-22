import { MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';
import { canonicalJson } from '@briand/shared/record-schema';
import {
  decodeBase64UrlJson,
  encodeSignedHandle,
  hmacBase64Url,
  safeMacEqual,
  splitSignedHandle,
} from './signed-handle.js';

/**
 * Stateless, restart-safe HMAC-SHA256 opaque selection handles for linking
 * owner-approved Enbox Files or Briand attachments through `record_prepare` (Plan 17).
 *
 * Keeps raw binary file bytes completely out of MCP arguments, job payloads, and `/accounting`.
 * Format: `fs1_<base64url(payloadJson)>.<base64url(hmac256_16bytes)>`
 */

const FILE_SELECTION_PREFIX = 'fs1_';
const DEFAULT_TTL_MS = 15 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;

export interface FileSelectionBinding {
  ownerDid: string;
  actorId: string;
  grantGeneration: number;
}

export interface FileSelectionPayload {
  kind: 'file' | 'attachment';
  targetRecordId: string;
  expiresAt: number;
  name?: string;
  mediaType?: string;
  byteLength?: number;
  sha256?: string;
}

function signSelection(secret: string, binding: FileSelectionBinding, encodedPayload: string): string {
  return hmacBase64Url(secret, `file-selection-v1\0${canonicalJson(binding)}\0${encodedPayload}`, 16);
}

export function issueFileSelectionHandle(
  secret: string,
  binding: FileSelectionBinding,
  input: {
    kind: 'file' | 'attachment';
    targetRecordId: string;
    name?: string;
    mediaType?: string;
    byteLength?: number;
    sha256?: string;
    ttlMs?: number;
    nowMs?: number;
  },
): { handle: string; expiresAt: string } {
  const now = input.nowMs ?? Date.now();
  const ttl = Math.max(10_000, Math.min(MAX_TTL_MS, Math.floor(input.ttlMs ?? DEFAULT_TTL_MS)));
  if (
    input.byteLength !== undefined &&
    (!Number.isInteger(input.byteLength) || input.byteLength <= 0 || input.byteLength > MAX_BACKGROUND_FILE_BYTES)
  ) {
    throw new Error('File exceeds the 16 MiB background binary size ceiling.');
  }
  const expiresAtMs = now + ttl;
  const compact: Record<string, unknown> = {
    k: input.kind === 'attachment' ? 'a' : 'f',
    id: input.targetRecordId,
    exp: expiresAtMs,
    ...(input.name ? { n: input.name.slice(0, 180) } : {}),
    ...(input.mediaType ? { m: input.mediaType.slice(0, 120) } : {}),
    ...(input.byteLength !== undefined ? { b: input.byteLength } : {}),
    ...(input.sha256 ? { s: input.sha256.slice(0, 64) } : {}),
  };
  return {
    handle: encodeSignedHandle(FILE_SELECTION_PREFIX, compact, encoded => signSelection(secret, binding, encoded)),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function verifyFileSelectionHandle(
  secret: string,
  handle: string,
  expectedBinding: FileSelectionBinding,
  nowMs = Date.now(),
): { ok: true; selection: FileSelectionPayload } | { ok: false; reason: 'invalid' | 'expired' } {
  const parts = splitSignedHandle(handle, { prefix: FILE_SELECTION_PREFIX, maxLength: 1024 });
  if (!parts) return { ok: false, reason: 'invalid' };
  const expectedMac = signSelection(secret, expectedBinding, parts.encoded);
  if (!safeMacEqual(parts.mac, expectedMac)) return { ok: false, reason: 'invalid' };
  const parsed = decodeBase64UrlJson(parts.encoded);
  if (!parsed) return { ok: false, reason: 'invalid' };
  const kind = parsed.k === 'a' ? 'attachment' : parsed.k === 'f' ? 'file' : undefined;
  const targetRecordId =
    typeof parsed.id === 'string' && parsed.id.trim().length > 0 && parsed.id.length <= 256
      ? parsed.id.trim()
      : undefined;
  const expiresAt = typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : undefined;
  if (!kind || !targetRecordId || expiresAt === undefined) return { ok: false, reason: 'invalid' };
  if (nowMs >= expiresAt) return { ok: false, reason: 'expired' };
  const byteLength =
    typeof parsed.b === 'number' && Number.isInteger(parsed.b) && parsed.b > 0 && parsed.b <= MAX_BACKGROUND_FILE_BYTES
      ? parsed.b
      : undefined;
  return {
    ok: true,
    selection: {
      kind,
      targetRecordId,
      expiresAt,
      ...(typeof parsed.n === 'string' && parsed.n ? { name: parsed.n } : {}),
      ...(typeof parsed.m === 'string' && parsed.m ? { mediaType: parsed.m } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
      ...(typeof parsed.s === 'string' && parsed.s ? { sha256: parsed.s } : {}),
    },
  };
}
