import { canonicalJson } from '@briand/shared/record-schema';
import {
  decodeBase64UrlJson,
  encodeSignedHandle,
  hmacBase64Url,
  safeMacEqual,
  splitSignedHandle,
} from './signed-handle.js';

/**
 * Stateless, restart-safe HMAC-SHA256 opaque version handles for optimistic concurrency
 * across MCP reads and writes (Plan 15 record edits, Plan 16 memory corrections).
 *
 * Format: `<prefix><base64url(payloadJson)>.<base64url(hmac256_16bytes)>`
 * Compact (~90-180 chars), strictly bound to owner + actor + generation + target identity
 * + authoritative revision (dataCid or memory revision digest).
 */

const RECORD_VERSION_SPEC = {
  prefix: 'rv1_',
  domain: 'record-version-v1',
  field: 'c',
  maxRevisionLength: 160,
} as const;
const MEMORY_VERSION_SPEC = {
  prefix: 'mv1_',
  domain: 'memory-version-v1',
  field: 'r',
  maxRevisionLength: 128,
} as const;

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

interface VersionHandleSpec {
  prefix: string;
  domain: string;
  field: string;
  maxRevisionLength: number;
}

function issueVersionHandle(secret: string, spec: VersionHandleSpec, binding: object, revision: string): string {
  return encodeSignedHandle(spec.prefix, { [spec.field]: revision }, () =>
    hmacBase64Url(secret, `${spec.domain}\0${canonicalJson(binding)}\0${revision}`, 16),
  );
}

function verifyVersionHandle(
  secret: string,
  spec: VersionHandleSpec,
  handle: string,
  expectedBinding: object,
): string | undefined {
  const parts = splitSignedHandle(handle, { prefix: spec.prefix, maxLength: 256 });
  if (!parts) return undefined;
  const parsed = decodeBase64UrlJson(parts.encoded);
  const revision = parsed?.[spec.field];
  if (typeof revision !== 'string' || !revision || revision.length > spec.maxRevisionLength) return undefined;
  const expectedMac = hmacBase64Url(secret, `${spec.domain}\0${canonicalJson(expectedBinding)}\0${revision}`, 16);
  return safeMacEqual(parts.mac, expectedMac) ? revision : undefined;
}

export function issueRecordVersionHandle(secret: string, binding: RecordVersionBinding, dataCid: string): string {
  return issueVersionHandle(secret, RECORD_VERSION_SPEC, binding, dataCid);
}

export function verifyRecordVersionHandle(
  secret: string,
  handle: string,
  expectedBinding: RecordVersionBinding,
): { ok: true; dataCid: string } | { ok: false } {
  const dataCid = verifyVersionHandle(secret, RECORD_VERSION_SPEC, handle, expectedBinding);
  return dataCid !== undefined ? { ok: true, dataCid } : { ok: false };
}

export function issueMemoryVersionHandle(
  secret: string,
  binding: MemoryVersionBinding,
  revisionFingerprint: string,
): string {
  return issueVersionHandle(secret, MEMORY_VERSION_SPEC, binding, revisionFingerprint);
}

export function verifyMemoryVersionHandle(
  secret: string,
  handle: string,
  expectedBinding: MemoryVersionBinding,
): { ok: true; revisionFingerprint: string } | { ok: false } {
  const revisionFingerprint = verifyVersionHandle(secret, MEMORY_VERSION_SPEC, handle, expectedBinding);
  return revisionFingerprint !== undefined ? { ok: true, revisionFingerprint } : { ok: false };
}
