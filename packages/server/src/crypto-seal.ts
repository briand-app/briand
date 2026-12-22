import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const SEAL_SALT_BYTES = 16;
export const SEAL_IV_BYTES = 12;
export const SEAL_TAG_BYTES = 16;

export interface KeyedSealParts {
  iv: Buffer;
  tag: Buffer;
  ciphertext: Buffer;
}

export interface HkdfSealParts extends KeyedSealParts {
  salt: Buffer;
}

function toBuffer(value: string | Uint8Array): Buffer {
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  return Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/** Derives a fixed-length key via HKDF-SHA256. */
export function deriveHkdfKey(
  secret: string | Uint8Array,
  salt: string | Uint8Array,
  info: string | Uint8Array,
  length = 32,
): Buffer {
  const secretBuf = toBuffer(secret);
  if (secretBuf.byteLength === 0) {
    throw new Error('HKDF derivation requires a non-empty secret.');
  }
  return Buffer.from(hkdfSync('sha256', secretBuf, toBuffer(salt), toBuffer(info), length));
}

/** Encrypts plaintext with AES-256-GCM under a pre-derived 32-byte key. */
export function sealWithKey(key: Uint8Array, plaintext: Uint8Array, aad: string | Uint8Array): KeyedSealParts {
  const iv = randomBytes(SEAL_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(toBuffer(aad));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

/** Authenticates and decrypts AES-256-GCM ciphertext under a pre-derived 32-byte key. */
export function openWithKey(
  key: Uint8Array,
  parts: { iv: Uint8Array; tag: Uint8Array; ciphertext: Uint8Array },
  aad: string | Uint8Array,
): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, parts.iv);
  decipher.setAAD(toBuffer(aad));
  decipher.setAuthTag(parts.tag);
  return Buffer.concat([decipher.update(parts.ciphertext), decipher.final()]);
}

/** Seals plaintext with a pre-derived key into `[prefix?, iv(12), tag(16), ciphertext]`. */
export function packKeyedEnvelope(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: string | Uint8Array,
  prefix?: Uint8Array,
): Buffer {
  const { iv, tag, ciphertext } = sealWithKey(key, plaintext, aad);
  return prefix && prefix.byteLength > 0
    ? Buffer.concat([prefix, iv, tag, ciphertext])
    : Buffer.concat([iv, tag, ciphertext]);
}

/** Unpacks and decrypts `[prefix?, iv(12), tag(16), ciphertext]` under a pre-derived key. */
export function unpackKeyedEnvelope(
  key: Uint8Array,
  envelope: Uint8Array,
  aad: string | Uint8Array,
  prefix?: Uint8Array,
): Buffer {
  const bytes = toBuffer(envelope);
  const prefixLen = prefix?.byteLength ?? 0;
  const headerLen = prefixLen + SEAL_IV_BYTES + SEAL_TAG_BYTES;
  if (bytes.byteLength < headerLen || (prefixLen > 0 && !bytes.subarray(0, prefixLen).equals(toBuffer(prefix!)))) {
    throw new Error('Encrypted envelope header is invalid.');
  }
  const iv = bytes.subarray(prefixLen, prefixLen + SEAL_IV_BYTES);
  const tag = bytes.subarray(prefixLen + SEAL_IV_BYTES, headerLen);
  const ciphertext = bytes.subarray(headerLen);
  return openWithKey(key, { iv, tag, ciphertext }, aad);
}

/** Derives a per-message HKDF-SHA256 key with a fresh salt, encrypts with AES-256-GCM, and zeroes the derived key. */
export function sealWithHkdf(
  secret: string | Uint8Array,
  plaintext: Uint8Array,
  options: { info: string | Uint8Array; aad: string | Uint8Array; saltBytes?: number },
): HkdfSealParts {
  const salt = randomBytes(options.saltBytes ?? SEAL_SALT_BYTES);
  const aesKey = deriveHkdfKey(secret, salt, options.info, 32);
  try {
    return { salt, ...sealWithKey(aesKey, plaintext, options.aad) };
  } finally {
    aesKey.fill(0);
  }
}

/** Re-derives the per-message HKDF-SHA256 key, authenticates and decrypts AES-256-GCM parts, and zeroes the derived key. */
export function openWithHkdf(
  secret: string | Uint8Array,
  parts: { salt: Uint8Array; iv: Uint8Array; tag: Uint8Array; ciphertext: Uint8Array },
  options: { info: string | Uint8Array; aad: string | Uint8Array },
): Buffer {
  const aesKey = deriveHkdfKey(secret, parts.salt, options.info, 32);
  try {
    return openWithKey(aesKey, parts, options.aad);
  } finally {
    aesKey.fill(0);
  }
}

/** Seals plaintext with per-message salted HKDF into `[magic, salt(16), iv(12), tag(16), ciphertext]`. */
export function packHkdfEnvelope(
  secret: string | Uint8Array,
  plaintext: Uint8Array,
  options: { magic: Uint8Array; info: string | Uint8Array; aad: string | Uint8Array },
): Buffer {
  const { salt, iv, tag, ciphertext } = sealWithHkdf(secret, plaintext, options);
  return Buffer.concat([options.magic, salt, iv, tag, ciphertext]);
}

/** Unpacks and decrypts `[magic, salt(16), iv(12), tag(16), ciphertext]` sealed with per-message salted HKDF. */
export function unpackHkdfEnvelope(
  secret: string | Uint8Array,
  envelope: Uint8Array,
  options: { magic: Uint8Array; info: string | Uint8Array; aad: string | Uint8Array; headerError?: string },
): Buffer {
  const bytes = toBuffer(envelope);
  const magic = toBuffer(options.magic);
  const magicLen = magic.byteLength;
  const headerLen = magicLen + SEAL_SALT_BYTES + SEAL_IV_BYTES + SEAL_TAG_BYTES;
  if (bytes.byteLength <= headerLen || !bytes.subarray(0, magicLen).equals(magic)) {
    throw new Error(options.headerError ?? 'Encrypted envelope header is invalid.');
  }
  const salt = bytes.subarray(magicLen, magicLen + SEAL_SALT_BYTES);
  const iv = bytes.subarray(magicLen + SEAL_SALT_BYTES, magicLen + SEAL_SALT_BYTES + SEAL_IV_BYTES);
  const tag = bytes.subarray(magicLen + SEAL_SALT_BYTES + SEAL_IV_BYTES, headerLen);
  const ciphertext = bytes.subarray(headerLen);
  return openWithHkdf(secret, { salt, iv, tag, ciphertext }, options);
}
