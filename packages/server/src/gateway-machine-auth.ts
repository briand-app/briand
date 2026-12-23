import { createHash, randomUUID } from 'node:crypto';
import { sha256BodyHex, signSplitPlaneAssertion, type GatewayToMachineClaims } from '@briand/shared/split-plane-auth';

export interface SignGatewayToMachineHeadersInput {
  machineId: string;
  ownerDid: string;
  ownerDidHash?: string;
  tier?: string;
  method: string;
  path: string;
  body?: string;
  privateKey: CryptoKey;
  ttlSeconds?: number;
}

/** Signs a Gateway-to-Worker Ed25519 split-plane assertion and returns JSON request headers. */
export async function signGatewayToMachineHeaders(
  input: SignGatewayToMachineHeadersInput,
): Promise<Record<string, string>> {
  const bodyStr = input.body ?? '';
  const nowSec = Math.floor(Date.now() / 1000);
  const claims: GatewayToMachineClaims = {
    purpose: 'enbox-gateway-to-machine-v1',
    iss: 'enbox-gateway',
    aud: input.machineId,
    ownerDid: input.ownerDid,
    ownerDidHash: input.ownerDidHash ?? createHash('sha256').update(input.ownerDid).digest('hex'),
    tier: input.tier ?? 'starter',
    method: input.method,
    path: input.path,
    bodySha256: await sha256BodyHex(bodyStr),
    iat: nowSec,
    exp: nowSec + (input.ttlSeconds ?? 30),
    jti: randomUUID(),
  };
  const token = await signSplitPlaneAssertion(claims, input.privateKey);
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}
