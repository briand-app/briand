import { createHash } from 'node:crypto';
import { ConfidentialSecurityError } from './confidential-contracts.js';

export { deriveUserKeyId } from '@briand/shared/briand-private-protocol';
export type { AttestationEvidenceBundle } from '@briand/shared/confidential-attestation';
export {
  CONFIDENTIAL_CHANNEL_VERSION,
  QUEUE_ENVELOPE_VERSION,
  QueueKeyMismatchError,
  computeReportDataCommitment,
  constantTimeEqual,
  createConfidentialChannel,
  decodeBase64Url,
  decryptQueueEnvelope,
  encodeBase64Url,
  encodeLengthPrefixed,
  encryptQueueEnvelope,
  generateChallengeB,
  generateX25519RawKeyPair,
  sealWorkerCredentials,
  unsealWorkerCredentials,
  type ConfidentialChannel as ConfidentialSessionChannel,
  type ConfidentialChannelBinding,
  type ConfidentialChannelFrame,
  type ConfidentialChannelRole,
  type ConfidentialDirection,
  type EncryptedQueueEnvelope,
  type QueueEnvelopeAadParams,
  type QueueEnvelopeDirection,
  type QueueEnvelopeField,
  type SealedWorkerCredentialsEnvelope,
  type X25519RawKeyPair as EphemeralX25519KeyPair,
} from '@briand/shared/confidential-channel';

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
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
