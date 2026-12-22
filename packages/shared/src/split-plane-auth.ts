import { fromBase64Url, getCachedEd25519VerifyKey, sha256Hex, toBase64Url } from './capability-contract';
import type { FleetTierId } from './fleet-tiers';

export { sha256Hex as sha256BodyHex };

export interface GatewayToMachineClaims {
  purpose: 'enbox-gateway-to-machine-v1';
  iss: 'enbox-gateway';
  /** Target Fly/local machineId (`aud`). */
  aud: string;
  ownerDid: string;
  ownerDidHash: string;
  tier: FleetTierId;
  method: string;
  path: string;
  bodySha256: string;
  iat: number;
  exp: number;
  jti: string;
}

/** The Gateway signs every request it sends to a worker machine with these claims. */
export type SplitPlaneClaims = GatewayToMachineClaims;

export async function signSplitPlaneAssertion<T extends SplitPlaneClaims>(
  claims: T,
  privateKey: CryptoKey,
  kid?: string,
): Promise<string> {
  const header = toBase64Url(
    new TextEncoder().encode(JSON.stringify({ alg: 'EdDSA', typ: 'enbox-split-plane+jwt', ...(kid ? { kid } : {}) })),
  );
  const payload = toBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const signingInput = new TextEncoder().encode(`${header}.${payload}`);
  const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, signingInput as BufferSource));
  return `${header}.${payload}.${toBase64Url(sig)}`;
}

export async function verifySplitPlaneAssertion<T extends SplitPlaneClaims>(
  compactToken: string,
  expectations: {
    purpose: T['purpose'];
    trustedPublicKeyJwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
    expectedIss?: string;
    expectedAud?: string;
    expectedOwnerDid?: string;
    expectedMethod?: string;
    expectedPath?: string;
    expectedBodySha256?: string;
    replayCache?: BoundedJtiReplayCache;
    nowSeconds?: number;
    clockSkewSeconds?: number;
  },
): Promise<{ valid: true; claims: T } | { valid: false; reason: string }> {
  try {
    if (typeof compactToken !== 'string') {
      return { valid: false, reason: 'Missing split-plane assertion token.' };
    }
    const parts = compactToken.split('.');
    if (parts.length !== 3) {
      return { valid: false, reason: 'Malformed split-plane assertion token.' };
    }
    const [headerB64, payloadB64, sigB64] = parts;
    const header = JSON.parse(new TextDecoder().decode(fromBase64Url(headerB64))) as {
      alg?: string;
      typ?: string;
    };
    if (header.alg !== 'EdDSA' || header.typ !== 'enbox-split-plane+jwt') {
      return { valid: false, reason: 'Invalid split-plane assertion header.' };
    }
    const sigBytes = fromBase64Url(sigB64);
    if (sigBytes.length !== 64) {
      return { valid: false, reason: 'Invalid split-plane signature length.' };
    }
    const verifyKey = await getCachedEd25519VerifyKey(expectations.trustedPublicKeyJwk.x);
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const ok = await crypto.subtle.verify('Ed25519', verifyKey, sigBytes as BufferSource, signingInput as BufferSource);
    if (!ok) {
      return { valid: false, reason: 'Split-plane cryptographic signature verification failed.' };
    }

    const claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as T;
    if (!claims || claims.purpose !== expectations.purpose) {
      return { valid: false, reason: 'Split-plane assertion purpose mismatch.' };
    }
    const now = expectations.nowSeconds ?? Math.floor(Date.now() / 1000);
    const skew = expectations.clockSkewSeconds ?? 15;
    if (
      typeof claims.iat !== 'number' ||
      typeof claims.exp !== 'number' ||
      claims.exp <= now - skew ||
      claims.iat > now + skew
    ) {
      return { valid: false, reason: 'Split-plane assertion is expired or outside allowed clock skew.' };
    }
    if (expectations.expectedIss !== undefined && claims.iss !== expectations.expectedIss) {
      return { valid: false, reason: 'Split-plane assertion issuer mismatch.' };
    }
    if (expectations.expectedAud !== undefined && claims.aud !== expectations.expectedAud) {
      return { valid: false, reason: 'Split-plane assertion audience mismatch.' };
    }
    if (expectations.expectedOwnerDid !== undefined && claims.ownerDid !== expectations.expectedOwnerDid) {
      return { valid: false, reason: 'Split-plane assertion ownerDid mismatch.' };
    }
    if (claims.purpose === 'enbox-gateway-to-machine-v1') {
      if (expectations.expectedMethod !== undefined && claims.method !== expectations.expectedMethod) {
        return { valid: false, reason: 'Split-plane HTTP method mismatch.' };
      }
      if (expectations.expectedPath !== undefined && claims.path !== expectations.expectedPath) {
        return { valid: false, reason: 'Split-plane HTTP path mismatch.' };
      }
      if (expectations.expectedBodySha256 !== undefined && claims.bodySha256 !== expectations.expectedBodySha256) {
        return { valid: false, reason: 'Split-plane HTTP body digest mismatch.' };
      }
    }
    if (expectations.replayCache) {
      if (typeof claims.jti !== 'string' || !claims.jti) {
        return { valid: false, reason: 'Split-plane assertion missing jti.' };
      }
      const consumed = expectations.replayCache.consume(`${claims.purpose}:${claims.jti}`, (claims.exp + skew) * 1000);
      if (!consumed) {
        return { valid: false, reason: 'Split-plane assertion jti replay rejected.' };
      }
    }
    return { valid: true, claims };
  } catch (error) {
    return {
      valid: false,
      reason: error instanceof Error ? error.message : 'Split-plane assertion verification failed.',
    };
  }
}

export class BoundedJtiReplayCache {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;

  constructor(maxEntries = 10_000) {
    this.maxEntries = maxEntries;
  }

  consume(key: string, expiresAtMs: number, nowMs = Date.now()): boolean {
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > nowMs) {
      return false;
    }
    if (this.seen.size >= this.maxEntries) {
      for (const [k, exp] of this.seen) {
        if (exp <= nowMs) this.seen.delete(k);
      }
      if (this.seen.size >= this.maxEntries) {
        const oldest = this.seen.keys().next().value;
        if (oldest !== undefined) this.seen.delete(oldest);
      }
    }
    this.seen.set(key, expiresAtMs);
    return true;
  }
}
