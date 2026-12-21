import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { Convert } from '@enbox/common';
import {
  Cid,
  PermissionGrant,
  PermissionsModule,
  RecordsWrite,
  type DataEncodedRecordsWriteMessage,
} from '@enbox/dwn-sdk-js';
import { ACCOUNT_GRANT_PROTOCOL, serializeAccountGrant } from '@briand/shared/auth-contract';
import { WORKER_FLEET_PROTOCOL_URI } from '@briand/shared/worker-fleet-protocol';

export const WORKLOAD_GRANT_PROTOCOLS: readonly string[] = [ACCOUNT_GRANT_PROTOCOL, WORKER_FLEET_PROTOCOL_URI];

export class AccountProofError extends Error {
  constructor() {
    super('The signed browser account association could not be verified.');
  }
}
const object = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
function decode(value: unknown, max: number): Buffer {
  if (typeof value !== 'string' || value.length > max || !/^[A-Za-z0-9_-]+$/.test(value)) throw new AccountProofError();
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new AccountProofError();
  return bytes;
}
/** Only self-certifying root Ed25519 keys are supported. No caller-controlled
 * resolver URL, DID document or network lookup is accepted. */
export function ownerRootKey(ownerDid: string, kid: unknown): KeyObject {
  if ((kid !== ownerDid + '#0' && kid !== ownerDid + '#sig') || ownerDid.length > 2000) throw new AccountProofError();
  let x: string;
  if (ownerDid.startsWith('did:jwk:')) {
    if (kid !== ownerDid + '#0') throw new AccountProofError();
    const jwk = JSON.parse(decode(ownerDid.slice(8), 1900).toString('utf8'));
    if (
      !object(jwk) ||
      !exact(jwk, ['kty', 'crv', 'x', 'alg', 'kid', 'use', 'key_ops', 'ext']) ||
      jwk.kty !== 'OKP' ||
      jwk.crv !== 'Ed25519' ||
      (jwk.alg !== undefined && jwk.alg !== 'EdDSA') ||
      (jwk.use !== undefined && jwk.use !== 'sig') ||
      decode(jwk.x, 43).length !== 32
    )
      throw new AccountProofError();
    x = jwk.x;
  } else if (/^did:dht:[ybndrfg8ejkmcpqxot1uwisza345h769]{52}$/.test(ownerDid)) {
    const bytes = Convert.base32Z(ownerDid.slice(8)).toUint8Array();
    if (bytes.length !== 32 || Convert.uint8Array(bytes).toBase32Z() !== ownerDid.slice(8))
      throw new AccountProofError();
    x = Buffer.from(bytes).toString('base64url');
  } else throw new AccountProofError();
  return createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x } });
}

/** Historical owner-to-delegate association for usage attribution, NOT a fresh
 * owner approval or assertion that a DWN grant has not since been revoked.
 * SDK helpers below validate public bytes only; no agent, vault or DWN client
 * is created and no record is read or written. */
export async function verifyAccountProof(
  value: unknown,
  ownerDid: string,
  delegateDid: string,
  now = Date.now(),
): Promise<{ ownerDid: string; expiresAt: number }> {
  const result = await verifyWorkloadGrantProof(value, ownerDid, delegateDid, [ACCOUNT_GRANT_PROTOCOL], now, true);
  return { ownerDid: result.ownerDid, expiresAt: result.expiresAt };
}

export async function verifyWorkloadGrantProof(
  value: unknown,
  ownerDid: string,
  granteeDid: string,
  allowedProtocols: readonly string[] = WORKLOAD_GRANT_PROTOCOLS,
  now = Date.now(),
  strictRootKid = false,
  method: 'Read' | 'Write' = 'Read',
): Promise<{ ownerDid: string; granteeDid: string; protocol: string; grantId: string; expiresAt: number }> {
  try {
    serializeAccountGrant(value);
    if (
      !object(value) ||
      !exact(value, ['recordId', 'contextId', 'descriptor', 'authorization', 'encodedData']) ||
      !object(value.descriptor) ||
      !object(value.authorization) ||
      !exact(value.authorization, ['signature']) ||
      !object(value.authorization.signature)
    )
      throw new AccountProofError();
    const descriptor = value.descriptor;
    if (
      descriptor.interface !== 'Records' ||
      descriptor.method !== 'Write' ||
      descriptor.module !== PermissionsModule.uri ||
      descriptor.modulePath !== PermissionsModule.grantPath ||
      descriptor.recipient !== granteeDid ||
      descriptor.dataFormat !== 'application/json'
    )
      throw new AccountProofError();
    const jws = value.authorization.signature;
    if (!exact(jws, ['payload', 'signatures']) || !Array.isArray(jws.signatures) || jws.signatures.length !== 1)
      throw new AccountProofError();
    const entry = jws.signatures[0];
    if (!object(entry) || !exact(entry, ['protected', 'signature'])) throw new AccountProofError();
    const header = JSON.parse(decode(entry.protected, 3000).toString('utf8'));
    if (!object(header) || !exact(header, ['alg', 'kid']) || header.alg !== 'EdDSA') throw new AccountProofError();
    if (strictRootKid && header.kid !== ownerDid + '#0') throw new AccountProofError();
    const key = ownerRootKey(ownerDid, header.kid);
    decode(jws.payload, 4096);
    const signature = decode(entry.signature, 86);
    if (signature.length !== 64 || !verify(null, Buffer.from(entry.protected + '.' + jws.payload), key, signature))
      throw new AccountProofError();
    const message = structuredClone(value) as DataEncodedRecordsWriteMessage;
    const parsed = await RecordsWrite.parse(message);
    if (parsed.author !== ownerDid || !(await parsed.isInitialWrite())) throw new AccountProofError();
    const data = decode(message.encodedData, 14000);
    if (data.length > 10000) throw new AccountProofError();
    RecordsWrite.validateDataIntegrity(
      descriptor.dataCid,
      descriptor.dataSize,
      await Cid.computeDagPbCidFromBytes(data),
      data.length,
    );
    PermissionsModule.validateSchema(message, data);
    const grant = PermissionGrant.parse(message);
    const expiresAt = Date.parse(grant.dateExpires),
      grantedAt = Date.parse(grant.dateGranted);
    if (
      grant.grantor !== ownerDid ||
      grant.grantee !== granteeDid ||
      grant.delegated !== true ||
      grant.scope.interface !== 'Records' ||
      grant.scope.method !== method ||
      typeof grant.scope.module !== 'string' ||
      !allowedProtocols.includes(grant.scope.module) ||
      (method === 'Write' &&
        (grant.scope.modulePath !== undefined ||
          grant.scope.contextId !== undefined ||
          grant.conditions?.publication === 'Required')) ||
      !Number.isFinite(expiresAt) ||
      !Number.isFinite(grantedAt) ||
      grantedAt > now + 30000 ||
      expiresAt <= now ||
      expiresAt <= grantedAt
    )
      throw new AccountProofError();
    return { ownerDid, granteeDid, protocol: grant.scope.module, grantId: String(value.recordId), expiresAt };
  } catch {
    throw new AccountProofError();
  }
}
