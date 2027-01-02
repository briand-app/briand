import assert from 'node:assert/strict';
import { constants, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import { describe, it } from 'node:test';
import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { fromBase64Url, toBase64Url } from '@briand/shared/capability-contract';
import {
  attachStorageHandoffListener,
  checkInviteCode,
  clearMintConfigCache,
  clearPendingAiRedeem,
  createStorageHandoff,
  fetchMintConfig,
  getPendingAiRedeem,
  hasPendingBriandReplay,
  PENDING_AI_REDEEM_KEY,
  REDEEM_REPLAY_TTL_MS,
  redeemBriandPlan,
  setPendingAiRedeem,
  type BlindIssuerJwk,
  type MintConfigDocument,
  type StorageLike,
} from '@briand/web/mint-client';

function makeMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: key => {
      map.delete(key);
    },
  };
}

async function createTestIssuer() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey: KeyObject = createPrivateKey({ key: privJwk as any, format: 'jwk' });
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const kid = 'briand:plan-13w:2027-Q1';
  const jwk: BlindIssuerJwk = {
    kty: 'RSA',
    n: pubJwk.n!,
    e: pubJwk.e!,
    alg: 'PS384',
    use: 'sig',
    kid,
    aud: 'briand',
    unit: 'plan-13w',
    epoch: '2027-Q1',
    notAfter: future,
    redeemBefore: future,
    active: true,
  };
  const config: MintConfigDocument = {
    version: 2,
    issuer: 'https://mint.enbox.id',
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    units: [{ aud: 'briand', unit: 'plan-13w', description: '13-week Briand AI Plan' }],
    currentEpoch: '2027-Q1',
    keys: [jwk],
    issuedAt: '2027-01-01T00:00:00.000Z',
  };
  const blindSign = (blindedMsgB64u: string) => {
    const blinded = Buffer.from(fromBase64Url(blindedMsgB64u));
    const signed = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, blinded);
    return toBase64Url(new Uint8Array(signed));
  };
  const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });
  return { kid, jwk, config, publicKey: pair.publicKey, blindSign, suite };
}

describe('v2 mint client (@briand/web/mint-client)', () => {
  it('validates Mint v2 config and rejects legacy version 1 configs', async () => {
    clearMintConfigCache();
    const issuer = await createTestIssuer();
    const config = await fetchMintConfig({
      mintUrl: 'https://mint.test',
      fetchFn: async () => new Response(JSON.stringify(issuer.config), { status: 200 }),
    });
    assert.equal(config.version, 2);
    assert.equal(config.keys[0]?.kid, issuer.kid);

    clearMintConfigCache();
    await assert.rejects(
      fetchMintConfig({
        mintUrl: 'https://mint.legacy.test',
        fetchFn: async () => new Response(JSON.stringify({ version: 1, keys: [] }), { status: 200 }),
      }),
      /Unsupported mint configuration version/,
    );
  });

  it('checks invites via POST /v1/invites/check with typed scopes', async () => {
    let seenUrl = '';
    let seenBody: unknown;
    const result = await checkInviteCode(' ENBOX-EARLY-1 ', {
      mintUrl: 'https://mint.test',
      fetchFn: async (input, init) => {
        seenUrl = String(input);
        seenBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({
            valid: true,
            template: 'briand-early-access',
            expiresAt: null,
            scopes: {
              storage: { remainingUses: 1, grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }] },
              briand: { remainingUses: 1, grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }] },
            },
          }),
          { status: 200 },
        );
      },
    });
    assert.equal(seenUrl, 'https://mint.test/v1/invites/check');
    assert.deepEqual(seenBody, { code: 'ENBOX-EARLY-1' });
    assert.equal(result.valid, true);
    assert.equal(result.scopes.briand?.remainingUses, 1);
    assert.equal(result.scopes.storage?.remainingUses, 1);
  });

  it('redeems briand:plan-13w with RSABSSA unblinding, persists briand:pending-ai-redeem, and replays fixed 10m requestId on retry', async () => {
    clearMintConfigCache();
    const issuer = await createTestIssuer();
    const storage = makeMemoryStorage();
    let nowMs = Date.parse('2027-01-02T00:00:00.000Z');
    const idempotencyReceipts = new Map<string, { kid: string; blindSig: string }>();
    const seenRequests: Array<{ code: string; scope: string; requestId: string; blindedMsg: string }> = [];
    let failFirstRedeem = true;

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(issuer.config), { status: 200 });
      }
      if (url.endsWith('/v1/invites/redeem')) {
        const body = JSON.parse(String(init?.body)) as {
          code: string;
          scope: string;
          requestId: string;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        seenRequests.push({
          code: body.code,
          scope: body.scope,
          requestId: body.requestId,
          blindedMsg: body.outputs[0]!.blindedMsg,
        });
        // Simulate Mint signing & caching idempotency receipt even if response drops with 503.
        let sig = idempotencyReceipts.get(body.requestId);
        if (!sig) {
          sig = { kid: body.outputs[0]!.kid, blindSig: issuer.blindSign(body.outputs[0]!.blindedMsg) };
          idempotencyReceipts.set(body.requestId, sig);
        }
        if (failFirstRedeem) {
          failFirstRedeem = false;
          return new Response(JSON.stringify({ error: 'Upstream timeout' }), { status: 503 });
        }
        return new Response(JSON.stringify({ epoch: '2027-Q1', scope: 'briand', signatures: [sig] }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    await assert.rejects(
      redeemBriandPlan('ENBOX-RETRY-1', { mintUrl: 'https://mint.test', fetchFn, storage, now: () => nowMs }),
      /Upstream timeout/,
    );
    assert.equal(getPendingAiRedeem(storage), null);

    // Retry 5 minutes later -> MUST reuse exact requestId & blindedMsg and produce valid unblinded signature!
    nowMs += 5 * 60_000;
    const token = await redeemBriandPlan('ENBOX-RETRY-1', {
      mintUrl: 'https://mint.test',
      fetchFn,
      storage,
      now: () => nowMs,
    });
    assert.equal(seenRequests.length, 2);
    assert.equal(seenRequests[0]!.scope, 'briand');
    assert.equal(seenRequests[1]!.requestId, seenRequests[0]!.requestId);
    assert.equal(seenRequests[1]!.blindedMsg, seenRequests[0]!.blindedMsg);

    const verified = await issuer.suite.verify(issuer.publicKey, fromBase64Url(token.sig), fromBase64Url(token.msg));
    assert.equal(verified, true);
    assert.deepEqual(getPendingAiRedeem(storage), token);
    assert.equal(storage.map.has(PENDING_AI_REDEEM_KEY), true);
    clearPendingAiRedeem(storage);
    assert.equal(getPendingAiRedeem(storage), null);

    // Fixed 10m replay window expires after REDEEM_REPLAY_TTL_MS -> fresh requestId generated on a new failed attempt.
    failFirstRedeem = true;
    await assert.rejects(
      redeemBriandPlan('ENBOX-EXPIRE-WINDOW', { mintUrl: 'https://mint.test', fetchFn, storage, now: () => nowMs }),
    );
    const reqBeforeExpiry = seenRequests.at(-1)!.requestId;
    nowMs += REDEEM_REPLAY_TTL_MS + 1;
    await redeemBriandPlan('ENBOX-EXPIRE-WINDOW', { mintUrl: 'https://mint.test', fetchFn, storage, now: () => nowMs });
    assert.notEqual(seenRequests.at(-1)!.requestId, reqBeforeExpiry);
  });

  it('creates storage handoffs and returns null cleanly on 409 ScopeUnavailable', async () => {
    const handoff = await createStorageHandoff('ENBOX-EARLY-1', {
      mintUrl: 'https://mint.test',
      fetchFn: async (_input, init) => {
        assert.deepEqual(JSON.parse(String(init?.body)), { code: 'ENBOX-EARLY-1', scope: 'storage' });
        return new Response(
          JSON.stringify({
            handoffId: 'hoff_1234567890abcdefghij',
            expiresAt: '2027-01-02T00:15:00.000Z',
            grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }],
          }),
          { status: 200 },
        );
      },
    });
    assert.equal(handoff?.handoffId, 'hoff_1234567890abcdefghij');

    const aiOnly = await createStorageHandoff('ENBOX-AI-ONLY', {
      mintUrl: 'https://mint.test',
      fetchFn: async () => new Response(JSON.stringify({ code: 'ScopeUnavailable' }), { status: 409 }),
    });
    assert.equal(aiOnly, null);
  });

  it('attachStorageHandoffListener replies only to exact wallet origin and matching event type', () => {
    const listeners = new Map<string, (ev: any) => void>();
    const origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: (ev: any) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    };
    try {
      const detach = attachStorageHandoffListener('https://wallet.enbox.id/storage', () => 'hoff_abc123');
      const onMessage = listeners.get('message');
      assert.ok(onMessage);

      const replies: Array<{ payload: unknown; origin: string }> = [];
      const source = { postMessage: (payload: unknown, origin: string) => replies.push({ payload, origin }) };

      // Untrusted origin -> ignored
      onMessage({ origin: 'https://evil.example', data: { type: 'enbox:get-storage-handoff' }, source });
      // Wrong message type -> ignored
      onMessage({ origin: 'https://wallet.enbox.id', data: { type: 'other' }, source });
      // Trusted wallet origin + exact type -> replies with handoffId only
      onMessage({ origin: 'https://wallet.enbox.id', data: { type: 'enbox:get-storage-handoff' }, source });

      assert.deepEqual(replies, [
        { payload: { type: 'enbox:storage-handoff', handoffId: 'hoff_abc123' }, origin: 'https://wallet.enbox.id' },
      ]);
      detach();
      assert.equal(listeners.size, 0);
    } finally {
      (globalThis as { window?: unknown }).window = origWindow;
    }
  });

  it('clears replay on InvalidOutputKey, keeps replay on 429 and storage failure, and exposes hasPendingBriandReplay', async () => {
    clearMintConfigCache();
    const issuer = await createTestIssuer();
    const baseStorage = makeMemoryStorage();
    let failPendingSave = true;
    const storage: StorageLike = {
      getItem: key => baseStorage.getItem(key),
      removeItem: key => baseStorage.removeItem(key),
      setItem: (key, value) => {
        if (key === PENDING_AI_REDEEM_KEY && failPendingSave) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        }
        baseStorage.setItem(key, value);
      },
    };
    const nowMs = Date.parse('2027-01-02T00:00:00.000Z');
    let phase: 'invalid-key' | 'rate-limit' | 'ok' | 'exhausted' = 'invalid-key';
    const requestIds: string[] = [];
    let configFetches = 0;

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith('/.well-known/mint-config.json')) {
        configFetches += 1;
        return new Response(JSON.stringify(issuer.config), { status: 200 });
      }
      const body = JSON.parse(String(init?.body)) as {
        requestId: string;
        outputs: Array<{ kid: string; blindedMsg: string }>;
      };
      requestIds.push(body.requestId);
      if (phase === 'invalid-key') {
        return new Response(JSON.stringify({ code: 'InvalidOutputKey' }), { status: 400 });
      }
      if (phase === 'rate-limit') {
        return new Response(JSON.stringify({ code: 'RateLimited' }), { status: 429 });
      }
      if (phase === 'exhausted') {
        return new Response(JSON.stringify({ code: 'ScopeExhausted' }), { status: 409 });
      }
      const out = body.outputs[0]!;
      return new Response(
        JSON.stringify({
          epoch: '2027-Q1',
          scope: 'briand',
          signatures: [{ kid: out.kid, blindSig: issuer.blindSign(out.blindedMsg) }],
        }),
        { status: 200 },
      );
    };

    const opts = { mintUrl: 'https://mint.test', fetchFn, storage, now: () => nowMs };
    assert.equal(await hasPendingBriandReplay('ENBOX-ROLL', opts), false);

    // 400 InvalidOutputKey MUST clear the replay slot and invalidate mint config cache so quarter rollover retries cleanly.
    await assert.rejects(redeemBriandPlan('ENBOX-ROLL', opts), /InvalidOutputKey/);
    assert.equal(await hasPendingBriandReplay(' ENBOX-ROLL ', opts), false);

    // 429 RateLimited MUST keep the replay slot (reuses same requestId on retry after fresh blind).
    phase = 'rate-limit';
    await assert.rejects(redeemBriandPlan('ENBOX-ROLL', opts), /RateLimited/);
    assert.equal(configFetches, 2);
    assert.notEqual(requestIds[1], requestIds[0]);
    assert.equal(await hasPendingBriandReplay(' ENBOX-ROLL ', opts), true);

    // Succeeding Mint response when localStorage.setItem throws on PENDING_AI_REDEEM_KEY MUST keep replay slot!
    phase = 'ok';
    const token = await redeemBriandPlan('ENBOX-ROLL', opts);
    assert.equal(requestIds[2], requestIds[1]);
    assert.equal(getPendingAiRedeem(storage), null);
    assert.equal(await hasPendingBriandReplay('ENBOX-ROLL', opts), true);

    // Once storage is writable again, replay succeeds, saves pending token, and clears replay slot.
    failPendingSave = false;
    const replayed = await redeemBriandPlan('ENBOX-ROLL', opts);
    assert.equal(requestIds[3], requestIds[1]);
    assert.deepEqual(replayed, token);
    assert.deepEqual(getPendingAiRedeem(storage), token);
    assert.equal(await hasPendingBriandReplay('ENBOX-ROLL', opts), false);

    // Regular 4xx (ScopeExhausted) still clears the replay slot.
    phase = 'exhausted';
    await assert.rejects(redeemBriandPlan('ENBOX-USED', opts), /ScopeExhausted/);
    assert.equal(await hasPendingBriandReplay('ENBOX-USED', opts), false);
  });

  it('keys briand:pending-ai-redeem by ownerDid and isolates Alice -> Bob redeem -> Alice return', async () => {
    clearMintConfigCache();
    const issuer = await createTestIssuer();
    const storage = makeMemoryStorage();
    const fetchFn: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/.well-known/mint-config.json')) {
        return new Response(JSON.stringify(issuer.config), { status: 200 });
      }
      const out = JSON.parse(String(init?.body)).outputs[0] as { kid: string; blindedMsg: string };
      return new Response(
        JSON.stringify({ signatures: [{ kid: out.kid, blindSig: issuer.blindSign(out.blindedMsg) }] }),
        { status: 200 },
      );
    };

    const aliceToken = await redeemBriandPlan('ENBOX-ALICE', {
      mintUrl: 'https://mint.test',
      fetchFn,
      storage,
      ownerDid: 'did:dht:alice',
    });
    assert.equal(storage.map.has(`${PENDING_AI_REDEEM_KEY}:did:dht:alice`), true);
    assert.equal(storage.map.has(PENDING_AI_REDEEM_KEY), false);
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:alice'), { ...aliceToken, ownerDid: 'did:dht:alice' });
    assert.equal(getPendingAiRedeem(storage, 'did:dht:bob'), null);

    // Bob redeems his own invite on the same browser -> uses did:dht:bob key without overwriting Alice's slot!
    const bobToken = await redeemBriandPlan('ENBOX-BOB', {
      mintUrl: 'https://mint.test',
      fetchFn,
      storage,
      ownerDid: 'did:dht:bob',
    });
    assert.notEqual(bobToken.msg, aliceToken.msg);
    assert.equal(storage.map.has(`${PENDING_AI_REDEEM_KEY}:did:dht:bob`), true);
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:bob'), { ...bobToken, ownerDid: 'did:dht:bob' });
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:alice'), { ...aliceToken, ownerDid: 'did:dht:alice' });

    // Clearing as Bob removes ONLY Bob's pending token and leaves Alice's intact.
    clearPendingAiRedeem(storage, 'did:dht:bob');
    assert.equal(getPendingAiRedeem(storage, 'did:dht:bob'), null);
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:alice'), { ...aliceToken, ownerDid: 'did:dht:alice' });

    // Clearing as Alice removes Alice's token.
    clearPendingAiRedeem(storage, 'did:dht:alice');
    assert.equal(getPendingAiRedeem(storage, 'did:dht:alice'), null);

    // Unbound pre-sign-in tokens fall back to whichever owner signs in first and migrate to ownerDid key when bound.
    assert.equal(setPendingAiRedeem(aliceToken, storage), true);
    assert.equal(storage.map.has(PENDING_AI_REDEEM_KEY), true);
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:bob'), aliceToken);
    assert.equal(setPendingAiRedeem({ ...aliceToken, ownerDid: 'did:dht:bob' }, storage), true);
    assert.equal(storage.map.has(PENDING_AI_REDEEM_KEY), false);
    assert.equal(getPendingAiRedeem(storage, 'did:dht:alice'), null);
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:bob'), { ...aliceToken, ownerDid: 'did:dht:bob' });
    clearPendingAiRedeem(storage, 'did:dht:bob');

    // Legacy owner-bound record in the base key remains readable/clearable only by its owner.
    storage.setItem(PENDING_AI_REDEEM_KEY, JSON.stringify({ ...aliceToken, ownerDid: 'did:dht:alice' }));
    assert.equal(getPendingAiRedeem(storage, 'did:dht:bob'), null);
    clearPendingAiRedeem(storage, 'did:dht:bob');
    assert.deepEqual(getPendingAiRedeem(storage, 'did:dht:alice'), { ...aliceToken, ownerDid: 'did:dht:alice' });
    clearPendingAiRedeem(storage, 'did:dht:alice');
    assert.equal(storage.map.has(PENDING_AI_REDEEM_KEY), false);
  });
});
