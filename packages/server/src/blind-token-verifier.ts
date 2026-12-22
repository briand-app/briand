import { createHash } from 'node:crypto';

export const DEFAULT_MINT_URL = 'https://mint.enbox.id';
export const BRIAND_AUDIENCE = 'briand';
export const BRIAND_ALLOWED_UNITS = ['vm-seat-30d', 'llm-usd1', 'llm-usd5'] as const;
export type BriandUnit = (typeof BRIAND_ALLOWED_UNITS)[number];

const KID_REGEX = /^([a-z0-9-]+):([a-z0-9-]+):(\d{4}-Q[1-4])$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]*$/;
const PREPARED_MSG_BYTES = 64;
const RSA_MODULUS_BYTES = 256;
const NULLIFIER_DOMAIN = 'enbox-blind-nullifier-v1\0';
const JWKS_CACHE_TTL_MS = 300_000;

export interface BlindIssuerJwk {
  kty: 'RSA';
  n: string;
  e: string;
  alg: 'PS384';
  use: 'sig';
  kid: string;
  aud: string;
  unit: string;
  epoch: string;
  notAfter: string;
  redeemBefore: string;
  active: boolean;
}

export interface TariffEntry {
  aud: string;
  unit: string;
  credits: number;
  description?: string;
}

export interface MintConfigDocument {
  version: 1;
  issuer: string;
  suite: 'RSABSSA-SHA384-PSS-Randomized';
  creditValueUsdCents: number;
  mintDenominations: Array<{ unit: string; credits: number }>;
  tariffs: TariffEntry[];
  currentEpoch: string;
  keys: BlindIssuerJwk[];
  issuedAt: string;
}

export interface BlindTokenInput {
  kid: string;
  msg: string;
  sig: string;
}

export interface VerifiedBriandToken {
  kid: string;
  unit: BriandUnit;
  epoch: string;
  nullifier: string;
  redeemBefore: string;
}

export type BriandBatchValidationResult =
  { isValid: true; verified: VerifiedBriandToken[] } | { isValid: false; status: number; code: string; detail: string };

function fromBase64Url(input: string): Uint8Array {
  if (typeof input !== 'string' || !BASE64URL_REGEX.test(input) || input.length % 4 === 1) {
    throw new Error('Invalid base64url encoding');
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  return new Uint8Array(Buffer.from(padded, 'base64'));
}

export function deriveBlindNullifier(kid: string, preparedMsg: Uint8Array): string {
  const hash = createHash('sha256')
    .update(Buffer.from(`${NULLIFIER_DOMAIN}${kid}\0`, 'utf8'))
    .update(preparedMsg)
    .digest();
  return Buffer.from(hash).toString('base64url');
}

export interface BriandBlindTokenVerifierOptions {
  mintUrl?: string;
  audience?: string;
  staticKeys?: readonly BlindIssuerJwk[];
  fetch?: typeof fetch;
  now?: () => number;
}

export class BriandBlindTokenVerifier {
  readonly mintUrl: string;
  readonly audience: string;
  private readonly staticKeys?: readonly BlindIssuerJwk[];
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private cachedKeys?: { keys: BlindIssuerJwk[]; config?: MintConfigDocument; fetchedAt: number };
  private readonly importedKeys = new Map<string, CryptoKey>();

  constructor(options: BriandBlindTokenVerifierOptions = {}) {
    this.mintUrl = (options.mintUrl || DEFAULT_MINT_URL).replace(/\/+$/, '');
    this.audience = options.audience || BRIAND_AUDIENCE;
    this.staticKeys = options.staticKeys;
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  private lastForceRefreshAt?: number;
  private static readonly FORCE_REFRESH_COOLDOWN_MS = 15_000;
  private static readonly MAX_MINT_CONFIG_BYTES = 256 * 1024;

  async getMintConfig(forceRefresh = false): Promise<MintConfigDocument | undefined> {
    if (this.staticKeys) {
      return undefined;
    }
    const now = this.now();
    if (!forceRefresh && this.cachedKeys?.config && now - this.cachedKeys.fetchedAt < JWKS_CACHE_TTL_MS) {
      return this.cachedKeys.config;
    }
    if (
      forceRefresh &&
      this.cachedKeys?.config &&
      this.lastForceRefreshAt !== undefined &&
      now - this.lastForceRefreshAt < BriandBlindTokenVerifier.FORCE_REFRESH_COOLDOWN_MS
    ) {
      return this.cachedKeys.config;
    }
    if (forceRefresh) {
      this.lastForceRefreshAt = now;
    }
    const res = await this.fetchFn(`${this.mintUrl}/.well-known/mint-config.json`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Mint config fetch failed with HTTP ${res.status}`);
    }
    const contentLength = Number(res.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > BriandBlindTokenVerifier.MAX_MINT_CONFIG_BYTES) {
      await res.body?.cancel().catch(() => {});
      throw new Error('Mint config document exceeds size limit.');
    }
    let config: MintConfigDocument;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > BriandBlindTokenVerifier.MAX_MINT_CONFIG_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('Mint config document exceeds size limit.');
          }
          chunks.push(value);
        }
        config = JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as MintConfigDocument;
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      }
    } else {
      config = (await res.json()) as MintConfigDocument;
    }
    this.cachedKeys = {
      keys: Array.isArray(config.keys) ? config.keys : [],
      config,
      fetchedAt: this.now(),
    };
    return config;
  }

  private async getKeys(forceRefresh = false): Promise<BlindIssuerJwk[]> {
    if (this.staticKeys) {
      return [...this.staticKeys];
    }
    const now = this.now();
    if (!forceRefresh && this.cachedKeys && now - this.cachedKeys.fetchedAt < JWKS_CACHE_TTL_MS) {
      return this.cachedKeys.keys;
    }
    const config = await this.getMintConfig(forceRefresh);
    return config?.keys ?? [];
  }

  private async getPublicKey(jwk: BlindIssuerJwk): Promise<CryptoKey> {
    const existing = this.importedKeys.get(jwk.kid);
    if (existing) {
      return existing;
    }
    const imported = await crypto.subtle.importKey(
      'jwk',
      {
        kty: jwk.kty,
        n: jwk.n,
        e: jwk.e,
        alg: jwk.alg,
        ext: true,
      },
      { name: 'RSA-PSS', hash: 'SHA-384' },
      false,
      ['verify'],
    );
    this.importedKeys.set(jwk.kid, imported);
    return imported;
  }

  async validateTokens(rawTokens: unknown): Promise<BriandBatchValidationResult> {
    if (!Array.isArray(rawTokens) || rawTokens.length === 0 || rawTokens.length > 32) {
      return {
        isValid: false,
        status: 400,
        code: 'INVALID_BLIND_TOKENS',
        detail: 'blindTokens must contain between 1 and 32 items.',
      };
    }

    const tokens: BlindTokenInput[] = [];
    for (const item of rawTokens) {
      const cand = item as Partial<BlindTokenInput> | null;
      if (!cand || typeof cand.kid !== 'string' || typeof cand.msg !== 'string' || typeof cand.sig !== 'string') {
        return {
          isValid: false,
          status: 400,
          code: 'MALFORMED_TOKEN',
          detail: 'Each token must include kid, msg, and sig strings.',
        };
      }
      tokens.push({ kid: cand.kid, msg: cand.msg, sig: cand.sig });
    }

    let keys: BlindIssuerJwk[];
    try {
      keys = await this.getKeys(false);
      if (tokens.some(t => !keys.some(k => k.kid === t.kid))) {
        keys = await this.getKeys(true);
      }
    } catch (error) {
      return {
        isValid: false,
        status: 503,
        code: 'ISSUER_UNAVAILABLE',
        detail: error instanceof Error ? error.message : 'Unable to reach Mint JWKS.',
      };
    }

    const keyMap = new Map(keys.map(k => [k.kid, k]));
    const allowedUnits = new Set<string>(BRIAND_ALLOWED_UNITS);
    const seen = new Set<string>();
    const verified: VerifiedBriandToken[] = [];
    const nowMs = this.now();

    for (const token of tokens) {
      const match = KID_REGEX.exec(token.kid);
      if (!match) {
        return { isValid: false, status: 400, code: 'INVALID_KEY_ID', detail: `Invalid key ID format: ${token.kid}` };
      }
      const aud = match[1]!;
      const unit = match[2]!;
      const epoch = match[3]!;

      if (aud !== this.audience) {
        return {
          isValid: false,
          status: 400,
          code: 'INVALID_AUDIENCE',
          detail: `Expected token audience ${this.audience}, got ${aud}.`,
        };
      }
      if (!allowedUnits.has(unit)) {
        return {
          isValid: false,
          status: 400,
          code: 'INVALID_UNIT',
          detail: `Unsupported Briand unit: ${unit}.`,
        };
      }

      let msgBytes: Uint8Array;
      let sigBytes: Uint8Array;
      try {
        msgBytes = fromBase64Url(token.msg);
        sigBytes = fromBase64Url(token.sig);
      } catch (err) {
        return {
          isValid: false,
          status: 400,
          code: 'MALFORMED_TOKEN',
          detail: err instanceof Error ? err.message : 'Malformed token encoding.',
        };
      }

      if (msgBytes.byteLength !== PREPARED_MSG_BYTES) {
        return {
          isValid: false,
          status: 400,
          code: 'MALFORMED_TOKEN',
          detail: `Token msg must be ${PREPARED_MSG_BYTES} bytes.`,
        };
      }
      if (sigBytes.byteLength !== RSA_MODULUS_BYTES) {
        return {
          isValid: false,
          status: 400,
          code: 'MALFORMED_TOKEN',
          detail: `Token sig must be ${RSA_MODULUS_BYTES} bytes.`,
        };
      }

      const jwk = keyMap.get(token.kid);
      if (!jwk || jwk.kid !== token.kid || jwk.aud !== aud || jwk.unit !== unit || jwk.epoch !== epoch) {
        return {
          isValid: false,
          status: 400,
          code: 'UNKNOWN_KEY_ID',
          detail: `Signing key ${token.kid} not found or metadata mismatch.`,
        };
      }

      const redeemBeforeMs = Date.parse(jwk.redeemBefore);
      if (Number.isNaN(redeemBeforeMs) || nowMs >= redeemBeforeMs) {
        return {
          isValid: false,
          status: 400,
          code: 'TOKEN_EXPIRED',
          detail: `Token key ${token.kid} expired on ${jwk.redeemBefore}.`,
        };
      }

      const publicKey = await this.getPublicKey(jwk);
      const valid = await crypto.subtle.verify(
        { name: 'RSA-PSS', saltLength: 48 },
        publicKey,
        new Uint8Array(sigBytes).buffer,
        new Uint8Array(msgBytes).buffer,
      );
      if (!valid) {
        return {
          isValid: false,
          status: 400,
          code: 'INVALID_SIGNATURE',
          detail: `RSA-PSS signature verification failed for ${token.kid}.`,
        };
      }

      const nullifier = deriveBlindNullifier(token.kid, msgBytes);
      const dedupeKey = `${token.kid}:${nullifier}`;
      if (seen.has(dedupeKey)) {
        return {
          isValid: false,
          status: 400,
          code: 'DUPLICATE_TOKEN',
          detail: 'Duplicate blind token submitted in batch.',
        };
      }
      seen.add(dedupeKey);

      verified.push({
        kid: token.kid,
        unit: unit as BriandUnit,
        epoch,
        nullifier,
        redeemBefore: new Date(redeemBeforeMs).toISOString(),
      });
    }

    return { isValid: true, verified };
  }
}
