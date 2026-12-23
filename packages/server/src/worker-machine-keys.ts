import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openWithHkdf, sealWithHkdf } from './crypto-seal.js';

interface SealedEnclaveKeysEnvelope {
  version: 2;
  saltHex: string;
  ivHex: string;
  tagHex: string;
  ciphertextHex: string;
  enclavePublicKeyJwk: JsonWebKey;
}

interface UnsealedMachineKeyMaterial {
  enclavePrivateKeyJwk: JsonWebKey;
  enclavePublicKeyJwk: JsonWebKey;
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
 * per-user `/data` directory and returns ONLY the public key without retaining private keys.
 */
export async function ensureSealedMachinePublicKeys(
  dataDir: string,
  ownerDid: string,
  _machineId: string,
): Promise<{ enclavePublicKeyJwk: JsonWebKey }> {
  ensureDir0700(dataDir);
  const sealedPath = join(dataDir, 'enclave-keys.sealed.json');
  if (existsSync(sealedPath)) {
    const parsed = JSON.parse(readFileSync(sealedPath, 'utf8')) as SealedEnclaveKeysEnvelope;
    if (parsed.version === 2 && parsed.enclavePublicKeyJwk) {
      return { enclavePublicKeyJwk: parsed.enclavePublicKeyJwk };
    }
  }

  const ecdhPair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveKey',
    'deriveBits',
  ])) as CryptoKeyPair;
  const [enclavePrivateKeyJwk, enclavePublicKeyJwk] = await Promise.all([
    crypto.subtle.exportKey('jwk', ecdhPair.privateKey),
    crypto.subtle.exportKey('jwk', ecdhPair.publicKey),
  ]);

  const material: UnsealedMachineKeyMaterial = {
    enclavePrivateKeyJwk,
    enclavePublicKeyJwk,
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

  // Scrub transient JWK private scalar immediately
  if (enclavePrivateKeyJwk.d) enclavePrivateKeyJwk.d = '';
  plaintext.fill(0);

  const envelope: SealedEnclaveKeysEnvelope = {
    version: 2,
    saltHex: salt.toString('hex'),
    ivHex: iv.toString('hex'),
    tagHex: tag.toString('hex'),
    ciphertextHex: encrypted.toString('hex'),
    enclavePublicKeyJwk,
  };
  writeFile0600(sealedPath, JSON.stringify(envelope, null, 2));

  return { enclavePublicKeyJwk };
}

export async function loadMachineCryptoKeys(
  dataDir: string,
  ownerDid: string,
  machineId: string,
): Promise<{
  enclavePrivateKey: CryptoKey;
  enclavePublicKeyJwk: JsonWebKey;
}> {
  await ensureSealedMachinePublicKeys(dataDir, ownerDid, machineId);
  const sealedPath = join(dataDir, 'enclave-keys.sealed.json');
  const envelope = JSON.parse(readFileSync(sealedPath, 'utf8')) as SealedEnclaveKeysEnvelope;
  const secret = resolveVolumeSecretBytes(dataDir);
  if (envelope.version !== 2) throw new Error('Unsupported enclave key envelope version.');
  const decrypted = openWithHkdf(
    secret,
    {
      salt: Buffer.from(envelope.saltHex, 'hex'),
      iv: Buffer.from(envelope.ivHex, 'hex'),
      tag: Buffer.from(envelope.tagHex, 'hex'),
      ciphertext: Buffer.from(envelope.ciphertextHex, 'hex'),
    },
    {
      info: `enbox-machine-enclave-v2:${ownerDid}`,
      aad: ownerDid,
    },
  );

  const material = JSON.parse(decrypted.toString('utf8')) as UnsealedMachineKeyMaterial;
  decrypted.fill(0);

  // Import private key as a non-extractable Web Crypto CryptoKey
  const enclavePrivateKey = await crypto.subtle.importKey(
    'jwk',
    material.enclavePrivateKeyJwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey', 'deriveBits'],
  );

  if (material.enclavePrivateKeyJwk.d) {
    material.enclavePrivateKeyJwk.d = '';
    delete material.enclavePrivateKeyJwk.d;
  }

  return {
    enclavePrivateKey,
    enclavePublicKeyJwk: material.enclavePublicKeyJwk,
  };
}
