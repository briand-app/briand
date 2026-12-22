import { createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '@briand/shared/record-schema';

/**
 * Stateless, restart-safe HMAC-SHA256 opaque version handles for optimistic concurrency
 * across MCP reads and writes (Plan 15 record edits, Plan 16 memory corrections).
 *
 * Format: `<prefix><base64url(payloadJson)>.<base64url(hmac256_16bytes)>`
 * Compact (~90-180 chars), strictly bound to owner + actor + generation + target identity
 * + authoritative revision (dataCid or memory revision digest).
 */

const RECORD_PREFIX = 'rv1_';
const MEMORY_PREFIX = 'mv1_';

export interface RecordVersionBinding {
  ownerDid: string;
  actorId: string;
  grantGeneration: number;
  module: string;
  path: string;
  parentContextId: string;
  recordId: string;
}

export interface MemoryVersionBinding {
  ownerDid: string;
  actorId: string;
  grantGeneration: number;
  memoryId: string;
  slotKey: string;
  kind: string;
}

function signPayload(secret: string, domain: string, binding: Record<string, unknown>, revision: string): string {
  return createHmac('sha256', secret)
    .update(`${domain}\0${canonicalJson(binding)}\0${revision}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function issueRecordVersionHandle(secret: string, binding: RecordVersionBinding, dataCid: string): string {
  const encoded = Buffer.from(JSON.stringify({ c: dataCid }), 'utf8').toString('base64url');
  const mac = signPayload(secret, 'record-version-v1', binding as unknown as Record<string, unknown>, dataCid);
  return `${RECORD_PREFIX}${encoded}.${mac}`;
}

export function verifyRecordVersionHandle(
  secret: string,
  handle: string,
  expectedBinding: RecordVersionBinding,
): { ok: true; dataCid: string } | { ok: false } {
  const trimmed = handle.trim();
  if (!trimmed.startsWith(RECORD_PREFIX) || trimmed.length > 256) return { ok: false };
  const body = trimmed.slice(RECORD_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0 || dot === body.length - 1) return { ok: false };
  const encoded = body.slice(0, dot);
  const mac = body.slice(dot + 1);
  let dataCid: string;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { c?: unknown };
    if (typeof parsed?.c !== 'string' || !parsed.c || parsed.c.length > 160) return { ok: false };
    dataCid = parsed.c;
  } catch {
    return { ok: false };
  }
  const expectedMac = signPayload(
    secret,
    'record-version-v1',
    expectedBinding as unknown as Record<string, unknown>,
    dataCid,
  );
  if (!safeEqual(mac, expectedMac)) return { ok: false };
  return { ok: true, dataCid };
}

export function issueMemoryVersionHandle(
  secret: string,
  binding: MemoryVersionBinding,
  revisionFingerprint: string,
): string {
  const encoded = Buffer.from(JSON.stringify({ r: revisionFingerprint }), 'utf8').toString('base64url');
  const mac = signPayload(
    secret,
    'memory-version-v1',
    binding as unknown as Record<string, unknown>,
    revisionFingerprint,
  );
  return `${MEMORY_PREFIX}${encoded}.${mac}`;
}

export function verifyMemoryVersionHandle(
  secret: string,
  handle: string,
  expectedBinding: MemoryVersionBinding,
): { ok: true; revisionFingerprint: string } | { ok: false } {
  const trimmed = handle.trim();
  if (!trimmed.startsWith(MEMORY_PREFIX) || trimmed.length > 256) return { ok: false };
  const body = trimmed.slice(MEMORY_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0 || dot === body.length - 1) return { ok: false };
  const encoded = body.slice(0, dot);
  const mac = body.slice(dot + 1);
  let revisionFingerprint: string;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { r?: unknown };
    if (typeof parsed?.r !== 'string' || !parsed.r || parsed.r.length > 128) return { ok: false };
    revisionFingerprint = parsed.r;
  } catch {
    return { ok: false };
  }
  const expectedMac = signPayload(
    secret,
    'memory-version-v1',
    expectedBinding as unknown as Record<string, unknown>,
    revisionFingerprint,
  );
  if (!safeEqual(mac, expectedMac)) return { ok: false };
  return { ok: true, revisionFingerprint };
}
