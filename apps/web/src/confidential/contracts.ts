/**
 * Browser-safe confidential protocol, channel, queue envelope, and attestation
 * contracts aligned 1:1 with @crypto-attest (`feat/conf-crypto`).
 *
 * Pure WebCrypto (X25519 + HKDF-SHA-256 + AES-256-GCM + Ed25519), zero Node imports.
 * Once `feat/conf-crypto` is merged into the integration branch, these definitions
 * can be re-exported directly from `@briand/shared/briand-private-protocol`,
 * `@briand/shared/confidential-channel`, and `@briand/shared/confidential-attestation`.
 */
import { defineApplicationManifest, defineModule, recordCodecs } from '@enbox/api';
import { MAX_ATTACHMENT_BYTES } from '@briand/shared/attachments';
import {
  attachmentCodec,
  type BrowserMetadata,
  type JsonData,
  type PurgeTombstoneRecord,
} from '@briand/shared/briand-protocol';
import { fromBase64Url, sha256Hex, toBase64Url } from '@briand/shared/capability-contract';
import type { ProtocolBundle } from '@briand/shared/record-schema';

export const BRIAND_PRIVATE_PROTOCOL_URI = 'https://briand.app/modules/briand-private/v1';
export const WORKSPACE_SECRETS_PROTOCOL_URI = 'https://briand.app/modules/workspace-secrets/v1';

export const PRIVATE_RESERVED_MODULE_URIS: readonly string[] = [
  BRIAND_PRIVATE_PROTOCOL_URI,
  WORKSPACE_SECRETS_PROTOCOL_URI,
];

export interface WorkspaceUserKeyRecord {
  schemaVersion: 1;
  keyId: string;
  /** Base64url-encoded 32-byte AES-256-GCM master key (`K_user`). */
  kUser: string;
  createdAt: string;
}

/**
 * Separate confidential Briand vault (`briand-private/v1`).
 * Uses private schema URIs distinct from standard `briand.app`'s `BriandProtocol`,
 * so standard `briand.app` grants never grant access to confidential data.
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
 * Singleton secrets module (`workspace-secrets/v1`) storing `K_user` with
 * Enbox's `$recordLimit: { max: 1 }` so concurrent first-setup devices
 * deterministically converge on the same key.
 */
export const WorkspaceSecretsProtocol = defineModule({
  definition: {
    module: WORKSPACE_SECRETS_PROTOCOL_URI,
    published: false,
    types: {
      userKey: {
        schema: 'https://briand.app/schemas/workspace-secret-key/v1',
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

export const BriandPrivateApplication = defineApplicationManifest({
  modules: [
    { module: BriandPrivateProtocol, permissions: ['read', 'write', 'delete'] },
    { module: WorkspaceSecretsProtocol, permissions: ['read', 'write', 'delete'] },
  ],
} as const);

const PRIVATE_WORKSPACE_BUNDLES: readonly ProtocolBundle[] = [
  {
    id: BRIAND_PRIVATE_PROTOCOL_URI,
    label: 'Private Briand workspace',
    description: 'Your confidential chats, memories, traces, files, apps, and reviews.',
    definition: BriandPrivateProtocol.definition,
    schemas: {},
    source: 'catalog',
  },
  {
    id: WORKSPACE_SECRETS_PROTOCOL_URI,
    label: 'Workspace encryption key',
    description: 'Your single encrypted workspace key (K_user) shared across your private devices.',
    definition: WorkspaceSecretsProtocol.definition,
    schemas: {},
    source: 'catalog',
  },
];

export function privateInternalWorkspaceBundle(uri: string): ProtocolBundle | undefined {
  return PRIVATE_WORKSPACE_BUNDLES.find(bundle => bundle.definition.module === uri);
}

export function isPrivateReservedModule(uri: string): boolean {
  return PRIVATE_RESERVED_MODULE_URIS.includes(uri);
}

export function isConfidentialVaultModule(uri: string): boolean {
  return uri === BRIAND_PRIVATE_PROTOCOL_URI || uri === WORKSPACE_SECRETS_PROTOCOL_URI;
}

export function standardAppHasSharedAccessWarning(
  moduleUri: string,
  standardGrantedModules: ReadonlySet<string> | readonly string[],
): boolean {
  if (!moduleUri || isConfidentialVaultModule(moduleUri)) return false;
  const set = standardGrantedModules instanceof Set ? standardGrantedModules : new Set(standardGrantedModules);
  return set.has(moduleUri);
}

export async function deriveUserKeyId(kUserBytes: Uint8Array): Promise<string> {
  if (kUserBytes.byteLength !== 32) {
    throw new Error('K_user must be exactly 32 bytes.');
  }
  const hash = await sha256Hex(kUserBytes);
  return hash.slice(0, 16);
}

export async function generateWorkspaceUserKey(createdAt = new Date().toISOString()): Promise<WorkspaceUserKeyRecord> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  try {
    return {
      schemaVersion: 1,
      keyId: await deriveUserKeyId(bytes),
      kUser: toBase64Url(bytes),
      createdAt,
    };
  } finally {
    bytes.fill(0);
  }
}

export function validateWorkspaceUserKeyRecord(record: unknown): record is WorkspaceUserKeyRecord {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const r = record as Partial<WorkspaceUserKeyRecord>;
  if (r.schemaVersion !== 1) return false;
  if (typeof r.keyId !== 'string' || !/^[A-Za-z0-9_-]{8,32}$/.test(r.keyId)) return false;
  if (typeof r.kUser !== 'string' || typeof r.createdAt !== 'string' || !Number.isFinite(Date.parse(r.createdAt))) {
    return false;
  }
  try {
    return fromBase64Url(r.kUser).byteLength === 32;
  } catch {
    return false;
  }
}

/** Deterministic oldest-wins singleton convergence: oldest `dateCreated`, then lexicographic `id`. */
export function selectCanonicalUserKeyRecord<
  T extends { id: string; dateCreated: string; data: WorkspaceUserKeyRecord },
>(records: readonly T[]): T | undefined {
  const valid = records.filter(item => validateWorkspaceUserKeyRecord(item.data));
  if (!valid.length) return undefined;
  return [...valid].sort((a, b) => {
    const tA = Date.parse(a.dateCreated);
    const tB = Date.parse(b.dateCreated);
    if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tA - tB;
    const cmp = a.dateCreated.localeCompare(b.dateCreated);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  })[0];
}

// ============================================================================
// Confidential Session Channel & Queue Envelope (aligned with #11)
// ============================================================================

export const CONFIDENTIAL_CHANNEL_VERSION = 1 as const;
export const QUEUE_ENVELOPE_VERSION = 1 as const;

export type ConfidentialChannelRole = 'browser' | 'worker' | 'key-locker' | 'mcp-ingress';
export type ConfidentialDirection = 'i2r' | 'r2i';

export interface ConfidentialChannelBinding {
  version: 1;
  sessionId: string;
  quoteHash: string;
  challengeB: string;
  pkB: string;
  pkW: string;
  role: ConfidentialChannelRole;
  peerRole: ConfidentialChannelRole;
}

export interface ConfidentialChannelFrame {
  version: 1;
  sessionId: string;
  direction: ConfidentialDirection;
  senderRole: ConfidentialChannelRole;
  seq: number;
  type: string;
  nonce: string;
  ciphertext: string;
}

export interface SealedWorkerCredentialsEnvelope {
  version: 1;
  sessionId: string;
  quoteHash: string;
  challengeB: string;
  epk: string;
  nonce: string;
  ciphertext: string;
  sealedAt: string;
}

export type QueueEnvelopeDirection =
  'browser_to_worker' | 'worker_to_browser' | 'worker_to_queue' | 'queue_to_browser' | 'locker_to_worker';

export type QueueEnvelopeField =
  'submission' | 'checkpoint_ct' | 'result' | 'error' | 'event' | 'progress' | 'command' | 'status';

export interface QueueEnvelopeAadParams {
  workspace: string;
  jobId: string;
  keyId: string;
  field: QueueEnvelopeField;
  direction: QueueEnvelopeDirection;
  version: 1;
}

export interface EncryptedQueueEnvelope extends QueueEnvelopeAadParams {
  nonce: string;
  ciphertext: string;
}

export class QueueKeyMismatchError extends Error {
  readonly code = 'KEY_ID_MISMATCH';
  constructor(
    public readonly expectedKeyId: string,
    public readonly actualKeyId: string,
  ) {
    super(`Queue envelope keyId mismatch (expected ${expectedKeyId}, received ${actualKeyId}).`);
    this.name = 'QueueKeyMismatchError';
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeLengthPrefixed(...parts: Array<string | Uint8Array | number>): Uint8Array {
  const encoded = parts.map(part => {
    if (part instanceof Uint8Array) return part;
    return textEncoder.encode(String(part));
  });
  let total = 0;
  for (const part of encoded) total += 4 + part.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const part of encoded) {
    view.setUint32(offset, part.byteLength, false);
    offset += 4;
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function xorNonceWithSeq(baseIv: Uint8Array, seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error('Invalid channel sequence number.');
  }
  const nonce = new Uint8Array(12);
  nonce.set(baseIv);
  const view = new DataView(nonce.buffer);
  const hi = Math.floor(seq / 0x1_0000_0000);
  const lo = seq >>> 0;
  view.setUint32(4, view.getUint32(4, false) ^ hi, false);
  view.setUint32(8, view.getUint32(8, false) ^ lo, false);
  return nonce;
}

export async function generateX25519RawKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyRaw: Uint8Array;
  publicKeyBase64Url: string;
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyRaw: raw,
    publicKeyBase64Url: toBase64Url(raw),
  };
}

export async function computeReportDataCommitment(params: {
  challengeB: string;
  pkW: string;
  pkB: string;
  sessionId: string;
  role: ConfidentialChannelRole;
  version?: number;
}): Promise<Uint8Array> {
  const version = params.version ?? CONFIDENTIAL_CHANNEL_VERSION;
  const transcript = encodeLengthPrefixed(
    'briand-tdx-report-data-v1',
    version,
    params.sessionId,
    params.role,
    params.challengeB,
    params.pkB,
    params.pkW,
  );
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', transcript as BufferSource));
  const pkWBytes = fromBase64Url(params.pkW);
  if (pkWBytes.byteLength !== 32) {
    throw new Error('pkW must be 32 raw X25519 bytes.');
  }
  const out = new Uint8Array(64);
  out.set(hash, 0);
  out.set(pkWBytes, 32);
  return out;
}

function bindingTranscriptBytes(binding: ConfidentialChannelBinding): Uint8Array {
  return encodeLengthPrefixed(
    'briand-confidential-channel-v1',
    binding.version,
    binding.sessionId,
    binding.quoteHash,
    binding.challengeB,
    binding.pkB,
    binding.pkW,
    binding.role,
    binding.peerRole,
  );
}

function frameAadBytes(
  binding: ConfidentialChannelBinding,
  direction: ConfidentialDirection,
  senderRole: ConfidentialChannelRole,
  seq: number,
  type: string,
): Uint8Array {
  return encodeLengthPrefixed(
    'briand-frame-aad-v1',
    binding.version,
    binding.sessionId,
    binding.quoteHash,
    binding.challengeB,
    binding.pkB,
    binding.pkW,
    binding.role,
    binding.peerRole,
    direction,
    senderRole,
    seq,
    type,
  );
}

async function hkdfExpand(secret: Uint8Array, salt: Uint8Array, info: string, byteLength: number): Promise<Uint8Array> {
  const hkdfKey = await crypto.subtle.importKey('raw', secret as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: textEncoder.encode(info) },
    hkdfKey,
    byteLength * 8,
  );
  return new Uint8Array(bits);
}

export interface ConfidentialChannel {
  readonly binding: ConfidentialChannelBinding;
  sealFrame(type: string, payload: unknown): Promise<ConfidentialChannelFrame>;
  openFrame<T = unknown>(frame: ConfidentialChannelFrame): Promise<{ type: string; payload: T; seq: number }>;
  confirmTag(): Promise<string>;
  verifyConfirmTag(tag: string): Promise<boolean>;
  zeroize(): void;
  getNextSendSeq(): number;
  getNextRecvSeq(): number;
}

export async function createConfidentialChannel(params: {
  binding: ConfidentialChannelBinding;
  localPrivateKey: CryptoKey;
  isInitiator: boolean;
}): Promise<ConfidentialChannel> {
  const { binding, localPrivateKey, isInitiator } = params;
  if (binding.version !== CONFIDENTIAL_CHANNEL_VERSION) {
    throw new Error('Unsupported confidential channel version.');
  }
  const peerPubBytes = fromBase64Url(isInitiator ? binding.pkW : binding.pkB);
  if (peerPubBytes.byteLength !== 32) {
    throw new Error('Peer X25519 public key must be 32 bytes.');
  }
  const peerPubKey = await crypto.subtle.importKey('raw', peerPubBytes as BufferSource, { name: 'X25519' }, false, []);
  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: peerPubKey }, localPrivateKey, 256),
  );
  const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', bindingTranscriptBytes(binding) as BufferSource));
  const sendDir: ConfidentialDirection = isInitiator ? 'i2r' : 'r2i';
  const recvDir: ConfidentialDirection = isInitiator ? 'r2i' : 'i2r';
  const localRole = isInitiator ? binding.role : binding.peerRole;
  const expectedPeerRole = isInitiator ? binding.peerRole : binding.role;

  const [sendKeyRaw, recvKeyRaw, sendIvBase, recvIvBase, confirmBytes] = await Promise.all([
    hkdfExpand(sharedBits, salt, `key:${sendDir}`, 32),
    hkdfExpand(sharedBits, salt, `key:${recvDir}`, 32),
    hkdfExpand(sharedBits, salt, `iv:${sendDir}`, 12),
    hkdfExpand(sharedBits, salt, `iv:${recvDir}`, 12),
    hkdfExpand(sharedBits, salt, 'confirm-tag-v1', 32),
  ]);
  sharedBits.fill(0);

  let sendKey: CryptoKey | undefined = await crypto.subtle.importKey(
    'raw',
    sendKeyRaw as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  let recvKey: CryptoKey | undefined = await crypto.subtle.importKey(
    'raw',
    recvKeyRaw as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  sendKeyRaw.fill(0);
  recvKeyRaw.fill(0);

  let nextSendSeq = 0;
  let nextRecvSeq = 0;
  let closed = false;

  const assertOpen = () => {
    if (closed || !sendKey || !recvKey) throw new Error('Confidential channel is closed.');
  };

  return {
    binding,
    async sealFrame(type: string, payload: unknown): Promise<ConfidentialChannelFrame> {
      assertOpen();
      const seq = nextSendSeq++;
      const nonce = xorNonceWithSeq(sendIvBase, seq);
      const aad = frameAadBytes(binding, sendDir, localRole, seq, type);
      const plaintext = textEncoder.encode(JSON.stringify(payload));
      const ct = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
          sendKey!,
          plaintext,
        ),
      );
      return {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: binding.sessionId,
        direction: sendDir,
        senderRole: localRole,
        seq,
        type,
        nonce: toBase64Url(nonce),
        ciphertext: toBase64Url(ct),
      };
    },
    async openFrame<T = unknown>(frame: ConfidentialChannelFrame): Promise<{ type: string; payload: T; seq: number }> {
      assertOpen();
      if (!frame || typeof frame !== 'object') throw new Error('Malformed confidential channel frame.');
      if (frame.version !== CONFIDENTIAL_CHANNEL_VERSION) throw new Error('Channel frame version mismatch.');
      if (frame.sessionId !== binding.sessionId) throw new Error('Channel frame sessionId mismatch.');
      if (frame.direction !== recvDir) throw new Error('Channel frame direction mismatch.');
      if (frame.senderRole !== expectedPeerRole) throw new Error('Channel frame sender role mismatch.');
      if (frame.seq !== nextRecvSeq) {
        throw new Error(`Channel frame sequence error (expected ${nextRecvSeq}, got ${frame.seq}).`);
      }
      const expectedNonce = xorNonceWithSeq(recvIvBase, frame.seq);
      const suppliedNonce = fromBase64Url(frame.nonce);
      if (!constantTimeEqual(expectedNonce, suppliedNonce)) {
        throw new Error('Channel frame nonce mismatch.');
      }
      const aad = frameAadBytes(binding, recvDir, expectedPeerRole, frame.seq, frame.type);
      const ct = fromBase64Url(frame.ciphertext);
      const decrypted = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: suppliedNonce as BufferSource, additionalData: aad as BufferSource },
          recvKey!,
          ct as BufferSource,
        ),
      );
      nextRecvSeq++;
      return {
        type: frame.type,
        payload: JSON.parse(textDecoder.decode(decrypted)) as T,
        seq: frame.seq,
      };
    },
    async confirmTag(): Promise<string> {
      assertOpen();
      return toBase64Url(confirmBytes);
    },
    async verifyConfirmTag(tag: string): Promise<boolean> {
      assertOpen();
      try {
        return constantTimeEqual(fromBase64Url(tag), confirmBytes);
      } catch {
        return false;
      }
    },
    zeroize(): void {
      closed = true;
      sendKey = undefined;
      recvKey = undefined;
      sendIvBase.fill(0);
      recvIvBase.fill(0);
      confirmBytes.fill(0);
    },
    getNextSendSeq: () => nextSendSeq,
    getNextRecvSeq: () => nextRecvSeq,
  };
}

function buildWorkerCredsAad(binding: ConfidentialChannelBinding, epk: string, sealedAt: string): Uint8Array {
  return encodeLengthPrefixed(
    'briand-worker-creds-v1',
    binding.version,
    binding.sessionId,
    binding.quoteHash,
    binding.challengeB,
    binding.pkB,
    binding.pkW,
    binding.role,
    binding.peerRole,
    epk,
    sealedAt,
  );
}

export async function sealWorkerCredentials<TPayload = Record<string, unknown>>(
  binding: ConfidentialChannelBinding,
  workerPkW: string,
  payload: TPayload,
  sealedAt = new Date().toISOString(),
): Promise<SealedWorkerCredentialsEnvelope> {
  if (workerPkW !== binding.pkW) {
    throw new Error('Worker public key does not match verified binding.');
  }
  const ephem = await generateX25519RawKeyPair();
  const workerPubBytes = fromBase64Url(workerPkW);
  if (workerPubBytes.byteLength !== 32) throw new Error('workerPkW must be 32 bytes.');
  const workerPubKey = await crypto.subtle.importKey(
    'raw',
    workerPubBytes as BufferSource,
    { name: 'X25519' },
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: workerPubKey }, ephem.privateKey, 256),
  );
  const salt = new Uint8Array(
    await crypto.subtle.digest(
      'SHA-256',
      buildWorkerCredsAad(binding, ephem.publicKeyBase64Url, sealedAt) as BufferSource,
    ),
  );
  const keyRaw = await hkdfExpand(shared, salt, 'briand-hpke-creds-key-v1', 32);
  shared.fill(0);
  const aesKey = await crypto.subtle.importKey('raw', keyRaw as BufferSource, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
  ]);
  keyRaw.fill(0);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aad = buildWorkerCredsAad(binding, ephem.publicKeyBase64Url, sealedAt);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  try {
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
        aesKey,
        plaintext,
      ),
    );
    return {
      version: 1,
      sessionId: binding.sessionId,
      quoteHash: binding.quoteHash,
      challengeB: binding.challengeB,
      epk: ephem.publicKeyBase64Url,
      nonce: toBase64Url(nonce),
      ciphertext: toBase64Url(ct),
      sealedAt,
    };
  } finally {
    plaintext.fill(0);
  }
}

export async function unsealWorkerCredentials<TPayload = Record<string, unknown>>(
  envelope: SealedWorkerCredentialsEnvelope,
  workerPrivateKey: CryptoKey,
  expectedBinding: ConfidentialChannelBinding,
): Promise<TPayload> {
  if (!envelope || envelope.version !== 1) throw new Error('Invalid credentials envelope.');
  if (
    envelope.sessionId !== expectedBinding.sessionId ||
    envelope.quoteHash !== expectedBinding.quoteHash ||
    envelope.challengeB !== expectedBinding.challengeB
  ) {
    throw new Error('Credentials envelope binding mismatch.');
  }
  const epkBytes = fromBase64Url(envelope.epk);
  const epkKey = await crypto.subtle.importKey('raw', epkBytes as BufferSource, { name: 'X25519' }, false, []);
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: epkKey }, workerPrivateKey, 256),
  );
  const aad = buildWorkerCredsAad(expectedBinding, envelope.epk, envelope.sealedAt);
  const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', aad as BufferSource));
  const keyRaw = await hkdfExpand(shared, salt, 'briand-hpke-creds-key-v1', 32);
  shared.fill(0);
  const aesKey = await crypto.subtle.importKey('raw', keyRaw as BufferSource, { name: 'AES-GCM', length: 256 }, false, [
    'decrypt',
  ]);
  keyRaw.fill(0);
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64Url(envelope.nonce) as BufferSource, additionalData: aad as BufferSource },
      aesKey,
      fromBase64Url(envelope.ciphertext) as BufferSource,
    ),
  );
  try {
    return JSON.parse(textDecoder.decode(decrypted)) as TPayload;
  } finally {
    decrypted.fill(0);
  }
}

function buildQueueAadBytes(params: QueueEnvelopeAadParams): Uint8Array {
  return encodeLengthPrefixed(
    'briand-queue-envelope-v1',
    params.version,
    params.workspace,
    params.jobId,
    params.keyId,
    params.field,
    params.direction,
  );
}

export async function encryptQueueEnvelope(
  kUserBytes: Uint8Array,
  params: QueueEnvelopeAadParams,
  payload: unknown,
): Promise<EncryptedQueueEnvelope> {
  if (kUserBytes.byteLength !== 32) throw new Error('K_user must be 32 bytes.');
  if (params.version !== QUEUE_ENVELOPE_VERSION) throw new Error('Unsupported queue envelope version.');
  const aesKey = await crypto.subtle.importKey(
    'raw',
    kUserBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const aad = buildQueueAadBytes(params);
  const plaintext = textEncoder.encode(JSON.stringify(payload));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
      aesKey,
      plaintext,
    ),
  );
  return {
    ...params,
    nonce: toBase64Url(nonce),
    ciphertext: toBase64Url(ct),
  };
}

export async function decryptQueueEnvelope<T = unknown>(
  kUserBytes: Uint8Array,
  envelope: EncryptedQueueEnvelope,
  expected: Pick<QueueEnvelopeAadParams, 'workspace' | 'jobId' | 'field' | 'direction'> & { keyId?: string },
): Promise<T> {
  if (kUserBytes.byteLength !== 32) throw new Error('K_user must be 32 bytes.');
  if (!envelope || envelope.version !== QUEUE_ENVELOPE_VERSION) {
    throw new Error('Invalid or unsupported queue envelope.');
  }
  const actualKeyId = await deriveUserKeyId(kUserBytes);
  if (envelope.keyId !== (expected.keyId ?? actualKeyId)) {
    throw new QueueKeyMismatchError(expected.keyId ?? actualKeyId, envelope.keyId);
  }
  if (
    envelope.workspace !== expected.workspace ||
    envelope.jobId !== expected.jobId ||
    envelope.field !== expected.field ||
    envelope.direction !== expected.direction
  ) {
    throw new Error('Queue envelope AAD metadata mismatch.');
  }
  const aesKey = await crypto.subtle.importKey(
    'raw',
    kUserBytes as BufferSource,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const aad = buildQueueAadBytes(envelope);
  const decrypted = new Uint8Array(
    await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64Url(envelope.nonce) as BufferSource,
        additionalData: aad as BufferSource,
      },
      aesKey,
      fromBase64Url(envelope.ciphertext) as BufferSource,
    ),
  );
  return JSON.parse(textDecoder.decode(decrypted)) as T;
}

// ============================================================================
// Attestation Verification & Clock Sanity (aligned with #11)
// ============================================================================

export const CLOCK_SKEW_MIN_SECONDS = 300;
export const CLOCK_SKEW_DEFAULT_SECONDS = 450;
export const CLOCK_SKEW_MAX_SECONDS = 600;

export function checkClockSanity(params: {
  guestTimeSeconds: number;
  browserTimeSeconds: number;
  imageBuildTimeSeconds: number;
  maxSkewSeconds?: number;
}): { ok: true; skewSeconds: number } | { ok: false; code: string; reason: string; userMessage: string } {
  const { guestTimeSeconds, browserTimeSeconds, imageBuildTimeSeconds } = params;
  if (
    !Number.isFinite(guestTimeSeconds) ||
    !Number.isFinite(browserTimeSeconds) ||
    !Number.isFinite(imageBuildTimeSeconds)
  ) {
    return {
      ok: false,
      code: 'CLOCK_INVALID',
      reason: 'Missing or non-finite attestation timestamp.',
      userMessage: 'Could not verify server time — check your device time and try again.',
    };
  }
  const rawMax = params.maxSkewSeconds ?? CLOCK_SKEW_DEFAULT_SECONDS;
  const maxSkewSeconds = Math.max(CLOCK_SKEW_MIN_SECONDS, Math.min(CLOCK_SKEW_MAX_SECONDS, rawMax));
  if (guestTimeSeconds < imageBuildTimeSeconds) {
    return {
      ok: false,
      code: 'CLOCK_BEFORE_BUILD',
      reason: `Guest clock ${guestTimeSeconds} precedes image build date ${imageBuildTimeSeconds}.`,
      userMessage: 'The private workspace clock appears out of date. Check your device time and retry.',
    };
  }
  const skewSeconds = guestTimeSeconds - browserTimeSeconds;
  if (Math.abs(skewSeconds) > maxSkewSeconds) {
    return {
      ok: false,
      code: 'CLOCK_SKEW_EXCEEDED',
      reason: `Clock skew ${skewSeconds}s exceeds ±${maxSkewSeconds}s tolerance.`,
      userMessage:
        'Your device clock appears out of sync with the private workspace. Please check your device time and retry.',
    };
  }
  return { ok: true, skewSeconds };
}

export interface PinnedManifestPublicKey {
  keyId: string;
  /** Base64url-encoded raw 32-byte Ed25519 public key. */
  publicKeyBase64Url: string;
}

export interface ReleaseManifestPayload {
  schemaVersion: 1;
  channel: string;
  version: string;
  imageBuildTimeSeconds: number;
  expiresAtSeconds: number;
  mrTd: string;
  rtMrs: { rtMr0: string; rtMr1: string; rtMr2: string; rtMr3: string };
  allowedProjects?: string[];
  allowedZones?: string[];
  expectedCmdlineHash?: string;
  expectedVerityRootHash?: string;
  buildFingerprint?: string;
}

export interface SignedReleaseManifest {
  keyId: string;
  payload: ReleaseManifestPayload;
  signature: string;
}

export interface TdxQuoteCollateralBundle {
  pckCrlIssuerChain: string;
  rootCaCrl: string;
  pckCrl: string;
  tcbInfoIssuerChain: string;
  tcbInfo: string;
  tcbInfoSignature: string;
  qeIdentityIssuerChain: string;
  qeIdentity: string;
  qeIdentitySignature: string;
  pckCertificateChain?: string;
}

export interface AttestationEvidenceBundle {
  schemaVersion: 1;
  quote: string;
  ccel?: string;
  ccelTable?: string;
  collateral: TdxQuoteCollateralBundle;
  guestTimeSeconds: number;
  gcpPzid?: { projectId?: string; projectNumber?: string; zone: string; instanceId: string };
  pkW: string;
  sessionId: string;
  role: ConfidentialChannelRole;
  manifest: SignedReleaseManifest;
  source?: 'configfs-tsm';
}

export interface TdxVerifierResult {
  ok: true;
  tcbStatus: string;
  advisoryIds: string[];
  mrTd: string;
  mrOwner: string;
  rtMrs: { rtMr0: string; rtMr1: string; rtMr2: string; rtMr3: string };
  reportData: Uint8Array;
  tdAttributes: { debug: boolean; perfmon: boolean; septVeDisable: boolean };
  ccel?: { cmdlineHash?: string; verityRootHash?: string };
}

export interface TdxVerifierBackend {
  verifyQuote(params: {
    quoteBytes: Uint8Array;
    collateral: TdxQuoteCollateralBundle;
    nowSeconds: number;
    ccelBytes?: Uint8Array;
    ccelTableBytes?: Uint8Array;
    gcpPzid?: AttestationEvidenceBundle['gcpPzid'];
  }): Promise<TdxVerifierResult | { ok: false; code: string; reason: string }>;
}

export async function verifySignedReleaseManifest(
  manifest: SignedReleaseManifest,
  pinnedKeys: readonly PinnedManifestPublicKey[],
  options?: { nowSeconds?: number; expectedChannel?: string },
): Promise<{ ok: true; payload: ReleaseManifestPayload } | { ok: false; code: string; reason: string }> {
  if (!pinnedKeys.length) {
    return { ok: false, code: 'NO_PINNED_KEYS', reason: 'No pinned release manifest public keys configured.' };
  }
  if (!manifest || !manifest.payload || manifest.payload.schemaVersion !== 1) {
    return { ok: false, code: 'MANIFEST_INVALID', reason: 'Malformed release manifest.' };
  }
  const pinned = pinnedKeys.find(k => k.keyId === manifest.keyId);
  if (!pinned) {
    return { ok: false, code: 'MANIFEST_KEY_UNPINNED', reason: `Manifest keyId ${manifest.keyId} is not pinned.` };
  }
  try {
    const pubBytes = fromBase64Url(pinned.publicKeyBase64Url);
    if (pubBytes.byteLength !== 32) {
      return { ok: false, code: 'MANIFEST_KEY_INVALID', reason: 'Pinned Ed25519 key must be 32 bytes.' };
    }
    const pubKey = await crypto.subtle.importKey('raw', pubBytes as BufferSource, { name: 'Ed25519' }, false, [
      'verify',
    ]);
    const canonical = encodeLengthPrefixed('briand-release-manifest-v1', JSON.stringify(manifest.payload));
    const sigBytes = fromBase64Url(manifest.signature);
    const valid = await crypto.subtle.verify(
      { name: 'Ed25519' },
      pubKey,
      sigBytes as BufferSource,
      canonical as BufferSource,
    );
    if (!valid) {
      return { ok: false, code: 'MANIFEST_SIGNATURE_INVALID', reason: 'Release manifest signature failed.' };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'MANIFEST_VERIFY_ERROR',
      reason: err instanceof Error ? err.message : 'Manifest verification failed.',
    };
  }
  if (options?.expectedChannel && manifest.payload.channel !== options.expectedChannel) {
    return {
      ok: false,
      code: 'MANIFEST_CHANNEL_MISMATCH',
      reason: `Expected release channel ${options.expectedChannel}, got ${manifest.payload.channel}.`,
    };
  }
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (nowSeconds > manifest.payload.expiresAtSeconds) {
    return { ok: false, code: 'MANIFEST_EXPIRED', reason: 'Release manifest has expired.' };
  }
  return { ok: true, payload: manifest.payload };
}

export async function verifyAttestationEvidence(
  bundle: AttestationEvidenceBundle,
  params: {
    challengeB: string;
    pkB: string;
    sessionId: string;
    expectedRole: ConfidentialChannelRole;
    pinnedManifestKeys: readonly PinnedManifestPublicKey[];
    browserTimeSeconds: number;
    maxClockSkewSeconds?: number;
    expectedChannel?: string;
    requireCcel?: boolean;
  },
  verifierBackend: TdxVerifierBackend,
): Promise<
  | {
      ok: true;
      quoteHash: string;
      binding: ConfidentialChannelBinding;
      verifiedManifest: ReleaseManifestPayload;
      tcbStatus: string;
      advisoryIds: string[];
      mrTd: string;
      mrOwner: string;
      rtMrs: { rtMr0: string; rtMr1: string; rtMr2: string; rtMr3: string };
      pkW: string;
      ccel?: TdxVerifierResult['ccel'];
      clockSkewSeconds: number;
    }
  | { ok: false; code: string; reason: string; userMessage: string }
> {
  const fail = (code: string, reason: string, userMessage: string) => ({
    ok: false as const,
    code,
    reason,
    userMessage,
  });
  if (!bundle || bundle.schemaVersion !== 1) {
    return fail(
      'EVIDENCE_INVALID',
      'Unsupported attestation bundle schema.',
      'Private workspace verification failed — invalid attestation evidence.',
    );
  }
  if (bundle.sessionId !== params.sessionId) {
    return fail(
      'SESSION_ID_MISMATCH',
      'Evidence sessionId does not match requested session.',
      'Private workspace verification failed — session mismatch.',
    );
  }
  if (bundle.role !== params.expectedRole) {
    return fail(
      'ROLE_MISMATCH',
      `Expected role ${params.expectedRole}, got ${bundle.role}.`,
      'Private workspace verification failed — unexpected enclave role.',
    );
  }

  // 1. Verify signed release manifest against pinned keys bundled in private.briand.app.
  const manifestResult = await verifySignedReleaseManifest(bundle.manifest, params.pinnedManifestKeys, {
    nowSeconds: params.browserTimeSeconds,
    expectedChannel: params.expectedChannel,
  });
  if (!manifestResult.ok) {
    return fail(
      manifestResult.code,
      manifestResult.reason,
      'Private workspace verification failed — unverified release manifest.',
    );
  }
  const manifest = manifestResult.payload;

  // 2. Clock sanity check: guest >= imageBuildDate AND within ±5–10 min of browser clock.
  const clockResult = checkClockSanity({
    guestTimeSeconds: bundle.guestTimeSeconds,
    browserTimeSeconds: params.browserTimeSeconds,
    imageBuildTimeSeconds: manifest.imageBuildTimeSeconds,
    maxSkewSeconds: params.maxClockSkewSeconds,
  });
  if (!clockResult.ok) {
    return fail(clockResult.code, clockResult.reason, clockResult.userMessage);
  }

  // 3. Offline WASM TDX quote + bundled PCS collateral + CCEL verification.
  if (params.requireCcel !== false && !bundle.ccel) {
    return fail(
      'CCEL_MISSING',
      'Missing CCEL event log required to verify boot cmdline and dm-verity root hash.',
      'Private workspace verification failed — missing boot measurement log.',
    );
  }
  let quoteBytes: Uint8Array;
  let ccelBytes: Uint8Array | undefined;
  let ccelTableBytes: Uint8Array | undefined;
  try {
    quoteBytes = fromBase64Url(bundle.quote);
    ccelBytes = bundle.ccel ? fromBase64Url(bundle.ccel) : undefined;
    ccelTableBytes = bundle.ccelTable ? fromBase64Url(bundle.ccelTable) : undefined;
  } catch {
    return fail(
      'EVIDENCE_ENCODING_INVALID',
      'Failed to decode quote or CCEL base64url bytes.',
      'Private workspace verification failed — malformed attestation bytes.',
    );
  }

  const verified = await verifierBackend.verifyQuote({
    quoteBytes,
    collateral: bundle.collateral,
    nowSeconds: params.browserTimeSeconds,
    ccelBytes,
    ccelTableBytes,
    gcpPzid: bundle.gcpPzid,
  });
  if (!verified.ok) {
    return fail(
      verified.code,
      verified.reason,
      'Private workspace verification failed — hardware attestation rejected.',
    );
  }

  // 4. Enforce hardened TDX attributes (DEBUG=0, PERFMON=0, SEPT_VE_DISABLE=1).
  if (verified.tdAttributes.debug || verified.tdAttributes.perfmon || !verified.tdAttributes.septVeDisable) {
    return fail(
      'TD_ATTRIBUTES_INVALID',
      'TDX guest attributes violate production policy.',
      'Private workspace verification failed — enclave security flags rejected.',
    );
  }

  // 5. Enforce report_data commitment binding challenge_B, PK_B, PK_W, sessionId, role.
  const expectedReportData = await computeReportDataCommitment({
    challengeB: params.challengeB,
    pkB: params.pkB,
    pkW: bundle.pkW,
    sessionId: params.sessionId,
    role: params.expectedRole,
  });
  if (!constantTimeEqual(verified.reportData, expectedReportData)) {
    return fail(
      'REPORT_DATA_MISMATCH',
      'TDX quote report_data does not match session challenge and keys.',
      'Private workspace verification failed — session binding mismatch.',
    );
  }

  // 6. Enforce manifest measurements & GCP project/zone binding.
  if (verified.mrTd.toLowerCase() !== manifest.mrTd.toLowerCase()) {
    return fail(
      'MR_TD_MISMATCH',
      'Quote MR_TD does not match release manifest.',
      'Private workspace measurement mismatch.',
    );
  }
  if (
    verified.rtMrs.rtMr0.toLowerCase() !== manifest.rtMrs.rtMr0.toLowerCase() ||
    verified.rtMrs.rtMr1.toLowerCase() !== manifest.rtMrs.rtMr1.toLowerCase() ||
    verified.rtMrs.rtMr2.toLowerCase() !== manifest.rtMrs.rtMr2.toLowerCase() ||
    verified.rtMrs.rtMr3.toLowerCase() !== manifest.rtMrs.rtMr3.toLowerCase()
  ) {
    return fail(
      'RTMR_MISMATCH',
      'Quote RT_MR registers do not match release manifest.',
      'Private workspace runtime measurement mismatch.',
    );
  }
  if (manifest.allowedProjects?.length && bundle.gcpPzid?.projectId) {
    if (!manifest.allowedProjects.includes(bundle.gcpPzid.projectId)) {
      return fail(
        'MR_OWNER_PROJECT_MISMATCH',
        'GCP project is not allowed by manifest.',
        'Private workspace host verification failed.',
      );
    }
  }
  if (manifest.allowedZones?.length && bundle.gcpPzid?.zone) {
    if (!manifest.allowedZones.includes(bundle.gcpPzid.zone)) {
      return fail(
        'MR_OWNER_ZONE_MISMATCH',
        'GCP zone is not allowed by manifest.',
        'Private workspace host verification failed.',
      );
    }
  }
  if (manifest.expectedCmdlineHash && verified.ccel?.cmdlineHash !== manifest.expectedCmdlineHash) {
    return fail(
      'CCEL_CMDLINE_MISMATCH',
      'CCEL cmdline hash does not match manifest.',
      'Private workspace boot config mismatch.',
    );
  }
  if (manifest.expectedVerityRootHash && verified.ccel?.verityRootHash !== manifest.expectedVerityRootHash) {
    return fail(
      'CCEL_VERITY_MISMATCH',
      'CCEL dm-verity root hash does not match manifest.',
      'Private workspace image integrity mismatch.',
    );
  }

  const quoteHash = await sha256Hex(quoteBytes);
  const binding: ConfidentialChannelBinding = {
    version: CONFIDENTIAL_CHANNEL_VERSION,
    sessionId: params.sessionId,
    quoteHash,
    challengeB: params.challengeB,
    pkB: params.pkB,
    pkW: bundle.pkW,
    role: 'browser',
    peerRole: params.expectedRole,
  };

  return {
    ok: true,
    quoteHash,
    binding,
    verifiedManifest: manifest,
    tcbStatus: verified.tcbStatus,
    advisoryIds: verified.advisoryIds,
    mrTd: verified.mrTd,
    mrOwner: verified.mrOwner,
    rtMrs: verified.rtMrs,
    pkW: bundle.pkW,
    ccel: verified.ccel,
    clockSkewSeconds: clockResult.skewSeconds,
  };
}
