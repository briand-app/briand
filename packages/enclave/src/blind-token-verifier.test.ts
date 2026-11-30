import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  BRIAND_AUDIENCE,
  BriandBlindTokenVerifier,
  deriveBlindNullifier,
  type BlindIssuerJwk,
  type MintConfigDocument,
} from './blind-token-verifier.js';

async function makeSignedToken(
  unit: string,
  options: { aud?: string; epoch?: string; redeemBefore?: string } = {},
) {
  const aud = options.aud ?? BRIAND_AUDIENCE;
  const epoch = options.epoch ?? '2026-Q4';
  const kid = `${aud}:${unit}:${epoch}`;
  const redeemBefore = options.redeemBefore ?? new Date(Date.now() + 86_400_000).toISOString();

  const pair = await crypto.subtle.generateKey(
    {
      name: 'RSA-PSS',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-384',
    },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as { n: string; e: string };

  const jwk: BlindIssuerJwk = {
    kty: 'RSA',
    n: pubJwk.n,
    e: pubJwk.e,
    alg: 'PS384',
    use: 'sig',
    kid,
    aud,
    unit,
    epoch,
    notAfter: redeemBefore,
    redeemBefore,
    active: true,
  };

  const msgBytes = randomBytes(64);
  const sigBuf = await crypto.subtle.sign(
    { name: 'RSA-PSS', saltLength: 48 },
    pair.privateKey,
    new Uint8Array(msgBytes).buffer,
  );

  return {
    jwk,
    msgBytes,
    token: {
      kid,
      msg: msgBytes.toString('base64url'),
      sig: Buffer.from(sigBuf).toString('base64url'),
    },
  };
}

describe('BriandBlindTokenVerifier', () => {
  it('verifies valid Briand blind tokens via static JWKS and derives deterministic nullifiers', async () => {
    const t1 = await makeSignedToken('vm-seat-30d');
    const t2 = await makeSignedToken('llm-usd5');

    const verifier = new BriandBlindTokenVerifier({
      staticKeys: [t1.jwk, t2.jwk],
    });

    const result = await verifier.validateTokens([t1.token, t2.token]);
    assert.equal(result.isValid, true);
    if (!result.isValid) return;

    assert.equal(result.verified.length, 2);
    assert.equal(result.verified[0]?.unit, 'vm-seat-30d');
    assert.equal(result.verified[0]?.nullifier, deriveBlindNullifier(t1.token.kid, t1.msgBytes));
    assert.equal(result.verified[1]?.unit, 'llm-usd5');
  });

  it('rejects wrong audience, unsupported units, tampered signatures, duplicates, and expired keys', async () => {
    const wrongAud = await makeSignedToken('storage-50mb-1yr', { aud: 'dwn-cf-east' });
    const badUnit = await makeSignedToken('unknown-tier');
    const expired = await makeSignedToken('llm-usd1', {
      epoch: '2026-Q1',
      redeemBefore: new Date(Date.now() - 10_000).toISOString(),
    });
    const good = await makeSignedToken('llm-usd1');

    const verifier = new BriandBlindTokenVerifier({
      staticKeys: [wrongAud.jwk, badUnit.jwk, expired.jwk, good.jwk],
    });

    const resWrongAud = await verifier.validateTokens([wrongAud.token]);
    assert.equal(resWrongAud.isValid, false);
    if (!resWrongAud.isValid) assert.equal(resWrongAud.code, 'INVALID_AUDIENCE');

    const resBadUnit = await verifier.validateTokens([badUnit.token]);
    assert.equal(resBadUnit.isValid, false);
    if (!resBadUnit.isValid) assert.equal(resBadUnit.code, 'INVALID_UNIT');

    const resExpired = await verifier.validateTokens([expired.token]);
    assert.equal(resExpired.isValid, false);
    if (!resExpired.isValid) assert.equal(resExpired.code, 'TOKEN_EXPIRED');

    const tampered = { ...good.token, msg: randomBytes(64).toString('base64url') };
    const resTampered = await verifier.validateTokens([tampered]);
    assert.equal(resTampered.isValid, false);
    if (!resTampered.isValid) assert.equal(resTampered.code, 'INVALID_SIGNATURE');

    const resDup = await verifier.validateTokens([good.token, good.token]);
    assert.equal(resDup.isValid, false);
    if (!resDup.isValid) assert.equal(resDup.code, 'DUPLICATE_TOKEN');
  });

  it('fetches Mint config dynamically and force-refreshes when encountering a new kid', async () => {
    const initial = await makeSignedToken('llm-usd1', { epoch: '2026-Q4' });
    const rotated = await makeSignedToken('llm-usd5', { epoch: '2027-Q1' });
    let fetches = 0;

    const verifier = new BriandBlindTokenVerifier({
      mintUrl: 'https://mint.example.test',
      fetch: async (url) => {
        assert.equal(String(url), 'https://mint.example.test/.well-known/mint-config.json');
        fetches += 1;
        const doc: MintConfigDocument = {
          version: 1,
          issuer: 'https://mint.example.test',
          suite: 'RSABSSA-SHA384-PSS-Randomized',
          creditValueUsdCents: 25,
          mintDenominations: [{ unit: 'credit', credits: 1 }],
          tariffs: [],
          currentEpoch: fetches === 1 ? '2026-Q4' : '2027-Q1',
          keys: fetches === 1 ? [initial.jwk] : [initial.jwk, rotated.jwk],
          issuedAt: new Date().toISOString(),
        };
        return new Response(JSON.stringify(doc), { status: 200 });
      },
    });

    const first = await verifier.validateTokens([initial.token]);
    assert.equal(first.isValid, true);
    assert.equal(fetches, 1);

    // Cached hit for known kid
    const cached = await verifier.validateTokens([initial.token]);
    assert.equal(cached.isValid, true);
    assert.equal(fetches, 1);

    // Unknown kid forces refresh
    const refreshed = await verifier.validateTokens([rotated.token]);
    assert.equal(refreshed.isValid, true);
    assert.equal(fetches, 2);
  });
});
