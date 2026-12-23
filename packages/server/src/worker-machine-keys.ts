import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateEd25519KeyPair, ownerDidHash } from '@briand/shared/capability-contract';
import {
  SoftwareEnclaveAttestationProvider,
  type EnclaveAttestationDocument,
} from '@briand/shared/enclave-attestation';
import { openWithHkdf, sealWithHkdf } from './crypto-seal.js';

interface SealedEnclaveKeysEnvelope {
  version: 1 | 2;
  saltHex: string;
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

interface UnsealedMachineKeyMaterial {
  enclavePrivateKeyJwk: JsonWebKey;
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPrivateKeyJwk: JsonWebKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}

export function ensureDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    /* non-POSIX fallback */
  }
}

function writeFile0600(filePath: string, content: string | Buffer): void {
  ensureDir0700(dirname(filePath));
  writeFileSync(filePath, content, { mode: 0o600 });
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* non-POSIX fallback */
  }
}

function resolveVolumeSecretBytes(dataDir: string): Buffer {
  const envSecret = process.env.ENBOX_MACHINE_VOLUME_SECRET;
  if (envSecret && envSecret.length >= 16) {
    return Buffer.from(envSecret, 'utf8');
  }
  const keyFile = join(dataDir, '.volume.key');
  if (existsSync(keyFile)) {
    return Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'hex');
  }
  const generated = randomBytes(32);
  writeFile0600(keyFile, generated.toString('hex'));
  return generated;
}

/**
 * Ensures `/data/enclave-keys.sealed.json` (`0600`, AES-256-GCM via HKDF) exists on the
 * per-user `/data` directory and returns ONLY the public keys without retaining private keys.
 */
export async function ensureSealedMachinePublicKeys(
  dataDir: string,
  ownerDid: string,
  _machineId: string,
): Promise<{
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}> {
  ensureDir0700(dataDir);
  const sealedPath = join(dataDir, 'enclave-keys.sealed.json');
  if (existsSync(sealedPath)) {
    const parsed = JSON.parse(readFileSync(sealedPath, 'utf8')) as SealedEnclaveKeysEnvelope;
    if (
      (parsed.version === 1 || parsed.version === 2) &&
      parsed.enclavePublicKeyJwk &&
      parsed.coordinatorPublicKeyJwk
    ) {
      return {
        enclavePublicKeyJwk: parsed.enclavePublicKeyJwk,
        coordinatorPublicKeyJwk: parsed.coordinatorPublicKeyJwk,
      };
    }
  }

  const ecdhPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
    'deriveBits',
  ])) as CryptoKeyPair;
  const [enclavePrivateKeyJwk, enclavePublicKeyJwk, coordinatorKeys] = await Promise.all([
    crypto.subtle.exportKey('jwk', ecdhPair.privateKey),
    crypto.subtle.exportKey('jwk', ecdhPair.publicKey),
    generateEd25519KeyPair(),
  ]);

  const material: UnsealedMachineKeyMaterial = {
    enclavePrivateKeyJwk,
    enclavePublicKeyJwk,
    coordinatorPrivateKeyJwk: coordinatorKeys.privateKeyJwk,
    coordinatorPublicKeyJwk: coordinatorKeys.publicKeyJwk,
  };

  const secret = resolveVolumeSecretBytes(dataDir);
  const plaintext = Buffer.from(JSON.stringify(material), 'utf8');
  const {
    salt,
    iv,
    tag,
    ciphertext: encrypted,
  } = sealWithHkdf(secret, plaintext, {
    info: `enbox-machine-enclave-v2:${ownerDid}`,
    aad: ownerDid,
  });

  // Scrub transient JWK private scalars immediately
  if (enclavePrivateKeyJwk.d) enclavePrivateKeyJwk.d = '';
  if (coordinatorKeys.privateKeyJwk.d) coordinatorKeys.privateKeyJwk.d = '';
  plaintext.fill(0);

  const envelope: SealedEnclaveKeysEnvelope = {
    version: 2,
    saltHex: salt.toString('hex'),
    ivHex: iv.toString('hex'),
    tagHex: tag.toString('hex'),
    ciphertextHex: encrypted.toString('hex'),
    enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: coordinatorKeys.publicKeyJwk,
  };
  writeFile0600(sealedPath, JSON.stringify(envelope, null, 2));

  return {
    enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: coordinatorKeys.publicKeyJwk,
  };
}

export async function loadMachineCryptoKeys(
  dataDir: string,
  ownerDid: string,
  machineId: string,
): Promise<{
  enclavePrivateKey: CryptoKey;
  enclavePublicKeyJwk: JsonWebKey;
  coordinatorPrivateKey: CryptoKey;
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
}> {
  await ensureSealedMachinePublicKeys(dataDir, ownerDid, machineId);
  const sealedPath = join(dataDir, 'enclave-keys.sealed.json');
  const envelope = JSON.parse(readFileSync(sealedPath, 'utf8')) as SealedEnclaveKeysEnvelope;
  const secret = resolveVolumeSecretBytes(dataDir);
  const isV2 = envelope.version === 2;
  const decrypted = openWithHkdf(
    secret,
    {
      salt: Buffer.from(envelope.saltHex, 'hex'),
      iv: Buffer.from(envelope.ivHex, 'hex'),
      tag: Buffer.from(envelope.tagHex, 'hex'),
      ciphertext: Buffer.from(envelope.ciphertextHex, 'hex'),
    },
    {
      info: isV2 ? `enbox-machine-enclave-v2:${ownerDid}` : `enbox-machine-enclave-v1:${ownerDid}:${machineId}`,
      aad: isV2 ? ownerDid : `${ownerDid}:${machineId}`,
    },
  );

  const material = JSON.parse(decrypted.toString('utf8')) as UnsealedMachineKeyMaterial;
  decrypted.fill(0);

  // Import both private keys as non-extractable Web Crypto CryptoKeys!
  const [enclavePrivateKey, coordinatorPrivateKey] = await Promise.all([
    crypto.subtle.importKey('jwk', material.enclavePrivateKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, [
      'deriveKey',
      'deriveBits',
    ]),
    crypto.subtle.importKey('jwk', material.coordinatorPrivateKeyJwk, { name: 'Ed25519' }, false, ['sign']),
  ]);

  if (material.enclavePrivateKeyJwk.d) {
    material.enclavePrivateKeyJwk.d = '';
    delete material.enclavePrivateKeyJwk.d;
  }
  if (material.coordinatorPrivateKeyJwk.d) {
    material.coordinatorPrivateKeyJwk.d = '';
    delete material.coordinatorPrivateKeyJwk.d;
  }

  return {
    enclavePrivateKey,
    enclavePublicKeyJwk: material.enclavePublicKeyJwk,
    coordinatorPrivateKey,
    coordinatorPublicKeyJwk: material.coordinatorPublicKeyJwk,
  };
}

export async function issueSealedMachineAttestation(
  dataDir: string,
  ownerDid: string,
  machineId: string,
  options?: { nonce?: string; ttlSeconds?: number; now?: () => number },
): Promise<EnclaveAttestationDocument> {
  const [keys, resolvedOwnerHash] = await Promise.all([
    loadMachineCryptoKeys(dataDir, ownerDid, machineId),
    ownerDidHash(ownerDid),
  ]);
  const provider = new SoftwareEnclaveAttestationProvider({
    machineId,
    ownerDidHash: resolvedOwnerHash,
    enclavePublicKeyJwk: keys.enclavePublicKeyJwk,
    coordinatorPublicKeyJwk: keys.coordinatorPublicKeyJwk,
    coordinatorPrivateKey: keys.coordinatorPrivateKey,
    now: options?.now,
  });
  return provider.issueAttestation({ nonce: options?.nonce, ttlSeconds: options?.ttlSeconds });
}
