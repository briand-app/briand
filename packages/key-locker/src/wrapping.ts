import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  KeyLockerError,
  assertStaticCredentialBundle,
  extractBundleDwnEndpoints,
  extractBundleGrantRecordIds,
  type StaticCredentialBundle,
  type WrappedBundleRecord,
} from './types.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeAad(ownerDid: string, version: number, keyId: string): Uint8Array {
  const parts = ['briand-key-locker-wrap-v1', ownerDid, String(version), keyId];
  const encoded = parts.map(p => encoder.encode(p));
  const total = encoded.reduce((acc, b) => acc + 4 + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of encoded) {
    new DataView(out.buffer).setUint32(off, b.byteLength, false);
    off += 4;
    out.set(b, off);
    off += b.byteLength;
  }
  return out;
}

/**
 * RAM-only AES-256-GCM wrapping key ring with rotation and cryptographic shredding.
 * Retired wrapping keys are zeroized (`fill(0)`) and deleted immediately after re-wrapping
 * surviving (non-purged) bundles, so restoring any older backup snapshot fails decryption.
 */
export class WrappingKeyRing {
  private activeVersion: number;
  private readonly keys = new Map<number, Buffer>();

  constructor(initialVersion = 1, initialKey?: Uint8Array) {
    this.activeVersion = initialVersion;
    const key = initialKey ? Buffer.from(initialKey) : randomBytes(32);
    if (key.byteLength !== 32) {
      throw new KeyLockerError('Wrapping key must be 32 bytes.', 'INVALID_WRAPPING_KEY', 500);
    }
    this.keys.set(initialVersion, key);
  }

  getActiveVersion(): number {
    return this.activeVersion;
  }

  /** Transfers live key Buffers from `other` into this ring (zeroizing retired keys and emptying `other`). */
  adopt(other: WrappingKeyRing): void {
    if (other === this) return;
    if (!other.keys.has(other.activeVersion)) {
      throw new KeyLockerError('Active wrapping key missing.', 'WRAPPING_KEY_MISSING', 500);
    }
    this.zeroize();
    this.activeVersion = other.activeVersion;
    for (const [ver, buf] of other.keys) {
      this.keys.set(ver, buf);
    }
    other.keys.clear();
  }

  /** Deep-clones live key Buffers into an isolated ring without encoding base64url strings. */
  clone(): WrappingKeyRing {
    const activeKey = this.keys.get(this.activeVersion);
    if (!activeKey) {
      throw new KeyLockerError('Active wrapping key missing.', 'WRAPPING_KEY_MISSING', 500);
    }
    const copy = new WrappingKeyRing(this.activeVersion, activeKey);
    for (const [ver, buf] of this.keys) {
      if (ver !== this.activeVersion) {
        copy.keys.set(ver, Buffer.from(buf));
      }
    }
    return copy;
  }

  exportKeysForPeerHandoff(): Array<{ version: number; keyBase64Url: string }> {
    return [...this.keys.entries()].map(([version, buf]) => ({
      version,
      keyBase64Url: buf.toString('base64url'),
    }));
  }

  importKeysFromPeerHandoff(activeVersion: number, entries: Array<{ version: number; keyBase64Url: string }>): void {
    if (!Number.isSafeInteger(activeVersion) || activeVersion < 1 || !Array.isArray(entries) || entries.length === 0) {
      throw new KeyLockerError('Peer handoff contained invalid wrapping key set.', 'INVALID_WRAPPING_KEY', 400);
    }
    const nextKeys = new Map<number, Buffer>();
    try {
      for (const entry of entries) {
        if (
          !entry ||
          !Number.isSafeInteger(entry.version) ||
          entry.version < 1 ||
          typeof entry.keyBase64Url !== 'string'
        ) {
          throw new KeyLockerError('Peer handoff contained malformed wrapping key entry.', 'INVALID_WRAPPING_KEY', 400);
        }
        const buf = Buffer.from(entry.keyBase64Url, 'base64url');
        if (buf.byteLength !== 32) {
          buf.fill(0);
          throw new KeyLockerError('Peer handoff contained invalid wrapping key length.', 'INVALID_WRAPPING_KEY', 400);
        }
        nextKeys.set(entry.version, buf);
      }
      if (!nextKeys.has(activeVersion)) {
        throw new KeyLockerError('Peer handoff missing active wrapping key.', 'INVALID_WRAPPING_KEY', 400);
      }
    } catch (err) {
      for (const key of nextKeys.values()) key.fill(0);
      nextKeys.clear();
      throw err;
    }
    this.zeroize();
    this.activeVersion = activeVersion;
    for (const [ver, buf] of nextKeys) {
      this.keys.set(ver, buf);
    }
  }

  wrap(bundle: StaticCredentialBundle, nowMs: number, preValidatedPlaintext?: Uint8Array): WrappedBundleRecord {
    const plaintext = preValidatedPlaintext ?? assertStaticCredentialBundle(bundle);
    const version = this.activeVersion;
    const key = this.keys.get(version);
    if (!key) {
      plaintext.fill(0);
      throw new KeyLockerError('Active wrapping key missing.', 'WRAPPING_KEY_MISSING', 500);
    }
    const nonce = randomBytes(12);
    const aad = encodeAad(bundle.ownerDid, version, bundle.keyId);
    try {
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(aad);
      const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();
      const grantRecordIds = extractBundleGrantRecordIds(bundle.delegatedDwnSession);
      const dwnEndpoints = extractBundleDwnEndpoints(bundle.delegatedDwnSession);
      return {
        ownerDid: bundle.ownerDid,
        keyVersion: version,
        keyId: bundle.keyId,
        grantGeneration: bundle.grantGeneration,
        expiresAt: bundle.expiresAt,
        permittedWakeReasons: [...bundle.permittedWakeReasons],
        updatedAt: nowMs,
        nonce: nonce.toString('base64url'),
        ciphertext: Buffer.concat([ct, tag]).toString('base64url'),
        ...(grantRecordIds.length > 0 ? { grantRecordIds } : {}),
        ...(dwnEndpoints.length > 0 ? { dwnEndpoints } : {}),
      };
    } finally {
      plaintext.fill(0);
    }
  }

  unwrap(record: WrappedBundleRecord): StaticCredentialBundle {
    const key = this.keys.get(record.keyVersion);
    if (!key) {
      throw new KeyLockerError(
        `Wrapping key version ${record.keyVersion} was destroyed (cryptographically shredded).`,
        'WRAPPING_KEY_DESTROYED',
        410,
      );
    }
    const nonce = Buffer.from(record.nonce, 'base64url');
    const combined = Buffer.from(record.ciphertext, 'base64url');
    if (nonce.byteLength !== 12 || combined.byteLength <= 16) {
      throw new KeyLockerError('Corrupted wrapped bundle record.', 'CORRUPT_BUNDLE', 500);
    }
    const ct = combined.subarray(0, combined.byteLength - 16);
    const tag = combined.subarray(combined.byteLength - 16);
    const aad = encodeAad(record.ownerDid, record.keyVersion, record.keyId);
    let plaintext: Buffer;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
    } catch {
      throw new KeyLockerError('Wrapped bundle authentication failed.', 'UNWRAP_AUTH_FAILED', 403);
    }
    try {
      return JSON.parse(decoder.decode(plaintext)) as StaticCredentialBundle;
    } finally {
      plaintext.fill(0);
    }
  }

  /**
   * Generates a fresh active wrapping key, re-wraps every surviving record in `records`,
   * and immediately zeroizes & destroys all retired wrapping keys (cryptographic shredding!).
   */
  rotateAndShred(
    records: Iterable<WrappedBundleRecord>,
    nowMs: number,
  ): {
    newVersion: number;
    destroyedVersions: number[];
    rewrapped: WrappedBundleRecord[];
  } {
    const previousVersions = [...this.keys.keys()];
    const newVersion = this.activeVersion + 1;
    const newKey = randomBytes(32);

    // Unwrap AND re-wrap every surviving record BEFORE mutating activeVersion or destroying old keys,
    // so any validation/wrap error leaves the keyring untouched.
    const prevActive = this.activeVersion;
    const unsealed: StaticCredentialBundle[] = [];
    const rewrapped: WrappedBundleRecord[] = [];
    try {
      for (const rec of records) {
        unsealed.push(this.unwrap(rec));
      }
      this.keys.set(newVersion, newKey);
      this.activeVersion = newVersion;
      for (const bundle of unsealed) {
        rewrapped.push(this.wrap(bundle, nowMs));
      }
    } catch (err) {
      this.activeVersion = prevActive;
      this.keys.delete(newVersion);
      newKey.fill(0);
      throw err;
    } finally {
      unsealed.length = 0;
    }

    const destroyedVersions: number[] = [];
    for (const oldVer of previousVersions) {
      const oldKey = this.keys.get(oldVer);
      if (oldKey) {
        oldKey.fill(0);
        this.keys.delete(oldVer);
        destroyedVersions.push(oldVer);
      }
    }
    return { newVersion, destroyedVersions, rewrapped };
  }

  zeroize(): void {
    for (const key of this.keys.values()) {
      key.fill(0);
    }
    this.keys.clear();
  }
}
