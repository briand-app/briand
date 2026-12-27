import { defineApplicationManifest, defineModule, recordCodecs } from '@enbox/api';
import { EncryptionModule, PermissionsModule } from '@enbox/dwn-sdk-js';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';
import {
  BRIAND_PROTOCOL_URI,
  type BrowserMetadata,
  type JsonData,
  type PurgeTombstoneRecord,
  attachmentCodec,
} from './briand-protocol.js';
import type { ProtocolBundle } from './record-schema.js';

/**
 * Dedicated confidential Briand vault module URI.
 * Kept strictly separate from standard `briand.app`'s `https://briand.app/modules/briand/v1`
 * so standard delegates never gain access to confidential records, even on the same wallet.
 */
export const BRIAND_PRIVATE_PROTOCOL_URI = 'https://briand.app/modules/briand-private/v1';

/**
 * Dedicated singleton module for `K_user` (the workspace-wide symmetric queue/envelope key).
 * Uses Enbox's `$recordLimit: { max: 1 }` so concurrent first-setup devices deterministically
 * converge on the same `K_user` (oldest `dateCreated`, then lexicographic record `id`).
 */
export const WORKSPACE_SECRETS_PROTOCOL_URI = 'https://briand.app/modules/workspace-secrets/v1';

export const WORKSPACE_USER_KEY_SCHEMA_URI = 'https://briand.app/schemas/workspace-secret-key/v1';
export const WORKSPACE_USER_KEY_BYTE_LENGTH = 32;
export const WORKSPACE_USER_KEY_ID_LENGTH = 16;

const USER_KEY_ID_DOMAIN = 'briand-kuser-id-v1';

export interface WorkspaceUserKeyRecord {
  schemaVersion: 1;
  /** Short non-secret key identifier (first 16 hex chars of domain-separated SHA-256 of K_user). */
  keyId: string;
  /** Base64url-encoded 32-byte symmetric key `K_user`. */
  kUser: string;
  /** ISO-8601 UTC timestamp of key creation. */
  createdAt: string;
}

export interface WorkspaceUserKeyMaterial {
  record: WorkspaceUserKeyRecord;
  keyBytes: Uint8Array;
  keyId: string;
}

/**
 * Confidential Briand DWN module mirroring all 13 record types of `BriandProtocol`
 * with mandatory encryption and private-scoped schema URIs.
 */
export const BriandPrivateProtocol = defineModule({
  definition: {
    module: BRIAND_PRIVATE_PROTOCOL_URI,
    published: false,
    types: {
      conversation: {
        schema: 'https://briand.app/schemas/private/conversation/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      message: {
        schema: 'https://briand.app/schemas/private/message/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      memory: {
        schema: 'https://briand.app/schemas/private/memory/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      trace: {
        schema: 'https://briand.app/schemas/private/trace/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      feedback: {
        schema: 'https://briand.app/schemas/private/feedback/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      attachment: {
        schema: 'https://briand.app/schemas/private/attachment/v1',
        dataFormats: ['application/octet-stream'],
        encryptionRequired: true,
      },
      catalog: {
        schema: 'https://briand.app/schemas/private/catalog/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      purge: {
        schema: 'https://briand.app/schemas/private/purge/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      policy: {
        schema: 'https://briand.app/schemas/private/policy/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      review: {
        schema: 'https://briand.app/schemas/private/review/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      receipt: {
        schema: 'https://briand.app/schemas/private/receipt/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      app: {
        schema: 'https://briand.app/schemas/private/app/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      appVersion: {
        schema: 'https://briand.app/schemas/private/app-version/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: {
      conversation: { $size: { max: 65_536 } },
      message: { $size: { max: 1_048_576 } },
      memory: { $size: { max: 65_536 } },
      trace: { $size: { max: 2_097_152 }, $tags: { $allowUndefinedTags: true } },
      feedback: { $size: { max: 65_536 }, $tags: { $allowUndefinedTags: true } },
      attachment: {
        $immutable: true,
        $size: { max: attachmentCodec.maxEncodedBytesFor(MAX_ATTACHMENT_BYTES) },
        $tags: { $allowUndefinedTags: false, uploadId: { type: 'string', minLength: 16, maxLength: 128 } },
      },
      catalog: {
        $size: { max: 262_144 },
        $tags: { $requiredTags: ['key'], $allowUndefinedTags: false, key: { type: 'string' } },
      },
      purge: {
        $size: { max: 65_536 },
        $tags: { $requiredTags: ['key'], $allowUndefinedTags: false, key: { type: 'string' } },
      },
      policy: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      review: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      receipt: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      app: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
      appVersion: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
    },
  } as const,
  codecs: {
    conversation: recordCodecs.json<JsonData>(),
    message: recordCodecs.json<JsonData>(),
    memory: recordCodecs.json<JsonData>(),
    trace: recordCodecs.json<JsonData>(),
    feedback: recordCodecs.json<JsonData>(),
    attachment: attachmentCodec,
    catalog: recordCodecs.json<BrowserMetadata>(),
    purge: recordCodecs.json<PurgeTombstoneRecord>(),
    policy: recordCodecs.json<Record<string, unknown>>(),
    review: recordCodecs.json<Record<string, unknown>>(),
    receipt: recordCodecs.json<Record<string, unknown>>(),
    app: recordCodecs.json<Record<string, unknown>>(),
    appVersion: recordCodecs.json<Record<string, unknown>>(),
  },
});

/**
 * Singleton encrypted DWN module storing the workspace's `K_user` symmetric key
 * and non-secret `keyId`. `$recordLimit: { max: 1 }` ensures deterministic
 * single-record convergence across concurrent devices.
 * Intentionally excludes `$immutable` so explicit owner-authorized key rotation
 * remains possible.
 */
export const WorkspaceSecretsProtocol = defineModule({
  definition: {
    module: WORKSPACE_SECRETS_PROTOCOL_URI,
    published: false,
    types: {
      userKey: {
        schema: WORKSPACE_USER_KEY_SCHEMA_URI,
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: {
      userKey: {
        $recordLimit: { max: 1 },
        $size: { max: 4096 },
      },
    },
  } as const,
  codecs: {
    userKey: recordCodecs.json<WorkspaceUserKeyRecord>(),
  },
});

/**
 * Application manifest for confidential Briand (`private.briand.app`).
 * Requests only the dedicated confidential vault and singleton secrets modules.
 */
export const BriandPrivateApplication = defineApplicationManifest({
  modules: [
    { module: BriandPrivateProtocol, permissions: ['read', 'write', 'delete'] },
    { module: WorkspaceSecretsProtocol, permissions: ['read', 'write', 'delete'] },
  ],
} as const);

const PRIVATE_WORKSPACE_BUNDLES: readonly ProtocolBundle[] = [
  {
    id: BRIAND_PRIVATE_PROTOCOL_URI,
    label: 'Briand private vault',
    description: 'Confidential conversations, memories, traces, files, apps, and reviews.',
    definition: BriandPrivateProtocol.definition,
    schemas: {},
    source: 'catalog',
  },
  {
    id: WORKSPACE_SECRETS_PROTOCOL_URI,
    label: 'Workspace encryption key',
    description: 'Singleton workspace symmetric key used to encrypt confidential relay queue envelopes.',
    definition: WorkspaceSecretsProtocol.definition,
    schemas: {},
    source: 'catalog',
  },
];

export function privateInternalWorkspaceBundle(module: string): ProtocolBundle | undefined {
  return PRIVATE_WORKSPACE_BUNDLES.find(bundle => bundle.definition.module === module);
}

/** Normalize an absolute DWN module URI to match DWN normalization rules. */
export function normalizeModuleUri(uri: string): string | undefined {
  try {
    const parsed = new URL(uri);
    parsed.search = '';
    parsed.hash = '';
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

export const CONFIDENTIAL_VAULT_MODULE_URIS: readonly string[] = Object.freeze([
  BRIAND_PRIVATE_PROTOCOL_URI,
  WORKSPACE_SECRETS_PROTOCOL_URI,
]);
const confidentialVaultSet = new Set(CONFIDENTIAL_VAULT_MODULE_URIS);

/**
 * Reserved module URIs for confidential mode: includes standard `BriandProtocol`,
 * confidential `BriandPrivateProtocol`, `WorkspaceSecretsProtocol`, and core DWN
 * control modules so generic capture, imports, and generated apps cannot touch them.
 */
export const PRIVATE_RESERVED_MODULE_URIS: readonly string[] = Object.freeze([
  BRIAND_PRIVATE_PROTOCOL_URI,
  WORKSPACE_SECRETS_PROTOCOL_URI,
  BRIAND_PROTOCOL_URI,
  PermissionsModule.uri,
  EncryptionModule.uri,
]);
const privateReservedSet = new Set(PRIVATE_RESERVED_MODULE_URIS);

export function isConfidentialVaultModule(uri: string): boolean {
  const normalized = normalizeModuleUri(uri);
  return normalized !== undefined && confidentialVaultSet.has(normalized);
}

export function isPrivateReservedModule(uri: string): boolean {
  const normalized = normalizeModuleUri(uri);
  return normalized !== undefined && privateReservedSet.has(normalized);
}

/**
 * Returns true when a user links a shared non-confidential collection (such as Tasks or Notes)
 * in `private.briand.app` while standard `briand.app` still holds an active grant on it.
 */
export function standardAppHasSharedAccessWarning(
  moduleUri: string,
  standardGrantedModules: Iterable<string>,
): boolean {
  const normalizedTarget = normalizeModuleUri(moduleUri);
  if (!normalizedTarget || confidentialVaultSet.has(normalizedTarget)) return false;
  for (const granted of standardGrantedModules) {
    if (normalizeModuleUri(granted) === normalizedTarget) return true;
  }
  return false;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Invalid base64url string.');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/**
 * Derives a short non-secret `keyId` (16 lowercase hex chars) from a 32-byte `K_user`.
 * Domain-separated with `"briand-kuser-id-v1\0"` so it never exposes key material.
 */
export async function deriveUserKeyId(kUserBytes: Uint8Array): Promise<string> {
  if (!(kUserBytes instanceof Uint8Array) || kUserBytes.byteLength !== WORKSPACE_USER_KEY_BYTE_LENGTH) {
    throw new Error(`K_user must be exactly ${WORKSPACE_USER_KEY_BYTE_LENGTH} bytes.`);
  }
  const prefix = new TextEncoder().encode(`${USER_KEY_ID_DOMAIN}\0`);
  const input = new Uint8Array(prefix.byteLength + kUserBytes.byteLength);
  input.set(prefix, 0);
  input.set(kUserBytes, prefix.byteLength);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input as BufferSource));
  return bytesToHex(digest).slice(0, WORKSPACE_USER_KEY_ID_LENGTH);
}

/** Generates a fresh 32-byte `K_user` and its singleton `WorkspaceUserKeyRecord`. */
export async function generateWorkspaceUserKey(
  createdAt = new Date().toISOString(),
): Promise<WorkspaceUserKeyMaterial> {
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new Error('createdAt must be a valid ISO-8601 timestamp.');
  }
  const keyBytes = crypto.getRandomValues(new Uint8Array(WORKSPACE_USER_KEY_BYTE_LENGTH));
  const keyId = await deriveUserKeyId(keyBytes);
  return {
    keyBytes,
    keyId,
    record: {
      schemaVersion: 1,
      keyId,
      kUser: bytesToBase64Url(keyBytes),
      createdAt,
    },
  };
}

/** Validates a stored `WorkspaceUserKeyRecord` and confirms its `keyId` matches `kUser`. */
export async function validateWorkspaceUserKeyRecord(value: unknown): Promise<WorkspaceUserKeyMaterial> {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid WorkspaceUserKeyRecord: expected object.');
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.schemaVersion !== 1) {
    throw new Error('Invalid WorkspaceUserKeyRecord: unsupported schemaVersion.');
  }
  if (typeof candidate.keyId !== 'string' || !/^[a-f0-9]{16}$/.test(candidate.keyId)) {
    throw new Error('Invalid WorkspaceUserKeyRecord: malformed keyId.');
  }
  if (typeof candidate.kUser !== 'string') {
    throw new Error('Invalid WorkspaceUserKeyRecord: missing kUser.');
  }
  if (typeof candidate.createdAt !== 'string' || Number.isNaN(Date.parse(candidate.createdAt))) {
    throw new Error('Invalid WorkspaceUserKeyRecord: invalid createdAt timestamp.');
  }
  const keyBytes = base64UrlToBytes(candidate.kUser);
  if (keyBytes.byteLength !== WORKSPACE_USER_KEY_BYTE_LENGTH) {
    throw new Error(`Invalid WorkspaceUserKeyRecord: kUser must decode to ${WORKSPACE_USER_KEY_BYTE_LENGTH} bytes.`);
  }
  const derivedKeyId = await deriveUserKeyId(keyBytes);
  if (derivedKeyId !== candidate.keyId) {
    throw new Error('Invalid WorkspaceUserKeyRecord: keyId does not match kUser digest.');
  }
  return {
    keyBytes,
    keyId: derivedKeyId,
    record: {
      schemaVersion: 1,
      keyId: derivedKeyId,
      kUser: candidate.kUser,
      createdAt: candidate.createdAt,
    },
  };
}

/**
 * Deterministic singleton tie-breaker for `workspace-secrets/v1`:
 * selects the oldest `dateCreated` (epoch ms), then lowest lexicographic record `id`.
 */
export function selectCanonicalUserKeyRecord<
  T extends { id: string; dateCreated: string; data: WorkspaceUserKeyRecord },
>(records: readonly T[]): T | undefined {
  if (records.length === 0) return undefined;
  let best = records[0];
  let bestTs = parseComparableTimestamp(best.dateCreated);
  for (let i = 1; i < records.length; i++) {
    const current = records[i];
    const currentTs = parseComparableTimestamp(current.dateCreated);
    if (currentTs < bestTs) {
      best = current;
      bestTs = currentTs;
    } else if (currentTs === bestTs) {
      if (
        current.dateCreated < best.dateCreated ||
        (current.dateCreated === best.dateCreated && current.id < best.id)
      ) {
        best = current;
        bestTs = currentTs;
      }
    }
  }
  return best;
}

function parseComparableTimestamp(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}
