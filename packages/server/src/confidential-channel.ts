import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CONFIDENTIAL_CHANNEL_VERSION,
  ConfidentialSecurityError,
  MAX_CREDENTIALS_BUNDLE_BYTES,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  type ConfidentialChannelBinding,
  type ConfidentialChannelFrame,
  type ConfidentialChannelRole,
  type ConfidentialDirection,
  type EncryptedQueueEnvelope,
  type QueueEnvelopeAadParams,
  type SealedWorkerCredentialsEnvelope,
} from './confidential-contracts.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
}

export function fromBase64Url(value: string): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new ConfidentialSecurityError('Invalid base64url encoding.', 'INVALID_ENCODING', 400);
  }
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

/** Canonical length-prefixed encoding preventing ambiguity/truncation collisions across AAD fields. */
export function encodeLengthPrefixed(...parts: Array<string | Uint8Array | number>): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const part of parts) {
    const bytes =
      typeof part === 'string' ? encoder.encode(part) : typeof part === 'number' ? encoder.encode(String(part)) : part;
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, bytes.byteLength, false);
    chunks.push(len, bytes);
    total += 4 + bytes.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function deriveUserKeyId(kUserBytes: Uint8Array): string {
  if (kUserBytes.byteLength !== 32) {
    throw new ConfidentialSecurityError('K_user must be exactly 32 bytes.', 'INVALID_KEY_LENGTH', 400);
  }
  const tag = encodeLengthPrefixed('briand-workspace-key-id-v1', kUserBytes);
  return sha256Hex(tag).slice(0, 16);
}

/**
 * Matches `@briand/shared/confidential-channel`'s `computeReportDataCommitment`:
 * `SHA-256(lenPrefixed("briand-tdx-report-data-v1", version, sessionId, role, challengeB, pkB, pkW)) || pkW`
 */
export function computeReportDataCommitment(input: {
  challengeB: string;
  pkW: string;
  pkB: string;
  sessionId: string;
  role: ConfidentialChannelRole;
  version?: number;
}): Uint8Array {
  const pkWBytes = fromBase64Url(input.pkW);
  if (pkWBytes.byteLength !== 32) {
    throw new ConfidentialSecurityError('pkW must be 32 raw X25519 bytes.', 'INVALID_PUBLIC_KEY', 400);
  }
  const commitment = encodeLengthPrefixed(
    'briand-tdx-report-data-v1',
    input.version ?? CONFIDENTIAL_CHANNEL_VERSION,
    input.sessionId,
    input.role,
    input.challengeB,
    input.pkB,
    input.pkW,
  );
  const digest = createHash('sha256').update(commitment).digest();
  const out = new Uint8Array(64);
  out.set(digest, 0);
  out.set(pkWBytes, 32);
  return out;
}

export interface EphemeralX25519KeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyRaw: Uint8Array;
  publicKeyBase64Url: string;
}

export async function generateX25519RawKeyPair(): Promise<EphemeralX25519KeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  // Re-import private key non-extractable so raw key material cannot be read back out via WebCrypto.
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let nonExtractablePriv: CryptoKey;
  try {
    nonExtractablePriv = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']);
  } finally {
    pkcs8.fill(0);
  }
  return {
    privateKey: nonExtractablePriv,
    publicKey: pair.publicKey,
    publicKeyRaw: raw,
    publicKeyBase64Url: toBase64Url(raw),
  };
}

async function importX25519PublicKey(b64u: string): Promise<CryptoKey> {
  const raw = fromBase64Url(b64u);
  if (raw.byteLength !== 32) {
    throw new ConfidentialSecurityError('X25519 public key must be 32 bytes.', 'INVALID_PUBLIC_KEY', 400);
  }
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'X25519' }, true, []);
}

function bindingSaltBytes(binding: ConfidentialChannelBinding): Uint8Array {
  if (
    binding.version !== CONFIDENTIAL_CHANNEL_VERSION ||
    !binding.sessionId ||
    !/^[0-9a-f]{64}$/.test(binding.quoteHash) ||
    !binding.challengeB ||
    !binding.pkB ||
    !binding.pkW
  ) {
    throw new ConfidentialSecurityError('Invalid confidential channel binding.', 'INVALID_CHANNEL_BINDING', 400);
  }
  return encodeLengthPrefixed(
    'briand-conf-channel-v1',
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

function frameAad(
  binding: ConfidentialChannelBinding,
  direction: ConfidentialDirection,
  senderRole: ConfidentialChannelRole,
  seq: number,
  type: string,
): Uint8Array {
  return encodeLengthPrefixed(
    'briand-conf-frame-v1',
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

function deriveNonce(ivBase: Uint8Array, seq: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce.set(ivBase, 0);
  const seqView = new DataView(new ArrayBuffer(8));
  seqView.setBigUint64(0, BigInt(seq), false);
  const seqBytes = new Uint8Array(seqView.buffer);
  for (let i = 0; i < 8; i++) {
    nonce[4 + i] ^= seqBytes[i];
  }
  return nonce;
}

async function hkdfExpand(
  sharedBits: ArrayBuffer,
  salt: Uint8Array,
  info: string,
  byteLen: number,
): Promise<Uint8Array> {
  const ikm = await crypto.subtle.importKey('raw', sharedBits, { name: 'HKDF' }, false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: encoder.encode(info) as BufferSource },
    ikm,
    byteLen * 8,
  );
  return new Uint8Array(derived);
}

async function deriveChannelMaterial(
  binding: ConfidentialChannelBinding,
  localPrivateKey: CryptoKey,
  isInitiator: boolean,
): Promise<{
  sendKey: CryptoKey;
  recvKey: CryptoKey;
  sendIvBase: Uint8Array;
  recvIvBase: Uint8Array;
  confirmKey: Uint8Array;
  sendDirection: ConfidentialDirection;
  recvDirection: ConfidentialDirection;
  localRole: ConfidentialChannelRole;
  remoteRole: ConfidentialChannelRole;
}> {
  const peerPkB64 = isInitiator ? binding.pkW : binding.pkB;
  const peerKey = await importX25519PublicKey(peerPkB64);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: peerKey }, localPrivateKey, 256);
  const salt = bindingSaltBytes(binding);
  const [i2rRaw, r2iRaw, confirmKey] = await Promise.all([
    hkdfExpand(shared, salt, 'briand-conf-i2r-key-iv-v1', 44),
    hkdfExpand(shared, salt, 'briand-conf-r2i-key-iv-v1', 44),
    hkdfExpand(shared, salt, 'briand-conf-confirm-v1', 32),
  ]);
  new Uint8Array(shared).fill(0);

  const importAes = async (raw: Uint8Array) => {
    const keyBytes = raw.slice(0, 32);
    const ivBase = raw.slice(32, 44);
    try {
      const key = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, [
        'encrypt',
        'decrypt',
      ]);
      return { key, ivBase };
    } finally {
      keyBytes.fill(0);
      raw.fill(0);
    }
  };
  const i2r = await importAes(i2rRaw);
  const r2i = await importAes(r2iRaw);
  return isInitiator
    ? {
        sendKey: i2r.key,
        recvKey: r2i.key,
        sendIvBase: i2r.ivBase,
        recvIvBase: r2i.ivBase,
        confirmKey,
        sendDirection: 'i2r',
        recvDirection: 'r2i',
        localRole: binding.peerRole,
        remoteRole: binding.role,
      }
    : {
        sendKey: r2i.key,
        recvKey: i2r.key,
        sendIvBase: r2i.ivBase,
        recvIvBase: i2r.ivBase,
        confirmKey,
        sendDirection: 'r2i',
        recvDirection: 'i2r',
        localRole: binding.role,
        remoteRole: binding.peerRole,
      };
}

export interface ConfidentialSessionChannel {
  readonly binding: ConfidentialChannelBinding;
  sealFrame(type: string, payload: unknown): Promise<ConfidentialChannelFrame>;
  openFrame<T = unknown>(frame: ConfidentialChannelFrame): Promise<{ type: string; payload: T }>;
  confirmTag(): Promise<string>;
  verifyConfirmTag(tag: string): Promise<boolean>;
  getNextSendSeq(): number;
  getNextRecvSeq(): number;
  isZeroized(): boolean;
  zeroize(): void;
}

export async function createConfidentialChannel(input: {
  binding: ConfidentialChannelBinding;
  localPrivateKey: CryptoKey;
  isInitiator: boolean;
}): Promise<ConfidentialSessionChannel> {
  const material = await deriveChannelMaterial(input.binding, input.localPrivateKey, input.isInitiator);
  let sendSeq = 0;
  let recvSeq = 0;
  let zeroized = false;
  let sendKey: CryptoKey | undefined = material.sendKey;
  let recvKey: CryptoKey | undefined = material.recvKey;

  const assertLive = () => {
    if (zeroized || !sendKey || !recvKey) {
      throw new ConfidentialSecurityError('Confidential channel has been zeroized.', 'CHANNEL_CLOSED', 403);
    }
  };

  const computeConfirmTag = async (): Promise<string> => {
    assertLive();
    const macKey = await crypto.subtle.importKey(
      'raw',
      material.confirmKey as BufferSource,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign('HMAC', macKey, bindingSaltBytes(input.binding) as BufferSource),
    );
    return toBase64Url(mac);
  };

  return {
    binding: input.binding,
    async sealFrame(type, payload) {
      assertLive();
      if (!type || typeof type !== 'string' || type.length > 64) {
        throw new ConfidentialSecurityError('Invalid channel frame type.', 'INVALID_FRAME', 400);
      }
      const seq = sendSeq++;
      const nonce = deriveNonce(material.sendIvBase, seq);
      const aad = frameAad(input.binding, material.sendDirection, material.localRole, seq, type);
      const plaintext = encoder.encode(JSON.stringify(payload));
      const encrypted = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
          sendKey!,
          plaintext as BufferSource,
        ),
      );
      plaintext.fill(0);
      return {
        version: CONFIDENTIAL_CHANNEL_VERSION,
        sessionId: input.binding.sessionId,
        direction: material.sendDirection,
        senderRole: material.localRole,
        seq,
        type,
        nonce: toBase64Url(nonce),
        ciphertext: toBase64Url(encrypted),
      };
    },
    async openFrame<T = unknown>(frame: ConfidentialChannelFrame) {
      assertLive();
      if (
        !frame ||
        frame.version !== CONFIDENTIAL_CHANNEL_VERSION ||
        frame.sessionId !== input.binding.sessionId ||
        frame.direction !== material.recvDirection ||
        frame.senderRole !== material.remoteRole ||
        !Number.isSafeInteger(frame.seq) ||
        frame.seq !== recvSeq ||
        typeof frame.type !== 'string' ||
        !frame.type ||
        frame.type.length > 64
      ) {
        throw new ConfidentialSecurityError(
          'Confidential channel frame failed binding, direction, or sequence check.',
          'FRAME_REJECTED',
          403,
        );
      }
      const nonce = fromBase64Url(frame.nonce);
      const expectedNonce = deriveNonce(material.recvIvBase, frame.seq);
      if (!constantTimeEqual(nonce, expectedNonce)) {
        throw new ConfidentialSecurityError('Channel frame nonce mismatch.', 'FRAME_REJECTED', 403);
      }
      const ciphertext = fromBase64Url(frame.ciphertext);
      const aad = frameAad(input.binding, material.recvDirection, material.remoteRole, frame.seq, frame.type);
      let plaintext: Uint8Array;
      try {
        plaintext = new Uint8Array(
          await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
            recvKey!,
            ciphertext as BufferSource,
          ),
        );
      } catch {
        throw new ConfidentialSecurityError('Channel frame authentication failed.', 'FRAME_AUTH_FAILED', 403);
      }
      recvSeq += 1;
      try {
        return { type: frame.type, payload: JSON.parse(decoder.decode(plaintext)) as T };
      } finally {
        plaintext.fill(0);
      }
    },
    confirmTag: computeConfirmTag,
    async verifyConfirmTag(tag: string) {
      assertLive();
      const expected = fromBase64Url(await computeConfirmTag());
      let actual: Uint8Array;
      try {
        actual = fromBase64Url(tag);
      } catch {
        return false;
      }
      return constantTimeEqual(expected, actual);
    },
    getNextSendSeq: () => sendSeq,
    getNextRecvSeq: () => recvSeq,
    isZeroized: () => zeroized,
    zeroize() {
      zeroized = true;
      sendKey = undefined;
      recvKey = undefined;
      material.sendIvBase.fill(0);
      material.recvIvBase.fill(0);
      material.confirmKey.fill(0);
    },
  };
}

function credentialSealAad(binding: ConfidentialChannelBinding, ephemeralPk: string): Uint8Array {
  return encodeLengthPrefixed(
    'briand-worker-cred-seal-v1',
    binding.version,
    binding.sessionId,
    binding.quoteHash,
    binding.challengeB,
    binding.pkB,
    binding.pkW,
    binding.role,
    binding.peerRole,
    ephemeralPk,
  );
}

/** HPKE-style ephemeral X25519 + HKDF-SHA-256 + AES-256-GCM sealing of `{ delegatedDwnSession, K_user }`. */
export async function sealWorkerCredentials(
  binding: ConfidentialChannelBinding,
  workerPkW: string,
  payload: unknown,
): Promise<SealedWorkerCredentialsEnvelope> {
  if (workerPkW !== binding.pkW) {
    throw new ConfidentialSecurityError('workerPkW does not match channel binding.', 'INVALID_PUBLIC_KEY', 403);
  }
  const plaintext = encoder.encode(JSON.stringify(payload));
  if (plaintext.byteLength > MAX_CREDENTIALS_BUNDLE_BYTES) {
    plaintext.fill(0);
    throw new ConfidentialSecurityError(
      `Credentials bundle exceeds static ${MAX_CREDENTIALS_BUNDLE_BYTES} byte limit.`,
      'BUNDLE_TOO_LARGE',
      413,
    );
  }
  const eph = await generateX25519RawKeyPair();
  const recipientKey = await importX25519PublicKey(workerPkW);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: recipientKey }, eph.privateKey, 256);
  const salt = bindingSaltBytes(binding);
  const keyBytes = await hkdfExpand(shared, salt, 'briand-worker-cred-key-v1', 32);
  new Uint8Array(shared).fill(0);
  const nonce = randomBytes(12);
  try {
    const aesKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, [
      'encrypt',
    ]);
    const aad = credentialSealAad(binding, eph.publicKeyBase64Url);
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
        aesKey,
        plaintext as BufferSource,
      ),
    );
    return {
      version: CONFIDENTIAL_CHANNEL_VERSION,
      sessionId: binding.sessionId,
      quoteHash: binding.quoteHash,
      ephemeralPk: eph.publicKeyBase64Url,
      nonce: toBase64Url(nonce),
      ciphertext: toBase64Url(ciphertext),
    };
  } finally {
    keyBytes.fill(0);
    plaintext.fill(0);
  }
}

export async function unsealWorkerCredentials<T = unknown>(
  envelope: SealedWorkerCredentialsEnvelope,
  workerPrivateKey: CryptoKey,
  expectedBinding: ConfidentialChannelBinding,
): Promise<T> {
  if (
    !envelope ||
    envelope.version !== CONFIDENTIAL_CHANNEL_VERSION ||
    envelope.sessionId !== expectedBinding.sessionId ||
    envelope.quoteHash !== expectedBinding.quoteHash
  ) {
    throw new ConfidentialSecurityError('Sealed credentials envelope binding mismatch.', 'SEAL_BINDING_MISMATCH', 403);
  }
  const ephKey = await importX25519PublicKey(envelope.ephemeralPk);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: ephKey }, workerPrivateKey, 256);
  const salt = bindingSaltBytes(expectedBinding);
  const keyBytes = await hkdfExpand(shared, salt, 'briand-worker-cred-key-v1', 32);
  new Uint8Array(shared).fill(0);
  try {
    const aesKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    const nonce = fromBase64Url(envelope.nonce);
    const ciphertext = fromBase64Url(envelope.ciphertext);
    const aad = credentialSealAad(expectedBinding, envelope.ephemeralPk);
    const plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
        aesKey,
        ciphertext as BufferSource,
      ),
    );
    if (plaintext.byteLength > MAX_CREDENTIALS_BUNDLE_BYTES) {
      plaintext.fill(0);
      throw new ConfidentialSecurityError('Unsealed credentials exceed static bundle limit.', 'BUNDLE_TOO_LARGE', 413);
    }
    try {
      return JSON.parse(decoder.decode(plaintext)) as T;
    } finally {
      plaintext.fill(0);
    }
  } catch (err) {
    if (err instanceof ConfidentialSecurityError) throw err;
    throw new ConfidentialSecurityError('Failed to unseal worker credentials.', 'UNSEAL_FAILED', 403);
  } finally {
    keyBytes.fill(0);
  }
}

function queueEnvelopeAad(params: QueueEnvelopeAadParams): Uint8Array {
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
  if (kUserBytes.byteLength !== 32) {
    throw new ConfidentialSecurityError('K_user must be 32 bytes.', 'INVALID_KEY_LENGTH', 400);
  }
  if (params.version !== QUEUE_ENVELOPE_VERSION) {
    throw new ConfidentialSecurityError('Unsupported queue envelope version.', 'INVALID_VERSION', 400);
  }
  const actualKeyId = deriveUserKeyId(kUserBytes);
  if (params.keyId !== actualKeyId) {
    throw new QueueKeyMismatchError();
  }
  const nonce = randomBytes(12);
  const plaintext = encoder.encode(JSON.stringify(payload));
  const aesKey = await crypto.subtle.importKey('raw', kUserBytes as BufferSource, { name: 'AES-GCM' }, false, [
    'encrypt',
  ]);
  try {
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: queueEnvelopeAad(params) as BufferSource },
        aesKey,
        plaintext as BufferSource,
      ),
    );
    return {
      ...params,
      nonce: toBase64Url(nonce),
      ciphertext: toBase64Url(ciphertext),
    };
  } finally {
    plaintext.fill(0);
  }
}

export async function decryptQueueEnvelope<T = unknown>(
  kUserBytes: Uint8Array,
  envelope: EncryptedQueueEnvelope,
  expected: QueueEnvelopeAadParams,
): Promise<T> {
  if (kUserBytes.byteLength !== 32) {
    throw new ConfidentialSecurityError('K_user must be 32 bytes.', 'INVALID_KEY_LENGTH', 400);
  }
  if (!envelope || envelope.version !== QUEUE_ENVELOPE_VERSION || expected.version !== QUEUE_ENVELOPE_VERSION) {
    throw new ConfidentialSecurityError('Invalid queue envelope version.', 'INVALID_VERSION', 400);
  }
  if (envelope.keyId !== expected.keyId || envelope.keyId !== deriveUserKeyId(kUserBytes)) {
    throw new QueueKeyMismatchError();
  }
  if (
    envelope.workspace !== expected.workspace ||
    envelope.jobId !== expected.jobId ||
    envelope.field !== expected.field ||
    envelope.direction !== expected.direction
  ) {
    throw new ConfidentialSecurityError('Queue envelope AAD mismatch.', 'QUEUE_AAD_MISMATCH', 403);
  }
  const nonce = fromBase64Url(envelope.nonce);
  if (nonce.byteLength !== 12) {
    throw new ConfidentialSecurityError('Queue envelope nonce must be 12 bytes.', 'INVALID_NONCE', 400);
  }
  const ciphertext = fromBase64Url(envelope.ciphertext);
  const aesKey = await crypto.subtle.importKey('raw', kUserBytes as BufferSource, { name: 'AES-GCM' }, false, [
    'decrypt',
  ]);
  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: queueEnvelopeAad(expected) as BufferSource },
        aesKey,
        ciphertext as BufferSource,
      ),
    );
  } catch {
    throw new ConfidentialSecurityError('Queue envelope decryption failed.', 'QUEUE_AUTH_FAILED', 403);
  }
  try {
    return JSON.parse(decoder.decode(plaintext)) as T;
  } finally {
    plaintext.fill(0);
  }
}

const FORBIDDEN_CHECKPOINT_KEYS = new Set([
  'delegateportabledid',
  'delegateddwnsession',
  'delegatedsession',
  'delegatekey',
  'privatekey',
  'privatekeyjwk',
  'kuser',
  'kuserbase64',
  'secret',
  'apikey',
  'authorization',
  'token',
  'accesstoken',
  'refreshtoken',
  'd',
]);

/** Refuses any checkpoint payload containing wallet delegate keys, K_user, or raw secrets. */
export function assertCredentialFreeCheckpoint(value: unknown, depth = 0): void {
  if (depth > 16) {
    throw new ConfidentialSecurityError('Checkpoint payload nesting limit exceeded.', 'INVALID_CHECKPOINT', 400);
  }
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return;
  }
  if (typeof value === 'string') {
    if (
      value.includes('BEGIN PRIVATE KEY') ||
      value.includes('privateKeyJwk') ||
      value.includes('delegatePortableDid')
    ) {
      throw new ConfidentialSecurityError(
        'Checkpoint payload must never contain private keys or delegates.',
        'CHECKPOINT_CONTAINS_CREDENTIALS',
        400,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertCredentialFreeCheckpoint(item, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CHECKPOINT_KEYS.has(key.toLowerCase())) {
        throw new ConfidentialSecurityError(
          `Checkpoint payload contains forbidden credential field "${key}".`,
          'CHECKPOINT_CONTAINS_CREDENTIALS',
          400,
        );
      }
      assertCredentialFreeCheckpoint(entry, depth + 1);
    }
  }
}
