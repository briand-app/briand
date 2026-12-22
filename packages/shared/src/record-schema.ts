import type { ModuleDefinition } from '@enbox/dwn-sdk-js';

export type ProtocolDefinition = ModuleDefinition;

export type JsonSchema = boolean | { [key: string]: any };
export interface ProtocolBundle {
  id: string;
  label: string;
  description: string;
  definition: ProtocolDefinition;
  schemas: Record<string, JsonSchema>;
  source: 'catalog' | 'imported';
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
