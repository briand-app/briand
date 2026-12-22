import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '@briand/shared/record-schema';
import { MAX_BACKGROUND_FILE_BYTES } from '@briand/shared/files-protocol';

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
  return createHmac('sha256', secret)
    .update(`file-selection-v1\0${canonicalJson(binding)}\0${encodedPayload}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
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
  const encoded = Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
  const mac = signSelection(secret, binding, encoded);
  return {
    handle: `${FILE_SELECTION_PREFIX}${encoded}.${mac}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function verifyFileSelectionHandle(
  secret: string,
  handle: string,
  expectedBinding: FileSelectionBinding,
  nowMs = Date.now(),
): { ok: true; selection: FileSelectionPayload } | { ok: false; reason: 'invalid' | 'expired' } {
  const trimmed = handle.trim();
  if (!trimmed.startsWith(FILE_SELECTION_PREFIX) || trimmed.length > 1024) {
    return { ok: false, reason: 'invalid' };
  }
  const body = trimmed.slice(FILE_SELECTION_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0 || dot === body.length - 1) return { ok: false, reason: 'invalid' };
  const encoded = body.slice(0, dot);
  const mac = body.slice(dot + 1);
  const expectedMac = signSelection(secret, expectedBinding, encoded);
  if (!safeEqual(mac, expectedMac)) return { ok: false, reason: 'invalid' };
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as Record<string, unknown>;
    const kind = parsed.k === 'a' ? 'attachment' : parsed.k === 'f' ? 'file' : undefined;
    const targetRecordId =
      typeof parsed.id === 'string' && parsed.id.trim().length > 0 && parsed.id.length <= 256
        ? parsed.id.trim()
        : undefined;
    const expiresAt = typeof parsed.exp === 'number' && Number.isFinite(parsed.exp) ? parsed.exp : undefined;
    if (!kind || !targetRecordId || expiresAt === undefined) return { ok: false, reason: 'invalid' };
    if (nowMs >= expiresAt) return { ok: false, reason: 'expired' };
    const byteLength =
      typeof parsed.b === 'number' &&
      Number.isInteger(parsed.b) &&
      parsed.b > 0 &&
      parsed.b <= MAX_BACKGROUND_FILE_BYTES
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
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}
