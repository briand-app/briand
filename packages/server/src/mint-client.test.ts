import assert from 'node:assert/strict';
import { constants, createHash, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import { describe, it } from 'node:test';
import { RSABSSA } from '@cloudflare/blindrsa-ts';
import type { AccountEntitlementRedeemResponse, AccountOverviewResponse } from '@briand/shared/account-overview';
import {
  DEFAULT_PUBLIC_API_ORIGIN,
  PENDING_AI_REDEEM_KEY,
  PENDING_STORAGE_HANDOFF_KEY,
  PREPARED_BLIND_STATE_KEY,
  clearMintConfigCache,
  clearPendingAiRedeem,
  createStarterStorageMessageListener,
  encodeStarterHandoffToken,
  fromBase64Url,
  getPendingAiRedeem,
  getPendingStorageHandoff,
  isAllowedWalletOrigin,
  prepareOnboardingStorageHandoff,
  reconcileOnboardingStorageHandoff,
  redeemInviteForAccount,
  redeemTypedInvite,
  retryPendingAiRedeem,
  toBase64Url,
  type BlindIssuerJwk,
  type BlindToken,
  type MintConfigDocument,
  type MintGrantSpec,
  type StorageLike,
} from '@briand/web/mint-client';

interface TestIssuerKey {
  jwk: BlindIssuerJwk;
  privateKey: KeyObject;
  publicKey: CryptoKey;
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: key => {
      map.delete(key);
    },
  };
}

const KEY_SPECS: ReadonlyArray<{ aud: string; unit: string }> = [
  { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr' },
  { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr' },
  { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr' },
  { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr' },
  { aud: 'briand', unit: 'plan-13w' },
];

const TEMPLATES: Record<string, { id: string; label: string; grants: MintGrantSpec[] }> = {
  'briand-early-access': {
    id: 'briand-early-access',
    label: 'Early Access',
    grants: [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
      { aud: 'briand', unit: 'plan-13w', count: 1 },
    ],
  },
  'briand-ai-13w': {
    id: 'briand-ai-13w',
    label: '13-Week Private AI',
    grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
  },
  'dwn-storage-1gb-1yr': {
    id: 'dwn-storage-1gb-1yr',
    label: '1 GB Cloud Storage',
    grants: [
      { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
      { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
    ],
  },
};

async function generateMintEpochKeys(epoch: string, active = true): Promise<Map<string, TestIssuerKey>> {
  const keys = new Map<string, TestIssuerKey>();
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey = createPrivateKey({ key: privJwk as never, format: 'jwk' });
  const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
  for (const spec of KEY_SPECS) {
    const kid = `${spec.aud}:${spec.unit}:${epoch}`;
    keys.set(kid, {
      jwk: {
        kty: 'RSA',
        n: pubJwk.n!,
        e: pubJwk.e!,
        alg: 'PS384',
        use: 'sig',
        kid,
        aud: spec.aud,
        unit: spec.unit,
        epoch,
        notAfter: future,
        redeemBefore: future,
        active,
      },
      privateKey,
      publicKey: pair.publicKey,
    });
  }
  return keys;
}

function rawBlindSign(privateKey: KeyObject, blindedMsgB64u: string): string {
  const blindedBytes = Buffer.from(fromBase64Url(blindedMsgB64u));
  const sigBytes = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, blindedBytes);
  return toBase64Url(new Uint8Array(sigBytes));
}

function buildOverview(accountId = 'ac_test_1'): AccountOverviewResponse {
  const resetsAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const aiExpiresAt = new Date(Date.now() + 91 * 86_400_000).toISOString();
  const bucket = {
    percentUsed: 0,
    admissionState: 'available' as const,
    hasPendingHold: false,
    resetsAt,
    isFinalWeek: false,
  };
  return {
    accountId,
    mintUrl: 'https://mint.enbox.id',
    walletUrl: 'https://wallet.enbox.id/settings/storage',
    suspended: false,
    vmSeatActive: true,
    vmSeatExpiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    plan: {
      label: 'Early Access',
      aiActive: true,
      aiExpiresAt,
      weeksRemaining: 13,
      totalWeeks: 13,
      currentWeek: 1,
      cycleResetsAt: resetsAt,
      isFinalWeek: false,
      buckets: { privateAi: bucket, imageGen: bucket, videoGen: bucket },
      mediaImpactPct: {},
    },
    workspace: {
      provisioned: false,
      status: 'not_provisioned',
      region: null,
      activeComputeSeconds: 0,
      updatedAt: null,
    },
  };
}

describe('Mint v2 client (@briand/web/mint-client)', () => {
  it('redeems briand-early-access in 1 RT, verifies all 5 RSA blind signatures, and prepares clean DWN handoff', async () => {
    clearMintConfigCache();
    const keys = await generateMintEpochKeys('2027-Q1');
    const storage = createMemoryStorage();
    const handoffBodies: unknown[] = [];

    const config: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...KEY_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: [...keys.values()].map(k => k.jwk),
    };

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        const tpl = TEMPLATES['briand-early-access']!;
        return new Response(
          JSON.stringify({
            valid: true,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: 1,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
        assert.equal(body.outputs.length, 5);
        // PreparedBlindState MUST be persisted BEFORE /v1/invites/redeem executes!
        assert.ok(storage.getItem(PREPARED_BLIND_STATE_KEY));
        const signatures = body.outputs.map(out => {
          const key = keys.get(out.kid)!;
          return { kid: out.kid, blindSig: rawBlindSign(key.privateKey, out.blindedMsg) };
        });
        return new Response(JSON.stringify({ signatures }), { status: 200 });
      }
      if (url === `${DEFAULT_PUBLIC_API_ORIGIN}/api/onboarding/storage-handoff`) {
        const body = JSON.parse(String(init?.body)) as { mintUrl: string; tokens: BlindToken[] };
        handoffBodies.push(body);
        assert.deepEqual(Object.keys(body).sort(), ['mintUrl', 'tokens']);
        assert.equal(body.tokens.length, 4);
        return new Response(
          JSON.stringify({
            handoffId: 'handoff_abc123456789',
            reclaimSecret: 'sec_1',
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-EARLY-1',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
    });

    assert.ok(handoff);
    assert.equal(handoff.handoffToken, 'handoff_abc123456789');
    assert.equal(handoffBodies.length, 1);
    // PreparedBlindState (`inv`) wiped cleanly once unblinded tokens are saved!
    assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);
    assert.ok(storage.getItem(PENDING_STORAGE_HANDOFF_KEY));
    const pendingAi = getPendingAiRedeem(undefined, storage);
    assert.ok(pendingAi);
    assert.equal(pendingAi.token.kid, 'briand:plan-13w:2027-Q1');

    // Cryptographically verify every unblinded token signature!
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
    for (const tok of [...handoff.tokens, pendingAi.token]) {
      const key = keys.get(tok.kid)!;
      const ok = await suite.verify(key.publicKey, fromBase64Url(tok.sig), fromBase64Url(tok.msg));
      assert.equal(ok, true, `Signature must verify for ${tok.kid}`);
    }
  });

  it('redeems briand-ai-13w directly against /api/entitlements/redeem bypassing Wallet storage handoff', async () => {
    clearMintConfigCache();
    const keys = await generateMintEpochKeys('2027-Q1');
    const storage = createMemoryStorage();
    const gatewayCalls: Array<{ tokens: readonly BlindToken[]; intentId: string }> = [];

    const config: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...KEY_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: [...keys.values()].map(k => k.jwk),
    };

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const tpl = TEMPLATES['briand-ai-13w']!;
        return new Response(
          JSON.stringify({
            valid: true,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: 1,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
        assert.equal(body.outputs.length, 1);
        const key = keys.get(body.outputs[0]!.kid)!;
        return new Response(
          JSON.stringify({
            signatures: [
              { kid: body.outputs[0]!.kid, blindSig: rawBlindSign(key.privateKey, body.outputs[0]!.blindedMsg) },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch (must bypass storage-handoff): ${url}`);
    };

    const result = await redeemInviteForAccount({
      ownerDid: 'did:dht:alice',
      inviteCode: 'ENBOX-AI-13W',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async (tokens, intentId): Promise<AccountEntitlementRedeemResponse> => {
        gatewayCalls.push({ tokens, intentId });
        return {
          redeemed: {
            addedWeeks: 13,
            totalWeeks: 13,
            aiExpiresAt: new Date(Date.now() + 91 * 86_400_000).toISOString(),
            vmSeatExpiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
          },
          overview: buildOverview(),
        };
      },
    });

    assert.equal(result.appliedAi, true);
    assert.equal(result.storageHandoff, null);
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0]!.tokens.length, 1);
    assert.ok(gatewayCalls[0]!.intentId.length > 0);
    assert.equal(storage.getItem(PENDING_AI_REDEEM_KEY), null);
    assert.equal(storage.getItem(PENDING_STORAGE_HANDOFF_KEY), null);
  });

  it('retries identical outputs using saved PreparedBlindState to hit 5m redeemIdempotency, and handles quarter-rollover InvalidOutputKey with no-store refetch', async () => {
    clearMintConfigCache();
    const q1Keys = await generateMintEpochKeys('2027-Q1');
    const q2Keys = await generateMintEpochKeys('2027-Q2');
    const storage = createMemoryStorage();

    // Part A: Network drop on attempt 1 -> attempt 2 resends identical outputs and hits idempotency cache!
    const idempotencyReceipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
    const seenOutputs: string[] = [];
    let attempt = 0;

    const q1Config: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...KEY_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: [...q1Keys.values()].map(k => k.jwk),
    };

    const dropThenReplayFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(q1Config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const tpl = TEMPLATES['briand-ai-13w']!;
        return new Response(
          JSON.stringify({
            valid: attempt === 0,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: attempt === 0 ? 1 : 0,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        attempt += 1;
        const body = JSON.parse(String(init?.body)) as {
          inviteCode: string;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        const outJson = JSON.stringify(body.outputs);
        seenOutputs.push(outJson);
        const key = createHash('sha256').update(`redeem:${body.inviteCode}:${outJson}`).digest('hex');
        if (!idempotencyReceipts.has(key)) {
          const sigs = body.outputs.map(o => ({
            kid: o.kid,
            blindSig: rawBlindSign(q1Keys.get(o.kid)!.privateKey, o.blindedMsg),
          }));
          idempotencyReceipts.set(key, sigs);
        }
        if (attempt === 1) {
          throw new TypeError('Failed to fetch');
        }
        return new Response(JSON.stringify({ signatures: idempotencyReceipts.get(key) }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await assert.rejects(
      () => redeemTypedInvite({ inviteCode: 'ENBOX-DROP-1', storage, fetchFn: dropThenReplayFetch }),
      /Failed to fetch/,
    );
    // PreparedBlindState kept intact across network drop
    assert.ok(storage.getItem(PREPARED_BLIND_STATE_KEY));

    const recovered = await redeemTypedInvite({
      inviteCode: 'ENBOX-DROP-1',
      storage,
      fetchFn: dropThenReplayFetch,
    });
    assert.equal(seenOutputs.length, 2);
    assert.equal(seenOutputs[0], seenOutputs[1], 'Retry MUST send byte-identical outputs to hit redeemIdempotency');
    assert.equal(recovered.aiTokens.length, 1);
    assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);

    // Part B: 400 InvalidOutputKey at quarter rollover refetches mint-config.json with cache: 'no-store' and re-blinds once!
    clearMintConfigCache();
    let configFetches = 0;
    const configCaches: Array<RequestCache | undefined> = [];
    const q2Config: MintConfigDocument = {
      ...q1Config,
      currentEpoch: '2027-Q2',
      keys: [...q2Keys.values()].map(k => k.jwk),
    };

    const rolloverFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) {
        configFetches += 1;
        configCaches.push(init?.cache);
        return new Response(JSON.stringify(configFetches === 1 ? q1Config : q2Config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/info')) {
        const tpl = TEMPLATES['dwn-storage-1gb-1yr']!;
        return new Response(
          JSON.stringify({
            valid: true,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: 1,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
        if (body.outputs.some(o => o.kid.endsWith(':2027-Q1'))) {
          return new Response(JSON.stringify({ code: 'InvalidOutputKey', message: 'Key rotated' }), { status: 400 });
        }
        return new Response(
          JSON.stringify({
            signatures: body.outputs.map(o => ({
              kid: o.kid,
              blindSig: rawBlindSign(q2Keys.get(o.kid)!.privateKey, o.blindedMsg),
            })),
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const rolled = await redeemTypedInvite({ inviteCode: 'ENBOX-ROLLOVER', storage, fetchFn: rolloverFetch });
    assert.equal(configFetches, 2);
    assert.equal(configCaches[1], 'no-store');
    assert.equal(rolled.dwnTokens.length, 4);
    assert.ok(rolled.dwnTokens.every(t => t.kid.endsWith(':2027-Q2')));
  });

  it('enforces owner-scoped pending AI retry/clear, handoff token encoding, and allowed wallet origins', async () => {
    const storage = createMemoryStorage();
    const pendingToken: BlindToken = { kid: 'briand:plan-13w:2027-Q1', msg: 'm1', sig: 's1' };
    storage.setItem(
      PENDING_AI_REDEEM_KEY,
      JSON.stringify({
        intentId: 'intent-1',
        token: pendingToken,
        boundOwnerDid: 'did:dht:alice',
        createdAt: '2027-01-01T00:00:00Z',
      }),
    );

    // Other owner cannot see or clear Alice's pending token
    assert.equal(getPendingAiRedeem('did:dht:bob', storage), null);
    assert.equal(
      await clearPendingAiRedeem('did:dht:bob', { intentId: 'intent-1', token: pendingToken, createdAt: '' }, storage),
      false,
    );

    // Alice can retry with the exact persisted intentId
    let seenIntentId = '';
    const retried = await retryPendingAiRedeem({
      ownerDid: 'did:dht:alice',
      storage,
      redeemOnGateway: async (_tokens, intentId) => {
        seenIntentId = intentId;
        return {
          redeemed: { addedWeeks: 13, totalWeeks: 13, aiExpiresAt: null, vmSeatExpiresAt: null, idempotent: true },
          overview: buildOverview(),
        };
      },
    });
    assert.ok(retried);
    assert.equal(seenIntentId, 'intent-1');
    assert.equal(storage.getItem(PENDING_AI_REDEEM_KEY), null);

    // Handoff encoding defaults to https://private-api.briand.app (zero api.briand.app / fly.dev)
    assert.equal(encodeStarterHandoffToken('hid_123456789012', 'https://private-api.briand.app'), 'hid_123456789012');
    assert.ok(encodeStarterHandoffToken('hid_123456789012', 'http://127.0.0.1:8787').startsWith('hid_123456789012.'));

    // Reconcile clears storage handoff once Wallet claims
    storage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'm', sig: 's' }],
        handoffId: 'hid_123456789012',
        apiBase: DEFAULT_PUBLIC_API_ORIGIN,
        createdAt: '2027-01-01T00:00:00Z',
      }),
    );
    const rec = await reconcileOnboardingStorageHandoff({
      ownerDid: 'did:dht:alice',
      storage,
      fetchFn: async () => new Response(JSON.stringify({ available: true, claimed: true }), { status: 200 }),
    });
    assert.equal(rec.claimed, true);
    assert.equal(getPendingStorageHandoff('did:dht:alice', storage), null);

    assert.equal(isAllowedWalletOrigin('https://wallet.enbox.id'), true);
    assert.equal(isAllowedWalletOrigin('https://evil.example'), false);
    assert.equal(typeof createStarterStorageMessageListener, 'function');
  });
});
