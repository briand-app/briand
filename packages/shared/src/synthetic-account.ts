/** Synthetic public association fixtures for tests and explicit smoke scripts.
 * Signs bytes in memory only: no wallet, grant installation or DWN network I/O. */
import { DidJwk, type BearerDid } from '@enbox/dids';
import { DwnInterfaceName, DwnMethodName, PermissionsModule } from '@enbox/dwn-sdk-js';
import { WORKSPACE_PROTOCOL_URI } from './workspace-protocol.js';
import {
  ACCOUNT_GRANT_PROTOCOL,
  accountGrantDigest,
  inferenceChallengeBytes,
  type InferenceChallenge,
  type InferenceProof,
} from './auth-contract.js';

const timestamp = (value: number) => new Date(value).toISOString().replace('Z', '000Z');
export async function syntheticAccountGrant(
  delegateDid: string,
  options: {
    owner?: BearerDid;
    expiresAt?: number;
    grantedAt?: number;
    protocol?: string;
    delegated?: boolean;
    management?: boolean;
  } = {},
) {
  const owner = options.owner ?? (await DidJwk.create());
  const signer = await owner.getSigner();
  const { dataEncodedMessage: grant } = await PermissionsModule.createGrant({
    signer: { keyId: signer.keyId, algorithm: signer.algorithm, sign: (data: Uint8Array) => signer.sign({ data }) },
    grantedTo: delegateDid,
    dateGranted: timestamp(options.grantedAt ?? Date.now() - 1000),
    dateExpires: timestamp(options.expiresAt ?? Date.now() + 86400000),
    delegated: options.delegated ?? true,
    scope: {
      interface: DwnInterfaceName.Records,
      method: options.management ? DwnMethodName.Write : DwnMethodName.Read,
      module: options.protocol ?? (options.management ? WORKSPACE_PROTOCOL_URI : ACCOUNT_GRANT_PROTOCOL),
    },
  });
  return { owner, ownerDid: owner.uri, grant };
}
export async function syntheticAccountProof(
  challenge: InferenceChallenge,
  delegateDid: string,
  account: { ownerDid: string; grant: unknown },
  sign: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<InferenceProof> {
  const signature = await sign(
    inferenceChallengeBytes(challenge, delegateDid, account.ownerDid, await accountGrantDigest(account.grant)),
  );
  return {
    challengeId: challenge.id,
    delegateDid,
    ownerDid: account.ownerDid,
    grant: account.grant,
    signature: Buffer.from(signature).toString('base64url'),
  };
}
