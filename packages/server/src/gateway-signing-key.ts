import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { generateEd25519KeyPair } from '@briand/shared/capability-contract';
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

function deriveSealKey(masterSecret: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', masterSecret, salt, Buffer.from(KEY_INFO, 'utf8'), 32));
}

function sealPrivateJwk(masterSecret: Buffer, keyId: string, privateJwk: JsonWebKey): string {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const aesKey = deriveSealKey(masterSecret, salt);
  const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(Buffer.from(`${KEY_INFO}:${keyId}`, 'utf8'));
  const ct = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(privateJwk), 'utf8')), cipher.final()]);
  aesKey.fill(0);
  const envelope: SealedPrivateKeyEnvelope = {
    v: 1,
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    ct: ct.toString('hex'),
  };
  return JSON.stringify(envelope);
}

function unsealPrivateJwk(masterSecret: Buffer, keyId: string, sealedJson: string): JsonWebKey {
  const env = JSON.parse(sealedJson) as SealedPrivateKeyEnvelope;
  if (env.v !== 1) {
    throw new Error(`Unsupported Gateway signing key envelope version ${String(env.v)}.`);
  }
  const aesKey = deriveSealKey(masterSecret, Buffer.from(env.salt, 'hex'));
  const decipher = createDecipheriv('aes-256-gcm', aesKey, Buffer.from(env.iv, 'hex'));
  decipher.setAuthTag(Buffer.from(env.tag, 'hex'));
  decipher.setAAD(Buffer.from(`${KEY_INFO}:${keyId}`, 'utf8'));
  const plain = Buffer.concat([decipher.update(Buffer.from(env.ct, 'hex')), decipher.final()]);
  aesKey.fill(0);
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
