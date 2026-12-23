import { fromBase64Url, toBase64Url } from '@briand/shared/capability-contract';
import type { WorkloadKeySealer } from '../workload-sealer.js';
import type { OAuthIssuerStorage } from './storage.js';
import {
  computeEd25519JwkThumbprint,
  type LoadedIssuerKeyPair,
  type OAuthAccessTokenClaims,
  type OAuthIssuerOptions,
  type OAuthPublicJwk,
} from './types.js';

export class OAuthKeyManager {
  private readonly storage: OAuthIssuerStorage;
  private readonly sealer: WorkloadKeySealer;
  private readonly now: () => number;
  private readonly configuredKeyPair?: OAuthIssuerOptions['issuerKeyPair'];
  private keyPairPromise?: Promise<LoadedIssuerKeyPair>;

  constructor(options: {
    storage: OAuthIssuerStorage;
    sealer: WorkloadKeySealer;
    now: () => number;
    issuerKeyPair?: OAuthIssuerOptions['issuerKeyPair'];
  }) {
    this.storage = options.storage;
    this.sealer = options.sealer;
    this.now = options.now;
    this.configuredKeyPair = options.issuerKeyPair;
  }

  private async loadConfiguredIssuerKeys(
    pair: NonNullable<OAuthIssuerOptions['issuerKeyPair']>,
  ): Promise<LoadedIssuerKeyPair> {
    const kid = computeEd25519JwkThumbprint(pair.publicKeyJwk.x);
    return {
      kid,
      privateKey: pair.privateKey,
      publicKey:
        pair.publicKey ??
        (await crypto.subtle.importKey('jwk', pair.publicKeyJwk, { name: 'Ed25519' }, true, ['verify'])),
      publicKeyJwk: pair.publicKeyJwk,
    };
  }

  async getIssuerKeys(): Promise<LoadedIssuerKeyPair> {
    if (!this.keyPairPromise) {
      let loadPromise!: Promise<LoadedIssuerKeyPair>;
      loadPromise = (
        this.configuredKeyPair
          ? this.loadConfiguredIssuerKeys(this.configuredKeyPair)
          : this.loadOrCreatePersistentIssuerKeys()
      ).catch(err => {
        if (this.keyPairPromise === loadPromise) {
          this.keyPairPromise = undefined;
        }
        throw err;
      });
      this.keyPairPromise = loadPromise;
    }
    return this.keyPairPromise;
  }

  private async loadOrCreatePersistentIssuerKeys(): Promise<LoadedIssuerKeyPair> {
    const existingRow = this.storage.selectIssuerKeyStmt.get() as
      | { kid: string; public_jwk_json: string; sealed_key: Uint8Array }
      | undefined;

    if (existingRow && this.sealer.unsealIssuerKey) {
      const unsealed = this.sealer.unsealIssuerKey(existingRow.sealed_key);
      const privateKey = await crypto.subtle.importKey('jwk', unsealed.privateKeyJwk, { name: 'Ed25519' }, false, [
        'sign',
      ]);
      const publicKey = await crypto.subtle.importKey('jwk', unsealed.publicKeyJwk, { name: 'Ed25519' }, true, [
        'verify',
      ]);
      return {
        kid: unsealed.kid,
        privateKey,
        publicKey,
        publicKeyJwk: unsealed.publicKeyJwk,
      };
    }

    const generated = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const exportedPriv = await crypto.subtle.exportKey('jwk', generated.privateKey);
    const exportedPub = await crypto.subtle.exportKey('jwk', generated.publicKey);
    if (!exportedPub.x) {
      throw new Error('Ed25519 JWK export missing public coordinate.');
    }
    const publicKeyJwk = {
      kty: 'OKP' as const,
      crv: 'Ed25519' as const,
      x: exportedPub.x,
    };
    const kid = computeEd25519JwkThumbprint(publicKeyJwk.x);
    const createdAt = new Date(this.now()).toISOString();

    if (this.sealer.sealIssuerKey) {
      const sealed = this.sealer.sealIssuerKey({
        kid,
        privateKeyJwk: exportedPriv,
        publicKeyJwk,
        createdAt,
      });
      this.storage.runImmediate(() => {
        this.storage.upsertIssuerKeyStmt.run(kid, JSON.stringify(publicKeyJwk), sealed, createdAt);
      });
    }

    // Re-import private key as non-extractable in RAM
    const nonExtractablePrivate = await crypto.subtle.importKey('jwk', exportedPriv, { name: 'Ed25519' }, false, [
      'sign',
    ]);
    return {
      kid,
      privateKey: nonExtractablePrivate,
      publicKey: generated.publicKey,
      publicKeyJwk,
    };
  }

  async getJwks(): Promise<{ keys: OAuthPublicJwk[] }> {
    const { kid, publicKeyJwk } = await this.getIssuerKeys();
    return {
      keys: [
        {
          kty: 'OKP',
          crv: 'Ed25519',
          alg: 'EdDSA',
          use: 'sig',
          kid,
          x: publicKeyJwk.x,
        },
      ],
    };
  }

  async signAccessToken(claims: OAuthAccessTokenClaims): Promise<string> {
    const { kid, privateKey } = await this.getIssuerKeys();
    const header = toBase64Url(Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt', kid })));
    const payload = toBase64Url(Buffer.from(JSON.stringify(claims)));
    const signingInput = Buffer.from(`${header}.${payload}`, 'ascii');
    const sig = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, signingInput as BufferSource));
    return `${header}.${payload}.${toBase64Url(sig)}`;
  }

  async verifyJwtSignature(
    headerB64: string,
    payloadB64: string,
    sigB64: string,
  ): Promise<'ok' | 'invalid_encoding' | 'invalid_signature'> {
    const { publicKey } = await this.getIssuerKeys();
    let sigBytes: Uint8Array;
    try {
      sigBytes = fromBase64Url(sigB64);
    } catch {
      return 'invalid_encoding';
    }
    if (sigBytes.length !== 64) {
      return 'invalid_encoding';
    }
    const valid = await crypto.subtle.verify(
      'Ed25519',
      publicKey,
      sigBytes as BufferSource,
      Buffer.from(`${headerB64}.${payloadB64}`, 'ascii') as BufferSource,
    );
    return valid ? 'ok' : 'invalid_signature';
  }
}
