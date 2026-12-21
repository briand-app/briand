import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export type ProtocolDefinition = ModuleDefinition;

export type JsonSchema = boolean | { [key: string]: any };
export interface InlineWorkerProposal {
  id: string;
  proposalId: string;
  runId: string;
  workerDid: string;
  slotIndex: number;
  title: string;
  summary: string;
  targetProtocol: string;
  targetPath: string;
  recordData: Record<string, unknown>;
  diffSummary: string;
  status: 'pending' | 'accepted' | 'rejected';
  workerSignature?: string;
  workerPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  createdAt: string;
}
export interface PendingRecordDraft {
  path: string;
  data: unknown;
  recordId?: string;
  parentContextId?: string;
  recipient?: string;
  protocolRole?: string;
  tags?: Record<string, unknown>;
  dataFormat?: string;
  idempotencyKey?: string;
}
export interface SubagentTraceStep {
  stepIndex: number;
  summary: string;
  content?: string;
  kind?: string;
  capabilityId?: string;
  exitCode?: number;
}
export interface SubagentSchedulePreview {
  scheduleId: string;
  name: string;
  cronExpr?: string;
  intervalMinutes?: number;
  nextRunAt?: string;
  objective?: string;
}
export interface SubagentRunTelemetry {
  runId?: string;
  status: 'completed' | 'scheduled' | 'running';
  durationMs?: number;
  turnsCount?: number;
  thinking?: SubagentTraceStep[];
  toolCalls?: SubagentTraceStep[];
  schedule?: SubagentSchedulePreview;
}
export interface ProtocolAction {
  id: string;
  type: 'protocol_install' | 'record_prepare' | 'worker_proposal';
  protocolId: string;
  path?: string;
  data?: unknown;
  recordId?: string;
  parentContextId?: string;
  recipient?: string;
  protocolRole?: string;
  tags?: Record<string, unknown>;
  dataFormat?: string;
  title?: string;
  slotIndex?: number;
  workerName?: string;
  workerRole?: string;
  proposal?: InlineWorkerProposal;
  pendingRecord?: PendingRecordDraft;
  pendingRecords?: PendingRecordDraft[];
  moduleUri?: string;
  moduleLabel?: string;
  authorized?: boolean;
  grantWorker?: { slotIndex: number; workerName: string; allowWrite?: boolean };
  subagent?: SubagentRunTelemetry;
}
export interface ProtocolBundle {
  id: string;
  label: string;
  description: string;
  definition: ProtocolDefinition;
  schemas: Record<string, JsonSchema>;
  source: 'catalog' | 'imported';
  /** Common broker protocols store an envelope around the schema-driven fields. */
  storage?: 'broker-catalog-v1';
  workflow?: string;
  /** Application metadata; never inserted into authored DWN protocol rules. */
  capture?: import('./module-directory.js').ModuleCaptureHints;
}
export interface ProtocolPathDescriptor {
  path: string;
  type: string;
  schemaUri?: string;
  schema?: JsonSchema;
  dataFormats: string[];
  encrypted: boolean;
  immutable: boolean;
  parentPath?: string;
  role: boolean;
  roles: string[];
  tagsSchema?: JsonSchema;
  rules: Record<string, unknown>;
  supported: boolean;
  reason?: string;
}
export type ModuleAccess = 'read' | 'write' | 'delete';
export type ModuleAccessRequest = ModuleAccess | Readonly<Record<string, ModuleAccess>>;
export function requestedAccess(request: ModuleAccessRequest, module: string): ModuleAccess {
  return typeof request === 'string' ? request : (request[module] ?? 'read');
}
export interface ProtocolSummary {
  workflow?: string;
  id: string;
  label: string;
  description: string;
  protocol: string;
  source: 'catalog' | 'imported';
  authorized: boolean;
  writable?: boolean;
  installed: boolean | null;
  paths: string[];
  /** Newest record's timestamp, for modules this wallet can read that hold data. */
  lastWrite?: string;
}
export interface ProtocolDetail extends Omit<ProtocolSummary, 'paths'> {
  definition: ProtocolDefinition;
  schemas: Record<string, JsonSchema>;
  paths: ProtocolPathDescriptor[];
}
export interface ProtocolRecordInput {
  path: string;
  data: unknown;
  recordId?: string;
  parentContextId?: string;
  recipient?: string;
  tags?: Record<string, unknown>;
  protocolRole?: string;
  dataFormat?: string;
  idempotencyKey?: string;
}
export interface ProtocolRecord {
  id: string;
  path: string;
  data: unknown;
  createdAt: string;
  updatedAt: string;
  contextId?: string;
  parentContextId?: string;
  recipient?: string;
  tags?: Record<string, unknown>;
  protocolRole?: string;
  dataFormat: string;
  encrypted: boolean;
  immutable: boolean;
}
export interface FieldIssue {
  path: string;
  message: string;
}
export interface PreparedRecord {
  valid: boolean;
  issues: FieldIssue[];
  protocolId: string;
  path: string;
  data: unknown;
  metadata: Omit<ProtocolRecordInput, 'data' | 'path' | 'idempotencyKey'>;
  immutable: boolean;
  encrypted: boolean;
}

import { canonicalJsonStringify } from '@enbox/common';

export const isRecord = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

export const canonicalJson = canonicalJsonStringify;

/** Preserve the broker's schema field order before computing its envelope digest. */
export function orderBySchema(schema: JsonSchema | undefined, value: unknown): any {
  if (!schema || typeof schema !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => orderBySchema(schema.items, item));
  if (isRecord(value) && schema.properties) {
    return Object.fromEntries(
      Object.entries(schema.properties)
        .filter(([key]) => Object.hasOwn(value, key))
        .map(([key, child]) => [key, orderBySchema(child as JsonSchema, value[key])]),
    );
  }
  return value;
}

/** Walk structural paths; directives are policy metadata, never record fields. */
/** A nested DWN collection is scoped to the context of its direct parent. */
export function validRecordParent(path: string, value: unknown): boolean {
  const depth = path.split('/').length - 1;
  if (depth === 0) return value === undefined;
  return (
    typeof value === 'string' &&
    value.length <= 600 &&
    value.split('/').length === depth &&
    /^[A-Za-z0-9]+(?:\/[A-Za-z0-9]+)*$/.test(value)
  );
}

export function protocolPaths(bundle: Pick<ProtocolBundle, 'definition' | 'schemas'>): ProtocolPathDescriptor[] {
  const result: ProtocolPathDescriptor[] = [];
  const walk = (node: Record<string, any>, prefix = '') => {
    for (const [name, value] of Object.entries(node)) {
      if (name.startsWith('$') || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      const type = bundle.definition.types[name];
      const rules = Object.fromEntries(Object.entries(value).filter(([key]) => key.startsWith('$')));
      const dataFormats = type?.dataFormats ?? ['application/json'];
      const encryptedRole =
        value.$role === true && Object.values(bundle.definition.types).some(type => type.encryptionRequired === true);
      const supported =
        !value.$ref &&
        !encryptedRole &&
        dataFormats.some(format => format === 'application/json' || format === 'text/plain');
      const tags = value.$tags;
      const properties = tags && Object.fromEntries(Object.entries(tags).filter(([key]) => !key.startsWith('$')));
      const tagsSchema: JsonSchema | undefined = tags
        ? {
            type: 'object',
            properties,
            required: tags.$requiredTags ?? [],
            additionalProperties: tags.$allowUndefinedTags === true,
          }
        : undefined;
      result.push({
        path,
        type: name,
        schemaUri: type?.schema,
        schema: type?.schema ? bundle.schemas[type.schema] : undefined,
        dataFormats,
        encrypted: type?.encryptionRequired === true,
        immutable: value.$immutable === true,
        ...(prefix ? { parentPath: prefix } : {}),
        role: value.$role === true,
        roles: (value.$actions ?? []).flatMap((action: any) => (typeof action.role === 'string' ? [action.role] : [])),
        tagsSchema,
        rules,
        supported,
        ...(!supported
          ? {
              reason: value.$ref
                ? 'Cross-protocol attachment paths require a specialized application.'
                : encryptedRole
                  ? 'Encrypted sharing roles require a dedicated membership and key-delivery workflow.'
                  : 'This editor supports JSON and plain-text records; binary formats require a file application.',
            }
          : {}),
      });
      walk(value, path);
    }
  };
  walk(bundle.definition.structure);
  return result;
}

const BASE32_LOWER_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32lower encoding without padding (matches multibase `b` CIDv1 encoding). */
export function encodeBase32Lower(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_LOWER_ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_LOWER_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function sha256Sync(input: string): Uint8Array {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667,
    h1 = 0xbb67ae85,
    h2 = 0x3c6ef372,
    h3 = 0xa54ff53a;
  let h4 = 0x510e527f,
    h5 = 0x9b05688c,
    h6 = 0x1f83d9ab,
    h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0,
      b = h1,
      c = h2,
      d = h3,
      e = h4,
      f = h5,
      g = h6,
      h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/** Valid CIDv1 (dag-cbor 0x71, sha2-256 0x12, 32-byte digest) encoded in multibase base32lower (`bafyrei...`). */
export const SYNTHETIC_CID_RE = /^bafyrei[a-z2-7]{52}$/;

/** Build a valid base32lower CIDv1 (`bafyrei...`) from a 32-byte SHA-256 digest. */
export function cidFromDigest32(digest: Uint8Array): string {
  if (digest.byteLength !== 32) throw new Error('CIDv1 sha2-256 digest must be 32 bytes.');
  const cidBytes = new Uint8Array(36);
  cidBytes[0] = 0x01; // CIDv1
  cidBytes[1] = 0x71; // dag-cbor
  cidBytes[2] = 0x12; // sha2-256
  cidBytes[3] = 0x20; // 32 bytes
  cidBytes.set(digest, 4);
  return 'b' + encodeBase32Lower(cidBytes);
}

/** Deterministic valid base32lower CIDv1 (`bafyrei...`) for synthetic demo/preview record IDs and dataCids. */
export function syntheticRecordCid(seed: string): string {
  return cidFromDigest32(sha256Sync(seed));
}
