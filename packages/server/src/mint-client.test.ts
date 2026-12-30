import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { constants, createHash, createPrivateKey, privateEncrypt, randomBytes, type KeyObject } from 'node:crypto';
import { RSABSSA } from '@cloudflare/blindrsa-ts';
import {
  clearMintConfigCache,
  clearPendingBriandTokens,
  countMintTokenCredits,
  createStarterStorageMessageListener,
  fromBase64Url,
  getOnboardingMintTokens,
  getPendingBriandTokens,
  getSavedMintChangeCredits,
  hasUnresolvedOnboardingHandoff,
  isAllowedWalletOrigin,
  planBriandAllocation,
  planStarterPack,
  prepareOnboardingStorageHandoff,
  reconcileAndMigrateOnboardingTokens,
  redeemInviteForBriand,
  retryPendingBriandTokens,
  sameTokenBatch,
  setPendingInviteCode,
  toBase64Url,
  type BlindToken,
  type MintConfigDocument,
} from '@briand/web/mint-client';

interface BlindIssuerJwk {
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

interface VerifiedTestToken {
  kid: string;
  unit: 'vm-seat-30d' | 'llm-usd1' | 'llm-usd5';
  nullifier: string;
}

class InMemoryBlindTokenVerifier {
  private readonly suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  constructor(private readonly keys: Map<string, TestIssuerKey>) {}
  async validateTokens(
    tokens: readonly BlindToken[],
  ): Promise<{ isValid: true; verified: VerifiedTestToken[] } | { isValid: false; detail: string }> {
    const verified: VerifiedTestToken[] = [];
    for (const tok of tokens) {
      const key = this.keys.get(tok.kid);
      if (!key || key.jwk.aud !== 'briand') return { isValid: false, detail: `Unknown kid ${tok.kid}` };
      const ok = await this.suite.verify(key.publicKey, fromBase64Url(tok.sig), fromBase64Url(tok.msg));
      if (!ok) return { isValid: false, detail: `Invalid RSA blind signature for ${tok.kid}` };
      const nullifier = createHash('sha256').update(tok.msg).digest('hex');
      verified.push({ kid: tok.kid, unit: key.jwk.unit as VerifiedTestToken['unit'], nullifier });
    }
    return { isValid: true, verified };
  }
}

class InMemoryEntitlementLedger {
  private readonly spent = new Map<string, { ownerDid: string; batchHash: string }>();
  private readonly accounts = new Map<string, { vmSeatActive: boolean; llmGrantedMicros: number }>();
  private readonly receipts = new Map<string, { addedVmDays: number; addedLlmMicros: number }>();

  redeemVerifiedTokens(ownerDid: string, verified: VerifiedTestToken[]) {
    const batchHash = createHash('sha256')
      .update(
        verified
          .map(v => `${v.kid}:${v.nullifier}`)
          .sort()
          .join('|'),
      )
      .digest('hex');
    const receiptKey = `${ownerDid}:${batchHash}`;
    const existingReceipt = this.receipts.get(receiptKey);
    if (existingReceipt) return existingReceipt;
    for (const tok of verified) {
      const prior = this.spent.get(`${tok.kid}:${tok.nullifier}`);
      if (prior) {
        throw Object.assign(new Error('Blind token has already been redeemed.'), {
          status: 409,
          code: 'TOKEN_ALREADY_SPENT',
        });
      }
    }
    let addedVmDays = 0;
    let addedLlmMicros = 0;
    const acct = this.accounts.get(ownerDid) ?? { vmSeatActive: false, llmGrantedMicros: 0 };
    for (const tok of verified) {
      this.spent.set(`${tok.kid}:${tok.nullifier}`, { ownerDid, batchHash });
      if (tok.unit === 'vm-seat-30d') {
        acct.vmSeatActive = true;
        addedVmDays += 30;
      } else if (tok.unit === 'llm-usd1') {
        acct.llmGrantedMicros += 1_000_000;
        addedLlmMicros += 1_000_000;
      } else if (tok.unit === 'llm-usd5') {
        acct.llmGrantedMicros += 5_000_000;
        addedLlmMicros += 5_000_000;
      }
    }
    this.accounts.set(ownerDid, acct);
    const result = { addedVmDays, addedLlmMicros };
    this.receipts.set(receiptKey, result);
    return result;
  }

  getAccountStatus(ownerDid: string) {
    const acct = this.accounts.get(ownerDid) ?? { vmSeatActive: false, llmGrantedMicros: 0 };
    return {
      accountId: ownerDid,
      suspended: false,
      vmSeatExpiresAt: acct.vmSeatActive ? new Date(Date.now() + 30 * 86_400_000).toISOString() : null,
      vmSeatActive: acct.vmSeatActive,
      llmGrantedMicros: acct.llmGrantedMicros,
      llmSpentMicros: 0,
      llmRemainingMicros: acct.llmGrantedMicros,
      entitlementsEnforced: true,
      notes: null,
      updatedAt: new Date().toISOString(),
    };
  }

  close() {}
}

class InMemoryStorageHandoffStore {
  private readonly entries = new Map<
    string,
    {
      handoffId: string;
      reclaimSecret: string;
      tokens: BlindToken[];
      credits: number;
      claimed: boolean;
      reclaimed: boolean;
      expiresAt: string;
    }
  >();
  private readonly production: boolean;
  constructor(options?: { production?: boolean }) {
    this.production = options?.production ?? true;
  }
  create(body: { tokens: BlindToken[]; credits: number }) {
    const handoffId = `h_${randomBytes(12).toString('base64url')}`;
    const reclaimSecret = randomBytes(18).toString('base64url');
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
    this.entries.set(handoffId, {
      handoffId,
      reclaimSecret,
      tokens: structuredClone(body.tokens),
      credits: body.credits,
      claimed: false,
      reclaimed: false,
      expiresAt,
    });
    return {
      handoffId,
      reclaimSecret,
      expiresAt,
      token: this.production ? handoffId : `${handoffId}.${reclaimSecret.slice(0, 8)}`,
    };
  }
  peek(handoffId: string) {
    const e = this.entries.get(handoffId);
    return e && !e.claimed && !e.reclaimed ? { credits: e.credits, tokens: e.tokens } : undefined;
  }
  claim(handoffId: string) {
    const e = this.entries.get(handoffId);
    if (!e || e.claimed || e.reclaimed) return undefined;
    e.claimed = true;
    return { tokens: structuredClone(e.tokens), credits: e.credits };
  }
  reclaim(handoffId: string, reclaimSecret: string) {
    const e = this.entries.get(handoffId);
    if (!e) return { found: false, reclaimed: false, claimed: false };
    if (e.reclaimSecret !== reclaimSecret) throw new Error('Forbidden');
    if (e.claimed) return { found: true, reclaimed: false, claimed: true };
    e.reclaimed = true;
    return { found: true, reclaimed: true, claimed: false, tokens: structuredClone(e.tokens), credits: e.credits };
  }
}

const MINT_URL = 'https://mint.example.test';
const API_BASE = 'https://api.briand.app';
const SPLIT_KEY = 'briand:onboarding-storage-split:v1';
const HANDOFF_KEY = 'briand:onboarding-handoff:v1';

interface TestIssuerKey {
  jwk: BlindIssuerJwk;
  privateKey: CryptoKey;
  nodePrivateKey: KeyObject;
  publicKey: CryptoKey;
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

const readStoredSplit = (storage: { getItem(key: string): string | null }) =>
  JSON.parse(storage.getItem(SPLIT_KEY) ?? 'null') as {
    tokens: BlindToken[];
    blocksPerEndpoint: number;
    storageMbPerNode: number;
  } | null;
const hasStoredSplit = (storage: { getItem(key: string): string | null }) => storage.getItem(SPLIT_KEY) !== null;
const hasStoredHandoff = (storage: { getItem(key: string): string | null }) => storage.getItem(HANDOFF_KEY) !== null;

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
          const nodePrivateKey = createPrivateKey({ key: Buffer.from(pkcs8), format: 'der', type: 'pkcs8' });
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
  clearMintConfigCache();
  const epoch = '2026-Q4';
  const keyMap = new Map(await getTestIssuerKeys(epoch));

  const config: MintConfigDocument = {
    version: 1,
    issuer: MINT_URL,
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

  const signOutputs = (outputs: Array<{ kid: string; blindedMsg: string }>) =>
    outputs.map(out => ({
      kid: out.kid,
      blindSig: toBase64Url(fastBlindSign(keyMap.get(out.kid)!, fromBase64Url(out.blindedMsg))),
    }));

  const fetchFn: typeof fetch = async (input, init) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith('/.well-known/mint-config.json')) {
      return Response.json(config);
    }
    if (url.endsWith('/v1/invites/info')) {
      const entry = invites.get(body.inviteCode);
      if (!entry) return Response.json({ valid: false, credits: 0, remainingUses: 0, expiresAt: null });
      return Response.json({
        valid: entry.remainingUses > 0,
        credits: entry.credits,
        remainingUses: entry.remainingUses,
        expiresAt: null,
      });
    }
    if (url.endsWith('/v1/invites/redeem')) {
      mintCalls++;
      const entry = invites.get(body.inviteCode);
      if (!entry || entry.remainingUses <= 0) {
        return Response.json({ error: 'Invite exhausted or invalid' }, { status: 400 });
      }
      entry.remainingUses -= 1;
      return Response.json({ signatures: signOutputs(body.outputs) });
    }
    if (url.endsWith('/v1/exchange')) {
      mintCalls++;
      for (const tok of body.inputs as BlindToken[]) {
        const key = keyMap.get(tok.kid)!;
        assert.equal(
          await suite.verify(key.publicKey, fromBase64Url(tok.sig), fromBase64Url(tok.msg)),
          true,
          `Expected valid mint input signature for ${tok.kid}`,
        );
        const tag = `${tok.kid}:${tok.msg}`;
        assert.equal(spentMintTokens.has(tag), false, 'Mint input double-spend rejected');
        spentMintTokens.add(tag);
      }
      return Response.json({ signatures: signOutputs(body.outputs) });
    }
    return new Response('Not Found', { status: 404 });
  };

  return {
    config,
    fetchFn,
    getMintCalls: () => mintCalls,
    verifier: new InMemoryBlindTokenVerifier(keyMap),
  };
}

type TestMint = Awaited<ReturnType<typeof createTestMint>>;

function makeGatewayRedeemer(mint: TestMint, ledger: InMemoryEntitlementLedger, ownerDid: string) {
  return async (blindTokens: readonly BlindToken[]) => {
    const check = await mint.verifier.validateTokens(blindTokens);
    if (!check.isValid) throw new Error(check.detail);
    const redeemed = ledger.redeemVerifiedTokens(ownerDid, check.verified);
    const status = ledger.getAccountStatus(ownerDid);
    return {
      redeemed: {
        ...redeemed,
        vmSeatExpiresAt: status.vmSeatExpiresAt,
        llmGrantedMicros: status.llmGrantedMicros,
      },
      status,
    };
  };
}

function createGate() {
  let entered!: () => void;
  let release!: () => void;
  const enteredPromise = new Promise<void>(resolve => {
    entered = resolve;
  });
  const releasePromise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { entered, enteredPromise, release, releasePromise };
}

function createHandoffFetch(
  mint: TestMint,
  options: {
    apiBase?: string;
    production?: boolean;
    beforePost?: () => Promise<void> | void;
    onDelete?: (
      id: string,
      body: { reclaimSecret: string },
      store: InMemoryStorageHandoffStore,
    ) => Promise<Response | undefined> | Response | undefined;
    beforeExchange?: () => Promise<void> | void;
  } = {},
) {
  const apiBase = options.apiBase ?? API_BASE;
  const store = new InMemoryStorageHandoffStore(
    options.production === undefined ? undefined : { production: options.production },
  );
  const handoffUrl = `${apiBase}/api/onboarding/storage-handoff`;
  const fetchFn: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === handoffUrl && init?.method === 'POST') {
      await options.beforePost?.();
      return Response.json(store.create(JSON.parse(String(init.body))), { status: 201 });
    }
    if (url.startsWith(`${handoffUrl}/`) && init?.method === 'DELETE') {
      const id = decodeURIComponent(url.slice(url.lastIndexOf('/') + 1));
      const body = JSON.parse(String(init.body)) as { reclaimSecret: string };
      const custom = await options.onDelete?.(id, body, store);
      if (custom) return custom;
      return Response.json(store.reclaim(id, body.reclaimSecret));
    }
    if (url.endsWith('/v1/exchange')) await options.beforeExchange?.();
    return mint.fetchFn(input, init);
  };
  return { store, fetchFn };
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
    assert.equal(planBriandAllocation(3, 'starter').creditsUsed, 0);

    const p10 = planBriandAllocation(10, 'starter');
    assert.deepEqual([p10.vmDaysAdded, p10.llmUsdAdded, p10.creditsUsed, p10.changeCredits], [30, 1, 8, 2]);

    const p24Starter = planBriandAllocation(24, 'starter');
    assert.deepEqual(
      [p24Starter.vmDaysAdded, p24Starter.llmUsdAdded, p24Starter.creditsUsed, p24Starter.changeCredits],
      [30, 5, 24, 0],
    );

    const p24Llm = planBriandAllocation(24, 'llm_only');
    assert.deepEqual([p24Llm.vmDaysAdded, p24Llm.llmUsdAdded, p24Llm.creditsUsed, p24Llm.changeCredits], [0, 6, 24, 0]);
  });

  it('performs real RSA blind claim + swap verified by BriandBlindTokenVerifier and combines saved change', async () => {
    const mint = await createTestMint();
    const ledger = new InMemoryEntitlementLedger();
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:alice123';
    const redeemOnGateway = makeGatewayRedeemer(mint, ledger, ownerDid);

    try {
      // 10-credit invite in starter mode -> 30d Workspace Pass (4cr) + $1 LLM (4cr) + 2cr change saved
      const r1 = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-10CR',
        mode: 'starter',
        mintUrl: MINT_URL,
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });
      assert.equal(r1.applied, true);
      assert.deepEqual([r1.claimedCredits, r1.vmDaysAdded, r1.llmUsdAdded, r1.changeCredits], [10, 30, 1, 2]);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 2);
      assert.equal(r1.status?.vmSeatActive, true);
      assert.equal(r1.status?.llmGrantedMicros, 1_000_000);

      // 2-credit invite in llm_only mode -> combines with saved 2cr change = 4cr -> +$1 LLM, 0 change left
      const r2 = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-2CR',
        mode: 'llm_only',
        mintUrl: MINT_URL,
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });
      assert.equal(r2.applied, true);
      assert.deepEqual([r2.claimedCredits, r2.vmDaysAdded, r2.llmUsdAdded, r2.changeCredits], [2, 0, 1, 0]);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 0);
      assert.equal(r2.status?.llmGrantedMicros, 2_000_000);
    } finally {
      ledger.close();
    }
  });

  it('preserves exchanged Briand tokens across transient gateway failures for one-click retry without hitting Mint again', async () => {
    const mint = await createTestMint();
    const ledger = new InMemoryEntitlementLedger();
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:bob456';

    try {
      await assert.rejects(
        () =>
          redeemInviteForBriand({
            ownerDid,
            inviteCode: 'ENBOX-24CR',
            mode: 'starter',
            mintUrl: MINT_URL,
            fetchFn: mint.fetchFn,
            storage,
            redeemOnGateway: async () => {
              throw new Error('Temporary 503 outage');
            },
          }),
        /Temporary 503 outage/,
      );

      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);
      const callsBeforeRetry = mint.getMintCalls();

      const recovered = await retryPendingBriandTokens({
        ownerDid,
        storage,
        redeemOnGateway: makeGatewayRedeemer(mint, ledger, ownerDid),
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

  it('plans Starter Pack 104 credits, splits 20cr via exact subset without double-peeling on retries, preserves unclaimed split until claimed, and migrates 84cr to Briand', async () => {
    const pack104 = planStarterPack(104, 2);
    assert.deepEqual(
      [
        pack104.storageBlocksPerNode,
        pack104.storageCredits,
        pack104.storageMbPerNode,
        pack104.briand.vmDaysAdded,
        pack104.briand.llmUsdAdded,
        pack104.briand.changeCredits,
      ],
      [10, 20, 500, 30, 20, 0],
    );

    const mint = await createTestMint();
    const ledger = new InMemoryEntitlementLedger();
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:starter104';
    const { store, fetchFn } = createHandoffFetch(mint, { production: true });

    try {
      const handoff = await prepareOnboardingStorageHandoff({
        inviteCode: 'ENBOX-STARTER104',
        apiBase: API_BASE,
        blindTokenEndpoints: 2,
        mintUrl: MINT_URL,
        storage,
        fetchFn,
      });
      assert.ok(handoff);
      const split = readStoredSplit(storage)!;

      // Exact subset [c16, c4] avoids extra /v1/exchange call (1 call for /v1/invites/redeem only).
      assert.equal(mint.getMintCalls(), 1);
      assert.equal(split.blocksPerEndpoint, 10);
      assert.equal(split.storageMbPerNode, 500);
      assert.equal(countMintTokenCredits(split.tokens, mint.config), 20);
      assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);
      assert.equal(hasStoredSplit(storage), true);

      // Repeating prepareOnboardingStorageHandoff must reuse the stored handoff without hitting Mint or re-peeling.
      const handoffRepeat = await prepareOnboardingStorageHandoff({
        inviteCode: 'ENBOX-STARTER104',
        apiBase: API_BASE,
        blindTokenEndpoints: 2,
        mintUrl: MINT_URL,
        storage,
        fetchFn,
      });
      assert.equal(mint.getMintCalls(), 1);
      assert.equal(handoffRepeat?.handoffId, handoff.handoffId);

      // Wallet claims the 20cr storage split remotely; reconciliation clears split & migrates 84cr to Briand.
      assert.ok((store.claim(handoff.handoffId)?.tokens.length ?? 0) >= 2);
      const reconciled = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
      assert.ok(reconciled.migratedCount > 0);
      assert.equal(reconciled.reclaim.claimed, true);
      assert.equal(getOnboardingMintTokens(storage).length, 0);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);
      assert.equal(hasStoredSplit(storage), false);

      const applied = await redeemInviteForBriand({
        ownerDid,
        mode: 'starter',
        mintUrl: MINT_URL,
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway: makeGatewayRedeemer(mint, ledger, ownerDid),
      });
      assert.equal(applied.applied, true);
      assert.deepEqual([applied.vmDaysAdded, applied.llmUsdAdded, applied.changeCredits], [30, 20, 0]);
      assert.equal(applied.status?.vmSeatActive, true);
      assert.equal(applied.status?.llmGrantedMicros, 20_000_000);
    } finally {
      ledger.close();
    }
  });

  it('splits non-subset-aligned onboarding credits via /v1/exchange and checks wallet origin allowlist', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const { fetchFn } = createHandoffFetch(mint, { production: true });

    // 36 cr decomposes into [c16, c16, c4]. Plan calls for 4 blocks/node = 8 cr (needs /v1/exchange).
    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-36CR',
      apiBase: API_BASE,
      blindTokenEndpoints: 2,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(handoff);
    const split = readStoredSplit(storage)!;
    assert.equal(split.blocksPerEndpoint, 4);
    assert.equal(countMintTokenCredits(split.tokens, mint.config), 8);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 28);
    assert.equal(mint.getMintCalls(), 2);

    assert.equal(isAllowedWalletOrigin('https://wallet.enbox.id'), true);
    assert.equal(isAllowedWalletOrigin('https://orange-enbox-wallet.pages.dev'), false);
    assert.equal(isAllowedWalletOrigin('https://evil.example'), false);
    assert.equal(isAllowedWalletOrigin(''), false);
  });

  it('prepares a gateway storage handoff for phone QR connect and reclaims unused credits when connecting an existing wallet', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const { store, fetchFn } = createHandoffFetch(mint, { production: true });

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: API_BASE,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(handoff);
    assert.equal(handoff.token, handoff.handoffId);
    assert.equal(hasStoredSplit(storage), true);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);
    assert.equal(store.peek(handoff.handoffId)?.credits, 20);

    // Repeating before expiry reuses the stored handoff without re-claiming the invite.
    const reused = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: API_BASE,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.equal(reused?.handoffId, handoff.handoffId);

    const ownerDid = 'did:dht:reclaim-starter';
    const { reclaim } = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
    assert.deepEqual([reclaim.reclaimed, reclaim.claimed, reclaim.restoredCredits], [true, false, 20]);
    assert.equal(hasStoredHandoff(storage), false);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 104);
  });

  it('does not restore storage credits after the wallet claims them remotely', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const localBase = 'http://127.0.0.1:8787';
    const { store, fetchFn } = createHandoffFetch(mint, { apiBase: localBase, production: false });

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: localBase,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(handoff);
    assert.ok(handoff.token.startsWith(`${handoff.handoffId}.`));
    assert.ok((store.claim(handoff.handoffId)?.tokens.length ?? 0) >= 2);

    const ownerDid = 'did:dht:claimed-remotely';
    const { reclaim } = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
    assert.deepEqual([reclaim.claimed, reclaim.reclaimed, reclaim.restoredCredits], [true, false, 0]);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);
  });

  it('prepares and reclaims ENBOX-2CR handoff cleanly even when 0 Briand credits remain', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const { store, fetchFn } = createHandoffFetch(mint, { production: true });

    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-2CR',
      apiBase: API_BASE,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(handoff);
    assert.equal(hasStoredSplit(storage), true);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 0);
    assert.equal(store.peek(handoff.handoffId)?.credits, 2);

    const ownerDid = 'did:dht:reclaim-2cr';
    const { reclaim } = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
    assert.deepEqual(
      [reclaim.reclaimed, reclaim.claimed, reclaim.unresolved, reclaim.restoredCredits],
      [true, false, false, 2],
    );
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 2);
  });

  it('preserves pending Briand tokens when a second invite is attempted, reconciles lost replies idempotently, and never discards ambiguous already-spent errors', async () => {
    const mint = await createTestMint();
    const ledger = new InMemoryEntitlementLedger();
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:pendingguard';
    const redeemOnGateway = makeGatewayRedeemer(mint, ledger, ownerDid);

    try {
      // 1. First 24-credit invite fails on gateway -> pending batch held.
      await assert.rejects(
        () =>
          redeemInviteForBriand({
            ownerDid,
            inviteCode: 'ENBOX-24CR',
            mode: 'starter',
            mintUrl: MINT_URL,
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

      // 2. Second invite MUST NOT overwrite pending batch or contact Mint.
      const blocked = await redeemInviteForBriand({
        ownerDid,
        inviteCode: 'ENBOX-10CR',
        mode: 'starter',
        mintUrl: MINT_URL,
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });
      assert.deepEqual([blocked.applied, blocked.pendingExisting, blocked.pendingCount], [false, true, 2]);
      assert.equal(mint.getMintCalls(), callsAfterFirst, 'Blocked second invite must not call Mint');
      assert.equal(getPendingBriandTokens(ownerDid, storage).length, 2);

      // 3. Lost reply: gateway commits first batch then network drops.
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

      // 4. Retry reconciles idempotently without double-crediting or hitting Mint.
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
        mintUrl: MINT_URL,
        fetchFn: mint.fetchFn,
        storage,
        redeemOnGateway,
      });
      assert.equal(second.applied, true);
      assert.deepEqual([second.llmUsdAdded, second.changeCredits], [2, 2]);
      assert.equal(second.status?.llmGrantedMicros, 7_000_000);

      // 6. Ambiguous generic TOKEN_ALREADY_SPENT surfaces error and retains pending tokens.
      const otherDid = 'did:dht:ambiguous';
      await assert.rejects(
        () =>
          redeemInviteForBriand({
            ownerDid: otherDid,
            inviteCode: 'ENBOX-36CR',
            mode: 'starter',
            mintUrl: MINT_URL,
            fetchFn: mint.fetchFn,
            storage,
            redeemOnGateway: async () => {
              throw Object.assign(new Error('Blind token has already been redeemed.'), {
                status: 409,
                code: 'TOKEN_ALREADY_SPENT',
              });
            },
          }),
        err => (err as { code?: string })?.code === 'TOKEN_ALREADY_SPENT',
      );
      assert.ok(getPendingBriandTokens(otherDid, storage).length >= 2, 'Ambiguous 409 must retain pending batch');
    } finally {
      ledger.close();
    }
  });

  it('retains unresolved handoff/split state across transient failures, missing gateway entries, invite edits, and wallet switches, and reconciles before migration', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const sessionStore = createMemoryStorage();
    let deleteBehavior: 'ok' | 'network-error' | 'missing' = 'network-error';

    const { fetchFn } = createHandoffFetch(mint, {
      production: true,
      onDelete: () => {
        if (deleteBehavior === 'network-error') throw new Error('Transient 503');
        if (deleteBehavior === 'missing') return Response.json({ found: false, reclaimed: false, claimed: false });
        return undefined;
      },
    });

    const handoff2 = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-2CR',
      apiBase: API_BASE,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(handoff2);
    setPendingInviteCode('ENBOX-OTHER-DRAFT', sessionStore);
    assert.equal(hasStoredSplit(storage), true, 'Editing invite text must not wipe zero-remainder split');
    assert.equal(hasUnresolvedOnboardingHandoff(storage), true);

    const rNet = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:ownerA', storage, fetchFn });
    assert.equal(rNet.reclaim.unresolved, true);
    assert.equal(hasStoredSplit(storage), true);
    assert.equal(hasUnresolvedOnboardingHandoff(storage), true);

    deleteBehavior = 'missing';
    const rMissing = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:ownerA', storage, fetchFn });
    assert.deepEqual([rMissing.reclaim.unresolved, rMissing.reclaim.reclaimed], [true, false]);
    assert.equal(getOnboardingMintTokens(storage).length, 0);
    assert.equal(hasStoredSplit(storage), true);

    deleteBehavior = 'ok';
    const rOther = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:ownerB', storage, fetchFn });
    assert.deepEqual([rOther.reclaim.unresolved, rOther.migratedCount], [true, 0]);
    assert.equal(getSavedMintChangeCredits('did:dht:ownerB', mint.config, storage), 0);

    const rOk = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:ownerA', storage, fetchFn });
    assert.deepEqual([rOk.reclaim.reclaimed, rOk.reclaim.unresolved, rOk.reclaim.restoredCredits], [true, false, 2]);
    assert.equal(getSavedMintChangeCredits('did:dht:ownerA', mint.config, storage), 2);
    assert.equal(hasStoredSplit(storage), false);
    assert.equal(hasUnresolvedOnboardingHandoff(storage), false);
  });

  it('prevents wallet A’s 20-credit storage split from moving to wallet B across a 503 reclaim and restores/settles cleanly for A', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    let failDelete = true;
    const { fetchFn } = createHandoffFetch(mint, {
      onDelete: () => (failDelete ? Response.json({ error: '503 gateway down' }, { status: 503 }) : undefined),
    });

    // 1. 104-credit starter invite splits 20cr to storage handoff + 84cr to onboarding pool
    const handoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: API_BASE,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(handoff);
    assert.equal(countMintTokenCredits(getOnboardingMintTokens(storage), mint.config), 84);

    // 2. Wallet A connects; first reclaim returns 503 -> A receives 84cr, 20cr split/handoff bound to A
    const aFirst = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:walletA', storage, fetchFn });
    assert.equal(aFirst.reclaim.unresolved, true);
    assert.equal(aFirst.reclaim.ownerMismatch, undefined);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint.config, storage), 84);
    assert.equal(getOnboardingMintTokens(storage).length, 0);

    // 3. Gateway returns; Wallet B cannot adopt A's bound split via prepare or reconcile
    failDelete = false;
    assert.equal(
      await prepareOnboardingStorageHandoff({ apiBase: API_BASE, mintUrl: MINT_URL, storage, fetchFn }),
      null,
      'Must never prepare a handoff from another wallet’s bound split',
    );
    const bConnect = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:walletB', storage, fetchFn });
    assert.deepEqual([bConnect.reclaim.ownerMismatch, bConnect.migratedCount], [true, 0]);
    assert.equal(getSavedMintChangeCredits('did:dht:walletB', mint.config, storage), 0);

    // 4. Wallet A returns -> unused 20cr split is restored directly to A (84 + 20 = 104cr), once!
    const aReturn = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:walletA', storage, fetchFn });
    assert.deepEqual([aReturn.reclaim.reclaimed, aReturn.reclaim.restoredCredits], [true, 20]);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint.config, storage), 104);
    assert.equal(getSavedMintChangeCredits('did:dht:walletB', mint.config, storage), 0);
    assert.equal(getOnboardingMintTokens(storage).length, 0);

    const aAgain = await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:walletA', storage, fetchFn });
    assert.equal(aAgain.reclaim.reclaimed, false);
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint.config, storage), 104);

    // 5. Claimed split: when wallet claimed the 20cr handoff before A's return, A keeps 84cr and 20cr is settled
    const mint2 = await createTestMint();
    const storage2 = createMemoryStorage();
    let failDelete2 = true;
    const { fetchFn: fetchFn2 } = createHandoffFetch(mint2, {
      onDelete: (id, _body, store) => {
        if (failDelete2) return Response.json({ error: '503' }, { status: 503 });
        store.claim(id);
        return undefined;
      },
    });
    await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: API_BASE,
      mintUrl: MINT_URL,
      storage: storage2,
      fetchFn: fetchFn2,
    });
    await reconcileAndMigrateOnboardingTokens({ ownerDid: 'did:dht:walletA', storage: storage2, fetchFn: fetchFn2 });
    failDelete2 = false;
    const aClaimed = await reconcileAndMigrateOnboardingTokens({
      ownerDid: 'did:dht:walletA',
      storage: storage2,
      fetchFn: fetchFn2,
    });
    assert.deepEqual(
      [aClaimed.reclaim.claimed, aClaimed.reclaim.reclaimed, aClaimed.reclaim.restoredCredits],
      [true, false, 0],
    );
    assert.equal(getSavedMintChangeCredits('did:dht:walletA', mint2.config, storage2), 84);

    // 6. Gateway-only retry with no invite and no saved change makes zero Mint network calls
    let mintConfigCalls = 0;
    const emptyNoOp = await redeemInviteForBriand({
      ownerDid: 'did:dht:empty',
      mode: 'starter',
      mintUrl: MINT_URL,
      storage: createMemoryStorage(),
      fetchFn: async () => {
        mintConfigCalls += 1;
        throw new Error('Should not call Mint');
      },
      redeemOnGateway: async () => {
        throw new Error('Should not call gateway');
      },
    });
    assert.deepEqual([emptyNoOp.applied, mintConfigCalls], [false, 0]);
  });

  it('retains pending batches on TOKEN_ALREADY_SPENT and TOKEN_EXPIRED and clears only the target owner via clearPendingBriandTokens', async () => {
    clearMintConfigCache();
    const storage = createMemoryStorage();
    const ownerA = 'did:dht:pending-clear-owner-a';
    const ownerB = 'did:dht:pending-clear-owner-b';

    const batchA: BlindToken[] = [
      { kid: 'briand:vm-seat-30d:2026-Q4', msg: 'msg-a-1', sig: 'sig-a-1' },
      { kid: 'briand:llm-usd5:2026-Q4', msg: 'msg-a-2', sig: 'sig-a-2' },
    ];
    const batchB: BlindToken[] = [
      { kid: 'briand:vm-seat-30d:2026-Q4', msg: 'msg-b-1', sig: 'sig-b-1' },
      { kid: 'briand:llm-usd5:2026-Q4', msg: 'msg-b-2', sig: 'sig-b-2' },
    ];
    storage.setItem(`briand:pending-briand-tokens:v1:${ownerA}`, JSON.stringify(batchA));
    storage.setItem(`briand:pending-briand-tokens:v1:${ownerB}`, JSON.stringify(batchB));

    // 1. Owner A hits TOKEN_ALREADY_SPENT -> server error propagates and tokens stay intact until explicitly cleared.
    await assert.rejects(
      () =>
        retryPendingBriandTokens({
          ownerDid: ownerA,
          storage,
          redeemOnGateway: async () => {
            throw Object.assign(new Error('already redeemed'), { code: 'TOKEN_ALREADY_SPENT', status: 409 });
          },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'TOKEN_ALREADY_SPENT',
    );
    assert.equal(getPendingBriandTokens(ownerA, storage).length, 2);

    // 2. Mismatched batch (including same-length replacement batch) is rejected without modifying storage.
    assert.equal(sameTokenBatch(batchA, batchA), true);
    assert.equal(sameTokenBatch(batchA, batchB), false);
    assert.equal(await clearPendingBriandTokens(ownerA, batchB, storage), false);
    assert.deepEqual(getPendingBriandTokens(ownerA, storage), batchA);
    assert.equal(await clearPendingBriandTokens(ownerA, [], storage), false);
    assert.deepEqual(getPendingBriandTokens(ownerA, storage), batchA);

    // 3. Exact matching batch clears only owner A without affecting owner B.
    assert.equal(await clearPendingBriandTokens(ownerA, batchA, storage), true);
    assert.equal(getPendingBriandTokens(ownerA, storage).length, 0);
    assert.deepEqual(getPendingBriandTokens(ownerB, storage), batchB);

    // 4. Stale clear against owner A after a same-length replacement batch B lands leaves batch B untouched.
    storage.setItem(`briand:pending-briand-tokens:v1:${ownerA}`, JSON.stringify(batchB));
    assert.equal(await clearPendingBriandTokens(ownerA, batchA, storage), false);
    assert.deepEqual(getPendingBriandTokens(ownerA, storage), batchB);
    assert.equal(await clearPendingBriandTokens(ownerA, batchB, storage), true);
    assert.equal(getPendingBriandTokens(ownerA, storage).length, 0);

    // 5. Owner B hits TOKEN_EXPIRED -> server error propagates, tokens remain until explicitly cleared.
    await assert.rejects(
      () =>
        retryPendingBriandTokens({
          ownerDid: ownerB,
          storage,
          redeemOnGateway: async () => {
            throw Object.assign(new Error('Token key expired'), { code: 'TOKEN_EXPIRED', status: 400 });
          },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'TOKEN_EXPIRED',
    );
    assert.equal(getPendingBriandTokens(ownerB, storage).length, 2);

    assert.equal(await clearPendingBriandTokens(ownerB, batchB, storage), true);
    assert.equal(getPendingBriandTokens(ownerB, storage).length, 0);
  });

  it('serializes overlapping owner exchange and onboarding split reconciliation so recovered storage credits are never erased', async () => {
    for (const order of ['exchange-first', 'reconcile-first', 'claimed-split'] as const) {
      const mint = await createTestMint();
      const ledger = new InMemoryEntitlementLedger();
      const storage = createMemoryStorage();
      const ownerDid = `did:dht:overlap-${order}`;
      let failDelete = true;
      let pauseExchange = order === 'exchange-first';
      const gate = createGate();

      try {
        const { fetchFn } = createHandoffFetch(mint, {
          onDelete: (id, _body, store) => {
            if (failDelete) return Response.json({ error: '503' }, { status: 503 });
            if (order === 'claimed-split') store.claim(id);
            return undefined;
          },
          beforeExchange: async () => {
            if (!pauseExchange) return;
            pauseExchange = false;
            gate.entered();
            await gate.releasePromise;
          },
        });
        const redeemOnGateway = makeGatewayRedeemer(mint, ledger, ownerDid);

        await prepareOnboardingStorageHandoff({
          inviteCode: 'ENBOX-STARTER104',
          apiBase: API_BASE,
          mintUrl: MINT_URL,
          storage,
          fetchFn,
        });
        const initial = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
        assert.equal(initial.reclaim.unresolved, true);
        assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);

        failDelete = false;
        const runExchange = () =>
          redeemInviteForBriand({ ownerDid, mode: 'starter', mintUrl: MINT_URL, storage, fetchFn, redeemOnGateway });
        const runReconcile = () => reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });

        let exchangeResult;
        if (order === 'exchange-first') {
          const exP = runExchange();
          await gate.enteredPromise;
          const recP = runReconcile();
          await new Promise(resolve => setTimeout(resolve, 25));
          gate.release();
          const [exRes, recRes] = await Promise.all([exP, recP]);
          exchangeResult = exRes;
          assert.deepEqual([recRes.reclaim.reclaimed, recRes.reclaim.restoredCredits], [true, 20]);
          assert.equal(
            getSavedMintChangeCredits(ownerDid, mint.config, storage),
            20,
            '20 reclaimed credits must survive overlapping 84cr exchange',
          );
        } else if (order === 'reconcile-first') {
          const [recRes, exRes] = await Promise.all([runReconcile(), runExchange()]);
          exchangeResult = exRes;
          assert.deepEqual([recRes.reclaim.reclaimed, recRes.reclaim.restoredCredits], [true, 20]);
        } else {
          const [exRes, recRes] = await Promise.all([runExchange(), runReconcile()]);
          exchangeResult = exRes;
          assert.deepEqual([recRes.reclaim.claimed, recRes.reclaim.reclaimed], [true, false]);
          assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 0);
        }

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

        const retry = await runReconcile();
        assert.equal(retry.reclaim.reclaimed, false);
        assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), remainingChange);
      } finally {
        ledger.close();
      }
    }
  });

  it('acquires owner lock before remote DELETE and recovers from a lost reclaim reply (#4)', async () => {
    const mint = await createTestMint();
    const ledger = new InMemoryEntitlementLedger();
    const storage = createMemoryStorage();
    const ownerDid = 'did:dht:finding-4-and-6';
    let failDeleteMode: '503' | 'lose-reply-once' | 'ok' = '503';
    let deleteStartedWhileExchangeHeld = false;
    let exchangeHoldingOwnerLock = false;
    let pauseExchange = true;
    const gate = createGate();

    try {
      const { fetchFn } = createHandoffFetch(mint, {
        onDelete: (id, body, store) => {
          if (exchangeHoldingOwnerLock) deleteStartedWhileExchangeHeld = true;
          if (failDeleteMode === '503') return Response.json({ error: '503' }, { status: 503 });
          const res = store.reclaim(id, body.reclaimSecret);
          if (failDeleteMode === 'lose-reply-once') {
            failDeleteMode = 'ok';
            throw new Error('Simulated lost reply / tab close after gateway reclaim');
          }
          return Response.json(res);
        },
        beforeExchange: async () => {
          if (!pauseExchange) return;
          pauseExchange = false;
          exchangeHoldingOwnerLock = true;
          gate.entered();
          await gate.releasePromise;
          exchangeHoldingOwnerLock = false;
        },
      });
      const redeemOnGateway = makeGatewayRedeemer(mint, ledger, ownerDid);

      await prepareOnboardingStorageHandoff({
        inviteCode: 'ENBOX-STARTER104',
        apiBase: API_BASE,
        mintUrl: MINT_URL,
        storage,
        fetchFn,
      });
      await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 84);

      failDeleteMode = 'lose-reply-once';
      const exPromise = redeemInviteForBriand({
        ownerDid,
        mode: 'starter',
        mintUrl: MINT_URL,
        storage,
        fetchFn,
        redeemOnGateway,
      });
      await gate.enteredPromise;
      const recLostPromise = reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(
        deleteStartedWhileExchangeHeld,
        false,
        'Reclaim must acquire owner lock BEFORE sending remote DELETE',
      );
      gate.release();
      const [exRes, recLost] = await Promise.all([exPromise, recLostPromise]);
      assert.equal(exRes.applied, true);
      assert.equal(recLost.reclaim.unresolved, true);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 0);

      // Retry after lost reply / tab close recovers the 20 credits from the grace window!
      const recRecovered = await reconcileAndMigrateOnboardingTokens({ ownerDid, storage, fetchFn });
      assert.deepEqual([recRecovered.reclaim.reclaimed, recRecovered.reclaim.restoredCredits], [true, 20]);
      assert.equal(getSavedMintChangeCredits(ownerDid, mint.config, storage), 20);
    } finally {
      ledger.close();
    }
  });

  it('merges existingSplit.tokens back into pool when re-splitting for a different blindTokenEndpoints count (conserving 100% of credits)', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();
    const { fetchFn } = createHandoffFetch(mint, { production: true });

    const h2 = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-STARTER104',
      apiBase: API_BASE,
      blindTokenEndpoints: 2,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(h2);
    assert.deepEqual(
      [
        countMintTokenCredits(readStoredSplit(storage)!.tokens, mint.config),
        countMintTokenCredits(getOnboardingMintTokens(storage), mint.config),
      ],
      [20, 84],
    );

    const expectedPlan3 = planStarterPack(104, 3, mint.config);
    const h3 = await prepareOnboardingStorageHandoff({
      apiBase: API_BASE,
      blindTokenEndpoints: 3,
      mintUrl: MINT_URL,
      storage,
      fetchFn,
    });
    assert.ok(h3);
    const split3Credits = countMintTokenCredits(readStoredSplit(storage)!.tokens, mint.config);
    const pool3Credits = countMintTokenCredits(getOnboardingMintTokens(storage), mint.config);
    assert.equal(split3Credits, expectedPlan3.storageCredits);
    assert.equal(pool3Credits, 104 - expectedPlan3.storageCredits);
    assert.equal(split3Credits + pool3Credits, 104, 'Total bearer credit value must be 100% conserved across re-split');

    // 2cr zero-remainder invite re-split for 1 node merges the 2cr split back instead of throwing
    const storage2 = createMemoryStorage();
    const h2cr = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-2CR',
      apiBase: API_BASE,
      blindTokenEndpoints: 2,
      mintUrl: MINT_URL,
      storage: storage2,
      fetchFn,
    });
    assert.ok(h2cr);
    assert.equal(countMintTokenCredits(readStoredSplit(storage2)!.tokens, mint.config), 2);
    assert.equal(getOnboardingMintTokens(storage2).length, 0);

    const h1Node = await prepareOnboardingStorageHandoff({
      apiBase: API_BASE,
      blindTokenEndpoints: 1,
      mintUrl: MINT_URL,
      storage: storage2,
      fetchFn,
    });
    assert.ok(h1Node);
    assert.equal(
      countMintTokenCredits(readStoredSplit(storage2)!.tokens, mint.config) +
        countMintTokenCredits(getOnboardingMintTokens(storage2), mint.config),
      2,
      'Zero-remainder split must conserve all 2 credits on re-split',
    );
  });

  it('enbox:check-starter-storage-credits never advertises another wallet’s boundOwnerDid split or handoff, and enbox:claim persists openerClaimed inside onboarding lock', async () => {
    const mint = await createTestMint();
    const storage = createMemoryStorage();

    storage.setItem(
      SPLIT_KEY,
      JSON.stringify({
        mintUrl: MINT_URL,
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
      const sendMsg = (data: Record<string, unknown>) => {
        for (const fn of listeners) {
          fn({ origin: 'https://wallet.enbox.id', source: fakeSource, data } as unknown as MessageEvent);
        }
      };

      const stopBound = createStarterStorageMessageListener({
        getInviteCode: () => 'ENBOX-STARTER104',
        getInviteCredits: () => 104,
        mintUrl: MINT_URL,
        storage,
        fetchFn: mint.fetchFn,
      });
      sendMsg({ type: 'enbox:check-starter-storage-credits', requestId: 'req-bound-split', blindTokenEndpoints: 2 });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(posted.length, 0, 'Bound split must not be advertised to another wallet');

      // Bound handoff alone (without split) also blocks advertisement
      storage.removeItem(SPLIT_KEY);
      storage.setItem(
        'briand:onboarding-handoff:v1',
        JSON.stringify({
          handoffId: 'h-bound',
          reclaimSecret: 'sec',
          apiBase: API_BASE,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          token: 'h-bound',
          boundOwnerDid: 'did:dht:walletA',
        }),
      );
      sendMsg({ type: 'enbox:check-starter-storage-credits', requestId: 'req-bound-handoff', blindTokenEndpoints: 2 });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(posted.length, 0, 'Bound handoff must not be advertised to another wallet');
      stopBound();

      // Overlapping enbox:claim-starter-storage-credits + reconcile serialized by enbox-mint:onboarding lock
      const claimStorage = createMemoryStorage();
      let pauseRedeem = true;
      const redeemGate = createGate();
      const gatedFetch: typeof fetch = async (input, init) => {
        if (String(input).endsWith('/v1/invites/redeem') && pauseRedeem) {
          pauseRedeem = false;
          redeemGate.entered();
          await redeemGate.releasePromise;
        }
        return mint.fetchFn(input, init);
      };

      const stopClaim = createStarterStorageMessageListener({
        getInviteCode: () => 'ENBOX-STARTER104',
        getInviteCredits: () => 104,
        mintUrl: MINT_URL,
        storage: claimStorage,
        fetchFn: gatedFetch,
      });
      sendMsg({ type: 'enbox:claim-starter-storage-credits', requestId: 'req-claim-lock', blindTokenEndpoints: 2 });
      await redeemGate.enteredPromise;

      const reconcilePromise = reconcileAndMigrateOnboardingTokens({
        ownerDid: 'did:dht:claim-race-owner',
        storage: claimStorage,
        fetchFn: gatedFetch,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      redeemGate.release();

      const reconciled = await reconcilePromise;
      stopClaim();
      assert.deepEqual([reconciled.reclaim.claimed, reconciled.reclaim.unresolved], [true, false]);
      assert.equal(getSavedMintChangeCredits('did:dht:claim-race-owner', mint.config, claimStorage), 84);
      assert.equal(
        posted.some(
          m => m.payload.type === 'enbox:starter-storage-credits' && m.payload.requestId === 'req-claim-lock',
        ),
        true,
      );

      // prepareOnboardingStorageHandoff also serializes under enbox-mint:onboarding lock with reconcile
      const handoffStorage = createMemoryStorage();
      const mintForHandoff = await createTestMint();
      let pausePost = true;
      const postGate = createGate();
      const { fetchFn: gatedHandoffFetch } = createHandoffFetch(mintForHandoff, {
        production: true,
        beforePost: async () => {
          if (!pausePost) return;
          pausePost = false;
          postGate.entered();
          await postGate.releasePromise;
        },
      });

      const prepPromise = prepareOnboardingStorageHandoff({
        inviteCode: 'ENBOX-STARTER104',
        apiBase: API_BASE,
        mintUrl: MINT_URL,
        storage: handoffStorage,
        fetchFn: gatedHandoffFetch,
      });
      await postGate.enteredPromise;

      const recAfterPrepPromise = reconcileAndMigrateOnboardingTokens({
        ownerDid: 'did:dht:handoff-lock-owner',
        storage: handoffStorage,
        fetchFn: gatedHandoffFetch,
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      postGate.release();

      const [prepared, recAfterPrep] = await Promise.all([prepPromise, recAfterPrepPromise]);
      assert.ok(prepared);
      assert.deepEqual([recAfterPrep.reclaim.reclaimed, recAfterPrep.reclaim.restoredCredits], [true, 20]);
      assert.equal(getSavedMintChangeCredits('did:dht:handoff-lock-owner', mintForHandoff.config, handoffStorage), 104);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
