import { defineApplicationManifest, defineModule, recordCodecs } from '@enbox/api';
import { MAX_ATTACHMENT_BYTES } from './attachments.js';

export const BRIAND_PROTOCOL_URI = 'https://briand.app/modules/briand/v1';
export const APP_CACHE_PROTOCOL_URI = 'https://briand.app/modules/app-cache/v1';

export type RecordType = 'conversation' | 'message' | 'memory' | 'trace' | 'feedback';
export type JsonData = { [key: string]: unknown };
export type StoredRecord<T = JsonData> = { id: string; data: T };

export const MAX_SESSION_DELTA_BYTES = 2 * 1024 * 1024;
export interface SessionAnchorData {
  schemaVersion: 1;
  conversationId: string;
  createdAt: string;
}

export interface BrowserMetadata {
  key: string;
  value: unknown;
  updatedAt: string;
}

export interface PurgeTombstoneRecord {
  schemaVersion: 1;
  purgeId: string;
  targetType: 'memory' | 'conversation';
  targetDigest: string;
  cascadedDigests: string[];
  createdAt: string;
  actorSpiffeId?: string;
}

export const attachmentCodec = recordCodecs.fileEnvelope({
  formatId: 'enboxf',
  maxContentBytes: MAX_ATTACHMENT_BYTES,
});

/**
 * Unified private Briand DWN module: consolidates conversations, messages,
 * memories, full execution/thinking/app-build traces, feedback receipts,
 * encrypted file attachments, multi-device CRDT session logs, imported protocol
 * catalogs/receipts/purge tombstones, capture policies/reviews/receipts, and
 * personal app definitions & source versions under a single encrypted consent.
 */
export const BriandProtocol = defineModule({
  definition: {
    module: BRIAND_PROTOCOL_URI,
    published: false,
    types: {
      conversation: {
        schema: 'https://briand.app/schemas/conversation/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      message: {
        schema: 'https://briand.app/schemas/message/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      memory: {
        schema: 'https://briand.app/schemas/memory/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      trace: {
        schema: 'https://briand.app/schemas/trace/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      feedback: {
        schema: 'https://briand.app/schemas/feedback/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      attachment: {
        schema: 'https://briand.app/schemas/attachment/v1',
        dataFormats: ['application/octet-stream'],
        encryptionRequired: true,
      },
      session: {
        schema: 'https://briand.app/schemas/session-anchor/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      delta: { dataFormats: ['application/octet-stream'], encryptionRequired: true },
      catalog: {
        schema: 'https://briand.app/schemas/catalog/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      opReceipt: {
        schema: 'https://briand.app/schemas/op-receipt/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      purge: {
        schema: 'https://briand.app/schemas/purge/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      policy: {
        schema: 'https://briand.app/schemas/policy/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      review: {
        schema: 'https://briand.app/schemas/review/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      receipt: {
        schema: 'https://briand.app/schemas/receipt/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      app: { schema: 'https://briand.app/schemas/app/v1', dataFormats: ['application/json'], encryptionRequired: true },
      appVersion: {
        schema: 'https://briand.app/schemas/app-version/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
      appSuggestion: {
        schema: 'https://briand.app/schemas/app-suggestion/v1',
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
      session: {
        $immutable: true,
        $size: { max: 8192 },
        $tags: {
          $requiredTags: ['conversationKey'],
          $allowUndefinedTags: false,
          conversationKey: { type: 'string', minLength: 64, maxLength: 64 },
        },
        delta: { $immutable: true, $size: { max: MAX_SESSION_DELTA_BYTES } },
      },
      catalog: {
        $size: { max: 262_144 },
        $tags: { $requiredTags: ['key'], $allowUndefinedTags: false, key: { type: 'string' } },
      },
      opReceipt: {
        $size: { max: 65_536 },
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
      appSuggestion: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
    },
  } as const,
  codecs: {
    conversation: recordCodecs.json<JsonData>(),
    message: recordCodecs.json<JsonData>(),
    memory: recordCodecs.json<JsonData>(),
    trace: recordCodecs.json<JsonData>(),
    feedback: recordCodecs.json<JsonData>(),
    attachment: attachmentCodec,
    session: recordCodecs.json<SessionAnchorData>(),
    delta: recordCodecs.bytes(),
    catalog: recordCodecs.json<BrowserMetadata>(),
    opReceipt: recordCodecs.json<BrowserMetadata>(),
    purge: recordCodecs.json<PurgeTombstoneRecord>(),
    policy: recordCodecs.json<Record<string, unknown>>(),
    review: recordCodecs.json<Record<string, unknown>>(),
    receipt: recordCodecs.json<Record<string, unknown>>(),
    app: recordCodecs.json<Record<string, unknown>>(),
    appVersion: recordCodecs.json<Record<string, unknown>>(),
    appSuggestion: recordCodecs.json<Record<string, unknown>>(),
  },
});

/** Separate encrypted cache module so standalone micro-dapps with external data
 * sources never request access to the user's private Briand conversations/traces. */
export const AppCacheProtocol = defineModule({
  definition: {
    module: APP_CACHE_PROTOCOL_URI,
    published: false,
    types: {
      cache: {
        schema: 'https://briand.app/schemas/app-cache/v1',
        dataFormats: ['application/json'],
        encryptionRequired: true,
      },
    },
    structure: {
      cache: { $size: { max: 524_288 }, $tags: { $allowUndefinedTags: true } },
    },
  } as const,
  codecs: {
    cache: recordCodecs.json<Record<string, unknown>>(),
  },
});

export const BriandApplication = defineApplicationManifest({
  modules: [{ module: BriandProtocol, permissions: ['read', 'write', 'delete'] }],
} as const);
