import { deriveUserKeyId, WORKSPACE_USER_KEY_BYTE_LENGTH } from './briand-private-protocol.js';

export const CONFIDENTIAL_CHANNEL_VERSION = 1 as const;
export const QUEUE_ENVELOPE_VERSION = 1 as const;

export const MAX_WS_FRAME_BYTES = 1024 * 1024;
export const MAX_ENVELOPE_CIPHERTEXT_CHARS = 768 * 1024;
export const RPC_CHUNK_PLAINTEXT_BYTES = 256 * 1024;
export const MAX_RPC_REASSEMBLED_BYTES = 8 * 1024 * 1024;
export const MAX_EVENT_SUMMARY_BYTES = 128 * 1024;

const DEVICE_JOIN_PROOF_DOMAIN = 'briand-device-join-v1';

export type ConfidentialChannelRole = 'browser' | 'worker' | 'key-locker' | 'mcp-ingress';
export type ConfidentialDirection = 'i2r' | 'r2i';

export type QueueEnvelopeDirection =
  'browser_to_worker' | 'worker_to_browser' | 'worker_to_queue' | 'queue_to_browser' | 'locker_to_worker';

export type QueueEnvelopeField =
  'submission' | 'checkpoint_ct' | 'result' | 'error' | 'event' | 'progress' | 'command' | 'status';

const VALID_ROLES = new Set<ConfidentialChannelRole>(['browser', 'worker', 'key-locker', 'mcp-ingress']);
const VALID_DIRECTIONS = new Set<ConfidentialDirection>(['i2r', 'r2i']);
const VALID_QUEUE_DIRECTIONS = new Set<QueueEnvelopeDirection>([
  'browser_to_worker',
  'worker_to_browser',
  'worker_to_queue',
  'queue_to_browser',
  'locker_to_worker',
]);
const VALID_QUEUE_FIELDS = new Set<QueueEnvelopeField>([
  'submission',
  'checkpoint_ct',
  'result',
  'error',
  'event',
  'progress',
  'command',
  'status',
]);

const HEX_64_RE = /^[a-f0-9]{64}$/;
const HEX_16_RE = /^[a-f0-9]{16}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const CHANNEL_TRANSCRIPT_DOMAIN = 'briand-conf-channel-v1';
const REPORT_DATA_DOMAIN = 'briand-tdx-report-data-v1';
const FRAME_AAD_DOMAIN = 'briand-conf-frame-v1';
const CREDENTIAL_SEAL_DOMAIN = 'briand-conf-cred-seal-v1';
const QUEUE_AAD_DOMAIN = 'briand-queue-env-v1';

const NONCE_BYTES = 12;
const GCM_TAG_BYTES = 16;
const X25519_RAW_BYTES = 32;
const CHALLENGE_BYTES = 32;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export interface ConfidentialChannelBinding {
  version: typeof CONFIDENTIAL_CHANNEL_VERSION;
  sessionId: string;
  /** Lowercase 64-hex SHA-256 of the raw attested Intel TDX quote bytes. */
  quoteHash: string;
  /** Base64url-encoded 32-byte fresh initiator challenge (`challenge_B`). */
  challengeB: string;
  /** Base64url-encoded 32-byte raw X25519 public key of the initiator (`PK_B`). */
  pkB: string;
  /** Base64url-encoded 32-byte raw X25519 public key of the attested responder (`PK_W`). */
  pkW: string;
  /** Role of the local endpoint. */
  role: ConfidentialChannelRole;
  /** Role of the remote endpoint. */
  peerRole: ConfidentialChannelRole;
}

export interface ConfidentialChannelFrame {
  version: typeof CONFIDENTIAL_CHANNEL_VERSION;
  sessionId: string;
  direction: ConfidentialDirection;
  senderRole: ConfidentialChannelRole;
  /** Strictly monotonic per-direction frame counter starting at 0. */
  seq: number;
  type: string;
  /** Base64url-encoded 12-byte deterministic per-(direction, seq) nonce. */
  nonce: string;
  /** Base64url-encoded AES-256-GCM ciphertext with 16-byte authentication tag. */
  ciphertext: string;
}

export interface SealedWorkerCredentialsEnvelope {
  version: typeof CONFIDENTIAL_CHANNEL_VERSION;
  sessionId: string;
  quoteHash: string;
  challengeB: string;
  pkB: string;
  pkW: string;
  role: ConfidentialChannelRole;
  peerRole: ConfidentialChannelRole;
  /** Base64url-encoded 32-byte ephemeral X25519 public key (`epk`). */
  epk: string;
  /** Base64url-encoded 12-byte nonce. */
  nonce: string;
  /** Base64url-encoded AES-256-GCM ciphertext with 16-byte tag. */
  ciphertext: string;
}

export interface QueueEnvelopeAadParams {
  workspace: string;
  jobId: string;
  keyId: string;
  field: QueueEnvelopeField;
  direction: QueueEnvelopeDirection;
  version: typeof QUEUE_ENVELOPE_VERSION;
}

export interface EncryptedQueueEnvelope extends QueueEnvelopeAadParams {
  /** Base64url-encoded 12-byte unique CSPRNG nonce. */
  nonce: string;
  /** Base64url-encoded AES-256-GCM ciphertext with 16-byte tag. */
  ciphertext: string;
}

export class QueueKeyMismatchError extends Error {
  readonly code = 'KEY_ID_MISMATCH' as const;
  readonly expectedKeyId: string;
  readonly actualKeyId: string;

  constructor(expectedKeyId: string, actualKeyId: string) {
    super(
      `Queue envelope keyId mismatch (expected ${expectedKeyId}, got ${actualKeyId}); re-read workspace-secrets/v1.`,
    );
    this.name = 'QueueKeyMismatchError';
    this.expectedKeyId = expectedKeyId;
    this.actualKeyId = actualKeyId;
  }
}

export interface X25519RawKeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicKeyRaw: Uint8Array;
  publicKeyBase64Url: string;
}

export interface ConfidentialChannel {
  readonly binding: Readonly<ConfidentialChannelBinding>;
  sealFrame<T = unknown>(type: string, payload: T): Promise<ConfidentialChannelFrame>;
  openFrame<T = unknown>(frame: ConfidentialChannelFrame): Promise<{ type: string; seq: number; payload: T }>;
  /** Computes an authentication tag bound to the full session transcript for explicit handshake confirmation. */
  confirmTag(): Promise<string>;
  verifyConfirmTag(tag: string): Promise<boolean>;
  getNextSendSeq(): number;
  getNextRecvSeq(): number;
  zeroize(): void;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function decodeBase64Url(value: string, expectedLength?: number): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || !BASE64URL_RE.test(value)) {
    throw new Error('Invalid base64url string.');
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  if (expectedLength !== undefined && out.byteLength !== expectedLength) {
    throw new Error(`Invalid decoded base64url length: expected ${expectedLength} bytes, got ${out.byteLength}.`);
  }
  return out;
}

/**
 * Canonical length-prefixed encoding using uint32 big-endian lengths per part.
 * Eliminates delimiter-collision / concatenation ambiguities across all AAD and transcript inputs.
 */
export function encodeLengthPrefixed(parts: readonly (string | Uint8Array)[]): Uint8Array {
  const encodedParts = parts.map(part => (typeof part === 'string' ? textEncoder.encode(part) : part));
  let total = 0;
  for (const p of encodedParts) total += 4 + p.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;
  for (const p of encodedParts) {
    view.setUint32(offset, p.byteLength, false);
    offset += 4;
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Constant-time byte comparison. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  return constantTimeEqual(textEncoder.encode(a), textEncoder.encode(b));
}

function assertAllNonZero(bytes: Uint8Array, label: string): void {
  let acc = 0;
  for (let i = 0; i < bytes.byteLength; i++) acc |= bytes[i];
  if (acc === 0) throw new Error(`${label} must not be all zeros.`);
}

function assertValidRole(role: string, label: string): asserts role is ConfidentialChannelRole {
  if (!VALID_ROLES.has(role as ConfidentialChannelRole)) {
    throw new Error(`Invalid ${label}: ${String(role)}.`);
  }
}

function assertNonEmptyId(value: string, label: string, maxLen = 256): void {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) {
    throw new Error(`Invalid ${label}: must be a non-empty string up to ${maxLen} characters.`);
  }
}

function validateChannelBinding(binding: ConfidentialChannelBinding): {
  challengeBytes: Uint8Array;
  pkBBytes: Uint8Array;
  pkWBytes: Uint8Array;
} {
  if (!binding || typeof binding !== 'object') {
    throw new Error('Invalid ConfidentialChannelBinding.');
  }
  if (binding.version !== CONFIDENTIAL_CHANNEL_VERSION) {
    throw new Error(`Unsupported channel version: ${String(binding.version)}.`);
  }
  assertNonEmptyId(binding.sessionId, 'sessionId');
  if (typeof binding.quoteHash !== 'string' || !HEX_64_RE.test(binding.quoteHash)) {
    throw new Error('Invalid quoteHash: expected 64 lowercase hex characters.');
  }
  if (/^0+$/.test(binding.quoteHash)) {
    throw new Error('Invalid quoteHash: all-zero hash is forbidden.');
  }
  assertValidRole(binding.role, 'role');
  assertValidRole(binding.peerRole, 'peerRole');
  if (binding.role === binding.peerRole) {
    throw new Error('Channel role and peerRole must differ.');
  }
  const challengeBytes = decodeBase64Url(binding.challengeB, CHALLENGE_BYTES);
  const pkBBytes = decodeBase64Url(binding.pkB, X25519_RAW_BYTES);
  const pkWBytes = decodeBase64Url(binding.pkW, X25519_RAW_BYTES);
  assertAllNonZero(pkBBytes, 'pkB');
  assertAllNonZero(pkWBytes, 'pkW');
  return { challengeBytes, pkBBytes, pkWBytes };
}

function rolesForTranscript(
  binding: ConfidentialChannelBinding,
  isInitiator: boolean,
): {
  initiatorRole: ConfidentialChannelRole;
  responderRole: ConfidentialChannelRole;
} {
  return isInitiator
    ? { initiatorRole: binding.role, responderRole: binding.peerRole }
    : { initiatorRole: binding.peerRole, responderRole: binding.role };
}

async function computeChannelTranscriptHash(
  binding: ConfidentialChannelBinding,
  initiatorRole: ConfidentialChannelRole,
  responderRole: ConfidentialChannelRole,
): Promise<Uint8Array> {
  const { challengeBytes, pkBBytes, pkWBytes } = validateChannelBinding(binding);
  const input = encodeLengthPrefixed([
    CHANNEL_TRANSCRIPT_DOMAIN,
    String(binding.version),
    binding.sessionId,
    binding.quoteHash,
    challengeBytes,
    pkBBytes,
    pkWBytes,
    initiatorRole,
    responderRole,
  ]);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', input as BufferSource));
}

function buildFrameAad(params: {
  binding: ConfidentialChannelBinding;
  senderRole: ConfidentialChannelRole;
  direction: ConfidentialDirection;
  seq: number;
  frameType: string;
}): Uint8Array {
  const { binding, senderRole, direction, seq, frameType } = params;
  return encodeLengthPrefixed([
    FRAME_AAD_DOMAIN,
    String(binding.version),
    binding.sessionId,
    binding.quoteHash,
    binding.challengeB,
    binding.pkB,
    binding.pkW,
    senderRole,
    direction,
    String(seq),
    frameType,
  ]);
}

function deriveSeqNonce(ivBase: Uint8Array, seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 0) {
    throw new Error(`Invalid sequence number: ${String(seq)}.`);
  }
  const nonce = new Uint8Array(NONCE_BYTES);
  nonce.set(ivBase, 0);
  const seqBig = BigInt(seq);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  const existing = view.getBigUint64(4, false);
  view.setBigUint64(4, existing ^ seqBig, false);
  return nonce;
}

async function hkdfExpandBytes(
  ikmBytes: Uint8Array,
  saltBytes: Uint8Array,
  infoBytes: Uint8Array,
  lengthBytes: number,
): Promise<Uint8Array> {
  const hkdfKey = await crypto.subtle.importKey('raw', ikmBytes as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes as BufferSource,
      info: infoBytes as BufferSource,
    },
    hkdfKey,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/** Generates a fresh ephemeral X25519 key pair with raw 32-byte public key export. */
export async function generateX25519RawKeyPair(): Promise<X25519RawKeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  if (raw.byteLength !== X25519_RAW_BYTES) {
    throw new Error(`Unexpected X25519 public key length: ${raw.byteLength}.`);
  }
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicKeyRaw: raw,
    publicKeyBase64Url: encodeBase64Url(raw),
  };
}

/** Imports a raw 32-byte X25519 public key as a Web Crypto `CryptoKey`. */
export async function importX25519PublicKey(rawOrBase64Url: Uint8Array | string): Promise<CryptoKey> {
  const raw = typeof rawOrBase64Url === 'string' ? decodeBase64Url(rawOrBase64Url, X25519_RAW_BYTES) : rawOrBase64Url;
  if (raw.byteLength !== X25519_RAW_BYTES) {
    throw new Error(`Invalid X25519 public key length: expected ${X25519_RAW_BYTES} bytes.`);
  }
  assertAllNonZero(raw, 'X25519 public key');
  return crypto.subtle.importKey('raw', raw as BufferSource, { name: 'X25519' }, false, []);
}

/**
 * Generates a fresh 32-byte random initiator challenge (`challenge_B`) encoded as base64url.
 */
export function generateChallengeB(): string {
  return encodeBase64Url(crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES)));
}

/**
 * Computes the canonical 64-byte Intel TDX `report_data` commitment:
 * - bytes `0..32`: `SHA-256(lenPrefixed("briand-tdx-report-data-v1", version, sessionId, role, challengeB, pkB, pkW))`
 * - bytes `32..64`: raw 32-byte worker X25519 public key `PK_W`
 */
export async function computeReportDataCommitment(params: {
  challengeB: Uint8Array | string;
  pkW: Uint8Array | string;
  pkB: Uint8Array | string;
  sessionId: string;
  role: ConfidentialChannelRole;
  version?: typeof CONFIDENTIAL_CHANNEL_VERSION;
}): Promise<Uint8Array> {
  const version = params.version ?? CONFIDENTIAL_CHANNEL_VERSION;
  if (version !== CONFIDENTIAL_CHANNEL_VERSION) {
    throw new Error(`Unsupported report_data version: ${String(version)}.`);
  }
  assertNonEmptyId(params.sessionId, 'sessionId');
  assertValidRole(params.role, 'role');
  const challengeBytes =
    typeof params.challengeB === 'string' ? decodeBase64Url(params.challengeB, CHALLENGE_BYTES) : params.challengeB;
  const pkBBytes = typeof params.pkB === 'string' ? decodeBase64Url(params.pkB, X25519_RAW_BYTES) : params.pkB;
  const pkWBytes = typeof params.pkW === 'string' ? decodeBase64Url(params.pkW, X25519_RAW_BYTES) : params.pkW;
  if (challengeBytes.byteLength !== CHALLENGE_BYTES) {
    throw new Error(`challengeB must be ${CHALLENGE_BYTES} bytes.`);
  }
  if (pkBBytes.byteLength !== X25519_RAW_BYTES || pkWBytes.byteLength !== X25519_RAW_BYTES) {
    throw new Error(`pkB and pkW must be ${X25519_RAW_BYTES} bytes.`);
  }
  assertAllNonZero(pkBBytes, 'pkB');
  assertAllNonZero(pkWBytes, 'pkW');

  const input = encodeLengthPrefixed([
    REPORT_DATA_DOMAIN,
    String(version),
    params.sessionId,
    params.role,
    challengeBytes,
    pkBBytes,
    pkWBytes,
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input as BufferSource));
  const reportData = new Uint8Array(64);
  reportData.set(digest, 0);
  reportData.set(pkWBytes, 32);
  return reportData;
}

function encodeJsonPayload(payload: unknown, label: string): Uint8Array {
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) {
    throw new Error(`${label} payload must be JSON-serializable.`);
  }
  return textEncoder.encode(serialized);
}

/**
 * Creates a mutually authenticated, bidirectional AES-256-GCM session channel
 * bound to `(quoteHash, challenge_B, PK_B, PK_W, sessionId, role, version)`.
 *
 * Enforces strict monotonic per-direction sequence numbers (`0, 1, 2, ...`),
 * explicit direction tags (`i2r` / `r2i`), and peer role tags in AAD.
 * Any replayed, reordered, swapped, cross-session, or tampered frame fails closed.
 */
export async function createConfidentialChannel(params: {
  binding: ConfidentialChannelBinding;
  localPrivateKey: CryptoKey;
  isInitiator: boolean;
}): Promise<ConfidentialChannel> {
  const { pkBBytes, pkWBytes } = validateChannelBinding(params.binding);
  const frozenBinding: Readonly<ConfidentialChannelBinding> = Object.freeze({ ...params.binding });
  const { initiatorRole, responderRole } = rolesForTranscript(frozenBinding, params.isInitiator);
  const transcriptHash = await computeChannelTranscriptHash(frozenBinding, initiatorRole, responderRole);

  const peerPublicRaw = params.isInitiator ? pkWBytes : pkBBytes;
  const peerPublicKey = await importX25519PublicKey(peerPublicRaw);
  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: peerPublicKey }, params.localPrivateKey, 256),
  );
  try {
    assertAllNonZero(sharedBits, 'X25519 shared secret');

    const infoWithHash = (label: string): Uint8Array => {
      const prefix = textEncoder.encode(`${label}\0`);
      const out = new Uint8Array(prefix.byteLength + transcriptHash.byteLength);
      out.set(prefix, 0);
      out.set(transcriptHash, prefix.byteLength);
      return out;
    };

    const [keyI2rRaw, keyR2iRaw, ivBaseI2r, ivBaseR2i, confirmKeyRaw] = await Promise.all([
      hkdfExpandBytes(sharedBits, transcriptHash, infoWithHash('briand-conf-ch-key-i2r-v1'), 32),
      hkdfExpandBytes(sharedBits, transcriptHash, infoWithHash('briand-conf-ch-key-r2i-v1'), 32),
      hkdfExpandBytes(sharedBits, transcriptHash, infoWithHash('briand-conf-ch-iv-i2r-v1'), NONCE_BYTES),
      hkdfExpandBytes(sharedBits, transcriptHash, infoWithHash('briand-conf-ch-iv-r2i-v1'), NONCE_BYTES),
      hkdfExpandBytes(sharedBits, transcriptHash, infoWithHash('briand-conf-ch-confirm-v1'), 32),
    ]);

    const [keyI2rEnc, keyI2rDec, keyR2iEnc, keyR2iDec, confirmHmacKey] = await Promise.all([
      crypto.subtle.importKey('raw', keyI2rRaw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']),
      crypto.subtle.importKey('raw', keyI2rRaw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']),
      crypto.subtle.importKey('raw', keyR2iRaw as BufferSource, { name: 'AES-GCM' }, false, ['encrypt']),
      crypto.subtle.importKey('raw', keyR2iRaw as BufferSource, { name: 'AES-GCM' }, false, ['decrypt']),
      crypto.subtle.importKey('raw', confirmKeyRaw as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
        'sign',
        'verify',
      ]),
    ]);

    // Raw symmetric key material is no longer needed once CryptoKeys are imported.
    keyI2rRaw.fill(0);
    keyR2iRaw.fill(0);
    confirmKeyRaw.fill(0);

    const sendDirection: ConfidentialDirection = params.isInitiator ? 'i2r' : 'r2i';
    const recvDirection: ConfidentialDirection = params.isInitiator ? 'r2i' : 'i2r';
    const sendKey = params.isInitiator ? keyI2rEnc : keyR2iEnc;
    const recvKey = params.isInitiator ? keyR2iDec : keyI2rDec;
    const sendIvBase = params.isInitiator ? ivBaseI2r : ivBaseR2i;
    const recvIvBase = params.isInitiator ? ivBaseR2i : ivBaseI2r;

    let nextSendSeq = 0;
    let nextRecvSeq = 0;
    let zeroized = false;
    let sealQueue: Promise<void> = Promise.resolve();
    let openQueue: Promise<void> = Promise.resolve();

    const runSerialized = <T>(which: 'seal' | 'open', fn: () => Promise<T>): Promise<T> => {
      const prev = which === 'seal' ? sealQueue : openQueue;
      const run = prev.then(fn, fn);
      const tail = run.then(
        () => undefined,
        () => undefined,
      );
      if (which === 'seal') sealQueue = tail;
      else openQueue = tail;
      return run;
    };

    const assertOpen = (): void => {
      if (zeroized) throw new Error('Confidential channel has been zeroized and closed.');
    };

    const computeConfirmBytes = async (side: 'initiator' | 'responder'): Promise<Uint8Array> => {
      const msg = encodeLengthPrefixed(['briand-conf-confirm-v1', side, transcriptHash]);
      return new Uint8Array(await crypto.subtle.sign('HMAC', confirmHmacKey, msg as BufferSource));
    };

    return {
      binding: frozenBinding,
      sealFrame<T = unknown>(type: string, payload: T): Promise<ConfidentialChannelFrame> {
        return runSerialized('seal', async () => {
          assertOpen();
          assertNonEmptyId(type, 'frame type', 64);
          if (!Number.isSafeInteger(nextSendSeq)) {
            throw new Error('Confidential channel send sequence exhausted.');
          }
          const seq = nextSendSeq;
          const nonce = deriveSeqNonce(sendIvBase, seq);
          const aad = buildFrameAad({
            binding: frozenBinding,
            senderRole: frozenBinding.role,
            direction: sendDirection,
            seq,
            frameType: type,
          });
          const plaintext = encodeJsonPayload(payload, 'Channel frame');
          const ciphertext = new Uint8Array(
            await crypto.subtle.encrypt(
              { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
              sendKey,
              plaintext as BufferSource,
            ),
          );
          // Advance sequence counter ONLY after serialization and AEAD encryption succeed.
          nextSendSeq += 1;
          return {
            version: CONFIDENTIAL_CHANNEL_VERSION,
            sessionId: frozenBinding.sessionId,
            direction: sendDirection,
            senderRole: frozenBinding.role,
            seq,
            type,
            nonce: encodeBase64Url(nonce),
            ciphertext: encodeBase64Url(ciphertext),
          };
        });
      },
      openFrame<T = unknown>(frame: ConfidentialChannelFrame): Promise<{ type: string; seq: number; payload: T }> {
        return runSerialized('open', async () => {
          assertOpen();
          if (!frame || typeof frame !== 'object') {
            throw new Error('Invalid confidential channel frame.');
          }
          if (frame.version !== CONFIDENTIAL_CHANNEL_VERSION) {
            throw new Error(`Unsupported frame version: ${String(frame.version)}.`);
          }
          if (!constantTimeStringEqual(frame.sessionId, frozenBinding.sessionId)) {
            throw new Error('Frame sessionId mismatch.');
          }
          if (!VALID_DIRECTIONS.has(frame.direction) || frame.direction !== recvDirection) {
            throw new Error(`Frame direction mismatch: expected ${recvDirection}, got ${String(frame.direction)}.`);
          }
          if (frame.senderRole !== frozenBinding.peerRole) {
            throw new Error(
              `Frame senderRole mismatch: expected ${frozenBinding.peerRole}, got ${String(frame.senderRole)}.`,
            );
          }
          assertNonEmptyId(frame.type, 'frame type', 64);
          if (!Number.isSafeInteger(frame.seq) || frame.seq < 0 || frame.seq !== nextRecvSeq) {
            throw new Error(
              `Frame sequence mismatch or replay rejected: expected ${nextRecvSeq}, got ${String(frame.seq)}.`,
            );
          }
          const expectedNonce = deriveSeqNonce(recvIvBase, frame.seq);
          const frameNonce = decodeBase64Url(frame.nonce, NONCE_BYTES);
          if (!constantTimeEqual(frameNonce, expectedNonce)) {
            throw new Error('Frame nonce does not match derived sequence nonce.');
          }
          const ciphertext = decodeBase64Url(frame.ciphertext);
          if (ciphertext.byteLength < GCM_TAG_BYTES) {
            throw new Error('Frame ciphertext too short.');
          }
          const aad = buildFrameAad({
            binding: frozenBinding,
            senderRole: frame.senderRole,
            direction: frame.direction,
            seq: frame.seq,
            frameType: frame.type,
          });
          const plaintext = await crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: frameNonce as BufferSource, additionalData: aad as BufferSource },
            recvKey,
            ciphertext as BufferSource,
          );
          // Advance sequence counter ONLY after AEAD authentication succeeds.
          nextRecvSeq += 1;
          return {
            type: frame.type,
            seq: frame.seq,
            payload: JSON.parse(textDecoder.decode(plaintext)) as T,
          };
        });
      },
      async confirmTag(): Promise<string> {
        assertOpen();
        const tag = await computeConfirmBytes(params.isInitiator ? 'initiator' : 'responder');
        return encodeBase64Url(tag);
      },
      async verifyConfirmTag(tag: string): Promise<boolean> {
        assertOpen();
        const provided = decodeBase64Url(tag, 32);
        const expected = await computeConfirmBytes(params.isInitiator ? 'responder' : 'initiator');
        return constantTimeEqual(provided, expected);
      },
      getNextSendSeq(): number {
        return nextSendSeq;
      },
      getNextRecvSeq(): number {
        return nextRecvSeq;
      },
      zeroize(): void {
        zeroized = true;
        sendIvBase.fill(0);
        recvIvBase.fill(0);
        ivBaseI2r.fill(0);
        ivBaseR2i.fill(0);
        transcriptHash.fill(0);
      },
    };
  } finally {
    sharedBits.fill(0);
  }
}

function buildCredentialSealAad(binding: ConfidentialChannelBinding, epk: string): Uint8Array {
  return encodeLengthPrefixed([
    CREDENTIAL_SEAL_DOMAIN,
    String(binding.version),
    binding.sessionId,
    binding.quoteHash,
    binding.challengeB,
    binding.pkB,
    binding.pkW,
    binding.role,
    binding.peerRole,
    epk,
  ]);
}

/**
 * One-shot HPKE-style credential sealing (ephemeral X25519 + HKDF-SHA-256 + AES-256-GCM)
 * binding `{ delegatedDwnSession, kUser, keyId, ... }` directly to the verified worker's
 * `(quoteHash, challenge_B, PK_B, PK_W, sessionId, role, version)`.
 */
export async function sealWorkerCredentials<TPayload = Record<string, unknown>>(
  binding: ConfidentialChannelBinding,
  workerPkW: Uint8Array | string,
  payload: TPayload,
): Promise<SealedWorkerCredentialsEnvelope> {
  const { pkWBytes } = validateChannelBinding(binding);
  const providedPkW = typeof workerPkW === 'string' ? decodeBase64Url(workerPkW, X25519_RAW_BYTES) : workerPkW;
  if (!constantTimeEqual(providedPkW, pkWBytes)) {
    throw new Error('workerPkW does not match binding.pkW.');
  }
  const ephem = await generateX25519RawKeyPair();
  const workerKey = await importX25519PublicKey(pkWBytes);
  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: workerKey }, ephem.privateKey, 256),
  );
  try {
    assertAllNonZero(sharedBits, 'X25519 shared secret');
    const aad = buildCredentialSealAad(binding, ephem.publicKeyBase64Url);
    const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', aad as BufferSource));
    const keyBytes = await hkdfExpandBytes(sharedBits, salt, textEncoder.encode(`${CREDENTIAL_SEAL_DOMAIN}/key`), 32);
    const aesKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, [
      'encrypt',
    ]);
    keyBytes.fill(0);
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
    const plaintext = encodeJsonPayload(payload, 'Sealed credentials');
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
      challengeB: binding.challengeB,
      pkB: binding.pkB,
      pkW: binding.pkW,
      role: binding.role,
      peerRole: binding.peerRole,
      epk: ephem.publicKeyBase64Url,
      nonce: encodeBase64Url(nonce),
      ciphertext: encodeBase64Url(ciphertext),
    };
  } finally {
    sharedBits.fill(0);
  }
}

const ENVELOPE_SENDER_AUTH_DOMAIN = 'briand-envelope-sender-auth-v1';

/**
 * Computes a static-static X25519 (`skB` <-> `pkKL`) HMAC-SHA-256 sender authentication tag
 * over a `SealedWorkerCredentialsEnvelope` so unencrypted intermediate hops (such as plain
 * VPC HTTP to Key Locker `:8443`) cannot forge or replace browser-sealed actions.
 */
export async function computeEnvelopeSenderAuth(
  localPrivateKey: CryptoKey,
  peerPublicKeyBase64Url: string,
  binding: ConfidentialChannelBinding,
  envelope: Pick<SealedWorkerCredentialsEnvelope, 'epk' | 'nonce' | 'ciphertext'>,
): Promise<string> {
  validateChannelBinding(binding);
  const peerKey = await importX25519PublicKey(decodeBase64Url(peerPublicKeyBase64Url, X25519_RAW_BYTES));
  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: peerKey }, localPrivateKey, 256),
  );
  try {
    assertAllNonZero(sharedBits, 'X25519 sender auth shared secret');
    const aad = buildCredentialSealAad(binding, envelope.epk);
    const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', aad as BufferSource));
    const macKeyBytes = await hkdfExpandBytes(
      sharedBits,
      salt,
      textEncoder.encode(`${ENVELOPE_SENDER_AUTH_DOMAIN}/mac`),
      32,
    );
    try {
      const macKey = await crypto.subtle.importKey(
        'raw',
        macKeyBytes as BufferSource,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      const msg = encodeLengthPrefixed([ENVELOPE_SENDER_AUTH_DOMAIN, aad, envelope.nonce, envelope.ciphertext]);
      const mac = new Uint8Array(await crypto.subtle.sign('HMAC', macKey, msg as BufferSource));
      return encodeBase64Url(mac);
    } finally {
      macKeyBytes.fill(0);
    }
  } finally {
    sharedBits.fill(0);
  }
}

export async function verifyEnvelopeSenderAuth(
  localPrivateKey: CryptoKey,
  peerPublicKeyBase64Url: string,
  binding: ConfidentialChannelBinding,
  envelope: Pick<SealedWorkerCredentialsEnvelope, 'epk' | 'nonce' | 'ciphertext'>,
  senderAuth: string,
): Promise<boolean> {
  if (typeof senderAuth !== 'string' || senderAuth.length === 0) return false;
  try {
    const expected = await computeEnvelopeSenderAuth(localPrivateKey, peerPublicKeyBase64Url, binding, envelope);
    return constantTimeStringEqual(senderAuth, expected);
  } catch {
    return false;
  }
}

/**
 * Unseals a `SealedWorkerCredentialsEnvelope` inside the attested worker.
 * Verifies exact match against the worker's expected initiator-side binding
 * (so `envelope.role === expectedInitiatorBinding.role` and `peerRole === worker`).
 */
export async function unsealWorkerCredentials<TPayload = Record<string, unknown>>(
  envelope: SealedWorkerCredentialsEnvelope,
  workerPrivateKey: CryptoKey,
  expectedInitiatorBinding: ConfidentialChannelBinding,
): Promise<TPayload> {
  validateChannelBinding(expectedInitiatorBinding);
  if (!envelope || typeof envelope !== 'object' || envelope.version !== CONFIDENTIAL_CHANNEL_VERSION) {
    throw new Error('Invalid SealedWorkerCredentialsEnvelope.');
  }
  if (
    !constantTimeStringEqual(envelope.sessionId, expectedInitiatorBinding.sessionId) ||
    !constantTimeStringEqual(envelope.quoteHash, expectedInitiatorBinding.quoteHash) ||
    !constantTimeStringEqual(envelope.challengeB, expectedInitiatorBinding.challengeB) ||
    !constantTimeStringEqual(envelope.pkB, expectedInitiatorBinding.pkB) ||
    !constantTimeStringEqual(envelope.pkW, expectedInitiatorBinding.pkW) ||
    envelope.role !== expectedInitiatorBinding.role ||
    envelope.peerRole !== expectedInitiatorBinding.peerRole
  ) {
    throw new Error('Sealed worker credentials binding mismatch.');
  }
  const epkRaw = decodeBase64Url(envelope.epk, X25519_RAW_BYTES);
  const epkKey = await importX25519PublicKey(epkRaw);
  const nonce = decodeBase64Url(envelope.nonce, NONCE_BYTES);
  const ciphertext = decodeBase64Url(envelope.ciphertext);
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new Error('Sealed worker credentials ciphertext too short.');
  }
  const sharedBits = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'X25519', public: epkKey }, workerPrivateKey, 256),
  );
  try {
    assertAllNonZero(sharedBits, 'X25519 shared secret');
    const aad = buildCredentialSealAad(expectedInitiatorBinding, envelope.epk);
    const salt = new Uint8Array(await crypto.subtle.digest('SHA-256', aad as BufferSource));
    const keyBytes = await hkdfExpandBytes(sharedBits, salt, textEncoder.encode(`${CREDENTIAL_SEAL_DOMAIN}/key`), 32);
    const aesKey = await crypto.subtle.importKey('raw', keyBytes as BufferSource, { name: 'AES-GCM' }, false, [
      'decrypt',
    ]);
    keyBytes.fill(0);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
      aesKey,
      ciphertext as BufferSource,
    );
    return JSON.parse(textDecoder.decode(plaintext)) as TPayload;
  } finally {
    sharedBits.fill(0);
  }
}

function buildQueueAad(params: QueueEnvelopeAadParams): Uint8Array {
  assertNonEmptyId(params.workspace, 'workspace');
  assertNonEmptyId(params.jobId, 'jobId');
  if (typeof params.keyId !== 'string' || !HEX_16_RE.test(params.keyId)) {
    throw new Error('Invalid queue envelope keyId.');
  }
  if (!VALID_QUEUE_FIELDS.has(params.field)) {
    throw new Error(`Invalid queue envelope field: ${String(params.field)}.`);
  }
  if (!VALID_QUEUE_DIRECTIONS.has(params.direction)) {
    throw new Error(`Invalid queue envelope direction: ${String(params.direction)}.`);
  }
  if (params.version !== QUEUE_ENVELOPE_VERSION) {
    throw new Error(`Unsupported queue envelope version: ${String(params.version)}.`);
  }
  return encodeLengthPrefixed([
    QUEUE_AAD_DOMAIN,
    params.workspace,
    params.jobId,
    params.keyId,
    params.field,
    params.direction,
    String(params.version),
  ]);
}

async function importQueueAesKey(kUserBytes: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  if (!(kUserBytes instanceof Uint8Array) || kUserBytes.byteLength !== WORKSPACE_USER_KEY_BYTE_LENGTH) {
    throw new Error(`K_user must be exactly ${WORKSPACE_USER_KEY_BYTE_LENGTH} bytes.`);
  }
  return crypto.subtle.importKey('raw', kUserBytes as BufferSource, { name: 'AES-GCM' }, false, [usage]);
}

/**
 * Encrypts a queue / checkpoint / SSE payload under `K_user` with a fresh random 12-byte nonce
 * and AAD binding `(workspace, jobId, keyId, field, direction, version)`.
 */
export async function encryptQueueEnvelope<T = unknown>(
  kUserBytes: Uint8Array,
  params: Omit<QueueEnvelopeAadParams, 'version' | 'keyId'> & { keyId?: string },
  payload: T,
): Promise<EncryptedQueueEnvelope> {
  const actualKeyId = await deriveUserKeyId(kUserBytes);
  if (params.keyId !== undefined && params.keyId !== actualKeyId) {
    throw new QueueKeyMismatchError(params.keyId, actualKeyId);
  }
  const aadParams: QueueEnvelopeAadParams = {
    workspace: params.workspace,
    jobId: params.jobId,
    keyId: actualKeyId,
    field: params.field,
    direction: params.direction,
    version: QUEUE_ENVELOPE_VERSION,
  };
  const aad = buildQueueAad(aadParams);
  const aesKey = await importQueueAesKey(kUserBytes, 'encrypt');
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const plaintext = encodeJsonPayload(payload, 'Queue envelope');
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
      aesKey,
      plaintext as BufferSource,
    ),
  );
  return {
    ...aadParams,
    nonce: encodeBase64Url(nonce),
    ciphertext: encodeBase64Url(ciphertext),
  };
}

/**
 * Decrypts a `K_user` queue envelope and strictly validates all AAD metadata fields
 * `(workspace, jobId, keyId, field, direction, version)`. Throws `QueueKeyMismatchError`
 * when `keyId` indicates a stale local `K_user` so the caller re-reads `workspace-secrets/v1`.
 */
export async function decryptQueueEnvelope<T = unknown>(
  kUserBytes: Uint8Array,
  envelope: EncryptedQueueEnvelope,
  expected: QueueEnvelopeAadParams,
): Promise<T> {
  if (!envelope || typeof envelope !== 'object') {
    throw new Error('Invalid EncryptedQueueEnvelope.');
  }
  const actualKeyId = await deriveUserKeyId(kUserBytes);
  if (envelope.keyId !== actualKeyId) {
    throw new QueueKeyMismatchError(envelope.keyId, actualKeyId);
  }
  if (expected.keyId !== actualKeyId) {
    throw new QueueKeyMismatchError(expected.keyId, actualKeyId);
  }
  if (
    envelope.version !== QUEUE_ENVELOPE_VERSION ||
    expected.version !== QUEUE_ENVELOPE_VERSION ||
    envelope.workspace !== expected.workspace ||
    envelope.jobId !== expected.jobId ||
    envelope.field !== expected.field ||
    envelope.direction !== expected.direction
  ) {
    throw new Error('Queue envelope AAD metadata mismatch (possible field, job, or direction swap).');
  }
  const aad = buildQueueAad(expected);
  const nonce = decodeBase64Url(envelope.nonce, NONCE_BYTES);
  const ciphertext = decodeBase64Url(envelope.ciphertext);
  if (ciphertext.byteLength < GCM_TAG_BYTES) {
    throw new Error('Queue envelope ciphertext too short.');
  }
  const aesKey = await importQueueAesKey(kUserBytes, 'decrypt');
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce as BufferSource, additionalData: aad as BufferSource },
    aesKey,
    ciphertext as BufferSource,
  );
  return JSON.parse(textDecoder.decode(plaintext)) as T;
}

export interface DeviceJoinProofInput {
  sessionId: string;
  deviceId: string;
  challengeB: string;
  pkB: string;
  pkW: string;
  delegateDid: string;
}

function buildDeviceJoinProofMessage(input: DeviceJoinProofInput): Uint8Array {
  assertNonEmptyId(input.sessionId, 'sessionId');
  assertNonEmptyId(input.deviceId, 'deviceId');
  assertNonEmptyId(input.challengeB, 'challengeB');
  assertNonEmptyId(input.pkB, 'pkB');
  assertNonEmptyId(input.pkW, 'pkW');
  assertNonEmptyId(input.delegateDid, 'delegateDid', 2048);
  const canonical = JSON.stringify([
    input.sessionId,
    input.deviceId,
    input.challengeB,
    input.pkB,
    input.pkW,
    input.delegateDid,
  ]);
  return textEncoder.encode(`${DEVICE_JOIN_PROOF_DOMAIN}\0${canonical}`);
}

async function computeDeviceJoinKUserProofBytes(
  kUserBytes: Uint8Array,
  input: DeviceJoinProofInput,
): Promise<Uint8Array> {
  if (!(kUserBytes instanceof Uint8Array) || kUserBytes.byteLength !== WORKSPACE_USER_KEY_BYTE_LENGTH) {
    throw new Error(`K_user must be exactly ${WORKSPACE_USER_KEY_BYTE_LENGTH} bytes.`);
  }
  const message = buildDeviceJoinProofMessage(input);
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    kUserBytes as BufferSource,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, message as BufferSource));
}

/**
 * Computes the base64url HMAC-SHA256 proof binding a joining device/tab to `K_user`,
 * the active attested session, both ephemeral public keys, and the joining delegate DID.
 * Canonical bytes: `UTF-8("briand-device-join-v1\0" + JSON.stringify([sessionId, deviceId, challengeB, pkB, pkW, delegateDid]))`.
 */
export async function computeDeviceJoinKUserProof(
  kUserBytes: Uint8Array,
  input: DeviceJoinProofInput,
): Promise<string> {
  return encodeBase64Url(await computeDeviceJoinKUserProofBytes(kUserBytes, input));
}

/** Constant-time verification of a `device_join` `K_user` proof. */
export async function verifyDeviceJoinKUserProof(
  kUserBytes: Uint8Array,
  input: DeviceJoinProofInput,
  proof: string,
): Promise<boolean> {
  if (typeof proof !== 'string' || proof.length === 0) return false;
  let provided: Uint8Array;
  try {
    provided = decodeBase64Url(proof, 32);
  } catch {
    return false;
  }
  const expected = await computeDeviceJoinKUserProofBytes(kUserBytes, input);
  return constantTimeEqual(provided, expected);
}
