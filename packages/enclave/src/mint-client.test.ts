import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { BriandBlindTokenVerifier, type BlindIssuerJwk } from './blind-token-verifier.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import {
  claimInviteAndSplitForWallet,
  clearMintConfigCache,
  countMintTokenCredits,
  createMemoryStorage,
  fromBase64Url,
  getOnboardingMintTokens,
  getPendingBriandTokens,
  getSavedMintChangeCredits,
  hasOnboardingStorageSplit,
  isAllowedWalletOrigin,
  migrateOnboardingTokensToOwner,
  planBriandAllocation,
  planStarterPack,
  prepareOnboardingStorageHandoff,
  readOnboardingStorageHandoff,
  reclaimUnusedOnboardingStorageSplit,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  toBase64Url,
  type BlindToken,
  type MintConfigDocument,
} from '@briand/web/mint-client';
import { OnboardingStorageHandoffStore } from './onboarding-handoff.js';

interface TestIssuerKey {
  jwk: BlindIssuerJwk;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

async function createTestMint() {
  const epoch = '2026-Q4';
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const defs = [
    { aud: 'mint', unit: 'c1' },
    { aud: 'mint', unit: 'c4' },
    { aud: 'mint', unit: 'c16' },
    { aud: 'briand', unit: 'vm-seat-30d' },
    { aud: 'briand', unit: 'llm-usd1' },
    { aud: 'briand', unit: 'llm-usd5' },
  ];

  const keyMap = new Map<string, TestIssuerKey>();
  for (const def of defs) {
    const pair = await RSABSSA.SHA384.generateKey({
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    });
    const rawJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
    const kid = `${def.aud}:${def.unit}:${epoch}`;
    keyMap.set(kid, {
      jwk: {
        kty: 'RSA',
        n: rawJwk.n!,
        e: rawJwk.e!,
        alg: 'PS384',
        use: 'sig',
        kid,
        aud: def.aud,
        unit: def.unit,
        epoch,
        notAfter: future,
        redeemBefore: future,
        active: true,
      },
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
    });
  }

  const config: MintConfigDocument = {
    version: 1,
    issuer: 'https://mint.example.test',
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    creditValueUsdCents: 25,
    mintDenominations: [
      { unit: 'c16', credits: 16 },
      { unit: 'c4', credits: 4 },
      { unit: 'c1', credits: 1 },
    ],
    tariffs: [
      { aud: 'briand', unit: 'vm-seat-30d', credits: 4 },
      { aud: 'briand', unit: 'llm-usd1', credits: 4 },
      { aud: 'briand', unit: 'llm-usd5', credits: 20 },
    ],
    currentEpoch: epoch,
    keys: [...keyMap.values()].map(v => v.jwk),
    issuedAt: new Date().toISOString(),
  };

  const invites = new Map<string, { credits: number; remainingUses: number }>([
    ['ENBOX-10CR', { credits: 10, remainingUses: 1 }],
    ['ENBOX-2CR', { credits: 2, remainingUses: 1 }],
    ['ENBOX-24CR', { credits: 24, remainingUses: 1 }],
    ['ENBOX-36CR', { credits: 36, remainingUses: 1 }],
    ['ENBOX-STARTER104', { credits: 104, remainingUses: 1 }],
  ]);

  const spentMintTokens = new Set<string>();
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  let mintCalls = 0;

  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};

    if (url.endsWith('/.well-known/mint-config.json')) {
      return new Response(JSON.stringify(config), { status: 200, headers: { 'content-type': 'application/json' } });
    }

    if (url.endsWith('/v1/invites/info')) {
      const entry = invites.get(body.inviteCode);
      if (!entry) return new Response(JSON.stringify({ valid: false, credits: 0, remainingUses: 0, expiresAt: null }), { status: 200 });
      return new Response(JSON.stringify({ valid: entry.remainingUses > 0, credits: entry.credits, remainingUses: entry.remainingUses, expiresAt: null }), { status: 200 });
    }

    if (url.endsWith('/v1/invites/redeem')) {
      mintCalls++;
      const entry = invites.get(body.inviteCode);
      if (!entry || entry.remainingUses <= 0) {
        return new Response(JSON.stringify({ error: 'Invite exhausted or invalid' }), { status: 400 });
      }
      entry.remainingUses -= 1;
      const signatures = [];
      for (const out of body.outputs as Array<{ kid: string; blindedMsg: string }>) {
        const key = keyMap.get(out.kid)!;
        const blindedBytes = fromBase64Url(out.blindedMsg);
        const blindSig = await suite.blindSign(key.privateKey, blindedBytes);
        signatures.push({ kid: out.kid, blindSig: toBase64Url(blindSig) });
      }
      return new Response(JSON.stringify({ signatures }), { status: 200 });
    }

    if (url.endsWith('/v1/exchange')) {
      mintCalls++;
      const inputs = body.inputs as BlindToken[];
      for (const tok of inputs) {
        const key = keyMap.get(tok.kid)!;
        const ok = await suite.verify(key.publicKey, fromBase64Url(tok.sig), fromBase64Url(tok.msg));
        assert.equal(ok, true, `Expected valid mint input signature for ${tok.kid}`);
        const tag = `${tok.kid}:${tok.msg}`;
        assert.equal(spentMintTokens.has(tag), false, 'Mint input double-spend rejected');
        spentMintTokens.add(tag);
      }
      const signatures = [];
      for (const out of body.outputs as Array<{ kid: string; blindedMsg: string }>) {
        const key = keyMap.get(out.kid)!;
        const blindSig = await suite.blindSign(key.privateKey, fromBase64Url(out.blindedMsg));
        signatures.push({ kid: out.kid, blindSig: toBase64Url(blindSig) });
      }
      return new Response(JSON.stringify({ signatures }), { status: 200 });
    }

    return new Response('Not Found', { status: 404 });
  };

  return {
    config,
    fetchFn,
    getMintCalls: () => mintCalls,
    verifier: new BriandBlindTokenVerifier({ staticKeys: config.keys }),
  };
}

describe('src/mint-client blind invite redemption & allocation', () => {
  it('plans starter, extend_vm, and llm_only allocations cleanly across denominations', () => {
    assert.deepEqual(planBriandAllocation(1, 'starter'), {
      mode: 'starter',
      targets: [],
      vmDaysAdded: 0,
      llmUsdAdded: 0,
      creditsUsed: 0,
      changeCredits: 1,
    });

    const p10 = planBriandAllocation(10, 'starter');
    assert.equal(p10.vmDaysAdded, 30);
    assert.equal(p10.llmUsdAdded, 1);
    assert.equal(p10.creditsUsed, 8);
    assert.equal(p10.changeCredits, 2);

    const p24Starter = planBriandAllocation(24, 'starter');
    assert.equal(p24Starter.vmDaysAdded, 30);
    assert.equal(p24Starter.llmUsdAdded, 5);
    assert.equal(p24Starter.creditsUsed, 24);
    assert.equal(p24Starter.changeCredits, 0);

    const p24Llm = planBriandAllocation(24, 'llm_only');
    assert.equal(p24Llm.vmDaysAdded, 0);
    assert.equal(p24Llm.llmUsdAdded, 6);
    assert.equal(p24Llm.creditsUsed, 24);
    assert.equal(p24Llm.changeCredits, 0);
  });

  it('performs real RSA blind claim + swap verified by BriandBlindTokenVerifier and combines saved change', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const ledger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:alice123';

    try {
      const redeemOnGateway = async (blindTokens: readonly BlindToken[]) => {
        const check = await mint.verifier.validateTokens(blindTokens);
        if (!check.isValid) throw new Error(check.detail);
        const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
        const status = ledger.getAccountStatus(ownerDid, 0, true);
        return { redeemed, status };
      };

      // Redeem 10-credit invite in starter mode -> 30d Workspace Pass (4cr) + $1 LLM (4cr) + 2cr change saved
      const r1 = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-10CR',
        mode: 'starter',
        mintUrl: 'https://mint.example.test',
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });

      assert.equal(r1.applied, true);
      assert.equal(r1.claimedCredits, 10);
      assert.equal(r1.vmDaysAdded, 30);
      assert.equal(r1.llmUsdAdded, 1);
      assert.equal(r1.changeCredits, 2);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 2);
      assert.equal(r1.status?.vmSeatActive, true);
      assert.equal(r1.status?.llmGrantedMicros, 1_000_000);

      // Claim 2-credit invite in llm_only mode -> combines with saved 2cr change = 4cr -> +$1 LLM, 0 change left
      const r2 = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-2CR',
        mode: 'llm_only',
        mintUrl: 'https://mint.example.test',
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });

      assert.equal(r2.applied, true);
      assert.equal(r2.claimedCredits, 2);
      assert.equal(r2.vmDaysAdded, 0);
      assert.equal(r2.llmUsdAdded, 1);
      assert.equal(r2.changeCredits, 0);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 0);
      assert.equal(r2.status?.llmGrantedMicros, 2_000_000);
    } finally {
      ledger.close();
    }
  });

  it('preserves exchanged Briand tokens across transient gateway failures for one-click retry without hitting Mint again', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const ledger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:bob456';

    try {
      await assert.rejects(
        () =>
          redeemInviteForBriand({
            ownerDid,
            inviteCode: 'ENBOX-24CR',
            mode: 'starter',
            mintUrl: 'https://mint.example.test',
            fetchFn: mint.fetchFn,
            storage,
            redeemOnGateway: async () => {
              throw new Error('Temporary 503 outage');
            },
          }),
        /Temporary 503 outage/,
      );

      const pending = getPendingBriandTokens(ownerDid, storage);
      assert.equal(pending.length, 2); // 1x vm-seat-30d + 1x llm-usd5
      const callsBeforeRetry = mint.getMintCalls();

      const recovered = await retryPendingBriandTokens({
        ownerDid,
        storage,
        redeemOnGateway: async blindTokens => {
          const check = await mint.verifier.validateTokens(blindTokens);
          if (!check.isValid) throw new Error(check.detail);
          const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
          const status = ledger.getAccountStatus(ownerDid, 0, true);
          return { redeemed, status };
        },
      });

      assert.ok(recovered);
      assert.equal(mint.getMintCalls(), callsBeforeRetry, 'Retry must not re-contact Mint');
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 0);
      assert.equal(recovered.status.vmSeatActive, true);
      assert.equal(recovered.status.llmGrantedMicros, 5_000_000);
    } finally {
      ledger.close();
    }
  });

  it('plans Starter Pack 104 credits, splits 20cr to wallet via exact subset, and migrates 84cr to Briand', async () => {
    clearMintConfigCache();
    const pack104 = planStarterPack(104, 2);
    assert.equal(pack104.storageBlocksPerNode, 10);
    assert.equal(pack104.storageCredits, 20);
    assert.equal(pack104.storageMbPerNode, 500);
    assert.equal(pack104.briand.vmDaysAdded, 30);
    assert.equal(pack104.briand.llmUsdAdded, 20);
    assert.equal(pack104.briand.changeCredits, 0);

    const mint = await createTestMint();
    const ledger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:starter104';

    try {
      const split = await claimInviteAndSplitForWallet({
        inviteCode: 'ENBOX-STARTER104',
        blindTokenEndpoints: 2,
        mintUrl: 'https://mint.example.test',
        storage,
        fetchFn: mint.fetchFn,
      });

      // Exact subset [c16, c4] avoids extra /v1/exchange call (1 call for /v1/invites/redeem only).
      assert.equal(mint.getMintCalls(), 1);
      assert.equal(split.blocksPerEndpoint, 10);
      assert.equal(split.storageMbPerNode, 500);
      assert.equal(countMintTokenCredits(split.tokens, mint.config), 20);
      assert.equal(split.remainingCredits, 84);
      assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);

      const migratedCount = migrateOnboardingTokensToOwner(ownerDid, storage);
      assert.ok(migratedCount > 0);
      assert.equal(getOnboardingMintTokens(storage).length, 0);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);

      const applied = await redeemInviteForBriand({
        ownerDid,
        mode: 'starter',
        mintUrl: 'https://mint.example.test',
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway: async blindTokens => {
          const check = await mint.verifier.validateTokens(blindTokens);
          if (!check.isValid) throw new Error(check.detail);
          const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
          const status = ledger.getAccountStatus(ownerDid, 0, true);
          return { redeemed, status };
        },
      });

      assert.equal(applied.applied, true);
      assert.equal(applied.vmDaysAdded, 30);
      assert.equal(applied.llmUsdAdded, 20);
      assert.equal(applied.changeCredits, 0);
      assert.equal(applied.status?.vmSeatActive, true);
      assert.equal(applied.status?.llmGrantedMicros, 20_000_000);
    } finally {
      ledger.close();
    }
  });

  it('splits non-subset-aligned onboarding credits via /v1/exchange and checks wallet origin allowlist', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();

    // 36 cr decomposes into [c16, c16, c4]. Plan calls for 4 blocks/node = 8 cr (needs /v1/exchange).
    const split = await claimInviteAndSplitForWallet({
      inviteCode: 'ENBOX-36CR',
      blindTokenEndpoints: 2,
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: mint.fetchFn,
    });

    assert.equal(split.blocksPerEndpoint, 4);
    assert.equal(countMintTokenCredits(split.tokens, mint.config), 8);
    assert.equal(split.remainingCredits, 28);
    assert.equal(mint.getMintCalls(), 2); // 1 redeem + 1 exchange

    assert.equal(isAllowedWalletOrigin('https://wallet.enbox.id'), true);
    assert.equal(isAllowedWalletOrigin('https://orange-enbox-wallet.pages.dev'), true);
    assert.equal(isAllowedWalletOrigin('https://evil.example'), false);
    assert.equal(isAllowedWalletOrigin(''), false);
  });

  it('prepares a gateway storage handoff for phone QR connect and reclaims unused credits when connecting an existing wallet', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const store = new OnboardingStorageHandoffStore({ production: true });

    const routedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff')) {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/onboarding/storage-handoff' && init?.method === 'POST') {
          const created = store.create(JSON.parse(String(init.body)));
          return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        const match = parsed.pathname.match(/^\/api\/onboarding\/storage-handoff\/([^/]+)$/);
        if (match && init?.method === 'DELETE') {
          const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
          return new Response(JSON.stringify(store.reclaim(decodeURIComponent(match[1]!), body.reclaimSecret)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return mint.fetchFn(input, init);
    };

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.ok(handoff);
    assert.equal(handoff.token, handoff.handoffId);
    assert.equal(hasOnboardingStorageSplit(storage), true);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);
    assert.equal(store.peek(handoff.handoffId)?.credits, 20);

    // Repeating before expiry reuses the stored handoff without re-claiming the invite.
    const reused = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(reused?.handoffId, handoff.handoffId);

    // User connects an existing wallet without claiming the starter credits -> Briand reclaims all 104 credits.
    const reclaimed = await reclaimUnusedOnboardingStorageSplit({ storage, fetchFn: routedFetch });
    assert.equal(reclaimed.reclaimed, true);
    assert.equal(reclaimed.claimed, false);
    assert.equal(reclaimed.restoredCredits, 20);
    assert.equal(readOnboardingStorageHandoff(storage), null);
    assert.equal(hasOnboardingStorageSplit(storage), false);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 104);
  });

  it('does not restore storage credits after the wallet claims them remotely', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const store = new OnboardingStorageHandoffStore({ production: false });

    const routedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('http://127.0.0.1:8787/api/onboarding/storage-handoff')) {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/onboarding/storage-handoff' && init?.method === 'POST') {
          const created = store.create(JSON.parse(String(init.body)));
          return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        const match = parsed.pathname.match(/^\/api\/onboarding\/storage-handoff\/([^/]+)$/);
        if (match && init?.method === 'DELETE') {
          const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
          return new Response(JSON.stringify(store.reclaim(decodeURIComponent(match[1]!), body.reclaimSecret)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return mint.fetchFn(input, init);
    };

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: 'http://127.0.0.1:8787',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.ok(handoff);
    assert.ok(handoff.token.startsWith(`${handoff.handoffId}.`));

    const remoteClaimed = store.claim(handoff.handoffId);
    assert.ok((remoteClaimed?.tokens.length ?? 0) >= 2);

    const afterConnect = await reclaimUnusedOnboardingStorageSplit({ storage, fetchFn: routedFetch });
    assert.equal(afterConnect.claimed, true);
    assert.equal(afterConnect.reclaimed, false);
    assert.equal(afterConnect.restoredCredits, 0);
    assert.equal(hasOnboardingStorageSplit(storage), false);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);
  });

  it('prepares and reclaims ENBOX-2CR handoff cleanly even when 0 Briand credits remain', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const store = new OnboardingStorageHandoffStore({ production: true });

    const routedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff')) {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/onboarding/storage-handoff' && init?.method === 'POST') {
          const created = store.create(JSON.parse(String(init.body)));
          return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        const match = parsed.pathname.match(/^\/api\/onboarding\/storage-handoff\/([^/]+)$/);
        if (match && init?.method === 'DELETE') {
          const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
          return new Response(JSON.stringify(store.reclaim(decodeURIComponent(match[1]!), body.reclaimSecret)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return mint.fetchFn(input, init);
    };

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-2CR',
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.ok(handoff);
    assert.equal(hasOnboardingStorageSplit(storage), true);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 0);
    assert.equal(store.peek(handoff.handoffId)?.credits, 2);

    const reclaimed = await reclaimUnusedOnboardingStorageSplit({ storage, fetchFn: routedFetch });
    assert.equal(reclaimed.reclaimed, true);
    assert.equal(reclaimed.claimed, false);
    assert.equal(reclaimed.restoredCredits, 2);
    assert.equal(hasOnboardingStorageSplit(storage), false);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 2);
  });
});
