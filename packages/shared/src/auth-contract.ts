import { BRIAND_PROTOCOL_URI } from './briand-protocol.js';
import { sha256Hex } from './capability-contract';

/** Inference sign-in binds a browser key to a signed public owner association.
 * No private/decryption key or usable server delegation is transferred. */
export const INFERENCE_AUTH_PURPOSE = 'enbox-inference-session-v2';
export const ACCOUNT_GRANT_PROTOCOL = BRIAND_PROTOCOL_URI;
export interface InferenceChallenge {
  id: string;
  nonce: string;
  audience: string;
  expiresAt: string;
}
export interface InferenceProof {
  challengeId: string;
  delegateDid: string;
  ownerDid: string;
  grant: unknown;
  signature: string;
}
export interface InferenceSessionEstablished {
  authenticated: true;
  principal: string;
  ownerDid: string;
  expiresAt: string;
  token: string;
  canManageWorkspace?: true;
}
export type InferenceSessionStatus =
  | { authenticated: false }
  | {
      authenticated: true;
      principal: string;
      ownerDid: string;
      expiresAt: string;
      token?: string;
      canManageWorkspace?: true;
    };

/** Fixed field order and purpose separation prevent this signature from being
 * interpreted as a DWN message, wallet approval, or a proof for another site. */
export function inferenceChallengeBytes(
  challenge: InferenceChallenge,
  delegateDid: string,
  ownerDid: string,
  grantDigest: string,
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      purpose: INFERENCE_AUTH_PURPOSE,
      audience: challenge.audience,
      challengeId: challenge.id,
      nonce: challenge.nonce,
      delegateDid,
      ownerDid,
      grantDigest,
      expiresAt: challenge.expiresAt,
    }),
  );
}

export function serializeAccountGrant(grant: unknown): string {
  const serialized = JSON.stringify(grant);
  if (!serialized || new TextEncoder().encode(serialized).length > 32768)
    throw new Error('Invalid or oversized public account proof.');
  return serialized;
}
export async function accountGrantDigest(grant: unknown): Promise<string> {
  return sha256Hex(serializeAccountGrant(grant));
}
