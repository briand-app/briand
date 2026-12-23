import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { constants, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { BriandBlindTokenVerifier, type BlindIssuerJwk } from './blind-token-verifier.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import {
  PendingCreditsAmbiguousError,
  PendingCreditsExpiredError,
  claimInviteAndSplitForWallet,
  clearMintConfigCache,
  clearUnresolvedPendingBriandTokens,
  computePendingBriandBatchId,
  countMintTokenCredits,
  createMemoryStorage,
  createStarterStorageMessageListener,
  fromBase64Url,
  getOnboardingMintTokens,
  getPendingBriandBatchId,
  getPendingBriandTokens,
  getSavedMintChangeCredits,
  hasUnresolvedOnboardingHandoff,
  isAllowedWalletOrigin,
  migrateOnboardingTokensToOwner,
  planBriandAllocation,
  planStarterPack,
  prepareOnboardingStorageHandoff,
  readOnboardingStorageHandoff,
  reconcileAndMigrateOnboardingTokens,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  setPendingInviteCode,
  toBase64Url,
  type BlindToken,
  type MintConfigDocument,
} from '@briand/web/mint-client';
import { OnboardingStorageHandoffStore } from './onboarding-handoff.js';

interface TestIssuerKey {
  jwk: BlindIssuerJwk;
  privateKey: CryptoKey;
  nodePrivateKey: KeyObject;
  publicKey: CryptoKey;
}

const hasStoredSplit = (storage: { getItem(key: string): string | null }) =>
  storage.getItem('briand:onboarding-storage-split:v1') !== null;

let cachedTestIssuerKeys: Promise<Map<string, TestIssuerKey>> | undefined;

/**
 * Lazily generate and cache the 6 2048-bit RSA-PSS-SHA384 keypairs once per file.
 * Exports a native Node KeyObject for the mock Mint server's RFC 9474 RSASP1 blindSign
 * (byte-for-byte identical to RSABSSA.blindSign, ~180x faster than JS BigInt modpow),
 * while client blinding, finalization, and BriandBlindTokenVerifier run unmodified RSABSSA.
 */
async function getTestIssuerKeys(epoch: string): Promise<Map<string, TestIssuerKey>> {
  if (!cachedTestIssuerKeys) {
    cachedTestIssuerKeys = (async () => {
      const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
      const defs = [
        { aud: 'mint', unit: 'c1' },
        { aud: 'mint', unit: 'c4' },
        { aud: 'mint', unit: 'c16' },
        { aud: 'briand', unit: 'vm-seat-30d' },
        { aud: 'briand', unit: 'llm-usd1' },
        { aud: 'briand', unit: 'llm-usd5' },
      ];
      const entries = await Promise.all(
        defs.map(async def => {
          const pair = await RSABSSA.SHA384.generateKey({
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
          });
          const [rawJwk, pkcs8] = await Promise.all([
            crypto.subtle.exportKey('jwk', pair.publicKey) as Promise<JsonWebKey>,
            crypto.subtle.exportKey('pkcs8', pair.privateKey),
          ]);
          const nodePrivateKey = createPrivateKey({
            key: Buffer.from(pkcs8),
            format: 'der',
            type: 'pkcs8',
          });
          const kid = `${def.aud}:${def.unit}:${epoch}`;
          return [
            kid,
            {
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
              nodePrivateKey,
              publicKey: pair.publicKey,
            } satisfies TestIssuerKey,
          ] as const;
        }),
      );
      return new Map(entries);
    })();
  }
  return cachedTestIssuerKeys;
}

function fastBlindSign(key: TestIssuerKey, blindedBytes: Uint8Array): Uint8Array {
  assert.equal(blindedBytes.byteLength, 256, 'Blinded message must match 2048-bit RSA modulus length');
  return new Uint8Array(privateEncrypt({ key: key.nodePrivateKey, padding: constants.RSA_NO_PADDING }, blindedBytes));
}

async function createTestMint() {
  const epoch = '2026-Q4';
  const keyMap = new Map(await getTestIssuerKeys(epoch));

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
      if (!entry)
        return new Response(JSON.stringify({ valid: false, credits: 0, remainingUses: 0, expiresAt: null }), {
          status: 200,
        });
      return new Response(
        JSON.stringify({
          valid: entry.remainingUses > 0,
          credits: entry.credits,
          remainingUses: entry.remainingUses,
          expiresAt: null,
        }),
        { status: 200 },
      );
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
        const blindSig = fastBlindSign(key, blindedBytes);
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
        const blindSig = fastBlindSign(key, fromBase64Url(out.blindedMsg));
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
          return new Response(JSON.stringify(created), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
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
    assert.equal(hasStoredSplit(storage), true);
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
    const ownerDid = 'did:dht:reclaim-starter';
    const { reclaim: reclaimed } = await reconcileAndMigrateOnboardingTokens({
      ownerDid,
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(reclaimed.reclaimed, true);
    assert.equal(reclaimed.claimed, false);
    assert.equal(reclaimed.restoredCredits, 20);
    assert.equal(readOnboardingStorageHandoff(storage), null);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 104);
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
          return new Response(JSON.stringify(created), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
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

    const ownerDid = 'did:dht:claimed-remotely';
    const { reclaim: afterConnect } = await reconcileAndMigrateOnboardingTokens({
      ownerDid,
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(afterConnect.claimed, true);
    assert.equal(afterConnect.reclaimed, false);
    assert.equal(afterConnect.restoredCredits, 0);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);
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
          return new Response(JSON.stringify(created), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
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
    assert.equal(hasStoredSplit(storage), true);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 0);
    assert.equal(store.peek(handoff.handoffId)?.credits, 2);

    const ownerDid = 'did:dht:reclaim-2cr';
    const { reclaim: reclaimed } = await reconcileAndMigrateOnboardingTokens({
      ownerDid,
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(reclaimed.reclaimed, true);
    assert.equal(reclaimed.claimed, false);
    assert.equal(reclaimed.unresolved, false);
    assert.equal(reclaimed.restoredCredits, 2);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 2);
  });

  it('preserves pending Briand tokens when a second invite is attempted, reconciles lost replies idempotently, and never discards ambiguous already-spent errors', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const ledger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:pendingguard';

    const redeemOnGateway = async (blindTokens: readonly BlindToken[]) => {
      const check = await mint.verifier.validateTokens(blindTokens);
      if (!check.isValid) throw new Error(check.detail);
      const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
      return { redeemed, status: ledger.getAccountStatus(ownerDid, 0, true) };
    };

    try {
      // 1. First 24-credit invite fails on gateway -> pending batch held.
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
              throw new Error('offline');
            },
          }),
        /offline/,
      );
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);
      const callsAfterFirst = mint.getMintCalls();

      // 2. Attempting a second 10-credit invite MUST NOT overwrite pending batch or contact Mint.
      const blocked = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-10CR',
        mode: 'starter',
        mintUrl: 'https://mint.example.test',
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });
      assert.equal(blocked.applied, false);
      assert.equal(blocked.pendingExisting, true);
      assert.equal(blocked.pendingCount, 2);
      assert.equal(mint.getMintCalls(), callsAfterFirst, 'Blocked second invite must not call Mint');
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);

      // 3. Simulate lost reply: gateway commits first batch, throws network error before client hears back.
      await assert.rejects(
        () =>
          retryPendingBriandTokens({
            ownerDid,
            storage,
            redeemOnGateway: async blindTokens => {
              await redeemOnGateway(blindTokens);
              throw new Error('Network dropped after commit');
            },
          }),
        /Network dropped after commit/,
      );
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);

      // 4. Retry reconciles idempotently against server receipt without double-crediting or hitting Mint.
      const recovered = await retryPendingBriandTokens({ ownerDid, storage, redeemOnGateway });
      assert.ok(recovered);
      assert.equal(recovered.redeemed.addedVmDays, 30);
      assert.equal(recovered.redeemed.addedLlmMicros, 5_000_000);
      assert.equal(recovered.status.llmGrantedMicros, 5_000_000, 'Must not double-credit on lost-reply retry');
      assert.equal(mint.getMintCalls(), callsAfterFirst, 'Gateway-only retry must not call Mint');
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 0);

      // 5. Once reconciled, the second 10-credit invite works cleanly.
      const second = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-10CR',
        mode: 'llm_only',
        mintUrl: 'https://mint.example.test',
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });
      assert.equal(second.applied, true);
      assert.equal(second.llmUsdAdded, 2);
      assert.equal(second.changeCredits, 2);
      assert.equal(second.status?.llmGrantedMicros, 7_000_000);

      // 6. Ambiguous generic TOKEN_ALREADY_SPENT retains unresolved pending tokens instead of erasing them.
      const otherDid = 'did:dht:ambiguous';
      await assert.rejects(
        () =>
          redeemInviteForBriand({
            ownerDid: otherDid,
            inviteCode: 'ENBOX-36CR',
            mode: 'starter',
            mintUrl: 'https://mint.example.test',
            fetchFn: mint.fetchFn,
            storage,
            redeemOnGateway: async () => {
              const err = Object.assign(new Error('Blind token has already been redeemed.'), {
                status: 409,
                code: 'TOKEN_ALREADY_SPENT',
              });
              throw err;
            },
          }),
        err => err instanceof PendingCreditsAmbiguousError,
      );
      assert.ok(getPendingBriandTokens(otherDid, storage).length >= 2, 'Ambiguous 409 must retain pending batch');
    } finally {
      ledger.close();
    }
  });

  it('retains unresolved handoff/split state across transient failures, missing gateway entries, invite edits, and wallet switches, and reconciles before migration', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const sessionStore = createMemoryStorage();
    const store = new OnboardingStorageHandoffStore({ production: true });

    let deleteBehavior: 'ok' | 'network-error' | 'missing' = 'network-error';
    const routedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff')) {
        const parsed = new URL(url);
        if (parsed.pathname === '/api/onboarding/storage-handoff' && init?.method === 'POST') {
          const created = store.create(JSON.parse(String(init.body)));
          return new Response(JSON.stringify(created), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const match = parsed.pathname.match(/^\/api\/onboarding\/storage-handoff\/([^/]+)$/);
        if (match && init?.method === 'DELETE') {
          if (deleteBehavior === 'network-error') throw new Error('Transient 503');
          if (deleteBehavior === 'missing') {
            return new Response(JSON.stringify({ found: false, reclaimed: false, claimed: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
          return new Response(JSON.stringify(store.reclaim(decodeURIComponent(match[1]!), body.reclaimSecret)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }
      return mint.fetchFn(input, init);
    };

    // 2-credit zero-remainder split survives invite text edits
    const handoff2 = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-2CR',
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.ok(handoff2);
    setPendingInviteCode('ENBOX-OTHER-DRAFT', sessionStore);
    assert.equal(hasStoredSplit(storage), true, 'Editing invite text must not wipe zero-remainder split');
    assert.equal(hasUnresolvedOnboardingHandoff(storage), true);

    // Transient network failure retains handoff + split and binds owner A
    const rNet = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:ownerA',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(rNet.reclaim.unresolved, true);
    assert.equal(hasStoredSplit(storage), true);
    assert.equal(hasUnresolvedOnboardingHandoff(storage), true);

    // Missing gateway entry (found: false) also stays unresolved and never puts tokens back in pool
    deleteBehavior = 'missing';
    const rMissing = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:ownerA',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(rMissing.reclaim.unresolved, true);
    assert.equal(rMissing.reclaim.reclaimed, false);
    assert.equal(getOnboardingMintTokens(storage).length, 0);
    assert.equal(hasStoredSplit(storage), true);

    // Different wallet B cannot adopt owner A's unresolved attempt
    deleteBehavior = 'ok';
    const rOther = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:ownerB',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(rOther.reclaim.unresolved, true);
    assert.equal(rOther.migratedCount, 0);
    assert.equal(getSavedMintChangeCredits('did:dht:ownerB', mint.config, storage), 0);

    // Original owner A reconciles and reclaims the 2 credits cleanly into owner A's saved change
    const rOk = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:ownerA',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(rOk.reclaim.reclaimed, true);
    assert.equal(rOk.reclaim.unresolved, false);
    assert.equal(rOk.reclaim.restoredCredits, 2);
    assert.equal(getSavedMintChangeCredits('did:dht:ownerA', mint.config, storage), 2);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(hasUnresolvedOnboardingHandoff(storage), false);
  });

  it('prevents wallet A’s 20-credit storage split from moving to wallet B across a 503 reclaim and restores/settles cleanly for A', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const store = new OnboardingStorageHandoffStore();
    const storage = createMemoryStorage();
    let failDelete = true;
    let simulateClaimedByWallet = false;

    const routedFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.briand.app/api/onboarding/storage-handoff' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        const created = store.create(body);
        return new Response(JSON.stringify(created), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff/') && init?.method === 'DELETE') {
        if (failDelete) return new Response(JSON.stringify({ error: '503 gateway down' }), { status: 503 });
        const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
        if (simulateClaimedByWallet) {
          store.claim(id);
        }
        const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
        return new Response(JSON.stringify(store.reclaim(id, body.reclaimSecret)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return mint.fetchFn(input, init);
    };

    // 1. 104-credit starter invite splits 20cr to storage handoff + 84cr to onboarding pool
    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.ok(handoff);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);

    // 2. Wallet A connects; first reclaim returns 503 -> A receives 84cr, 20cr split/handoff bound to A
    const aFirst = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletA',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(aFirst.reclaim.unresolved, true);
    assert.equal(aFirst.reclaim.ownerMismatch, undefined);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint.config, storage), 84);
    assert.equal(getOnboardingMintTokens(storage).length, 0);

    // 3. Gateway comes back online, user signs in as Wallet B without an invite:
    //    - prepareOnboardingStorageHandoff MUST NOT hand A's bound split to another anonymous connect!
    failDelete = false;
    const bPrepare = await prepareOnboardingStorageHandoff({
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(bPrepare, null, 'Must never prepare a handoff from another wallet’s bound split');

    //    - Wallet B reconciles on connect -> B receives 0 credits, A's bound split untouched
    const bConnect = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletB',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(bConnect.reclaim.ownerMismatch, true);
    assert.equal(bConnect.migratedCount, 0);
    assert.equal(getSavedMintChangeCredits('did:dht:walletB', mint.config, storage), 0);

    // 4. Wallet A returns -> unused 20cr split is restored directly to A (84 + 20 = 104cr), once!
    const aReturn = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletA',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(aReturn.reclaim.reclaimed, true);
    assert.equal(aReturn.reclaim.restoredCredits, 20);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint.config, storage), 104);
    assert.equal(getSavedMintChangeCredits('did:dht:walletB', mint.config, storage), 0);
    assert.equal(getOnboardingMintTokens(storage).length, 0);

    // Second reconcile for A does not double-restore
    const aAgain = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletA',
      storage,
      fetchFn: routedFetch,
    });
    assert.equal(aAgain.reclaim.reclaimed, false);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint.config, storage), 104);

    // 5. Repeat for claimed split: when wallet claimed the 20cr handoff before A's return, A keeps 84cr and 20cr is settled (not re-credited)
    clearMintConfigCache();
    const storage2 = createMemoryStorage();
    failDelete = true;
    const mint2 = await createTestMint();
    const store2 = new OnboardingStorageHandoffStore();
    const routedFetch2: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.briand.app/api/onboarding/storage-handoff' && init?.method === 'POST') {
        return new Response(JSON.stringify(store2.create(JSON.parse(String(init.body)))), { status: 201 });
      }
      if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff/') && init?.method === 'DELETE') {
        if (failDelete) return new Response(JSON.stringify({ error: '503' }), { status: 503 });
        const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
        store2.claim(id);
        const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
        return new Response(JSON.stringify(store2.reclaim(id, body.reclaimSecret)), { status: 200 });
      }
      return mint2.fetchFn(input, init);
    };
    await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: 'https://api.briand.app',
      mintUrl: 'https://mint.example.test',
      storage: storage2,
      fetchFn: routedFetch2,
    });
    await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletA',
      storage: storage2,
      fetchFn: routedFetch2,
    });
    failDelete = false;
    const aClaimed = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletA',
      storage: storage2,
      fetchFn: routedFetch2,
    });
    assert.equal(aClaimed.reclaim.claimed, true);
    assert.equal(aClaimed.reclaim.reclaimed, false);
    assert.equal(aClaimed.reclaim.restoredCredits, 0);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint2.config, storage2), 84);

    // 6. Gateway-only retry with no invite and no saved change makes zero Mint network calls
    let mintConfigCalls = 0;
    const emptyNoOp = await redeemInviteForBriand({
      ownerDid: 'did:dht:empty',
      mode: 'starter',
      mintUrl: 'https://mint.example.test',
      storage: createMemoryStorage(),
      fetchFn: async () => {
        mintConfigCalls += 1;
        throw new Error('Should not call Mint');
      },
      redeemOnGateway: async () => {
        throw new Error('Should not call gateway');
      },
    });
    assert.equal(emptyNoOp.applied, false);
    assert.equal(mintConfigCalls, 0);
  });

  it('pins pending-batch resolution to an opaque batch identity so stale Mark as resolved never clears a newer same-size batch and supports TOKEN_EXPIRED dismissal', async () => {
    clearMintConfigCache();
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:batch-pin-owner';
    const pendingKey = `briand:pending-briand-tokens:v1:${ownerDid}`;

    const batchA: BlindToken[] = [
      { kid: 'briand:vm-seat-30d:2026-Q4', msg: 'msg-a-1', sig: 'sig-a-1' },
      { kid: 'briand:llm-usd5:2026-Q4', msg: 'msg-a-2', sig: 'sig-a-2' },
    ];
    const batchB: BlindToken[] = [
      { kid: 'briand:vm-seat-30d:2026-Q4', msg: 'msg-b-1', sig: 'sig-b-1' },
      { kid: 'briand:llm-usd5:2026-Q4', msg: 'msg-b-2', sig: 'sig-b-2' },
    ];
    const batchAId = computePendingBriandBatchId(batchA);
    const batchBId = computePendingBriandBatchId(batchB);
    assert.notEqual(batchAId, batchBId, 'Same-size batches must have distinct opaque batch IDs');

    // 1. Batch A hits ambiguous 409 -> error binds exact batchAId
    storage.setItem(pendingKey, JSON.stringify(batchA));
    let capturedBatchId = '';
    await assert.rejects(
      () =>
        retryPendingBriandTokens({
          ownerDid,
          storage,
          redeemOnGateway: async () => {
            throw Object.assign(new Error('already redeemed'), { code: 'TOKEN_ALREADY_SPENT', status: 409 });
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof PendingCreditsAmbiguousError);
        capturedBatchId = err.batchId;
        return true;
      },
    );
    assert.equal(capturedBatchId, batchAId);

    // 2. Tab 1 resolves batch A and replaces it with same-size batch B (which failed with 503)
    const clearedA = await clearUnresolvedPendingBriandTokens(ownerDid, batchAId, storage);
    assert.equal(clearedA.cleared, true);
    assert.equal(getPendingBriandTokens(ownerDid, storage).length, 0);

    storage.setItem(pendingKey, JSON.stringify(batchB));
    assert.equal(getPendingBriandBatchId(ownerDid, storage), batchBId);

    // 3. Stale Tab 2 clicks Mark as resolved with batchAId -> MUST leave batch B intact!
    const staleClear = await clearUnresolvedPendingBriandTokens(ownerDid, batchAId, storage);
    assert.equal(staleClear.cleared, false);
    assert.equal(staleClear.currentBatchId, batchBId);
    assert.equal(staleClear.remainingCount, 2);
    assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);
    assert.equal(getPendingBriandBatchId(ownerDid, storage), batchBId);

    // 4. Batch B hits TOKEN_EXPIRED -> surfaces PendingCreditsExpiredError with batchBId, preserves tokens until confirmed dismissal
    let expiredBatchId = '';
    await assert.rejects(
      () =>
        retryPendingBriandTokens({
          ownerDid,
          storage,
          redeemOnGateway: async () => {
            throw Object.assign(new Error('Token key expired'), { code: 'TOKEN_EXPIRED', status: 400 });
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof PendingCreditsExpiredError);
        expiredBatchId = err.batchId;
        return true;
      },
    );
    assert.equal(expiredBatchId, batchBId);
    assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);

    const clearedExpired = await clearUnresolvedPendingBriandTokens(ownerDid, expiredBatchId, storage);
    assert.equal(clearedExpired.cleared, true);
    assert.equal(getPendingBriandTokens(ownerDid, storage).length, 0);
  });

  it('serializes overlapping owner exchange and onboarding split reconciliation so recovered storage credits are never erased', async () => {
    const runScenario = async (order: 'exchange-first' | 'reconcile-first' | 'claimed-split') => {
      clearMintConfigCache();
      const mint = await createTestMint();
      const store = new OnboardingStorageHandoffStore();
      const ledger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
      const storage = createMemoryStorage();
      const ownerDid = `did:dht:overlap-${order}`;
      let failDelete = true;
      let pauseExchange = order === 'exchange-first';
      let exchangeEntered!: () => void;
      const exchangeEnteredPromise = new Promise<void>(resolve => {
        exchangeEntered = resolve;
      });
      let releaseExchange!: () => void;
      const releaseExchangePromise = new Promise<void>(resolve => {
        releaseExchange = resolve;
      });

      try {
        const routedFetch: typeof fetch = async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://api.briand.app/api/onboarding/storage-handoff' && init?.method === 'POST') {
            return new Response(JSON.stringify(store.create(JSON.parse(String(init.body)))), { status: 201 });
          }
          if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff/') && init?.method === 'DELETE') {
            if (failDelete) return new Response(JSON.stringify({ error: '503' }), { status: 503 });
            const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
            if (order === 'claimed-split') store.claim(id);
            const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
            return new Response(JSON.stringify(store.reclaim(id, body.reclaimSecret)), { status: 200 });
          }
          if (url.endsWith('/v1/exchange') && pauseExchange) {
            pauseExchange = false;
            exchangeEntered();
            await releaseExchangePromise;
          }
          return mint.fetchFn(input, init);
        };

        const redeemOnGateway = async (blindTokens: readonly BlindToken[]) => {
          const check = await mint.verifier.validateTokens(blindTokens);
          if (!check.isValid) throw new Error(check.detail);
          const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
          const status = ledger.getAccountStatus(ownerDid, 0, true);
          return { redeemed, status };
        };

        // 104cr starter -> 20cr split + 84cr pool; transient reclaim failure leaves 84cr with owner A + 20cr bound split
        await prepareOnboardingStorageHandoff({
          inviteCode: 'ENBOX-STARTER104',
          apiBase: 'https://api.briand.app',
          mintUrl: 'https://mint.example.test',
          storage,
          fetchFn: routedFetch,
        });
        const initial = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
        assert.equal(initial.reclaim.unresolved, true);
        assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);

        failDelete = false;
        let exchangeResult;
        if (order === 'exchange-first') {
          const exchangePromise = redeemInviteForBriand({
            ownerDid,
            mode: 'starter',
            mintUrl: 'https://mint.example.test',
            storage,
            fetchFn: routedFetch,
            redeemOnGateway,
          });
          await exchangeEnteredPromise;
          const reconcilePromise = reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
          // Let reconciliation finish DELETE and queue behind owner lock
          await new Promise(resolve => setTimeout(resolve, 25));
          releaseExchange();
          const [exRes, recRes] = await Promise.all([exchangePromise, reconcilePromise]);
          exchangeResult = exRes;
          assert.equal(recRes.reclaim.reclaimed, true);
          assert.equal(recRes.reclaim.restoredCredits, 20);
          assert.equal(
            getSavedMintChangeCredits(ownerDid, mint.config, storage),
            20,
            '20 reclaimed credits must survive overlapping 84cr exchange',
          );
        } else if (order === 'reconcile-first') {
          const recPromise = reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
          const exPromise = redeemInviteForBriand({
            ownerDid,
            mode: 'starter',
            mintUrl: 'https://mint.example.test',
            storage,
            fetchFn: routedFetch,
            redeemOnGateway,
          });
          const [recRes, exRes] = await Promise.all([recPromise, exPromise]);
          exchangeResult = exRes;
          assert.equal(recRes.reclaim.reclaimed, true);
          assert.equal(recRes.reclaim.restoredCredits, 20);
        } else {
          const exPromise = redeemInviteForBriand({
            ownerDid,
            mode: 'starter',
            mintUrl: 'https://mint.example.test',
            storage,
            fetchFn: routedFetch,
            redeemOnGateway,
          });
          const recPromise = reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
          const [exRes, recRes] = await Promise.all([exPromise, recPromise]);
          exchangeResult = exRes;
          assert.equal(recRes.reclaim.claimed, true);
          assert.equal(recRes.reclaim.reclaimed, false);
          assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 0);
        }

        // Total accounting: applied credits + remaining change + claimed split === 104
        const appliedCredits = (exchangeResult.vmDaysAdded > 0 ? 4 : 0) + Math.round(exchangeResult.llmUsdAdded * 4);
        const remainingChange = getSavedMintChangeCredits(ownerDid, mint.config, storage);
        const claimedSplitCredits = order === 'claimed-split' ? 20 : 0;
        assert.equal(
          appliedCredits + remainingChange + claimedSplitCredits,
          104,
          `Total credit conservation failed for ${order}`,
        );
        assert.equal(hasStoredSplit(storage), false);
        assert.equal(hasUnresolvedOnboardingHandoff(storage, ownerDid), false);

        // Retry reconciliation must neither add nor lose value
        const retry = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
        assert.equal(retry.reclaim.reclaimed, false);
        assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), remainingChange);
      } finally {
        ledger.close();
      }
    };

    await runScenario('exchange-first');
    await runScenario('reconcile-first');
    await runScenario('claimed-split');
  });

  it('acquires owner lock before remote DELETE and recovers from a lost reclaim reply (#4), and classifies retired-key UNKNOWN_KEY_ID past redeemBefore as PendingCreditsExpiredError (#6)', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const store = new OnboardingStorageHandoffStore();
    const ledger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:finding-4-and-6';
    let failDeleteMode: '503' | 'lose-reply-once' | 'ok' = '503';
    let deleteStartedWhileExchangeHeld = false;
    let exchangeHoldingOwnerLock = false;
    let pauseExchange = true;
    let exchangeEntered!: () => void;
    const exchangeEnteredPromise = new Promise<void>(resolve => {
      exchangeEntered = resolve;
    });
    let releaseExchange!: () => void;
    const releaseExchangePromise = new Promise<void>(resolve => {
      releaseExchange = resolve;
    });

    try {
      const routedFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://api.briand.app/api/onboarding/storage-handoff' && init?.method === 'POST') {
          return new Response(JSON.stringify(store.create(JSON.parse(String(init.body)))), { status: 201 });
        }
        if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff/') && init?.method === 'DELETE') {
          if (exchangeHoldingOwnerLock) deleteStartedWhileExchangeHeld = true;
          if (failDeleteMode === '503') return new Response(JSON.stringify({ error: '503' }), { status: 503 });
          const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
          const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
          const res = store.reclaim(id, body.reclaimSecret);
          if (failDeleteMode === 'lose-reply-once') {
            failDeleteMode = 'ok';
            throw new Error('Simulated lost reply / tab close after gateway reclaim');
          }
          return new Response(JSON.stringify(res), { status: 200 });
        }
        if (url.endsWith('/v1/exchange') && pauseExchange) {
          pauseExchange = false;
          exchangeHoldingOwnerLock = true;
          exchangeEntered();
          await releaseExchangePromise;
          exchangeHoldingOwnerLock = false;
        }
        return mint.fetchFn(input, init);
      };

      const redeemOnGateway = async (blindTokens: readonly BlindToken[]) => {
        const check = await mint.verifier.validateTokens(blindTokens);
        if (!check.isValid) throw new Error(check.detail);
        const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
        const status = ledger.getAccountStatus(ownerDid, 0, true);
        return { redeemed, status };
      };

      // #4: 104cr starter -> 20cr split bound to ownerDid, 84cr with ownerDid
      await prepareOnboardingStorageHandoff({
        inviteCode: 'ENBOX-STARTER104',
        apiBase: 'https://api.briand.app',
        mintUrl: 'https://mint.example.test',
        storage,
        fetchFn: routedFetch,
      });
      await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);

      // Pause 84cr exchange -> start reconcile -> DELETE must wait until owner lock releases;
      // then lose the first DELETE reply -> retry MUST still recover all 20 credits!
      failDeleteMode = 'lose-reply-once';
      const exPromise = redeemInviteForBriand({
        ownerDid,
        mode: 'starter',
        mintUrl: 'https://mint.example.test',
        storage,
        fetchFn: routedFetch,
        redeemOnGateway,
      });
      await exchangeEnteredPromise;
      const recLostPromise = reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(
        deleteStartedWhileExchangeHeld,
        false,
        'Reclaim must acquire owner lock BEFORE sending remote DELETE',
      );
      releaseExchange();
      const [exRes, recLost] = await Promise.all([exPromise, recLostPromise]);
      assert.equal(exRes.applied, true);
      assert.equal(recLost.reclaim.unresolved, true);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 0);

      // Retry after lost reply / tab close recovers the 20 credits from the grace window!
      const recRecovered = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn: routedFetch });
      assert.equal(recRecovered.reclaim.reclaimed, true);
      assert.equal(recRecovered.reclaim.restoredCredits, 20);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 20);

      // #6: Exchange 20cr -> lose gateway reply -> verifier returns UNKNOWN_KEY_ID after Mint drops retired key:
      //   - BEFORE redeemBefore (temporary issuer fault): MUST NOT throw PendingCreditsExpiredError, preserves tokens
      //   - AFTER redeemBefore (real key retirement): MUST throw PendingCreditsExpiredError carrying exact batchId
      let gatewayError: Error = new Error('temporary 503');
      await assert.rejects(
        () =>
          redeemInviteForBriand({
            ownerDid,
            mode: 'llm_only',
            mintUrl: 'https://mint.example.test',
            storage,
            fetchFn: routedFetch,
            redeemOnGateway: async () => {
              throw gatewayError;
            },
          }),
        /temporary 503/,
      );
      const pendingBatchId = getPendingBriandBatchId(ownerDid, storage);
      assert.ok(pendingBatchId);

      // Temporary UNKNOWN_KEY_ID while key is NOT past recorded redeemBefore -> preserves pending tokens (not expired)
      const unknownKeyErr = Object.assign(new Error('Unknown signing key'), { code: 'UNKNOWN_KEY_ID', status: 400 });
      await assert.rejects(
        () =>
          retryPendingBriandTokens({
            ownerDid,
            storage,
            now: () => Date.now(),
            redeemOnGateway: async () => {
              throw unknownKeyErr;
            },
          }),
        (err: unknown) =>
          !(err instanceof PendingCreditsExpiredError) && (err as { code?: string })?.code === 'UNKNOWN_KEY_ID',
      );
      assert.equal(getPendingBriandTokens(ownerDid, storage).length > 0, true);

      // Advance clock 45 days past fixture's 30-day redeemBefore -> UNKNOWN_KEY_ID maps to PendingCreditsExpiredError!
      let expiredBatchId = '';
      await assert.rejects(
        () =>
          retryPendingBriandTokens({
            ownerDid,
            storage,
            now: () => Date.now() + 45 * 86_400_000,
            redeemOnGateway: async () => {
              throw unknownKeyErr;
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof PendingCreditsExpiredError);
          expiredBatchId = err.batchId;
          return true;
        },
      );
      assert.equal(expiredBatchId, pendingBatchId);
      const cleared = await clearUnresolvedPendingBriandTokens(ownerDid, expiredBatchId, storage);
      assert.equal(cleared.cleared, true);
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 0);
    } finally {
      ledger.close();
    }
  });

  it('merges existingSplit.tokens back into pool when re-splitting for a different blindTokenEndpoints count (conserving 100% of credits)', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();

    // 1. 104cr starter split for 2 nodes -> 20cr in split + 84cr in pool
    const split2 = await claimInviteAndSplitForWallet({
      inviteCode: 'ENBOX-STARTER104',
      blindTokenEndpoints: 2,
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: mint.fetchFn,
    });
    assert.equal(countMintTokenCredits(split2.tokens, mint.config), 20);
    assert.equal(split2.remainingCredits, 84);

    // Re-split for 3 nodes without inviteCode -> must merge 20cr split + 84cr pool = 104cr before splitting!
    const expectedPlan3 = planStarterPack(104, 3, mint.config);
    const split3 = await claimInviteAndSplitForWallet({
      blindTokenEndpoints: 3,
      mintUrl: 'https://mint.example.test',
      storage,
      fetchFn: mint.fetchFn,
    });
    const split3Credits = countMintTokenCredits(split3.tokens, mint.config);
    const pool3Credits = countMintTokenCredits(getOnboardingMintTokens(storage), mint.config);
    assert.equal(split3Credits, expectedPlan3.storageCredits);
    assert.equal(pool3Credits, 104 - expectedPlan3.storageCredits);
    assert.equal(split3Credits + pool3Credits, 104, 'Total bearer credit value must be 100% conserved across re-split');

    // 2. 2cr zero-remainder invite split for 2 nodes -> 2cr in split, 0cr in pool.
    //    Re-splitting for 1 node must merge the 2cr split back instead of throwing "No invite code available".
    const storage2 = createMemoryStorage();
    const split2cr = await claimInviteAndSplitForWallet({
      inviteCode: 'ENBOX-2CR',
      blindTokenEndpoints: 2,
      mintUrl: 'https://mint.example.test',
      storage: storage2,
      fetchFn: mint.fetchFn,
    });
    assert.equal(countMintTokenCredits(split2cr.tokens, mint.config), 2);
    assert.equal(getOnboardingMintTokens(storage2).length, 0);

    const split1Node = await claimInviteAndSplitForWallet({
      blindTokenEndpoints: 1,
      mintUrl: 'https://mint.example.test',
      storage: storage2,
      fetchFn: mint.fetchFn,
    });
    const split1Credits = countMintTokenCredits(split1Node.tokens, mint.config);
    const pool1Credits = countMintTokenCredits(getOnboardingMintTokens(storage2), mint.config);
    assert.equal(split1Credits + pool1Credits, 2, 'Zero-remainder split must conserve all 2 credits on re-split');
  });

  it('enbox:check-starter-storage-credits never advertises another wallet’s boundOwnerDid split or handoff, and enbox:claim persists openerClaimed inside onboarding lock', async () => {
    clearMintConfigCache();
    const mint = await createTestMint();
    const storage = createMemoryStorage();

    // Seed a split bound to wallet A
    storage.setItem(
      'briand:onboarding-storage-split:v1',
      JSON.stringify({
        mintUrl: 'https://mint.example.test',
        blindNodes: 2,
        tokens: [{ kid: 'mint:c1:2026-Q4', msg: 'm1', sig: 's1' }],
        blocksPerEndpoint: 10,
        storageMbPerNode: 500,
        boundOwnerDid: 'did:dht:walletA',
      }),
    );

    const prevWindow = (globalThis as { window?: unknown }).window;
    const listeners = new Set<(event: MessageEvent) => void>();
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') listeners.add(fn);
      },
      removeEventListener: (type: string, fn: (event: MessageEvent) => void) => {
        if (type === 'message') listeners.delete(fn);
      },
    };

    try {
      const posted: Array<{ payload: Record<string, unknown>; origin: string }> = [];
      const fakeSource = {
        postMessage: (payload: Record<string, unknown>, origin: string) => {
          posted.push({ payload, origin });
        },
      };

      const stopBound = createStarterStorageMessageListener({
        getInviteCode: () => 'ENBOX-STARTER104',
        getInviteCredits: () => 104,
        mintUrl: 'https://mint.example.test',
        storage,
        fetchFn: mint.fetchFn,
      });

      for (const fn of listeners) {
        fn({
          origin: 'https://wallet.enbox.id',
          source: fakeSource,
          data: { type: 'enbox:check-starter-storage-credits', requestId: 'req-bound-split', blindTokenEndpoints: 2 },
        } as unknown as MessageEvent);
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(posted.length, 0, 'Bound split must not be advertised to another wallet');

      // Also verify bound handoff alone (without split) blocks advertisement
      storage.removeItem('briand:onboarding-storage-split:v1');
      storage.setItem(
        'briand:onboarding-handoff:v1',
        JSON.stringify({
          handoffId: 'h-bound',
          reclaimSecret: 'sec',
          apiBase: 'https://api.briand.app',
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          token: 'h-bound',
          boundOwnerDid: 'did:dht:walletA',
        }),
      );
      for (const fn of listeners) {
        fn({
          origin: 'https://wallet.enbox.id',
          source: fakeSource,
          data: { type: 'enbox:check-starter-storage-credits', requestId: 'req-bound-handoff', blindTokenEndpoints: 2 },
        } as unknown as MessageEvent);
      }
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(posted.length, 0, 'Bound handoff must not be advertised to another wallet');
      stopBound();

      // Now test overlapping enbox:claim-starter-storage-credits + reconcileAndMigrateOnboardingTokens
      // serialized by enbox-mint:onboarding lock so openerClaimed: true is persisted before reconcile runs.
      const claimStorage = createMemoryStorage();
      let pauseRedeem = true;
      let redeemEntered!: () => void;
      const redeemEnteredPromise = new Promise<void>(resolve => {
        redeemEntered = resolve;
      });
      let releaseRedeem!: () => void;
      const releaseRedeemPromise = new Promise<void>(resolve => {
        releaseRedeem = resolve;
      });
      const gatedFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/v1/invites/redeem') && pauseRedeem) {
          pauseRedeem = false;
          redeemEntered();
          await releaseRedeemPromise;
        }
        return mint.fetchFn(input, init);
      };

      const stopClaim = createStarterStorageMessageListener({
        getInviteCode: () => 'ENBOX-STARTER104',
        getInviteCredits: () => 104,
        mintUrl: 'https://mint.example.test',
        storage: claimStorage,
        fetchFn: gatedFetch,
      });

      for (const fn of listeners) {
        fn({
          origin: 'https://wallet.enbox.id',
          source: fakeSource,
          data: { type: 'enbox:claim-starter-storage-credits', requestId: 'req-claim-lock', blindTokenEndpoints: 2 },
        } as unknown as MessageEvent);
      }
      await redeemEnteredPromise;

      // Start reconcile while claim still holds enbox-mint:onboarding lock.
      const reconcilePromise = reconcileAndMigrateOnboardingTokens({
        ownerDid: 'did:dht:claim-race-owner',
        storage: claimStorage,
        fetchFn: gatedFetch,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      releaseRedeem();

      const reconciled = await reconcilePromise;
      stopClaim();

      assert.equal(reconciled.reclaim.claimed, true, 'Reconcile must wait for openerClaimed: true under lock');
      assert.equal(reconciled.reclaim.unresolved, false);
      assert.equal(getSavedMintChangeCredits('did:dht:claim-race-owner', mint.config, claimStorage), 84);
      assert.equal(
        posted.some(
          m => m.payload.type === 'enbox:starter-storage-credits' && m.payload.requestId === 'req-claim-lock',
        ),
        true,
      );

      // Also verify prepareOnboardingStorageHandoff serializes under enbox-mint:onboarding lock with reconcile:
      const handoffStorage = createMemoryStorage();
      const handoffStore = new OnboardingStorageHandoffStore({ production: true });
      let pausePost = true;
      let postEntered!: () => void;
      const postEnteredPromise = new Promise<void>(resolve => {
        postEntered = resolve;
      });
      let releasePost!: () => void;
      const releasePostPromise = new Promise<void>(resolve => {
        releasePost = resolve;
      });
      const gatedHandoffFetch: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://api.briand.app/api/onboarding/storage-handoff' && init?.method === 'POST') {
          if (pausePost) {
            pausePost = false;
            postEntered();
            await releasePostPromise;
          }
          const created = handoffStore.create(JSON.parse(String(init.body)));
          return new Response(JSON.stringify(created), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff/') && init?.method === 'DELETE') {
          const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
          const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
          return new Response(JSON.stringify(handoffStore.reclaim(id, body.reclaimSecret)), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return mint.fetchFn(input, init);
      };

      const mintForHandoff = await createTestMint();
      const gatedHandoffFetch2: typeof fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('https://api.briand.app/api/onboarding/storage-handoff')) {
          return gatedHandoffFetch(input, init);
        }
        return mintForHandoff.fetchFn(input, init);
      };

      const prepPromise = prepareOnboardingStorageHandoff({
        inviteCode: 'ENBOX-STARTER104',
        apiBase: 'https://api.briand.app',
        mintUrl: 'https://mint.example.test',
        storage: handoffStorage,
        fetchFn: gatedHandoffFetch2,
      });
      await postEnteredPromise;

      const recAfterPrepPromise = reconcileAndMigrateOnboardingTokens({
        ownerDid: 'did:dht:handoff-lock-owner',
        storage: handoffStorage,
        fetchFn: gatedHandoffFetch2,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      releasePost();

      const [prepared, recAfterPrep] = await Promise.all([prepPromise, recAfterPrepPromise]);
      assert.ok(prepared);
      assert.equal(
        recAfterPrep.reclaim.reclaimed,
        true,
        'Reconcile must wait for prepareOnboardingStorageHandoff to finish under lock',
      );
      assert.equal(recAfterPrep.reclaim.restoredCredits, 20);
      assert.equal(getSavedMintChangeCredits('did:dht:handoff-lock-owner', mintForHandoff.config, handoffStorage), 104);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
