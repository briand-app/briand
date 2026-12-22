import { generateEd25519KeyPair } from '@briand/shared/capability-contract';
import { openWithHkdf, sealWithHkdf } from './crypto-seal.js';
import type { FleetLedger } from './fleet-ledger.js';

export interface GatewaySigningKeyPair {
  privateKey: CryptoKey;
  publicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

const KEY_INFO = 'enbox-gateway-signing-key-v1';

interface SealedPrivateKeyEnvelope {
  v: 1;
  salt: string;
  iv: string;
  tag: string;
  ct: string;
}

function sealPrivateJwk(masterSecret: Buffer, keyId: string, privateJwk: JsonWebKey): string {
  const { salt, iv, tag, ciphertext } = sealWithHkdf(masterSecret, Buffer.from(JSON.stringify(privateJwk), 'utf8'), {
    info: KEY_INFO,
    aad: `${KEY_INFO}:${keyId}`,
  });
  const envelope: SealedPrivateKeyEnvelope = {
    v: 1,
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    ct: ciphertext.toString('hex'),
  };
  return JSON.stringify(envelope);
}

function unsealPrivateJwk(masterSecret: Buffer, keyId: string, sealedJson: string): JsonWebKey {
  const env = JSON.parse(sealedJson) as SealedPrivateKeyEnvelope;
  if (env.v !== 1) {
    throw new Error(`Unsupported Gateway signing key envelope version ${String(env.v)}.`);
  }
  const plain = openWithHkdf(
    masterSecret,
    {
      salt: Buffer.from(env.salt, 'hex'),
      iv: Buffer.from(env.iv, 'hex'),
      tag: Buffer.from(env.tag, 'hex'),
      ciphertext: Buffer.from(env.ct, 'hex'),
    },
    { info: KEY_INFO, aad: `${KEY_INFO}:${keyId}` },
  );
  return JSON.parse(plain.toString('utf8')) as JsonWebKey;
}

async function importSigningKey(privateJwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey('jwk', privateJwk, { name: 'Ed25519' }, false, ['sign']);
}

/**
 * Loads the Gateway's Ed25519 signing key from the fleet ledger (sealed under the
 * Gateway master secret), creating and persisting one on first boot.
 *
 * Worker machines pin this public key in their environment at creation time, so it
 * must survive Gateway restarts. Without a master secret (local development and
 * tests) the key is ephemeral and nothing is persisted.
 */
export async function loadOrCreateGatewaySigningKey(
  ledger: FleetLedger,
  masterSecret: Buffer | undefined,
): Promise<GatewaySigningKeyPair> {
  if (masterSecret && masterSecret.length > 0) {
    const stored = ledger.getGatewaySigningKey();
    if (stored) {
      // A wrong master secret must fail loudly: silently rotating would lock out every machine.
      const privateJwk = unsealPrivateJwk(masterSecret, stored.keyId, stored.sealedPrivateJson);
      const publicKeyJwk = JSON.parse(stored.publicKeyJwkJson) as GatewaySigningKeyPair['publicKeyJwk'];
      return { privateKey: await importSigningKey(privateJwk), publicKeyJwk };
    }
  }

  const generated = await generateEd25519KeyPair();
  if (masterSecret && masterSecret.length > 0) {
    const keyId = generated.publicKeyJwk.x;
    ledger.saveGatewaySigningKey({
      keyId,
      publicKeyJwkJson: JSON.stringify(generated.publicKeyJwk),
      sealedPrivateJson: sealPrivateJwk(masterSecret, keyId, generated.privateKeyJwk),
    });
    return { privateKey: await importSigningKey(generated.privateKeyJwk), publicKeyJwk: generated.publicKeyJwk };
  }
  return { privateKey: generated.privateKey, publicKeyJwk: generated.publicKeyJwk };
}
