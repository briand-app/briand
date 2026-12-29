import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  type AttestationEvidence,
  type AttestationVerifier,
  type KeyLockerPeerState,
} from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EncryptedPeerHandoffPacket {
  version: 1;
  quoteHash: string;
  challengeB: string;
  senderPk: string; // b64url 32B X25519
  recipientPk: string; // b64url 32B X25519
  nonce: string; // b64url 12B
  ciphertext: string; // b64url AES-256-GCM + 16B tag
}

function handoffAad(quoteHash: string, challengeB: string, senderPk: string, recipientPk: string): Uint8Array {
  return encoder.encode(`briand-key-locker-peer-handoff-v1|${quoteHash}|${challengeB}|${senderPk}|${recipientPk}`);
}

/**
 * Generates an ephemeral X25519 key pair for RAM-to-RAM peer handoff between active & backup
 * Key Locker VMs across 2 GCP zones.
 */
export async function generatePeerKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKeyBase64Url: string;
}> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  let priv: CryptoKey;
  try {
    priv = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']);
  } finally {
    pkcs8.fill(0);
  }
  return { privateKey: priv, publicKeyBase64Url: Buffer.from(raw).toString('base64url') };
}

/**
 * Seals full RAM-only `KeyLockerPeerState` to a freshly attested replacement peer VM.
 * Never persists wrapping keys or credentials to disk/GCS/R2.
 */
export async function sealPeerHandoffState(input: {
  state: KeyLockerPeerState;
  recipientEvidence: AttestationEvidence;
  expectedChallengeB: string;
  verifier: AttestationVerifier;
  referenceTimeSeconds: number;
  maxClockSkewSeconds?: number;
}): Promise<EncryptedPeerHandoffPacket> {
  if (!input.expectedChallengeB) {
    throw new KeyLockerError('Peer handoff challenge is required.', 'CHALLENGE_INVALID', 403);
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

  const eph = await generatePeerKeyPair();
  const recipRaw = Buffer.from(input.recipientEvidence.pkW, 'base64url');
  if (recipRaw.byteLength !== 32) {
    throw new KeyLockerError('Invalid peer X25519 public key.', 'INVALID_PEER_KEY', 400);
  }
  const recipPub = await crypto.subtle.importKey('raw', recipRaw, { name: 'X25519' }, true, []);
  const shared = Buffer.from(await crypto.subtle.deriveBits({ name: 'X25519', public: recipPub }, eph.privateKey, 256));
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from(check.quoteHash, 'hex'), 'briand-kl-peer-handoff-v1', 32),
  );
  shared.fill(0);
  const nonce = randomBytes(12);
  const plaintext = Buffer.from(JSON.stringify(input.state), 'utf8');
  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(
      handoffAad(check.quoteHash, input.expectedChallengeB, eph.publicKeyBase64Url, input.recipientEvidence.pkW),
    );
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      version: 1,
      quoteHash: check.quoteHash,
      challengeB: input.expectedChallengeB,
      senderPk: eph.publicKeyBase64Url,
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
}): Promise<KeyLockerPeerState> {
  if (
    input.packet.version !== 1 ||
    !input.packet.challengeB ||
    input.packet.recipientPk !== input.recipientPublicKeyBase64Url
  ) {
    throw new KeyLockerError('Peer handoff packet recipient mismatch.', 'PEER_PACKET_MISMATCH', 403);
  }
  const senderRaw = Buffer.from(input.packet.senderPk, 'base64url');
  const senderPub = await crypto.subtle.importKey('raw', senderRaw, { name: 'X25519' }, true, []);
  const shared = Buffer.from(
    await crypto.subtle.deriveBits({ name: 'X25519', public: senderPub }, input.recipientPrivateKey, 256),
  );
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.from(input.packet.quoteHash, 'hex'), 'briand-kl-peer-handoff-v1', 32),
  );
  shared.fill(0);
  const combined = Buffer.from(input.packet.ciphertext, 'base64url');
  const nonce = Buffer.from(input.packet.nonce, 'base64url');
  if (nonce.byteLength !== 12 || combined.byteLength < 16) {
    key.fill(0);
    throw new KeyLockerError('Invalid peer handoff nonce or ciphertext.', 'PEER_HANDOFF_AUTH_FAILED', 403);
  }
  const ct = combined.subarray(0, combined.byteLength - 16);
  const tag = combined.subarray(combined.byteLength - 16);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(
      handoffAad(input.packet.quoteHash, input.packet.challengeB, input.packet.senderPk, input.packet.recipientPk),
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
