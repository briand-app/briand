import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { generateX25519RawKeyPair, importX25519PublicKey } from '../../shared/src/confidential-channel.js';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  type AttestationEvidence,
  type AttestationVerifier,
  type KeyLockerPeerState,
} from './types.js';

export { generateX25519RawKeyPair as generatePeerKeyPair } from '../../shared/src/confidential-channel.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EncryptedPeerHandoffPacket {
  version: 1;
  quoteHash: string;
  challengeB: string;
  senderPk: string; // b64url 32B ephemeral X25519
  /** Active peer's hardware-attested static X25519 public key (`pkKL`), bound into HKDF + AAD. */
  senderAuthPk?: string;
  /** SHA-256 hex digest of active peer's TDX quote returned alongside this packet. */
  senderQuoteHash?: string;
  /** Fresh challenge issued by backup and committed in active peer's TDX quote. */
  senderChallengeB?: string;
  recipientPk: string; // b64url 32B X25519
  nonce: string; // b64url 12B
  ciphertext: string; // b64url AES-256-GCM + 16B tag
}

export interface PeerHandoffSenderAuth {
  senderPrivateKey: CryptoKey;
  senderPublicKeyBase64Url: string;
  senderQuoteHash: string;
  senderChallengeB: string;
}

function handoffAad(
  quoteHash: string,
  challengeB: string,
  senderPk: string,
  recipientPk: string,
  senderAuth?: { senderAuthPk?: string; senderQuoteHash?: string; senderChallengeB?: string },
): Uint8Array {
  const base = `briand-key-locker-peer-handoff-v1|${quoteHash}|${challengeB}|${senderPk}|${recipientPk}`;
  if (senderAuth?.senderAuthPk || senderAuth?.senderQuoteHash || senderAuth?.senderChallengeB) {
    return encoder.encode(
      `${base}|${senderAuth.senderAuthPk ?? ''}|${senderAuth.senderQuoteHash ?? ''}|${senderAuth.senderChallengeB ?? ''}`,
    );
  }
  return encoder.encode(base);
}

async function derivePeerHandoffKey(input: {
  ephemeral: { privateKey: CryptoKey; peerPublicKey: CryptoKey | string };
  staticDh?: { privateKey: CryptoKey; peerPublicKey: CryptoKey | string };
  quoteHash: string;
  error: [string, string, number];
}): Promise<Buffer> {
  const resolveKey = (k: CryptoKey | string) => (typeof k === 'string' ? importX25519PublicKey(k) : Promise.resolve(k));
  let ephShared: Buffer | undefined;
  let staticShared: Buffer | undefined;
  let ikm: Buffer | undefined;
  try {
    const ephPub = await resolveKey(input.ephemeral.peerPublicKey);
    ephShared = Buffer.from(
      await crypto.subtle.deriveBits({ name: 'X25519', public: ephPub }, input.ephemeral.privateKey, 256),
    );
    if (input.staticDh) {
      const staticPub = await resolveKey(input.staticDh.peerPublicKey);
      staticShared = Buffer.from(
        await crypto.subtle.deriveBits({ name: 'X25519', public: staticPub }, input.staticDh.privateKey, 256),
      );
    }
    ikm = staticShared ? Buffer.concat([ephShared, staticShared]) : ephShared;
    return Buffer.from(hkdfSync('sha256', ikm, Buffer.from(input.quoteHash, 'hex'), 'briand-kl-peer-handoff-v1', 32));
  } catch {
    throw new KeyLockerError(...input.error);
  } finally {
    ephShared?.fill(0);
    staticShared?.fill(0);
    if (ikm && ikm !== ephShared) ikm.fill(0);
  }
}

/**
 * Seals full RAM-only `KeyLockerPeerState` to a freshly attested replacement peer VM.
 * Never persists wrapping keys or credentials to disk/GCS/R2.
 * When `prepareSenderAuth` is provided (production `:8444` peer server), mixes Active's
 * attested static X25519 key (`DH(senderPriv, recipientPk)`) with the ephemeral DH and binds
 * `senderAuthPk`, `senderQuoteHash`, and `senderChallengeB` into AAD so a VPC MITM cannot
 * inject forged peer state alongside a genuine `senderEvidence`.
 */
export async function sealPeerHandoffState(input: {
  state: KeyLockerPeerState;
  recipientEvidence: AttestationEvidence;
  expectedChallengeB: string;
  verifier: AttestationVerifier;
  referenceTimeSeconds: number;
  maxClockSkewSeconds?: number;
  prepareSenderAuth?: () => Promise<PeerHandoffSenderAuth>;
}): Promise<EncryptedPeerHandoffPacket> {
  if (!input.expectedChallengeB) {
    throw new KeyLockerError('Peer handoff challenge is required.', 'CHALLENGE_INVALID', 403);
  }
  if (!input.recipientEvidence || typeof input.recipientEvidence !== 'object') {
    throw new KeyLockerError('Peer handoff recipientEvidence is required.', 'INVALID_REQUEST', 400);
  }
  if (input.recipientEvidence.challengeB !== input.expectedChallengeB) {
    throw new KeyLockerError('Peer evidence challenge mismatch.', 'CHALLENGE_INVALID', 403);
  }
  const check = await input.verifier.verify({
    evidence: input.recipientEvidence,
    expectedRole: 'key-locker',
    expectedChallengeB: input.expectedChallengeB,
    referenceTimeSeconds: input.referenceTimeSeconds,
    maxClockSkewSeconds: input.maxClockSkewSeconds,
  });
  if (!check.ok || !check.quoteHash) {
    throw new KeyLockerError(
      check.reason ?? 'Replacement Key Locker peer attestation failed.',
      check.code ?? 'PEER_ATTESTATION_FAILED',
      403,
    );
  }
  assertReleaseGovernanceResult(check, 'key-locker', input.referenceTimeSeconds);

  let recipPub: CryptoKey;
  try {
    recipPub = await importX25519PublicKey(input.recipientEvidence.pkW);
  } catch {
    throw new KeyLockerError('Invalid peer X25519 public key.', 'INVALID_PEER_KEY', 400);
  }
  const senderAuth = input.prepareSenderAuth ? await input.prepareSenderAuth() : undefined;
  const eph = await generateX25519RawKeyPair();
  const key = await derivePeerHandoffKey({
    ephemeral: { privateKey: eph.privateKey, peerPublicKey: recipPub },
    staticDh: senderAuth ? { privateKey: senderAuth.senderPrivateKey, peerPublicKey: recipPub } : undefined,
    quoteHash: check.quoteHash,
    error: ['Invalid peer X25519 public key.', 'INVALID_PEER_KEY', 400],
  });
  const nonce = randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify(input.state), 'utf8');
  const authFields = senderAuth
    ? {
        senderAuthPk: senderAuth.senderPublicKeyBase64Url,
        senderQuoteHash: senderAuth.senderQuoteHash,
        senderChallengeB: senderAuth.senderChallengeB,
      }
    : undefined;
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(
      handoffAad(
        check.quoteHash,
        input.expectedChallengeB,
        eph.publicKeyBase64Url,
        input.recipientEvidence.pkW,
        authFields,
      ),
    );
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: 1,
      quoteHash: check.quoteHash,
      challengeB: input.expectedChallengeB,
      senderPk: eph.publicKeyBase64Url,
      ...(authFields ?? {}),
      recipientPk: input.recipientEvidence.pkW,
      nonce: nonce.toString('base64url'),
      ciphertext: Buffer.concat([ct, tag]).toString('base64url'),
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

export async function unsealPeerHandoffState(input: {
  packet: EncryptedPeerHandoffPacket;
  recipientPrivateKey: CryptoKey;
  recipientPublicKeyBase64Url: string;
  expectedChallengeB?: string;
  expectedQuoteHash?: string;
  expectedSenderPk?: string;
  expectedSenderQuoteHash?: string;
  expectedSenderChallengeB?: string;
}): Promise<KeyLockerPeerState> {
  const requireSenderAuth = Boolean(
    input.expectedSenderPk !== undefined ||
      input.expectedSenderQuoteHash !== undefined ||
      input.expectedSenderChallengeB !== undefined ||
      input.packet?.senderAuthPk !== undefined ||
      input.packet?.senderQuoteHash !== undefined ||
      input.packet?.senderChallengeB !== undefined,
  );
  if (
    !input.packet ||
    input.packet.version !== 1 ||
    !input.packet.challengeB ||
    input.packet.recipientPk !== input.recipientPublicKeyBase64Url ||
    (input.expectedChallengeB !== undefined && input.packet.challengeB !== input.expectedChallengeB) ||
    (input.expectedQuoteHash !== undefined && input.packet.quoteHash !== input.expectedQuoteHash)
  ) {
    throw new KeyLockerError('Peer handoff packet recipient mismatch.', 'PEER_PACKET_MISMATCH', 403);
  }
  if (requireSenderAuth) {
    if (
      !input.packet.senderAuthPk ||
      !input.packet.senderQuoteHash ||
      !input.packet.senderChallengeB ||
      (input.expectedSenderPk !== undefined && input.packet.senderAuthPk !== input.expectedSenderPk) ||
      (input.expectedSenderQuoteHash !== undefined && input.packet.senderQuoteHash !== input.expectedSenderQuoteHash) ||
      (input.expectedSenderChallengeB !== undefined && input.packet.senderChallengeB !== input.expectedSenderChallengeB)
    ) {
      throw new KeyLockerError('Peer handoff packet sender authentication mismatch.', 'PEER_PACKET_MISMATCH', 403);
    }
  }
  const key = await derivePeerHandoffKey({
    ephemeral: { privateKey: input.recipientPrivateKey, peerPublicKey: input.packet.senderPk },
    staticDh:
      requireSenderAuth && input.packet.senderAuthPk
        ? { privateKey: input.recipientPrivateKey, peerPublicKey: input.packet.senderAuthPk }
        : undefined,
    quoteHash: input.packet.quoteHash,
    error: ['Invalid peer handoff sender key.', 'PEER_HANDOFF_AUTH_FAILED', 403],
  });
  const combined = Buffer.from(input.packet.ciphertext, 'base64url');
  const nonce = Buffer.from(input.packet.nonce, 'base64url');
  if (nonce.byteLength !== 12 || combined.byteLength < 16) {
    key.fill(0);
    throw new KeyLockerError('Invalid peer handoff nonce or ciphertext.', 'PEER_HANDOFF_AUTH_FAILED', 403);
  }
  const ct = combined.subarray(0, combined.byteLength - 16);
  const tag = combined.subarray(combined.byteLength - 16);
  const authFields = requireSenderAuth
    ? {
        senderAuthPk: input.packet.senderAuthPk,
        senderQuoteHash: input.packet.senderQuoteHash,
        senderChallengeB: input.packet.senderChallengeB,
      }
    : undefined;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(
      handoffAad(
        input.packet.quoteHash,
        input.packet.challengeB,
        input.packet.senderPk,
        input.packet.recipientPk,
        authFields,
      ),
    );
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
    try {
      return JSON.parse(decoder.decode(plaintext)) as KeyLockerPeerState;
    } finally {
      plaintext.fill(0);
    }
  } catch {
    throw new KeyLockerError('Peer handoff decryption failed.', 'PEER_HANDOFF_AUTH_FAILED', 403);
  } finally {
    key.fill(0);
  }
}
