import {
  sealEncryptedPeerPacket,
  unsealEncryptedPeerPacket,
  type EncryptedEnclavePeerPacket,
  type PeerHandoffSenderAuth,
} from '../../shared/src/enclave-ha.js';
import {
  KeyLockerError,
  assertReleaseGovernanceResult,
  type AttestationEvidence,
  type AttestationVerifier,
  type KeyLockerPeerState,
} from './types.js';

export { generateX25519RawKeyPair as generatePeerKeyPair } from '../../shared/src/confidential-channel.js';
export type { EncryptedEnclavePeerPacket as EncryptedPeerHandoffPacket, PeerHandoffSenderAuth };

const KL_AAD_PREFIX = 'briand-key-locker-peer-handoff-v1';
const KL_HKDF_INFO = 'briand-kl-peer-handoff-v1';
const createKlError = (msg: string, code: string, status: number) => new KeyLockerError(msg, code, status);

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
  prepareSenderAuth?: () => Promise<PeerHandoffSenderAuth>;
}): Promise<EncryptedEnclavePeerPacket> {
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
  const senderAuth = input.prepareSenderAuth ? await input.prepareSenderAuth() : undefined;
  return sealEncryptedPeerPacket({
    state: input.state,
    recipientPk: input.recipientEvidence.pkW,
    recipientQuoteHash: check.quoteHash,
    expectedChallengeB: input.expectedChallengeB,
    aadPrefix: KL_AAD_PREFIX,
    hkdfInfo: KL_HKDF_INFO,
    senderAuth,
    createError: createKlError,
  });
}

export function unsealPeerHandoffState(input: {
  packet: EncryptedEnclavePeerPacket;
  recipientPrivateKey: CryptoKey;
  recipientPublicKeyBase64Url: string;
  expectedChallengeB?: string;
  expectedQuoteHash?: string;
  expectedSenderPk?: string;
  expectedSenderQuoteHash?: string;
  expectedSenderChallengeB?: string;
}): Promise<KeyLockerPeerState> {
  return unsealEncryptedPeerPacket<KeyLockerPeerState>({
    ...input,
    aadPrefix: KL_AAD_PREFIX,
    hkdfInfo: KL_HKDF_INFO,
    createError: createKlError,
  });
}
