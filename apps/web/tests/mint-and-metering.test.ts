import assert from 'node:assert/strict';
import { constants, createHash, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import module from 'node:module';
import { describe, it } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { createElement } = React;
(globalThis as Record<string, unknown>).React = React;

import { RSABSSA } from '@cloudflare/blindrsa-ts';
import type { AccountPlanOverview } from '@briand/shared/account-overview';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import {
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  mediaQuoteImpactKey,
  quoteExternalMedia,
} from '@briand/shared/external-media';
import { ApiError } from '../src/api';
import {
  buildMediaApprovalSubmitPayload,
  formatMediaImpactSummary,
  initMediaApprovalCardState,
} from '../src/chat/media-helpers';
import { errorText, isEntitlementErrorCode } from '../src/error-text';
import {
  DEFAULT_PUBLIC_API_ORIGIN,
  PENDING_AI_REDEEM_KEY,
  PENDING_STORAGE_HANDOFF_KEY,
  PREPARED_BLIND_STATE_KEY,
  clearMintConfigCache,
  fromBase64Url,
  getPendingAiRedeem,
  getPendingStorageHandoff,
  prepareOnboardingStorageHandoff,
  redeemInviteForAccount,
  redeemTypedInvite,
  summarizeInviteGrants,
  toBase64Url,
  verifyGrantsHaveActiveKeys,
  type BlindIssuerJwk,
  type MintConfigDocument,
  type MintGrantSpec,
  type StorageLike,
} from '../src/mint';
import {
  PENDING_HOLD_BACKOFF_MS,
  RECOVERY_DEADLINE_BUFFER_MS,
  USAGE_STALE_WINDOW_MS,
  computeNextRecoveryDeadlineMs,
  computeRecoveryTimerDelayMs,
  hasPendingHoldState,
  nextPendingHoldDelayMs,
  shouldRefreshOnFocus,
} from '../src/shell/useAccountUsage';
import {
  bucketMeterTone,
  formatBucketSubtitle,
  formatResetCountdown,
  formatStorageEstimate,
} from '../src/shell/usage-copy';

if (typeof (module as { registerHooks?: unknown }).registerHooks === 'function') {
  (
    module as unknown as {
      registerHooks(hooks: {
        load(
          url: string,
          context: Record<string, unknown>,
          nextLoad: (url: string, context: Record<string, unknown>) => unknown,
        ): unknown;
      }): void;
    }
  ).registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.css')) {
        return { format: 'module', shortCircuit: true, source: 'export default {};' };
      }
      return nextLoad(url, context);
    },
  });
}

const { default: MediaApprovalCard } = await import('../src/chat/MediaApprovalCard');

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

const ALL_SPECS: ReadonlyArray<{ aud: string; unit: string }> = [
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

async function makeEpochKeys(epoch: string) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey = createPrivateKey({ key: privJwk as never, format: 'jwk' });
  const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const map = new Map<string, { jwk: BlindIssuerJwk; privateKey: KeyObject; publicKey: CryptoKey }>();
  for (const spec of ALL_SPECS) {
    const kid = `${spec.aud}:${spec.unit}:${epoch}`;
    map.set(kid, {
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
        active: true,
      },
      privateKey,
      publicKey: pair.publicKey,
    });
  }
  return map;
}

function blindSign(privateKey: KeyObject, blindedMsgB64u: string): string {
  const bytes = Buffer.from(fromBase64Url(blindedMsgB64u));
  const sig = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, bytes);
  return toBase64Url(new Uint8Array(sig));
}

function makePlan(overrides: Partial<AccountPlanOverview> = {}): AccountPlanOverview {
  const resetsAt = '2027-01-08T12:00:00.000Z';
  const aiExpiresAt = '2027-04-02T12:00:00.000Z';
  const baseBucket = {
    percentUsed: 20,
    admissionState: 'available' as const,
    hasPendingHold: false,
    resetsAt,
    isFinalWeek: false,
  };
  return {
    label: 'Early Access',
    aiActive: true,
    aiExpiresAt,
    weeksRemaining: 12,
    totalWeeks: 13,
    currentWeek: 2,
    cycleResetsAt: resetsAt,
    isFinalWeek: false,
    buckets: {
      privateAi: { ...baseBucket },
      imageGen: { ...baseBucket },
      videoGen: { ...baseBucket },
    },
    mediaImpactPct: {
      'image:google/gemini-nano-banana-3': { estPct: 2, maxPct: 2 },
      'video:google/veo-3.1-lite:720p:6:audio': { estPct: 4, maxPct: 6 },
    },
    ...overrides,
  };
}

describe('Mint v2 1-RT typed blind redemption, PreparedBlindState retry & quarter-rollover retry', () => {
  it('defaults public API origin strictly to https://private-api.briand.app', () => {
    assert.equal(DEFAULT_PUBLIC_API_ORIGIN, 'https://private-api.briand.app');
  });

  it('rejects pre-consumption when any grant lacks an active key in mint-config.json', async () => {
    clearMintConfigCache();
    const keys = await makeEpochKeys('2027-Q1');
    const partialKeys = [...keys.values()].filter(k => k.jwk.aud !== 'briand').map(k => k.jwk);
    const config: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...ALL_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: partialKeys,
    };
    assert.throws(
      () => verifyGrantsHaveActiveKeys(TEMPLATES['briand-early-access']!.grants, config),
      /no active signing key for briand:plan-13w/i,
    );
  });

  it('handles all 3 templates (briand-early-access, briand-ai-13w, dwn-storage-1gb-1yr) cleanly in 1 RT', async () => {
    clearMintConfigCache();
    const keys = await makeEpochKeys('2027-Q1');
    const config: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...ALL_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: [...keys.values()].map(k => k.jwk),
    };
    const suite = RSABSSA.SHA384.PSS.Randomized({ supportsRSARAW: false });

    const makeFetch =
      (templateId: string): typeof fetch =>
      async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          const tpl = TEMPLATES[templateId]!;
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
          return new Response(
            JSON.stringify({
              signatures: body.outputs.map(o => ({
                kid: o.kid,
                blindSig: blindSign(keys.get(o.kid)!.privateKey, o.blindedMsg),
              })),
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/api/onboarding/storage-handoff')) {
          return new Response(
            JSON.stringify({
              handoffId: 'handoff_0123456789ab',
              reclaimSecret: 's',
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
            }),
            { status: 201 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

    // 1. briand-early-access: 4 DWN + 1 AI token
    const s1 = createMemoryStorage();
    const h1 = await prepareOnboardingStorageHandoff({
      inviteCode: 'CODE-EA',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage: s1,
      fetchFn: makeFetch('briand-early-access'),
    });
    assert.ok(h1);
    assert.equal(h1.tokens.length, 4);
    assert.ok(getPendingAiRedeem(undefined, s1));
    assert.equal(s1.getItem(PREPARED_BLIND_STATE_KEY), null);
    for (const tok of [...h1.tokens, getPendingAiRedeem(undefined, s1)!.token]) {
      assert.equal(
        await suite.verify(keys.get(tok.kid)!.publicKey, fromBase64Url(tok.sig), fromBase64Url(tok.msg)),
        true,
      );
    }

    // 2. briand-ai-13w: 1 AI token only, bypasses storage-handoff completely
    const s2 = createMemoryStorage();
    const h2 = await prepareOnboardingStorageHandoff({
      inviteCode: 'CODE-AI',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage: s2,
      fetchFn: makeFetch('briand-ai-13w'),
    });
    assert.equal(h2, null);
    assert.equal(getPendingStorageHandoff(undefined, s2), null);
    assert.equal(getPendingAiRedeem(undefined, s2)?.token.kid, 'briand:plan-13w:2027-Q1');

    // 3. dwn-storage-1gb-1yr: 4 DWN tokens only, zero AI redeem calls
    const s3 = createMemoryStorage();
    let aiGatewayCalls = 0;
    const r3 = await redeemInviteForAccount({
      ownerDid: 'did:dht:user',
      inviteCode: 'CODE-DWN',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage: s3,
      fetchFn: makeFetch('dwn-storage-1gb-1yr'),
      redeemOnGateway: async () => {
        aiGatewayCalls += 1;
        throw new Error('Must not redeem AI for storage-only invite');
      },
    });
    assert.equal(aiGatewayCalls, 0);
    assert.equal(r3.appliedAi, false);
    assert.equal(r3.storageHandoff?.tokens.length, 4);
    assert.ok(r3.walletClaimUrl?.includes('/settings/storage?st=handoff_0123456789ab'));
    assert.ok(s3.getItem(PENDING_STORAGE_HANDOFF_KEY));
    assert.equal(s3.getItem(PENDING_AI_REDEEM_KEY), null);

    // Dollar-free, credit-free grant summaries
    const summary = summarizeInviteGrants(TEMPLATES['briand-early-access']!.grants);
    assert.equal(summary.hasDwnStorage, true);
    assert.equal(summary.hasAiPlan, true);
    assert.doesNotMatch(summary.items.join(' '), /\$\d|credits/i);
  });

  it('persists PreparedBlindState before /redeem, replays identical outputs on retry, and surfaces reissue message after 5m receipt expiry', async () => {
    clearMintConfigCache();
    const keys = await makeEpochKeys('2027-Q1');
    const config: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...ALL_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: [...keys.values()].map(k => k.jwk),
    };

    // Case 1: Retry hits 5m redeemIdempotency with identical outputs
    const s1 = createMemoryStorage();
    const seenOutputs: string[] = [];
    const receipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
    let calls = 0;

    const retryFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const tpl = TEMPLATES['briand-ai-13w']!;
        return new Response(
          JSON.stringify({
            valid: calls === 0,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: calls === 0 ? 1 : 0,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        calls += 1;
        const body = JSON.parse(String(init?.body)) as {
          inviteCode: string;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        const serialized = JSON.stringify(body.outputs);
        seenOutputs.push(serialized);
        const receiptKey = createHash('sha256').update(`redeem:${body.inviteCode}:${serialized}`).digest('hex');
        if (!receipts.has(receiptKey)) {
          receipts.set(
            receiptKey,
            body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(keys.get(o.kid)!.privateKey, o.blindedMsg) })),
          );
        }
        if (calls === 1) {
          return new Response(JSON.stringify({ error: 'Temporary gateway blip' }), { status: 503 });
        }
        return new Response(JSON.stringify({ signatures: receipts.get(receiptKey) }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await assert.rejects(() => redeemTypedInvite({ inviteCode: 'ENBOX-IDEMP-1', storage: s1, fetchFn: retryFetch }));
    assert.ok(s1.getItem(PREPARED_BLIND_STATE_KEY), 'inv must remain stored while retry is pending');
    const ok = await redeemTypedInvite({ inviteCode: 'ENBOX-IDEMP-1', storage: s1, fetchFn: retryFetch });
    assert.equal(ok.aiTokens.length, 1);
    assert.equal(seenOutputs[0], seenOutputs[1]);
    assert.equal(s1.getItem(PREPARED_BLIND_STATE_KEY), null, 'inv must be wiped once tokens are unblinded');

    // Case 2: Retry AFTER 5m receipt expires (Mint returns 409 InviteExhausted) -> clear reissue/support message & wipe inv
    const s2 = createMemoryStorage();
    let expiredAttempt = 0;
    const expiredReceiptFetch: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const tpl = TEMPLATES['briand-ai-13w']!;
        return new Response(
          JSON.stringify({
            valid: expiredAttempt === 0,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: expiredAttempt === 0 ? 1 : 0,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        expiredAttempt += 1;
        if (expiredAttempt === 1) throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify({ code: 'InviteExhausted', message: 'Already redeemed' }), { status: 409 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await assert.rejects(() =>
      redeemTypedInvite({ inviteCode: 'ENBOX-EXP-1', storage: s2, fetchFn: expiredReceiptFetch }),
    );
    await assert.rejects(
      () => redeemTypedInvite({ inviteCode: 'ENBOX-EXP-1', storage: s2, fetchFn: expiredReceiptFetch }),
      err => {
        assert.match((err as Error).message, /5-minute recovery window has expired/i);
        assert.match((err as Error).message, /Support ID/i);
        return true;
      },
    );
    assert.equal(s2.getItem(PREPARED_BLIND_STATE_KEY), null);
  });

  it('refetches mint-config.json with cache: no-store and re-blinds once on 400 InvalidOutputKey at quarter rollover', async () => {
    clearMintConfigCache();
    const q1 = await makeEpochKeys('2027-Q1');
    const q2 = await makeEpochKeys('2027-Q2');
    const s = createMemoryStorage();
    const cfg1: MintConfigDocument = {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: [...ALL_SPECS],
      templates: TEMPLATES,
      currentEpoch: '2027-Q1',
      keys: [...q1.values()].map(k => k.jwk),
    };
    const cfg2: MintConfigDocument = {
      ...cfg1,
      currentEpoch: '2027-Q2',
      keys: [...q2.values()].map(k => k.jwk),
    };

    let cfgReads = 0;
    const seenCaches: Array<RequestCache | undefined> = [];
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) {
        cfgReads += 1;
        seenCaches.push(init?.cache);
        return new Response(JSON.stringify(cfgReads === 1 ? cfg1 : cfg2), { status: 200 });
      }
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
        if (body.outputs[0]!.kid.endsWith(':2027-Q1')) {
          return new Response(JSON.stringify({ code: 'InvalidOutputKey', message: 'Key inactive' }), { status: 400 });
        }
        const key = q2.get(body.outputs[0]!.kid)!;
        return new Response(
          JSON.stringify({
            signatures: [
              { kid: body.outputs[0]!.kid, blindSig: blindSign(key.privateKey, body.outputs[0]!.blindedMsg) },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await redeemTypedInvite({ inviteCode: 'ENBOX-QROLL', storage: s, fetchFn });
    assert.equal(cfgReads, 2);
    assert.equal(seenCaches[1], 'no-store');
    assert.equal(res.aiTokens[0]!.kid, 'briand:plan-13w:2027-Q2');
    assert.equal(s.getItem(PREPARED_BLIND_STATE_KEY), null);
  });
});

describe('error-text.ts 402 vs 507 / TenantStorageQuotaExceeded precedence and zero-dollar copy', () => {
  it('recognizes all new metering/entitlement codes in isEntitlementErrorCode()', () => {
    for (const code of [
      'WEEKLY_LIMIT_REACHED',
      'AI_PLAN_EXPIRED',
      'COMPLETION_BUFFER_EXHAUSTED',
      'BACKGROUND_RESERVE_REACHED',
      'DREAM_SAFETY_CAP_REACHED',
      'ACCOUNT_SUSPENDED',
      'VM_SEAT_REQUIRED',
    ]) {
      assert.equal(isEntitlementErrorCode(code), true, `Expected ${code} to be an entitlement code`);
    }
    assert.equal(isEntitlementErrorCode('DWN_STORAGE_FULL'), false);
    assert.equal(isEntitlementErrorCode('SERVICE_WAKING'), false);
  });

  it('maps 402 metering codes BEFORE generic status checks and NEVER maps HTTP 402 to storage-full', () => {
    const weekly = errorText(
      new ApiError('Weekly limit', 402, [], 'WEEKLY_LIMIT_REACHED', {
        bucket: 'private_ai',
        resetsAt: '2027-01-08T12:00:00.000Z',
        isFinalWeek: false,
      }),
    );
    assert.match(weekly, /this week’s Private AI allowance/i);
    assert.doesNotMatch(weekly, /storage|credits|\$\d/i);

    const finalWeekVideo = errorText(
      new ApiError('Video limit', 402, [], 'WEEKLY_LIMIT_REACHED', {
        bucket: 'video_gen',
        isFinalWeek: true,
      }),
    );
    assert.match(finalWeekVideo, /Video allowance during your final week/i);
    assert.match(finalWeekVideo, /Plan & Usage/);
    assert.doesNotMatch(finalWeekVideo, /credits|\$\d/i);

    const expired = errorText(new ApiError('Plan expired', 402, [], 'AI_PLAN_EXPIRED'));
    assert.match(expired, /Private AI plan has ended/i);
    assert.match(expired, /Chats, Library, Files, and Apps stay usable/i);
    assert.doesNotMatch(expired, /storage|credits|\$\d/i);

    const buffer = errorText(
      new ApiError('Buffer full', 402, [], 'COMPLETION_BUFFER_EXHAUSTED', { bucket: 'image_gen' }),
    );
    assert.match(buffer, /Image completion buffer is full/i);

    const bgReserve = errorText(new ApiError('90% reserve', 402, [], 'BACKGROUND_RESERVE_REACHED'));
    assert.match(bgReserve, /Scheduled routines pause once 90%/i);

    const dreamCap = errorText(new ApiError('Dream cap', 402, [], 'DREAM_SAFETY_CAP_REACHED'));
    assert.match(dreamCap, /Background memory dreaming is paused/i);

    const suspended = errorText(new ApiError('Suspended', 403, [], 'ACCOUNT_SUSPENDED'));
    assert.match(suspended, /Support ID/i);

    // Uncoded HTTP 402 must NOT claim storage is full!
    const uncoded402 = errorText(new ApiError('Payment required', 402));
    assert.doesNotMatch(uncoded402, /storage is full/i);
    assert.match(uncoded402, /Plan & Usage/);
  });

  it('maps DWN_STORAGE_FULL, TenantStorageQuotaExceeded, and HTTP 507 to exact 1 GB cloud storage full message', () => {
    const expected = 'Your 1 GB cloud storage is full — read/delete items or manage storage in Enbox Wallet.';
    assert.equal(errorText(new ApiError('Full', 507)), expected);
    assert.equal(errorText(new ApiError('Full', 500, [], 'DWN_STORAGE_FULL')), expected);
    assert.equal(errorText(new ApiError('Quota hit', 500, [], 'TenantStorageQuotaExceeded')), expected);
    assert.equal(errorText(new Error('DWN rejected write: TenantStorageQuotaExceeded')), expected);
  });
});

describe('useAccountUsage open-tab recovery timing & pending_hold backoff helpers', () => {
  it('schedules single setTimeout at min(resetsAt, aiExpiresAt) + 1_500 ms and avoids duplicate fires', () => {
    const now = Date.parse('2027-01-08T11:59:00.000Z');
    const overview = {
      accountId: 'ac_1',
      mintUrl: 'https://mint.enbox.id',
      walletUrl: 'https://wallet.enbox.id/settings/storage',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      plan: makePlan({
        cycleResetsAt: '2027-01-08T12:00:00.000Z',
        aiExpiresAt: '2027-01-08T11:59:30.000Z', // earlier than resetsAt!
      }),
      workspace: {
        provisioned: false,
        status: 'not_provisioned' as const,
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };

    const deadlineMs = computeNextRecoveryDeadlineMs(overview);
    assert.equal(deadlineMs, Date.parse('2027-01-08T11:59:30.000Z'));

    const scheduled = computeRecoveryTimerDelayMs(overview, now, null);
    assert.deepEqual(scheduled, {
      deadlineMs: Date.parse('2027-01-08T11:59:30.000Z'),
      delayMs: 30_000 + RECOVERY_DEADLINE_BUFFER_MS,
    });

    // Once that deadline has been refreshed, do not loop-schedule the same past deadline
    assert.equal(computeRecoveryTimerDelayMs(overview, now + 35_000, scheduled!.deadlineMs), null);
  });

  it('enforces 60s focus stale window normally and bypasses it once past deadline', () => {
    const deadline = Date.parse('2027-01-08T12:00:00.000Z');
    const fetchedAt = deadline - 20_000;
    // Before deadline & < 60s since fetch -> no refresh
    assert.equal(shouldRefreshOnFocus(fetchedAt, deadline, deadline - 5_000), false);
    // Before deadline & >= 60s since fetch -> refresh
    assert.equal(shouldRefreshOnFocus(fetchedAt, deadline + 120_000, fetchedAt + USAGE_STALE_WINDOW_MS), true);
    // Past deadline even if fetched only 25s ago -> MUST bypass 60s window and refresh!
    assert.equal(shouldRefreshOnFocus(fetchedAt, deadline, deadline + 5_000), true);
  });

  it('computes bounded pending_hold backoff (15s -> 30s -> 60s -> stop) and detects pending_hold buckets', () => {
    assert.deepEqual([...PENDING_HOLD_BACKOFF_MS], [15_000, 30_000, 60_000]);
    assert.equal(nextPendingHoldDelayMs(0), 15_000);
    assert.equal(nextPendingHoldDelayMs(1), 30_000);
    assert.equal(nextPendingHoldDelayMs(2), 60_000);
    assert.equal(nextPendingHoldDelayMs(3), null);

    const normal = {
      accountId: 'ac_1',
      mintUrl: '',
      walletUrl: '',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: null,
      plan: makePlan(),
      workspace: {
        provisioned: false,
        status: 'not_provisioned' as const,
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };
    assert.equal(hasPendingHoldState(normal), false);
    const held = {
      ...normal,
      plan: makePlan({
        buckets: {
          ...normal.plan.buckets,
          privateAi: { ...normal.plan.buckets.privateAi, admissionState: 'pending_hold', hasPendingHold: true },
        },
      }),
    };
    assert.equal(hasPendingHoldState(held), true);
  });

  it('formats usage tones, countdowns, and ~X MB / 1 GB storage estimate without dollars', () => {
    const plan = makePlan();
    assert.equal(bucketMeterTone({ ...plan.buckets.privateAi, percentUsed: 74 }), 'normal');
    assert.equal(bucketMeterTone({ ...plan.buckets.privateAi, percentUsed: 75 }), 'warn');
    assert.equal(
      bucketMeterTone({ ...plan.buckets.privateAi, percentUsed: 100, admissionState: 'weekly_limit' }),
      'full',
    );
    assert.equal(
      formatResetCountdown('2027-01-08T15:30:00.000Z', Date.parse('2027-01-08T12:00:00.000Z')),
      'Resets in 3h 30m',
    );
    assert.equal(formatStorageEstimate(42 * 1024 * 1024), '~42 MB / 1 GB');
    assert.equal(formatStorageEstimate(0), '~0 MB / 1 GB');
    assert.match(
      formatBucketSubtitle({ ...plan.buckets.privateAi, admissionState: 'pending_hold', hasPendingHold: true }, plan),
      /Waiting on active work/i,
    );
  });
});

describe('MediaApprovalCard percentage impact & "may use the rest" copy (zero USD)', () => {
  it('renders mediaImpactPct via mediaQuoteImpactKey and keeps expectedCeilingMicroUsd internal', () => {
    const quote = quoteExternalMedia({
      kind: 'video',
      model: 'google/veo-3.1-lite',
      aspectRatio: '16:9',
      resolution: '720p',
      durationSeconds: 6,
      generateAudio: true,
    });
    assert.equal(
      mediaQuoteImpactKey('video', quote.model, quote.resolution, quote.durationSeconds, quote.generateAudio),
      'video:google/veo-3.1-lite:720p:6:audio',
    );

    const plan = makePlan();
    assert.equal(formatMediaImpactSummary(quote, { plan }), 'Uses ~4% of weekly Video allowance (up to 6% max).');

    // When usedPct + maxPct >= 100, keep estimate visible and show "may use the rest"!
    const nearFullPlan = makePlan({
      buckets: {
        ...plan.buckets,
        videoGen: {
          percentUsed: 96,
          admissionState: 'available',
          hasPendingHold: false,
          resetsAt: '2027-01-08T12:00:00.000Z',
          isFinalWeek: false,
        },
      },
    });
    const nearFullCopy = formatMediaImpactSummary(quote, { plan: nearFullPlan });
    assert.match(nearFullCopy, /^Uses ~4% — may use the rest of this week’s Video allowance \(resets /);
    assert.doesNotMatch(nearFullCopy, /\$\d|credits/i);

    // Submit payload STILL carries expectedCeilingMicroUsd internally!
    const state = initMediaApprovalCardState({
      requestId: 'req-1',
      revision: 1,
      status: 'pending',
      draft: {
        kind: 'video',
        prompt: 'A golden retriever running on a sunny beach',
        model: quote.model,
        filename: 'beach.mp4',
        aspectRatio: quote.aspectRatio,
        resolution: quote.resolution,
        durationSeconds: quote.durationSeconds,
        generateAudio: quote.generateAudio,
        quote,
      },
    });
    const payload = buildMediaApprovalSubmitPayload(state);
    assert.equal(payload.expectedCeilingMicroUsd, quote.ceilingMicroUsd);

    // SSR renders percentage impact with ZERO dollars or credits!
    const job: BackgroundJob = {
      id: 'job-media-approve-1',
      kind: 'assistant.turn',
      status: 'waiting_review',
      title: 'Create video',
      stage: 'waiting_review',
      attempts: 1,
      maxAttempts: 3,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      nextAttemptAt: '2027-01-01T00:00:00.000Z',
      error: { code: MEDIA_GENERATION_APPROVAL_WAIT_CODE, message: 'Approval required' },
      progress: {
        pendingMedia: {
          requestId: 'req-1',
          revision: 1,
          status: 'pending',
          draft: {
            kind: 'video',
            prompt: 'A golden retriever running on a sunny beach',
            model: quote.model,
            filename: 'beach.mp4',
            aspectRatio: quote.aspectRatio,
            resolution: quote.resolution,
            durationSeconds: quote.durationSeconds,
            generateAudio: quote.generateAudio,
            quote,
          },
        },
      },
    };
    const html = renderToStaticMarkup(
      createElement(MediaApprovalCard, { job, plan: nearFullPlan, onChanged: () => {} }),
    );
    assert.match(html, /Uses ~4% — may use the rest of this week’s Video allowance/);
    assert.doesNotMatch(html, /\$\d|credits/i);
  });
});
