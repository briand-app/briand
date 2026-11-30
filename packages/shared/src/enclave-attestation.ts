import { fromBase64Url, ownerDidHash, toBase64Url } from './capability-contract';

export type EnclaveAttestationFormat = 'software-v1' | 'aws-nitro-nsm-v1';

export interface EnclaveAttestationDocument {
  version: 1;
  format: EnclaveAttestationFormat;
  machineId: string;
  ownerDidHash: string;
  /** P-256 ECDH public key bound inside the enclave attestation (`public_key` in Nitro NSM). */
  enclavePublicKeyJwk: JsonWebKey;
  /** Ed25519 local SVID CA public key bound inside the enclave attestation (`user_data` in Nitro NSM). */
  coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  /** Optional hex Platform Configuration Registers (`PCR0`: image, `PCR1`: kernel, `PCR2`: app). */
  pcrs?: Record<string, string>;
  issuedAt: string;
  expiresAt: string;
  nonce?: string;
  /** Ed25519 signature (`software-v1`) or base64url COSE_Sign1 NSM quote (`aws-nitro-nsm-v1`). */
  signatureOrQuote: string;
}

export interface VerifyEnclaveAttestationOptions {
  expectedMachineId: string;
  expectedOwnerDid?: string;
  expectedOwnerDidHash?: string;
  expectedNonce?: string;
  /** Optional expected PCR digests (e.g. `{ PCR0: '...' }`) required for hardware TEE quotes. */
  expectedPcrs?: Record<string, string>;
  /** Disallow `software-v1` attestations once hardware TEE mode is mandated. */
  requireHardwareTee?: boolean;
  now?: number;
}

export interface EnclaveAttestationVerification {
  valid: boolean;
  enclaveKeyThumbprint?: string;
  format?: EnclaveAttestationFormat;
  reason?: string;
}

export interface EnclaveAttestationProvider {
  readonly format: EnclaveAttestationFormat;
  issueAttestation(options?: {
    nonce?: string;
    ttlSeconds?: number;
  }): Promise<EnclaveAttestationDocument>;
}

export interface EnclaveAttestationVerifier {
  verifyAttestation(
    doc: EnclaveAttestationDocument,
    options: VerifyEnclaveAttestationOptions,
  ): Promise<EnclaveAttestationVerification>;
}

export interface PinnedMachineEnclave {
  machineId: string;
  enclaveKeyThumbprint: string;
  coordinatorPublicKeyX: string;
  format: EnclaveAttestationFormat;
  pinnedAt: string;
}

export class EnclaveKeyPinMismatchError extends Error {
  readonly code = 'ENCLAVE_KEY_PIN_MISMATCH';
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'EnclaveKeyPinMismatchError';
  }
}

/**
 * Computes the RFC 7638 SHA-256 JWK thumbprint (base64url) for a P-256 ECDH public key.
 */
export async function computeP256JwkThumbprint(jwk: JsonWebKey): Promise<string> {
  if (
    !jwk ||
    jwk.kty !== 'EC' ||
    jwk.crv !== 'P-256' ||
    typeof jwk.x !== 'string' ||
    !jwk.x ||
    typeof jwk.y !== 'string' ||
    !jwk.y ||
    'd' in jwk
  ) {
    throw new Error('Invalid P-256 public JWK for enclave thumbprint.');
  }
  // RFC 7638 lexicographic member order for EC public keys: crv, kty, x, y
  const canonical = JSON.stringify({
    crv: 'P-256',
    kty: 'EC',
    x: jwk.x,
    y: jwk.y,
  });
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)),
  );
  return toBase64Url(digest);
}

function canonicalSoftwareAttestationBytes(input: {
  machineId: string;
  ownerDidHash: string;
  enclaveKeyThumbprint: string;
  coordinatorPublicKeyX: string;
  pcrs?: Record<string, string>;
  issuedAt: string;
  expiresAt: string;
  nonce?: string;
}): Uint8Array {
  const sortedPcrs = input.pcrs
    ? Object.fromEntries(Object.entries(input.pcrs).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  return new TextEncoder().encode(
    JSON.stringify({
      purpose: 'enbox-enclave-attestation-v1',
      format: 'software-v1',
      machineId: input.machineId,
      ownerDidHash: input.ownerDidHash,
      enclaveKeyThumbprint: input.enclaveKeyThumbprint,
      coordinatorPublicKeyX: input.coordinatorPublicKeyX,
      pcrs: sortedPcrs,
      issuedAt: input.issuedAt,
      expiresAt: input.expiresAt,
      nonce: input.nonce ?? null,
    }),
  );
}

/**
 * Software enclave attestation provider for single-tenant Firecracker Worker Machines.
 * Drop-in replaceable by a hardware `NitroNsmEnclaveAttestationProvider` (`/dev/nsm`)
 * implementing `EnclaveAttestationProvider` without changing callers or wire schemas.
 */
export class SoftwareEnclaveAttestationProvider implements EnclaveAttestationProvider {
  readonly format = 'software-v1' as const;

  constructor(
    private readonly options: {
      machineId: string;
      ownerDidHash: string;
      enclavePublicKeyJwk: JsonWebKey;
      coordinatorPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
      coordinatorPrivateKey: CryptoKey;
      pcrs?: Record<string, string>;
      now?: () => number;
    },
  ) {}

  async issueAttestation(options?: {
    nonce?: string;
    ttlSeconds?: number;
  }): Promise<EnclaveAttestationDocument> {
    const nowMs = (this.options.now ?? Date.now)();
    const ttlSeconds = Math.max(30, Math.min(86_400, options?.ttlSeconds ?? 3600));
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
    const enclaveKeyThumbprint = await computeP256JwkThumbprint(this.options.enclavePublicKeyJwk);
    const signBytes = canonicalSoftwareAttestationBytes({
      machineId: this.options.machineId,
      ownerDidHash: this.options.ownerDidHash,
      enclaveKeyThumbprint,
      coordinatorPublicKeyX: this.options.coordinatorPublicKeyJwk.x,
      pcrs: this.options.pcrs,
      issuedAt,
      expiresAt,
      nonce: options?.nonce,
    });
    const sig = new Uint8Array(
      await crypto.subtle.sign('Ed25519', this.options.coordinatorPrivateKey, signBytes as BufferSource),
    );
    return {
      version: 1,
      format: 'software-v1',
      machineId: this.options.machineId,
      ownerDidHash: this.options.ownerDidHash,
      enclavePublicKeyJwk: structuredClone(this.options.enclavePublicKeyJwk),
      coordinatorPublicKeyJwk: { ...this.options.coordinatorPublicKeyJwk },
      ...(this.options.pcrs ? { pcrs: { ...this.options.pcrs } } : {}),
      issuedAt,
      expiresAt,
      ...(options?.nonce !== undefined ? { nonce: options.nonce } : {}),
      signatureOrQuote: toBase64Url(sig),
    };
  }
}

export type NitroNsmQuoteVerifierFn = (
  doc: EnclaveAttestationDocument,
  options: VerifyEnclaveAttestationOptions & { enclaveKeyThumbprint: string },
) => Promise<EnclaveAttestationVerification>;

/**
 * Pluggable enclave attestation verifier supporting `software-v1` out of the box
 * and delegating `aws-nitro-nsm-v1` COSE_Sign1 quotes to an injected Nitro verifier.
 */
export class DefaultEnclaveAttestationVerifier implements EnclaveAttestationVerifier {
  constructor(
    private readonly options: {
      nitroQuoteVerifier?: NitroNsmQuoteVerifierFn;
    } = {},
  ) {}

  async verifyAttestation(
    doc: EnclaveAttestationDocument,
    options: VerifyEnclaveAttestationOptions,
  ): Promise<EnclaveAttestationVerification> {
    try {
      if (!doc || doc.version !== 1) {
        return { valid: false, reason: 'Unsupported enclave attestation version.' };
      }
      if (doc.machineId !== options.expectedMachineId) {
        return {
          valid: false,
          reason: `Enclave attestation machineId "${doc.machineId}" does not match expected "${options.expectedMachineId}".`,
        };
      }
      const expectedHash =
        options.expectedOwnerDidHash ??
        (options.expectedOwnerDid ? await ownerDidHash(options.expectedOwnerDid) : undefined);
      if (expectedHash && doc.ownerDidHash !== expectedHash) {
        return {
          valid: false,
          reason: 'Enclave attestation ownerDidHash does not match expected tenant.',
        };
      }
      if (options.expectedNonce !== undefined && doc.nonce !== options.expectedNonce) {
        return {
          valid: false,
          reason: 'Enclave attestation nonce mismatch.',
        };
      }

      const nowMs = options.now ?? Date.now();
      const issuedMs = Date.parse(doc.issuedAt);
      const expiresMs = Date.parse(doc.expiresAt);
      if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= nowMs || issuedMs > nowMs + 60_000) {
        return {
          valid: false,
          reason: 'Enclave attestation is expired or has an invalid validity window.',
        };
      }

      if (
        !doc.coordinatorPublicKeyJwk ||
        doc.coordinatorPublicKeyJwk.kty !== 'OKP' ||
        doc.coordinatorPublicKeyJwk.crv !== 'Ed25519' ||
        typeof doc.coordinatorPublicKeyJwk.x !== 'string' ||
        !doc.coordinatorPublicKeyJwk.x ||
        'd' in doc.coordinatorPublicKeyJwk
      ) {
        return { valid: false, reason: 'Invalid coordinatorPublicKeyJwk in enclave attestation.' };
      }

      const enclaveKeyThumbprint = await computeP256JwkThumbprint(doc.enclavePublicKeyJwk);

      if (options.expectedPcrs) {
        for (const [pcrKey, expectedHex] of Object.entries(options.expectedPcrs)) {
          const actualHex = doc.pcrs?.[pcrKey];
          if (!actualHex || actualHex.toLowerCase() !== expectedHex.toLowerCase()) {
            return {
              valid: false,
              reason: `Enclave PCR measurement "${pcrKey}" did not match expected image digest.`,
            };
          }
        }
      }

      if (doc.format === 'aws-nitro-nsm-v1') {
        if (!this.options.nitroQuoteVerifier) {
          return {
            valid: false,
            reason: 'AWS Nitro NSM quote verifier is not configured.',
          };
        }
        return await this.options.nitroQuoteVerifier(doc, { ...options, enclaveKeyThumbprint });
      }

      if (doc.format !== 'software-v1') {
        return { valid: false, reason: `Unsupported enclave attestation format "${String(doc.format)}".` };
      }
      if (options.requireHardwareTee) {
        return {
          valid: false,
          reason: 'Hardware TEE attestation is required by policy, but received software-v1.',
        };
      }

      const sigBytes = fromBase64Url(doc.signatureOrQuote);
      if (sigBytes.length !== 64) {
        return { valid: false, reason: 'Invalid software enclave attestation signature length.' };
      }
      const pubKey = await crypto.subtle.importKey(
        'jwk',
        doc.coordinatorPublicKeyJwk,
        { name: 'Ed25519' },
        false,
        ['verify'],
      );
      const signBytes = canonicalSoftwareAttestationBytes({
        machineId: doc.machineId,
        ownerDidHash: doc.ownerDidHash,
        enclaveKeyThumbprint,
        coordinatorPublicKeyX: doc.coordinatorPublicKeyJwk.x,
        pcrs: doc.pcrs,
        issuedAt: doc.issuedAt,
        expiresAt: doc.expiresAt,
        nonce: doc.nonce,
      });
      const verified = await crypto.subtle.verify(
        'Ed25519',
        pubKey,
        sigBytes as BufferSource,
        signBytes as BufferSource,
      );
      if (!verified) {
        return { valid: false, reason: 'Enclave attestation cryptographic signature verification failed.' };
      }
      return {
        valid: true,
        enclaveKeyThumbprint,
        format: doc.format,
      };
    } catch (err) {
      return {
        valid: false,
        reason: err instanceof Error ? err.message : 'Enclave attestation verification failed.',
      };
    }
  }
}

/**
 * Tracks pinned `{ machineId -> enclaveKeyThumbprint + coordinatorPublicKeyX }` bindings
 * so a post-TOFU Gateway compromise cannot silently swap `enclavePublicKeyJwk` on an
 * existing `machineId`.
 */
export class EnclaveKeyPinRegistry {
  private readonly pins = new Map<string, PinnedMachineEnclave>();

  constructor(initialPins?: readonly PinnedMachineEnclave[]) {
    for (const pin of initialPins ?? []) {
      this.pins.set(pin.machineId, { ...pin });
    }
  }

  getPin(machineId: string): PinnedMachineEnclave | undefined {
    const existing = this.pins.get(machineId);
    return existing ? { ...existing } : undefined;
  }

  async verifyAndPin(params: {
    machineId: string;
    enclavePublicKeyJwk: JsonWebKey;
    coordinatorPublicKeyJwk?: { kty: 'OKP'; crv: 'Ed25519'; x: string };
    attestation?: EnclaveAttestationDocument;
    expectedOwnerDid?: string;
    verifier?: EnclaveAttestationVerifier;
    requireAttestation?: boolean;
    now?: number;
  }): Promise<PinnedMachineEnclave> {
    const verifier = params.verifier ?? new DefaultEnclaveAttestationVerifier();
    let thumbprint: string;
    let coordinatorX = params.coordinatorPublicKeyJwk?.x ?? '';
    let format: EnclaveAttestationFormat = 'software-v1';

    if (params.attestation) {
      const attRes = await verifier.verifyAttestation(params.attestation, {
        expectedMachineId: params.machineId,
        expectedOwnerDid: params.expectedOwnerDid,
        now: params.now,
      });
      if (!attRes.valid || !attRes.enclaveKeyThumbprint) {
        throw new EnclaveKeyPinMismatchError(
          `Enclave attestation rejected for machine "${params.machineId}": ${attRes.reason ?? 'invalid attestation'}`,
        );
      }
      const directThumbprint = await computeP256JwkThumbprint(params.enclavePublicKeyJwk);
      if (directThumbprint !== attRes.enclaveKeyThumbprint) {
        throw new EnclaveKeyPinMismatchError(
          `Machine "${params.machineId}" enclavePublicKeyJwk does not match signed attestation thumbprint.`,
        );
      }
      if (
        params.coordinatorPublicKeyJwk &&
        params.coordinatorPublicKeyJwk.x !== params.attestation.coordinatorPublicKeyJwk.x
      ) {
        throw new EnclaveKeyPinMismatchError(
          `Machine "${params.machineId}" coordinatorPublicKeyJwk does not match signed attestation.`,
        );
      }
      thumbprint = attRes.enclaveKeyThumbprint;
      coordinatorX = params.attestation.coordinatorPublicKeyJwk.x;
      format = params.attestation.format;
    } else {
      if (params.requireAttestation) {
        throw new EnclaveKeyPinMismatchError(
          `Machine "${params.machineId}" did not provide a required enclave attestation document.`,
        );
      }
      thumbprint = await computeP256JwkThumbprint(params.enclavePublicKeyJwk);
    }

    const existing = this.pins.get(params.machineId);
    if (existing) {
      if (existing.enclaveKeyThumbprint !== thumbprint) {
        throw new EnclaveKeyPinMismatchError(
          `Enclave public key for machine "${params.machineId}" changed unexpectedly (pinned "${existing.enclaveKeyThumbprint}", received "${thumbprint}"). Refusing to seal key material without explicit reprovision.`,
        );
      }
      if (existing.coordinatorPublicKeyX && coordinatorX && existing.coordinatorPublicKeyX !== coordinatorX) {
        throw new EnclaveKeyPinMismatchError(
          `Coordinator public key for machine "${params.machineId}" changed unexpectedly. Refusing to seal key material.`,
        );
      }
      if (!existing.coordinatorPublicKeyX && coordinatorX) {
        existing.coordinatorPublicKeyX = coordinatorX;
      }
      return { ...existing };
    }

    const pinned: PinnedMachineEnclave = {
      machineId: params.machineId,
      enclaveKeyThumbprint: thumbprint,
      coordinatorPublicKeyX: coordinatorX,
      format,
      pinnedAt: new Date(params.now ?? Date.now()).toISOString(),
    };
    this.pins.set(params.machineId, pinned);
    return { ...pinned };
  }
}
