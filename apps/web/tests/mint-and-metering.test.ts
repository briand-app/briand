import assert from 'node:assert/strict';
import { constants, createHash, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import module from 'node:module';
import { describe, it } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { createElement } = React;
(globalThis as Record<string, unknown>).React = React;

import { RSABSSA } from '@cloudflare/blindrsa-ts';
import { PermissionScopeMatcher } from '@enbox/dwn-sdk-js';
import type { AccountOverviewResponse, AccountPlanOverview } from '@briand/shared/account-overview';
import type { BackgroundJob } from '@briand/shared/background-jobs';
import { BRIAND_PRIVATE_PROTOCOL_URI, WORKSPACE_SECRETS_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import {
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  mediaQuoteImpactKey,
  quoteExternalMedia,
} from '@briand/shared/external-media';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { ApiError, extractEntitlementErrorDetails } from '../src/api';
import { parseMediaApprovalResponse } from '../src/background-client';
import {
  buildMediaApprovalSubmitPayload,
  formatMediaImpactSummary,
  initMediaApprovalCardState,
} from '../src/chat/media-helpers';
import { errorText, isEntitlementErrorCode } from '../src/error-text';
import {
  DEFAULT_PUBLIC_API_ORIGIN,
  INVITE_RECEIPT_EXPIRED_MESSAGE,
  INVITE_STATE_LOCK_NAME,
  MAX_PREPARED_BLIND_BATCHES,
  PENDING_AI_REDEEM_KEY,
  PENDING_STORAGE_HANDOFF_KEY,
  PREPARED_BLIND_EXPIRED_RETENTION_MS,
  PREPARED_BLIND_RECOVERY_TTL_MS,
  PREPARED_BLIND_STATE_KEY,
  assertCanConsumeInviteGrantsLocked,
  clearMintConfigCache,
  clearPendingStorageHandoffForOwner,
  createStarterStorageMessageListener,
  ensureFreshStorageHandoffLink,
  fromBase64Url,
  getPendingAiRedeem,
  getPendingStorageHandoff,
  hasMatchingPreparedBatch,
  inspectInviteForRedemption,
  MintProtocolError,
  prepareOnboardingStorageHandoff,
  preparedBlindBatchKey,
  readPreparedBlindBatch,
  readPreparedBlindBatches,
  readRetainedPreparedBlindBatch,
  readRetainedPreparedBlindBatches,
  reconcileOnboardingStorageHandoff,
  redeemInviteForAccount,
  redeemTypedInvite,
  removePreparedBlindBatch,
  samePendingStorageHandoff,
  summarizeInviteGrants,
  toBase64Url,
  verifyGrantsHaveActiveKeys,
  writePreparedBlindBatch,
  type BlindIssuerJwk,
  type MintConfigDocument,
  type MintGrantSpec,
  type PendingStorageHandoff,
  type StorageLike,
} from '../src/mint';
import {
  PENDING_HOLD_BACKOFF_MS,
  RECOVERY_DEADLINE_BUFFER_MS,
  USAGE_STALE_WINDOW_MS,
  computeNextRecoveryDeadlineMs,
  computeRecoveryTimerDelayMs,
  estimateClientDwnStorage,
  hasPendingHoldState,
  nextPendingHoldDelayMs,
  shouldRefreshOnFocus,
  type AccountUsageController,
} from '../src/shell/useAccountUsage';
import {
  UNAVAILABLE_STORAGE_ESTIMATE,
  bucketMeterTone,
  formatBucketSubtitle,
  formatResetCountdown,
  formatStorageEstimate,
  formatStorageEstimateLabel,
  hasPendingHold,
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
const { InviteRedeemCard } = await import('../src/shell/InviteRedeemCard');
const { UsageWidget } = await import('../src/shell/UsageWidget');
const { UsagePopover } = await import('../src/shell/UsagePopover');
const { PlanAndUsageSection } = await import('../src/settings/PlanAndUsageSection');
const { NodeStorageSection } = await import('../src/settings/WorkspaceAndStorageSections');

function setGlobalProp(key: 'window' | 'document' | 'localStorage', value: unknown): PropertyDescriptor | undefined {
  const prev = Object.getOwnPropertyDescriptor(globalThis, key);
  if (value === undefined) {
    delete (globalThis as Record<string, unknown>)[key];
  } else {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  return prev;
}

function restoreGlobalProp(key: 'window' | 'document' | 'localStorage', prev: PropertyDescriptor | undefined): void {
  if (prev) Object.defineProperty(globalThis, key, prev);
  else delete (globalThis as Record<string, unknown>)[key];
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

  it('persists PreparedBlindState before /redeem, replays identical outputs on retry, and surfaces reissue message after 10m recovery expiry', async () => {
    clearMintConfigCache();
    assert.equal(PREPARED_BLIND_RECOVERY_TTL_MS, 10 * 60_000);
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

    // Case 1: Retry hits redeemIdempotency with identical outputs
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

    // Case 2: Retry AFTER receipt expires (Mint returns 409 InviteExhausted) -> clear reissue/support message & wipe inv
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
        assert.ok(err instanceof MintProtocolError);
        assert.equal(err.code, 'InviteReceiptExpired');
        assert.match(err.message, /10-minute recovery window has passed/i);
        assert.match(err.message, /Support ID/i);
        assert.doesNotMatch(err.message, /\$\d|credits/i);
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

    const bgHoldBusy = errorText(new ApiError('Hold busy', 429, [], 'BACKGROUND_HOLD_BUSY', { bucket: 'private_ai' }));
    assert.match(bgHoldBusy, /temporarily held by active work/i);
    assert.doesNotMatch(bgHoldBusy, /moving fast|credits|\$\d/i);

    const sessionCap = errorText(new ApiError('Session cap', 429, [], 'SESSION_SPEND_CAP_EXCEEDED'));
    assert.match(sessionCap, /Start a new session to continue/i);
    assert.doesNotMatch(sessionCap, /moving fast|credits|\$\d/i);

    const dailyCap = errorText(new ApiError('Daily cap', 429, [], 'DAILY_SPEND_CAP_EXCEEDED'));
    assert.match(dailyCap, /Daily usage limit reached/i);
    assert.doesNotMatch(dailyCap, /moving fast|credits|\$\d/i);

    const tooManyTasks = errorText(new ApiError('Concurrent tasks', 429, [], 'TOO_MANY_CONCURRENT_TASKS'));
    assert.match(tooManyTasks, /Too many concurrent tasks/i);
    assert.doesNotMatch(tooManyTasks, /moving fast|credits|\$\d/i);

    const operatorCap = errorText(new ApiError('Capacity', 503, [], 'OPERATOR_CAPACITY_LIMIT'));
    assert.match(operatorCap, /temporarily at capacity/i);
    assert.doesNotMatch(operatorCap, /credits|\$\d/i);

    const safetyLimit = errorText(
      new ApiError('Safety limit', 402, [], 'WEEKLY_LIMIT_REACHED', {
        bucket: 'safety',
        resetsAt: '2027-01-08T12:00:00.000Z',
      }),
    );
    assert.equal(safetyLimit, 'Background safety check limit reached for this week.');
    assert.doesNotMatch(safetyLimit, /Private AI|credits|\$\d/i);

    const dreamCap = errorText(new ApiError('Dream cap', 402, [], 'DREAM_SAFETY_CAP_REACHED'));
    assert.match(dreamCap, /Background memory dreaming is paused for this run/i);
    assert.doesNotMatch(dreamCap, /week|allowance|\$\d|credits/i);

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

describe('Review Findings #2, #3, #4, and #8 hardening', () => {
  it('Finding #2: protects single storage slot across same & foreign identities, permits AI-only invites, unifies browser lock, and reissues expired links after offline dismiss', async () => {
    clearMintConfigCache();
    assert.equal(INVITE_STATE_LOCK_NAME, 'enbox-mint:invite-state');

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

    const storage = createMemoryStorage();
    let mintRedeemCalls = 0;
    let handoffCreates = 0;
    let relayClaimed = false;
    let relayOffline = false;

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const body = JSON.parse(String(init?.body)) as { inviteCode: string };
        const tpl = body.inviteCode.includes('AI-ONLY')
          ? TEMPLATES['briand-ai-13w']!
          : TEMPLATES['dwn-storage-1gb-1yr']!;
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
        mintRedeemCalls += 1;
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
      if (url === `${DEFAULT_PUBLIC_API_ORIGIN}/api/onboarding/storage-handoff`) {
        handoffCreates += 1;
        return new Response(
          JSON.stringify({
            handoffId: `handoff_slot_${handoffCreates}`,
            reclaimSecret: `sec_${handoffCreates}`,
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      if (url.includes('/api/onboarding/storage-handoff/')) {
        if (relayOffline) throw new TypeError('Offline');
        return new Response(JSON.stringify({ available: true, claimed: relayClaimed }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const overview: AccountOverviewResponse = {
      accountId: 'ac_slot_1',
      mintUrl: 'https://mint.enbox.id',
      walletUrl: 'https://wallet.enbox.id/settings/storage',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      plan: makePlan(),
      workspace: {
        provisioned: false,
        status: 'not_provisioned',
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };

    // 1. Alice redeems storage invite #1
    const first = await redeemInviteForAccount({
      ownerDid: 'did:dht:alice',
      inviteCode: 'ENBOX-STORAGE-1',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async () => {
        throw new Error('No AI redeem expected');
      },
    });
    assert.equal(mintRedeemCalls, 1);
    assert.equal(first.storageHandoff?.handoffId, 'handoff_slot_1');
    const firstTokens = getPendingStorageHandoff('did:dht:alice', storage)!.tokens;

    // 2. Alice tries storage invite #2 while #1 is unclaimed -> MUST refuse BEFORE calling Mint /redeem!
    await assert.rejects(
      () =>
        redeemInviteForAccount({
          ownerDid: 'did:dht:alice',
          inviteCode: 'ENBOX-STORAGE-2',
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage,
          fetchFn,
          redeemOnGateway: async () => {
            throw new Error('No AI redeem expected');
          },
        }),
      /Finish claiming your pending 1 GB cloud storage in Enbox Wallet/i,
    );
    assert.equal(mintRedeemCalls, 1, 'Second storage invite must NOT consume Mint invite');
    assert.deepEqual(getPendingStorageHandoff('did:dht:alice', storage)?.tokens, firstTokens);

    // 3. Switch identity to Bob -> Bob tries storage invite -> MUST refuse BEFORE Mint with distinct foreign-wallet message!
    await assert.rejects(
      () =>
        redeemInviteForAccount({
          ownerDid: 'did:dht:bob',
          inviteCode: 'ENBOX-STORAGE-BOB',
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage,
          fetchFn,
          redeemOnGateway: async () => {
            throw new Error('No AI redeem expected');
          },
        }),
      /Another wallet’s cloud storage handoff is still pending/i,
    );
    assert.equal(mintRedeemCalls, 1, 'Foreign pending storage must block BEFORE Mint /redeem');
    assert.deepEqual(getPendingStorageHandoff('did:dht:alice', storage)?.tokens, firstTokens);

    // 4. AI-only invite (`briand-ai-13w`) MUST be permitted while storage is pending (both same & foreign identity)!
    let gatewayRedeemCalls = 0;
    const aiResult = await redeemInviteForAccount({
      ownerDid: 'did:dht:bob',
      inviteCode: 'ENBOX-AI-ONLY-1',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async tokens => {
        gatewayRedeemCalls += 1;
        assert.equal(tokens.length, 1);
        return {
          redeemed: { addedWeeks: 13, totalWeeks: 26, aiExpiresAt: null, vmSeatExpiresAt: null },
          overview,
        };
      },
    });
    assert.equal(aiResult.appliedAi, true);
    assert.equal(gatewayRedeemCalls, 1);
    assert.equal(mintRedeemCalls, 2);
    // Alice's pending storage tokens MUST still be completely intact!
    assert.deepEqual(getPendingStorageHandoff('did:dht:alice', storage)?.tokens, firstTokens);

    // 5. Offline reconcile + 15m link expiry: tokens stay intact and reissue a brand new relay link!
    relayOffline = true;
    const offlineRec = await reconcileOnboardingStorageHandoff({ ownerDid: 'did:dht:alice', storage, fetchFn });
    assert.equal(offlineRec.claimed, false);
    assert.equal(offlineRec.pending, true);
    const retained = getPendingStorageHandoff('did:dht:alice', storage)!;
    assert.ok(retained);
    // Expire the 15m link locally
    storage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({ ...retained, expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    );
    relayOffline = false;
    const reissued = await ensureFreshStorageHandoffLink({
      ownerDid: 'did:dht:alice',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
    });
    assert.ok(reissued);
    assert.equal(reissued.handoff.handoffId, 'handoff_slot_2');
    assert.match(reissued.walletClaimUrl, /\/settings\/storage\?st=handoff_slot_2$/);

    // 6. Once Wallet confirms claim (relay claimed: true), storage invite #2 reconciles & succeeds cleanly!
    relayClaimed = true;
    const second = await redeemInviteForAccount({
      ownerDid: 'did:dht:alice',
      inviteCode: 'ENBOX-STORAGE-2',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async () => {
        throw new Error('No AI redeem expected');
      },
    });
    assert.equal(mintRedeemCalls, 3);
    assert.equal(second.storageHandoff?.handoffId, 'handoff_slot_3');
  });

  it('Finding #3: popup retains tokens until enbox:starter-storage-confirmed and relay retains on claimed:false / clears on claimed:true', async () => {
    const storage = createMemoryStorage();
    const dwnToken = { kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'tok-msg-1', sig: 'tok-sig-1' };
    storage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [dwnToken],
        handoffId: 'handoff_confirm_1',
        apiBase: DEFAULT_PUBLIC_API_ORIGIN,
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );

    // Relay reconciliation: claimed: false retains tokens; claimed: true clears them
    const unclaimed = await reconcileOnboardingStorageHandoff({
      ownerDid: 'did:dht:alice',
      storage,
      fetchFn: async () => new Response(JSON.stringify({ available: true, claimed: false }), { status: 200 }),
    });
    assert.equal(unclaimed.claimed, false);
    assert.equal(unclaimed.pending, true);
    assert.ok(storage.getItem(PENDING_STORAGE_HANDOFF_KEY), 'claimed:false MUST retain pending storage tokens');

    // Reset unbound for popup listener test
    storage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [dwnToken],
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );

    const listeners: Array<(event: MessageEvent) => void> = [];
    const prevWindow = setGlobalProp('window', {
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    });

    try {
      let claimedCallbacks = 0;
      const posted: Array<{ msg: Record<string, unknown>; origin: string }> = [];
      const fakeSource = {
        postMessage: (msg: Record<string, unknown>, origin: string) => {
          posted.push({ msg, origin });
        },
      };

      const stop = createStarterStorageMessageListener({
        getInviteCode: () => null,
        onStorageClaimed: () => {
          claimedCallbacks += 1;
        },
        storage,
        allowedOrigins: ['https://wallet.enbox.id'],
      });

      const dispatch = (event: Partial<MessageEvent>) => {
        for (const fn of [...listeners]) fn(event as MessageEvent);
      };

      // 1. Wallet sends enbox:claim-starter-storage -> receives tokens, but tokens MUST stay intact & callback NOT called!
      dispatch({
        origin: 'https://wallet.enbox.id',
        source: fakeSource as unknown as MessageEventSource,
        data: { type: 'enbox:claim-starter-storage', requestId: 'req-popup-1' },
      });
      await new Promise(resolve => setTimeout(resolve, 20));

      assert.equal(posted.length, 1);
      assert.equal(posted[0]!.msg.type, 'enbox:starter-storage-tokens');
      assert.equal(posted[0]!.msg.requestId, 'req-popup-1');
      assert.equal(claimedCallbacks, 0, 'onStorageClaimed must NOT fire before enbox:starter-storage-confirmed');
      const storedAfterSend = getPendingStorageHandoff(undefined, storage);
      assert.ok(storedAfterSend, 'PENDING_STORAGE_HANDOFF_KEY must remain intact before confirmation');
      assert.notEqual(storedAfterSend.openerClaimed, true, 'openerClaimed must NOT be set on token send');

      // 2. Forged confirmation (wrong requestId or disallowed origin) -> ignored!
      dispatch({
        origin: 'https://evil.example',
        data: { type: 'enbox:starter-storage-confirmed', requestId: 'req-popup-1' },
      });
      dispatch({
        origin: 'https://wallet.enbox.id',
        data: { type: 'enbox:starter-storage-confirmed', requestId: 'req-unknown' },
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(claimedCallbacks, 0);
      assert.ok(getPendingStorageHandoff(undefined, storage));

      // 3. Valid enbox:starter-storage-confirmed from allowed Wallet origin matching requestId -> clears tokens & invokes callback!
      dispatch({
        origin: 'https://wallet.enbox.id',
        data: { type: 'enbox:starter-storage-confirmed', requestId: 'req-popup-1' },
      });
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(claimedCallbacks, 1);
      assert.equal(storage.getItem(PENDING_STORAGE_HANDOFF_KEY), null);

      stop();
    } finally {
      restoreGlobalProp('window', prevWindow);
    }

    // Relay reconciliation: claimed: true clears tokens
    storage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [dwnToken],
        handoffId: 'handoff_confirm_2',
        apiBase: DEFAULT_PUBLIC_API_ORIGIN,
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    const confirmed = await reconcileOnboardingStorageHandoff({
      ownerDid: 'did:dht:alice',
      storage,
      fetchFn: async () => new Response(JSON.stringify({ available: true, claimed: true }), { status: 200 }),
    });
    assert.equal(confirmed.claimed, true);
    assert.equal(confirmed.pending, false);
    assert.equal(storage.getItem(PENDING_STORAGE_HANDOFF_KEY), null);
  });

  it('Finding #4: inspectInviteForRedemption resumes matching PreparedBlindBatch when /info returns valid:false & 0 uses, while rejecting unrelated or expired batches', async () => {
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
    const storage = createMemoryStorage();
    const receipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
    let consumedUses = 0;

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const body = JSON.parse(String(init?.body)) as { inviteCode: string };
        const tpl = TEMPLATES['briand-ai-13w']!;
        const valid = body.inviteCode === 'ENBOX-RECOVER-4' && consumedUses === 0;
        return new Response(
          JSON.stringify({
            valid,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: valid ? 1 : 0,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        const body = JSON.parse(String(init?.body)) as {
          inviteCode: string;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        const outJson = JSON.stringify(body.outputs);
        const key = createHash('sha256').update(`redeem:${body.inviteCode}:${outJson}`).digest('hex');
        if (!receipts.has(key)) {
          consumedUses += 1;
          receipts.set(
            key,
            body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(keys.get(o.kid)!.privateKey, o.blindedMsg) })),
          );
          // Simulate dropped 200 AFTER Mint already committed!
          throw new TypeError('Connection dropped after commit');
        }
        return new Response(JSON.stringify({ signatures: receipts.get(key) }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    // Attempt 1: Mint commits (consumedUses = 1) and response drops -> PreparedBlindBatch saved locally
    await assert.rejects(() => redeemTypedInvite({ inviteCode: 'ENBOX-RECOVER-4', storage, fetchFn }));
    assert.equal(consumedUses, 1);
    assert.equal(await hasMatchingPreparedBatch('ENBOX-RECOVER-4', undefined, storage), true);
    assert.equal(await hasMatchingPreparedBatch('ENBOX-UNRELATED', undefined, storage), false);

    // After reload, /v1/invites/info returns { valid: false, remainingUses: 0 }, yet inspectInviteForRedemption resumes!
    const resumable = await inspectInviteForRedemption('ENBOX-RECOVER-4', { storage, fetchFn });
    assert.equal(resumable.valid, true);
    assert.equal(resumable.resumable, true);
    assert.equal(resumable.remainingUses, 0);
    assert.equal(resumable.grants.length, 1);

    // Unrelated exhausted code MUST still report valid: false, resumable: undefined
    const unrelated = await inspectInviteForRedemption('ENBOX-UNRELATED', { storage, fetchFn });
    assert.equal(unrelated.valid, false);
    assert.equal(unrelated.resumable, undefined);

    // Expired PreparedBlindBatch (between 10m and 24h) MUST NOT resume, and surfaces Support ID guidance
    const recoverHash = createHash('sha256').update('ENBOX-RECOVER-4').digest('hex');
    const saved = readPreparedBlindBatch('https://mint.enbox.id', recoverHash, storage)!;
    assert.equal(
      await hasMatchingPreparedBatch(
        'ENBOX-RECOVER-4',
        undefined,
        storage,
        saved.createdAtMs + PREPARED_BLIND_RECOVERY_TTL_MS + 1,
      ),
      false,
    );
    await assert.rejects(
      () =>
        inspectInviteForRedemption('ENBOX-RECOVER-4', {
          storage,
          fetchFn,
          nowMs: saved.createdAtMs + PREPARED_BLIND_RECOVERY_TTL_MS + 1,
        }),
      err =>
        err instanceof MintProtocolError &&
        err.status === 409 &&
        err.code === 'InviteReceiptExpired' &&
        err.message === INVITE_RECEIPT_EXPIRED_MESSAGE,
    );
    // Past 24h retention, expired batch is pruned and /info returns normal invalid/unresumable state
    const prunedPreview = await inspectInviteForRedemption('ENBOX-RECOVER-4', {
      storage,
      fetchFn,
      nowMs: saved.createdAtMs + PREPARED_BLIND_EXPIRED_RETENTION_MS + 1,
    });
    assert.equal(prunedPreview.valid, false);
    assert.equal(prunedPreview.resumable, undefined);

    // Resubmitting within 10m recovers via redeemIdempotency with strictly 1 consumed use & 1 grant!
    writePreparedBlindBatch(saved, storage);
    const recovered = await redeemTypedInvite({
      inviteCode: 'ENBOX-RECOVER-4',
      inviteInfo: resumable,
      storage,
      fetchFn,
    });
    assert.equal(consumedUses, 1);
    assert.equal(recovered.aiTokens.length, 1);
    assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);
  });

  it('Finding #8: delegated DWN storage estimate queries authorized modules explicitly, sums private attachments/files, and renders Unavailable on failure', async () => {
    const grantedScopes = [{ module: BRIAND_PRIVATE_PROTOCOL_URI }, { module: FILES_PROTOCOL_URI }];
    const privateRecords = [
      { id: 'att-1', module: BRIAND_PRIVATE_PROTOCOL_URI, descriptor: { dataSize: 18 * 1024 * 1024 } },
      { id: 'msg-1', module: BRIAND_PRIVATE_PROTOCOL_URI, descriptor: { dataSize: 2 * 1024 * 1024 } },
      { id: 'file-1', module: FILES_PROTOCOL_URI, dataSize: 12 * 1024 * 1024 },
      { id: 'secret-1', module: WORKSPACE_SECRETS_PROTOCOL_URI, descriptor: { dataSize: 512 } },
      {
        id: 'ungranted-note-1',
        module: 'https://enbox.id/modules/notes/v1',
        descriptor: { dataSize: 99 * 1024 * 1024 },
      },
    ];

    const seenFilters: Array<Record<string, unknown>> = [];
    const delegatedEnbox = {
      connectedDid: 'did:dht:alice',
      delegateDid: 'did:jwk:browser-delegate',
      agent: {
        permissions: {
          isGrantRevoked: async () => false,
          getPermissionForRequest: async (req: { module?: string }) => {
            const ok =
              req.module === BRIAND_PRIVATE_PROTOCOL_URI ||
              req.module === WORKSPACE_SECRETS_PROTOCOL_URI ||
              req.module === FILES_PROTOCOL_URI;
            if (!ok) {
              const err = new Error('PermissionGrantNotFoundError');
              err.name = 'PermissionGrantNotFoundError';
              throw err;
            }
            return { grant: { id: `grant-${req.module}` } };
          },
        },
      },
      dwn: {
        records: {
          query: async (req: { filter?: { module?: string } }) => {
            const filter = req.filter ?? {};
            seenFilters.push(filter);
            // Mirror DwnApi.queryRecords + applyDelegateGrant + PermissionScopeMatcher.matches:
            // unscoped filter: {} matches NO module-scoped grant -> returns 0 private records!
            const hasMatchingGrant =
              Boolean(filter.module) &&
              (filter.module === WORKSPACE_SECRETS_PROTOCOL_URI ||
                grantedScopes.some(scope => PermissionScopeMatcher.matches(scope, { module: filter.module })));
            if (!hasMatchingGrant) {
              return { status: { code: 200 }, records: [] };
            }
            const matched = privateRecords.filter(r => r.module === filter.module);
            // Inject a duplicate id on the first module to verify deduplication too
            const withDup = filter.module === BRIAND_PRIVATE_PROTOCOL_URI ? [...matched, matched[0]!] : matched;
            return { status: { code: 200 }, records: withDup };
          },
        },
      },
    };

    // Sanity-check: unscoped filter: {} really would return 0 private records on this delegated browser!
    const unscoped = await delegatedEnbox.dwn.records.query({ filter: {} });
    assert.equal(unscoped.records.length, 0);

    const estimate = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => delegatedEnbox,
      getApprovedModules: async () => ['https://enbox.id/modules/notes/v1'],
    });
    assert.equal(estimate.unavailable, false);
    assert.equal(estimate.usedBytes, 32 * 1024 * 1024 + 512);
    assert.equal(estimate.recordCount, 4);
    assert.ok(seenFilters.some(f => f.module === BRIAND_PRIVATE_PROTOCOL_URI));
    assert.ok(seenFilters.some(f => f.module === FILES_PROTOCOL_URI));
    assert.equal(
      seenFilters.some(f => f.module === 'https://enbox.id/modules/notes/v1'),
      false,
      'Unauthorized optional module must be skipped cleanly',
    );

    // Missing queryFn -> unavailable: true (NOT 0 bytes!)
    const missingFnEstimate = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => ({ dwn: {} }),
    });
    assert.equal(missingFnEstimate.unavailable, true);
    assert.equal(formatStorageEstimateLabel(missingFnEstimate), 'Unavailable');

    // Failed query (throws or non-2xx status) -> unavailable: true
    const thrownEstimate = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => ({
        dwn: {
          records: {
            query: async () => {
              throw new Error('IndexedDB unavailable');
            },
          },
        },
      }),
    });
    assert.equal(thrownEstimate.unavailable, true);

    const statusErrEstimate = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => ({
        dwn: {
          records: {
            query: async () => ({ status: { code: 500, detail: 'DWN error' }, records: [] }),
          },
        },
      }),
    });
    assert.equal(statusErrEstimate.unavailable, true);

    // UI components render "Unavailable" (and NEVER "~0 MB / 1 GB" or "$"/"credits")!
    const overview: AccountOverviewResponse = {
      accountId: 'ac_unavail_1',
      mintUrl: 'https://mint.enbox.id',
      walletUrl: 'https://wallet.enbox.id/settings/storage',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      plan: makePlan(),
      workspace: {
        provisioned: false,
        status: 'not_provisioned',
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };
    const usageController: AccountUsageController = {
      overview,
      plan: overview.plan,
      loading: false,
      error: '',
      storageEstimate: UNAVAILABLE_STORAGE_ESTIMATE,
      walletStorageHref: 'https://wallet.enbox.id/settings/storage',
      refresh: async () => overview,
      refreshStorageEstimate: async () => {},
      applyOverview: () => {},
      retry: async () => overview,
    };

    const widgetHtml = renderToStaticMarkup(
      createElement(UsageWidget, { usage: usageController, compact: false, onOpenSettings: () => {} }),
    );
    assert.match(widgetHtml, /Unavailable/);
    assert.doesNotMatch(widgetHtml, /\$\d|credits/i);

    const popoverHtml = renderToStaticMarkup(
      createElement(UsagePopover, {
        usage: usageController,
        compact: false,
        onClose: () => {},
        onOpenSettings: () => {},
      }),
    );
    assert.match(popoverHtml, /Unavailable/);
    assert.doesNotMatch(popoverHtml, /~0 MB \/ 1 GB/);
    assert.doesNotMatch(popoverHtml, /\$\d|credits/i);

    const planHtml = renderToStaticMarkup(
      createElement(PlanAndUsageSection, {
        ownerDid: 'did:dht:alice',
        overview,
        loadingOverview: false,
        overviewError: '',
        storageEstimate: UNAVAILABLE_STORAGE_ESTIMATE,
        onReloadOverview: () => {},
        onRedeemedOverview: () => {},
      }),
    );
    assert.match(planHtml, /Unavailable/);
    assert.doesNotMatch(planHtml, /\$\d|credits/i);

    const nodeStorageHtml = renderToStaticMarkup(
      createElement(NodeStorageSection, {
        walletStorageHref: 'https://wallet.enbox.id/settings/storage',
        storageEstimate: UNAVAILABLE_STORAGE_ESTIMATE,
        loadingOverview: false,
        onReloadOverview: () => {},
      }),
    );
    assert.match(nodeStorageHtml, /Unavailable/);
    assert.doesNotMatch(nodeStorageHtml, /~0 MB \/ 1 GB/);
    assert.doesNotMatch(nodeStorageHtml, /\$\d|credits/i);
  });
});

describe('Self-adversarial Round 2 regression coverage (P0 #1, P1 #13/#14, P2 #22/#23)', () => {
  it('P0 #1: unified assertCanConsumeInviteGrantsLocked blocks unbound & foreign AI overwrites across onboarding, account redeem, and popup while still permitting orthogonal invites', async () => {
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

    let mintRedeemCalls = 0;
    const makeFetch =
      (templateByCode: Record<string, string>): typeof fetch =>
      async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          const body = JSON.parse(String(init?.body)) as { inviteCode: string };
          const tpl = TEMPLATES[templateByCode[body.inviteCode] ?? 'briand-early-access']!;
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
          mintRedeemCalls += 1;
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
              handoffId: 'handoff_p0_1',
              reclaimSecret: 'sec_p0_1',
              expiresAt: new Date(Date.now() + 900_000).toISOString(),
            }),
            { status: 201 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

    const fetchFn = makeFetch({
      'CODE-AI-A': 'briand-ai-13w',
      'CODE-AI-B': 'briand-ai-13w',
      'CODE-EA-B': 'briand-early-access',
      'CODE-DWN-ONLY': 'dwn-storage-1gb-1yr',
    });

    // 1. Direct guard check: distinct messages for unbound vs foreign pending AI
    const storage = createMemoryStorage();
    const unboundAiRecord = {
      intentId: 'intent-unbound-a',
      token: { kid: 'briand:plan-13w:2027-Q1', msg: 'ai-a-msg', sig: 'ai-a-sig' },
      createdAt: '2027-01-01T00:00:00.000Z',
    };
    storage.setItem(PENDING_AI_REDEEM_KEY, JSON.stringify(unboundAiRecord));

    await assert.rejects(
      () =>
        assertCanConsumeInviteGrantsLocked({
          grants: TEMPLATES['briand-ai-13w']!.grants,
          ownerDid: undefined,
          storage,
          fetchFn,
        }),
      /Finish activating your pending Private AI plan in this browser/i,
    );

    // 2. Onboarding prepareOnboardingStorageHandoff refuses BOTH briand-ai-13w and briand-early-access
    // when an UNBOUND pending AI token already exists — ZERO Mint /redeem calls, Token A preserved!
    await assert.rejects(
      () =>
        prepareOnboardingStorageHandoff({
          inviteCode: 'CODE-AI-B',
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage,
          fetchFn,
        }),
      /Finish activating your pending Private AI plan in this browser/i,
    );
    await assert.rejects(
      () =>
        prepareOnboardingStorageHandoff({
          inviteCode: 'CODE-EA-B',
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage,
          fetchFn,
        }),
      /Finish activating your pending Private AI plan in this browser/i,
    );
    assert.equal(mintRedeemCalls, 0);
    assert.equal(getPendingAiRedeem(undefined, storage)?.intentId, 'intent-unbound-a');

    // 3. Storage-only invite (`dwn-storage-1gb-1yr`) MUST still be allowed when ONLY AI is pending (onboarding & account)!
    const dwnHandoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'CODE-DWN-ONLY',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
    });
    assert.ok(dwnHandoff);
    assert.equal(mintRedeemCalls, 1);
    assert.equal(getPendingAiRedeem(undefined, storage)?.intentId, 'intent-unbound-a');
    // Clear storage handoff so we can test redeemInviteForAccount with storage-only while AI is pending
    storage.removeItem(PENDING_STORAGE_HANDOFF_KEY);

    const storageForAccount = await redeemInviteForAccount({
      ownerDid: 'did:dht:alice',
      inviteCode: 'CODE-DWN-ONLY',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async () => {
        throw new Error('Must not redeem AI for storage-only invite');
      },
    });
    assert.equal(storageForAccount.appliedAi, false);
    assert.ok(storageForAccount.storageHandoff);
    assert.equal(mintRedeemCalls, 2);
    assert.equal(getPendingAiRedeem(undefined, storage)?.intentId, 'intent-unbound-a');

    // 4. Popup enbox:claim-starter-storage MUST block briand-early-access when PENDING_AI_REDEEM_KEY holds
    // EITHER an unbound OR a foreign bound AI token (BEFORE hitting Mint!), while still permitting dwn-storage-1gb-1yr!
    storage.removeItem(PENDING_STORAGE_HANDOFF_KEY);
    const listeners: Array<(event: MessageEvent) => void> = [];
    const prevWindow = setGlobalProp('window', {
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    });
    try {
      let currentCode = 'CODE-EA-B';
      const stop = createStarterStorageMessageListener({
        getInviteCode: () => currentCode,
        storage,
        fetchFn,
        allowedOrigins: ['https://wallet.enbox.id'],
      });
      const dispatchAndWait = (reqId: string) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for popup response (${reqId})`)), 5_000);
          for (const fn of [...listeners]) {
            fn({
              origin: 'https://wallet.enbox.id',
              source: {
                postMessage: (msg: Record<string, unknown>) => {
                  if (msg.requestId === reqId) {
                    clearTimeout(timer);
                    resolve(msg);
                  }
                },
              },
              data: { type: 'enbox:claim-starter-storage', requestId: reqId },
            } as unknown as MessageEvent);
          }
        });

      // 4a. Unbound pending AI blocks popup claim of briand-early-access
      const unboundResp = await dispatchAndWait('req-unbound-ai');
      assert.equal(unboundResp.type, 'enbox:starter-storage-error');
      assert.match(String(unboundResp.error), /Finish activating your pending Private AI plan/i);
      assert.equal(mintRedeemCalls, 2);
      assert.equal(getPendingAiRedeem(undefined, storage)?.intentId, 'intent-unbound-a');

      // 4b. Bound foreign pending AI blocks popup claim of briand-early-access with distinct foreign message
      storage.setItem(PENDING_AI_REDEEM_KEY, JSON.stringify({ ...unboundAiRecord, boundOwnerDid: 'did:dht:wallet-a' }));
      const foreignResp = await dispatchAndWait('req-foreign-ai');
      assert.equal(foreignResp.type, 'enbox:starter-storage-error');
      assert.match(String(foreignResp.error), /Another wallet’s plan activation is still pending/i);
      assert.equal(mintRedeemCalls, 2);
      assert.equal(getPendingAiRedeem('did:dht:wallet-a', storage)?.intentId, 'intent-unbound-a');

      // 4c. Popup claim of storage-only invite (`dwn-storage-1gb-1yr`) succeeds without disturbing bound AI token!
      currentCode = 'CODE-DWN-ONLY';
      const dwnResp = await dispatchAndWait('req-dwn-only');
      assert.equal(dwnResp.type, 'enbox:starter-storage-tokens');
      assert.equal(mintRedeemCalls, 3);
      assert.equal(getPendingAiRedeem('did:dht:wallet-a', storage)?.intentId, 'intent-unbound-a');

      stop();
    } finally {
      restoreGlobalProp('window', prevWindow);
    }
  });

  it('P1 #13: clearPendingStorageHandoffForOwner enforces owner & token compare-and-swap and InviteRedeemCard gates clear behind 2-step confirmation', async () => {
    const storage = createMemoryStorage();
    const handoffA: PendingStorageHandoff = {
      mintUrl: 'https://mint.enbox.id',
      tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'msg-a', sig: 'sig-a' }],
      handoffId: 'handoff_a_1',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      boundOwnerDid: 'did:dht:alice',
      createdAt: '2027-01-01T00:00:00.000Z',
    };
    const handoffAReissued: PendingStorageHandoff = {
      ...handoffA,
      handoffId: 'handoff_a_2',
      expiresAt: '2027-01-01T00:30:00.000Z',
    };
    const handoffB: PendingStorageHandoff = {
      mintUrl: 'https://mint.enbox.id',
      tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'msg-b', sig: 'sig-b' }],
      handoffId: 'handoff_b_1',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      boundOwnerDid: 'did:dht:alice',
      createdAt: '2027-01-01T00:05:00.000Z',
    };

    assert.equal(samePendingStorageHandoff(handoffA, handoffAReissued), true);
    assert.equal(samePendingStorageHandoff(handoffA, handoffB), false);

    storage.setItem(PENDING_STORAGE_HANDOFF_KEY, JSON.stringify(handoffA));
    // Foreign owner cannot clear Alice's storage handoff
    assert.equal(await clearPendingStorageHandoffForOwner('did:dht:bob', handoffA, storage), false);
    assert.ok(getPendingStorageHandoff('did:dht:alice', storage));

    // Stale tab expecting handoffA cannot wipe replacement handoffB
    storage.setItem(PENDING_STORAGE_HANDOFF_KEY, JSON.stringify(handoffB));
    assert.equal(await clearPendingStorageHandoffForOwner('did:dht:alice', handoffA, storage), false);
    assert.equal(getPendingStorageHandoff('did:dht:alice', storage)?.tokens[0]?.msg, 'msg-b');

    // Matching owner & tokens clears cleanly
    assert.equal(await clearPendingStorageHandoffForOwner('did:dht:alice', handoffB, storage), true);
    assert.equal(storage.getItem(PENDING_STORAGE_HANDOFF_KEY), null);

    // SSR of InviteRedeemCard with pending storage renders Step 1 trigger and NOT Step 2 confirm button initially
    storage.setItem(PENDING_STORAGE_HANDOFF_KEY, JSON.stringify(handoffA));
    const prevLS = setGlobalProp('localStorage', storage);
    try {
      const html = renderToStaticMarkup(
        createElement(InviteRedeemCard, { ownerDid: 'did:dht:alice', onRedeemed: () => {} }),
      );
      assert.match(html, /pending-storage-clear-trigger/);
      assert.match(html, /Already claimed in Wallet\?/);
      assert.doesNotMatch(html, /confirm-clear-pending-storage/);
    } finally {
      restoreGlobalProp('localStorage', prevLS);
    }
  });

  it('P1 #14: revoked optional Files grant (local revocation OR 401/403 query) still sums core Briand storage without returning Unavailable', async () => {
    const revocationChecks: Array<{ grantRecordId: string; remote?: boolean }> = [];
    const queriedModules: string[] = [];

    // Case A: local revocation check detects revoked Files grant -> skips Files, sums core Briand
    const locallyRevokedEnbox = {
      connectedDid: 'did:dht:alice',
      delegateDid: 'did:jwk:browser-delegate',
      agent: {
        permissions: {
          getPermissionForRequest: async (req: { module?: string }) => ({
            grant: { id: `grant-${req.module}` },
          }),
          isGrantRevoked: async (args: { grantRecordId: string; remote?: boolean }) => {
            revocationChecks.push({ grantRecordId: args.grantRecordId, remote: args.remote });
            return args.grantRecordId === `grant-${FILES_PROTOCOL_URI}`;
          },
        },
      },
      dwn: {
        records: {
          query: async (req: { filter?: { module?: string } }) => {
            const mod = req.filter?.module ?? '';
            queriedModules.push(mod);
            if (mod === BRIAND_PRIVATE_PROTOCOL_URI) {
              return { status: { code: 200 }, records: [{ id: 'core-1', descriptor: { dataSize: 10 * 1024 * 1024 } }] };
            }
            if (mod === WORKSPACE_SECRETS_PROTOCOL_URI) {
              return { status: { code: 200 }, records: [] };
            }
            return { status: { code: 401, detail: 'GrantAuthorizationGrantRevoked' }, records: [] };
          },
        },
      },
    };

    const estA = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => locallyRevokedEnbox,
      getApprovedModules: async () => [],
    });
    assert.equal(estA.unavailable, false);
    assert.equal(estA.usedBytes, 10 * 1024 * 1024);
    assert.equal(estA.recordCount, 1);
    assert.ok(revocationChecks.some(c => c.grantRecordId === `grant-${FILES_PROTOCOL_URI}` && c.remote === false));
    assert.equal(queriedModules.includes(FILES_PROTOCOL_URI), false);

    // Case B: local revocation cache misses revocation (returns false) and Files query returns 401 -> still skips optional module!
    const remoteRevokedEnbox = {
      ...locallyRevokedEnbox,
      agent: {
        permissions: {
          getPermissionForRequest: locallyRevokedEnbox.agent.permissions.getPermissionForRequest,
          isGrantRevoked: async () => false,
        },
      },
    };
    const estB = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => remoteRevokedEnbox,
      getApprovedModules: async () => ['https://enbox.id/modules/notes/v1'],
    });
    assert.equal(estB.unavailable, false);
    assert.equal(estB.usedBytes, 10 * 1024 * 1024);
    assert.equal(estB.recordCount, 1);

    // Case C: 401 on REQUIRED core Briand module still returns Unavailable
    const coreRevokedEnbox = {
      ...remoteRevokedEnbox,
      dwn: {
        records: {
          query: async () => ({ status: { code: 401, detail: 'GrantAuthorizationGrantRevoked' }, records: [] }),
        },
      },
    };
    const estC = await estimateClientDwnStorage('did:dht:alice', {
      getLocalAccess: async () => coreRevokedEnbox,
      getApprovedModules: async () => [],
    });
    assert.equal(estC.unavailable, true);
  });

  it('P2 #22: expired plan (!plan.aiActive) returns null deadline, avoids duplicate immediate timer, and preserves 60s focus throttle', () => {
    const now = Date.parse('2027-01-10T12:00:00.000Z');
    const expiredOverview: AccountOverviewResponse = {
      accountId: 'ac_exp_1',
      mintUrl: 'https://mint.enbox.id',
      walletUrl: 'https://wallet.enbox.id/settings/storage',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      plan: makePlan({
        aiActive: false,
        aiExpiresAt: '2027-01-01T00:00:00.000Z',
        weeksRemaining: 0,
        currentWeek: 13,
        totalWeeks: 13,
        cycleResetsAt: null,
        isFinalWeek: true,
      }),
      workspace: {
        provisioned: false,
        status: 'not_provisioned',
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };

    const deadlineMs = computeNextRecoveryDeadlineMs(expiredOverview);
    assert.equal(deadlineMs, null);
    assert.equal(computeRecoveryTimerDelayMs(expiredOverview, now, null), null);
    // Focus 5s after fetch MUST be throttled (60s window preserved)
    assert.equal(shouldRefreshOnFocus(now - 5_000, deadlineMs, now), false);
    // Focus 60s after fetch refreshes normally
    assert.equal(shouldRefreshOnFocus(now - USAGE_STALE_WINDOW_MS, deadlineMs, now), true);
  });

  it('P2 #23: stacked 26/26 final-week label, non-contradictory expired MediaApprovalCard copy, and SettingsPage storageEstimate wiring', async () => {
    const stackedPlan = makePlan({
      currentWeek: 26,
      totalWeeks: 26,
      weeksRemaining: 1,
      isFinalWeek: true,
      aiExpiresAt: '2027-07-01T12:00:00.000Z',
      buckets: {
        privateAi: {
          percentUsed: 100,
          admissionState: 'weekly_limit',
          hasPendingHold: false,
          resetsAt: '2027-07-01T12:00:00.000Z',
          isFinalWeek: true,
        },
        imageGen: {
          percentUsed: 100,
          admissionState: 'weekly_limit',
          hasPendingHold: false,
          resetsAt: '2027-07-01T12:00:00.000Z',
          isFinalWeek: true,
        },
        videoGen: {
          percentUsed: 10,
          admissionState: 'available',
          hasPendingHold: false,
          resetsAt: '2027-07-01T12:00:00.000Z',
          isFinalWeek: true,
        },
      },
    });
    const overview: AccountOverviewResponse = {
      accountId: 'ac_stacked_26',
      mintUrl: 'https://mint.enbox.id',
      walletUrl: 'https://wallet.enbox.id/settings/storage',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      plan: stackedPlan,
      workspace: {
        provisioned: false,
        status: 'not_provisioned',
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };
    const usageController: AccountUsageController = {
      overview,
      plan: stackedPlan,
      loading: false,
      error: '',
      storageEstimate: UNAVAILABLE_STORAGE_ESTIMATE,
      walletStorageHref: 'https://wallet.enbox.id/settings/storage',
      refresh: async () => overview,
      refreshStorageEstimate: async () => {},
      applyOverview: () => {},
      retry: async () => overview,
    };

    // 1. UsageWidget renders (26/26) and NOT hardcoded (13/13)
    const widgetHtml = renderToStaticMarkup(
      createElement(UsageWidget, { usage: usageController, compact: false, onOpenSettings: () => {} }),
    );
    assert.match(widgetHtml, /Final week \(26\/26\)/);
    assert.doesNotMatch(widgetHtml, /\(13\/13\)/);

    // 2. MediaApprovalCard omits "Private AI chat remains available." on plan_expired AND when privateAi is paused,
    //    and includes it ONLY when plan.aiActive && !isBucketPaused(plan.buckets.privateAi)!
    const imageQuote = quoteExternalMedia({
      kind: 'image',
      model: 'google/gemini-nano-banana-3',
      aspectRatio: '1:1',
      resolution: '1K',
    });
    const imageJob: BackgroundJob = {
      id: 'job-img-copy-1',
      kind: 'assistant.turn',
      status: 'waiting_review',
      title: 'Create image',
      stage: 'waiting_review',
      attempts: 1,
      maxAttempts: 3,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
      nextAttemptAt: '2027-01-01T00:00:00.000Z',
      error: { code: MEDIA_GENERATION_APPROVAL_WAIT_CODE, message: 'Approval required' },
      progress: {
        pendingMedia: {
          requestId: 'req-img-copy',
          revision: 1,
          status: 'pending',
          draft: {
            kind: 'image',
            prompt: 'A quiet pine forest at dawn',
            model: imageQuote.model,
            filename: 'forest.png',
            aspectRatio: imageQuote.aspectRatio,
            resolution: imageQuote.resolution,
            quote: imageQuote,
          },
        },
      },
    };

    const expiredPlan = makePlan({
      aiActive: false,
      aiExpiresAt: '2027-05-01T00:00:00.000Z',
      buckets: {
        privateAi: {
          percentUsed: 100,
          admissionState: 'plan_expired',
          hasPendingHold: false,
          resetsAt: '2027-05-01T00:00:00.000Z',
          isFinalWeek: true,
        },
        imageGen: {
          percentUsed: 20,
          admissionState: 'plan_expired',
          hasPendingHold: false,
          resetsAt: '2027-05-01T00:00:00.000Z',
          isFinalWeek: true,
        },
        videoGen: {
          percentUsed: 10,
          admissionState: 'plan_expired',
          hasPendingHold: false,
          resetsAt: '2027-05-01T00:00:00.000Z',
          isFinalWeek: true,
        },
      },
    });
    const expiredCardHtml = renderToStaticMarkup(
      createElement(MediaApprovalCard, { job: imageJob, plan: expiredPlan, onChanged: () => {} }),
    );
    assert.match(expiredCardHtml, /Image generation is paused/);
    assert.doesNotMatch(expiredCardHtml, /Private AI chat remains available/);

    // Both imageGen & privateAi weekly_limit -> must NOT claim Private AI chat remains available
    const bothPausedCardHtml = renderToStaticMarkup(
      createElement(MediaApprovalCard, { job: imageJob, plan: stackedPlan, onChanged: () => {} }),
    );
    assert.match(bothPausedCardHtml, /Image generation is paused/);
    assert.doesNotMatch(bothPausedCardHtml, /Private AI chat remains available/);

    // Only imageGen paused while privateAi is available -> DOES show Private AI chat remains available
    const onlyImagePausedPlan = makePlan({
      buckets: {
        ...makePlan().buckets,
        imageGen: {
          percentUsed: 100,
          admissionState: 'weekly_limit',
          hasPendingHold: false,
          resetsAt: '2027-01-08T12:00:00.000Z',
          isFinalWeek: false,
        },
      },
    });
    const imageOnlyPausedHtml = renderToStaticMarkup(
      createElement(MediaApprovalCard, { job: imageJob, plan: onlyImagePausedPlan, onChanged: () => {} }),
    );
    assert.match(imageOnlyPausedHtml, /Image generation is paused/);
    assert.match(imageOnlyPausedHtml, /Private AI chat remains available\./);

    // 3. SettingsPage wires storageEstimate into PlanAndUsageSection (plan-storage-unavailable renders!)
    const settingsSource = readFileSync(new URL('../src/settings/SettingsPage.tsx', import.meta.url), 'utf8');
    const planSectionJsx = settingsSource.match(/<PlanAndUsageSection[\s\S]*?\/>/)?.[0] ?? '';
    assert.match(planSectionJsx, /storageEstimate=\{storageEstimate\}/);
    const planHtml = renderToStaticMarkup(
      createElement(PlanAndUsageSection, {
        ownerDid: 'did:dht:alice',
        overview,
        loadingOverview: false,
        overviewError: '',
        storageEstimate: UNAVAILABLE_STORAGE_ESTIMATE,
        onReloadOverview: () => {},
        onRedeemedOverview: () => {},
      }),
    );
    assert.match(planHtml, /data-testid="plan-storage-unavailable"/);
    assert.match(planHtml, /Cloud Storage: Unavailable/);
  });

  it('Round 2 P2 #3/#4 & cleanup: fail-closed EmptyInviteGrants, >10m batch TTL parity, AI-only onboarding preserves unbound ?st=, ensureFreshStorageHandoffLink reconciles first, and check-starter-storage requires invite code', async () => {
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

    // 1. P2 #3a: assertCanConsumeInviteGrantsLocked fails closed on empty grants (400 EmptyInviteGrants)
    const emptyStorage = createMemoryStorage();
    await assert.rejects(
      () => assertCanConsumeInviteGrantsLocked({ grants: [], ownerDid: undefined, storage: emptyStorage }),
      err => err instanceof MintProtocolError && err.status === 400 && err.code === 'EmptyInviteGrants',
    );

    // 2. P2 #3b: TTL parity for PreparedBlindBatch + empty info.grants guard:
    //    - An expired (>10m) batch is not resumable and fails closed (400 EmptyInviteGrants, 0 Mint calls).
    //    - An unexpired (<10m) batch with empty info.grants resolves its grants and blocks overwriting pending AI!
    const skewStorage = createMemoryStorage();
    const staleCode = 'ENBOX-SKEW-301S';
    const staleCodeHash = createHash('sha256').update(staleCode).digest('hex');
    skewStorage.setItem(
      PENDING_AI_REDEEM_KEY,
      JSON.stringify({
        intentId: 'existing-ai-intent',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'm-existing', sig: 's-existing' },
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    writePreparedBlindBatch(
      {
        inviteCodeHash: staleCodeHash,
        mintUrl: 'https://mint.enbox.id',
        createdAtMs: Date.now() - (PREPARED_BLIND_RECOVERY_TTL_MS + 10_000),
        states: [
          {
            inviteCodeHash: staleCodeHash,
            kid: 'briand:plan-13w:2027-Q1',
            aud: 'briand',
            unit: 'plan-13w',
            preparedMsg: 'pm',
            blindedMsg: 'bm',
            inv: 'inv',
          },
        ],
      },
      skewStorage,
    );
    assert.equal(readPreparedBlindBatch('https://mint.enbox.id', staleCodeHash, skewStorage), null);
    let mintRedeemCalls = 0;
    const baseFetch: typeof fetch = async (input, init) => {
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
        mintRedeemCalls += 1;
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
      if (url === `${DEFAULT_PUBLIC_API_ORIGIN}/api/onboarding/storage-handoff`) {
        return new Response(
          JSON.stringify({
            handoffId: 'handoff_ai_plus_existing_dwn',
            reclaimSecret: 'sec_reused',
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      if (url.includes('/api/onboarding/storage-handoff/')) {
        return new Response(JSON.stringify({ available: true, claimed: false }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await assert.rejects(
      () =>
        prepareOnboardingStorageHandoff({
          inviteCode: staleCode,
          inviteInfo: {
            valid: true,
            template: '',
            label: 'Resume',
            grants: [],
            remainingUses: 0,
            expiresAt: null,
            resumable: true,
          },
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage: skewStorage,
          fetchFn: baseFetch,
        }),
      err => err instanceof MintProtocolError && err.status === 400 && err.code === 'EmptyInviteGrants',
    );
    assert.equal(mintRedeemCalls, 0);
    assert.equal(getPendingAiRedeem(undefined, skewStorage)?.intentId, 'existing-ai-intent');

    // Unexpired resumable batch with empty info.grants resolves its grants & blocks overwriting pending AI!
    writePreparedBlindBatch(
      {
        inviteCodeHash: staleCodeHash,
        mintUrl: 'https://mint.enbox.id',
        createdAtMs: Date.now() - 30_000,
        states: [
          {
            inviteCodeHash: staleCodeHash,
            kid: 'briand:plan-13w:2027-Q1',
            aud: 'briand',
            unit: 'plan-13w',
            preparedMsg: 'pm',
            blindedMsg: 'bm',
            inv: 'inv',
          },
        ],
      },
      skewStorage,
    );
    await assert.rejects(
      () =>
        prepareOnboardingStorageHandoff({
          inviteCode: staleCode,
          inviteInfo: {
            valid: true,
            template: '',
            label: 'Resume',
            grants: [],
            remainingUses: 0,
            expiresAt: null,
            resumable: true,
          },
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage: skewStorage,
          fetchFn: baseFetch,
        }),
      /Finish activating your pending Private AI plan/i,
    );
    assert.equal(mintRedeemCalls, 0);
    assert.equal(getPendingAiRedeem(undefined, skewStorage)?.intentId, 'existing-ai-intent');

    // 3. P2 #4: Redeeming AI-only briand-ai-13w while an unbound PENDING_STORAGE_HANDOFF_KEY exists
    //    uploads & returns the existing storage handoff so ?st= stays attached on phone/QR onboarding!
    const qrStorage = createMemoryStorage();
    qrStorage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'unbound-dwn-msg', sig: 'unbound-dwn-sig' }],
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    const returnedHandoff = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-AI-QR',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage: qrStorage,
      fetchFn: baseFetch,
    });
    assert.equal(mintRedeemCalls, 1);
    assert.ok(returnedHandoff);
    assert.equal(returnedHandoff.handoffId, 'handoff_ai_plus_existing_dwn');
    assert.equal(returnedHandoff.handoffToken, 'handoff_ai_plus_existing_dwn');
    assert.ok(getPendingAiRedeem(undefined, qrStorage));

    // Bound foreign storage handoff MUST NOT be returned when redeeming AI-only invite
    const foreignStorage = createMemoryStorage();
    foreignStorage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'foreign-dwn', sig: 'foreign-sig' }],
        boundOwnerDid: 'did:dht:other-wallet',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    const foreignResult = await prepareOnboardingStorageHandoff({
      inviteCode: 'ENBOX-AI-FOREIGN-ST',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage: foreignStorage,
      fetchFn: baseFetch,
    });
    assert.equal(foreignResult, null);
    assert.ok(getPendingAiRedeem(undefined, foreignStorage));

    // 4. ensureFreshStorageHandoffLink reconciles first: claimed:true clears slot & does NOT re-upload!
    const claimedStorage = createMemoryStorage();
    claimedStorage.setItem(
      PENDING_STORAGE_HANDOFF_KEY,
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'claimed-phone', sig: 'claimed-sig' }],
        handoffId: 'handoff_phone_claimed',
        apiBase: DEFAULT_PUBLIC_API_ORIGIN,
        boundOwnerDid: 'did:dht:alice',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    let uploadPosts = 0;
    const claimedResult = await ensureFreshStorageHandoffLink({
      ownerDid: 'did:dht:alice',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage: claimedStorage,
      fetchFn: async input => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('/api/onboarding/storage-handoff/handoff_phone_claimed')) {
          return new Response(JSON.stringify({ available: false, claimed: true }), { status: 200 });
        }
        uploadPosts += 1;
        throw new Error('Must not re-upload already claimed tokens');
      },
    });
    assert.equal(claimedResult, null);
    assert.equal(uploadPosts, 0);
    assert.equal(claimedStorage.getItem(PENDING_STORAGE_HANDOFF_KEY), null);

    // 5. enbox:check-starter-storage ignores stale getInviteInfo when getInviteCode() is empty
    const listeners: Array<(event: MessageEvent) => void> = [];
    const prevWindow = setGlobalProp('window', {
      addEventListener: (_type: string, fn: (event: MessageEvent) => void) => listeners.push(fn),
      removeEventListener: (_type: string, fn: (event: MessageEvent) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    });
    try {
      const posted: Array<Record<string, unknown>> = [];
      const stop = createStarterStorageMessageListener({
        getInviteCode: () => null,
        getInviteInfo: () => ({
          valid: true,
          template: 'briand-early-access',
          label: 'Early Access',
          grants: TEMPLATES['briand-early-access']!.grants,
          remainingUses: 1,
          expiresAt: null,
        }),
        storage: createMemoryStorage(),
        allowedOrigins: ['https://wallet.enbox.id'],
      });
      for (const fn of [...listeners]) {
        fn({
          origin: 'https://wallet.enbox.id',
          source: { postMessage: (msg: Record<string, unknown>) => posted.push(msg) },
          data: { type: 'enbox:check-starter-storage', requestId: 'req-empty-code' },
        } as unknown as MessageEvent);
      }
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(posted.length, 0);
      stop();
    } finally {
      restoreGlobalProp('window', prevWindow);
    }
  });
});

describe('Round 3 regression coverage (Rev 1 P1 #1 keyed prepared blind batches)', () => {
  it('preserves Invite A recovery batch across starting/succeeding Invite B, permanent 4xx on Invite C, and reload — replaying identical blinded outputs while allowing AI-only with pending storage', async () => {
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

    const storage = createMemoryStorage();
    const receipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
    const seenOutputsByCode = new Map<string, string[]>();
    const consumedUsesByCode = new Map<string, number>();

    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
      if (url.endsWith('/v1/invites/info')) {
        const body = JSON.parse(String(init?.body)) as { inviteCode: string };
        const tpl =
          body.inviteCode === 'ENBOX-INVITE-B-DWN' ? TEMPLATES['dwn-storage-1gb-1yr']! : TEMPLATES['briand-ai-13w']!;
        const used = consumedUsesByCode.get(body.inviteCode) ?? 0;
        const valid = body.inviteCode !== 'ENBOX-INVITE-C-404' && used === 0;
        return new Response(
          JSON.stringify({
            valid: body.inviteCode === 'ENBOX-INVITE-C-404' ? true : valid,
            template: tpl.id,
            label: tpl.label,
            grants: tpl.grants,
            remainingUses: body.inviteCode === 'ENBOX-INVITE-C-404' ? 1 : valid ? 1 : 0,
            expiresAt: null,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/v1/invites/redeem')) {
        const body = JSON.parse(String(init?.body)) as {
          inviteCode: string;
          outputs: Array<{ kid: string; blindedMsg: string }>;
        };
        if (body.inviteCode === 'ENBOX-INVITE-C-404') {
          return new Response(JSON.stringify({ code: 'InviteNotFound', message: 'Not found' }), { status: 404 });
        }
        const outJson = JSON.stringify(body.outputs);
        const list = seenOutputsByCode.get(body.inviteCode) ?? [];
        list.push(outJson);
        seenOutputsByCode.set(body.inviteCode, list);
        const receiptKey = createHash('sha256').update(`redeem:${body.inviteCode}:${outJson}`).digest('hex');
        if (!receipts.has(receiptKey)) {
          consumedUsesByCode.set(body.inviteCode, (consumedUsesByCode.get(body.inviteCode) ?? 0) + 1);
          receipts.set(
            receiptKey,
            body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(keys.get(o.kid)!.privateKey, o.blindedMsg) })),
          );
          if (body.inviteCode === 'ENBOX-INVITE-A-AI') {
            // Simulate lost 200 AFTER Mint committed Invite A!
            throw new TypeError('Simulated dropped response on Invite A');
          }
        }
        return new Response(JSON.stringify({ signatures: receipts.get(receiptKey) }), { status: 200 });
      }
      if (url === `${DEFAULT_PUBLIC_API_ORIGIN}/api/onboarding/storage-handoff`) {
        return new Response(
          JSON.stringify({
            handoffId: 'handoff_invite_b_1',
            reclaimSecret: 'sec_b',
            expiresAt: new Date(Date.now() + 900_000).toISOString(),
          }),
          { status: 201 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const overview: AccountOverviewResponse = {
      accountId: 'ac_keyed_batches',
      mintUrl: 'https://mint.enbox.id',
      walletUrl: 'https://wallet.enbox.id/settings/storage',
      suspended: false,
      vmSeatActive: true,
      vmSeatExpiresAt: '2028-01-01T00:00:00.000Z',
      plan: makePlan({ totalWeeks: 26, currentWeek: 1 }),
      workspace: {
        provisioned: false,
        status: 'not_provisioned',
        region: null,
        activeComputeSeconds: 0,
        updatedAt: null,
      },
    };

    // 1. Invite A (AI-only) commits on Mint, then response is lost -> batch A saved under keyed map
    await assert.rejects(
      () =>
        redeemInviteForAccount({
          ownerDid: 'did:dht:alice',
          inviteCode: 'ENBOX-INVITE-A-AI',
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage,
          fetchFn,
          redeemOnGateway: async () => {
            throw new Error('Should not reach gateway when Mint response dropped');
          },
        }),
      /Simulated dropped response on Invite A/,
    );
    assert.equal(consumedUsesByCode.get('ENBOX-INVITE-A-AI'), 1);
    assert.equal(await hasMatchingPreparedBatch('ENBOX-INVITE-A-AI', undefined, storage), true);

    // 2. Start AND succeed on Invite B (storage-only) -> removes ONLY Invite B's entry, NEVER touching Invite A!
    const bResult = await redeemInviteForAccount({
      ownerDid: 'did:dht:alice',
      inviteCode: 'ENBOX-INVITE-B-DWN',
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async () => {
        throw new Error('No AI redeem expected for storage-only Invite B');
      },
    });
    assert.equal(bResult.appliedAi, false);
    assert.equal(bResult.storageHandoff?.handoffId, 'handoff_invite_b_1');
    assert.equal(await hasMatchingPreparedBatch('ENBOX-INVITE-B-DWN', undefined, storage), false);
    assert.equal(await hasMatchingPreparedBatch('ENBOX-INVITE-A-AI', undefined, storage), true);

    // 3. Definitive 404 on Invite C removes ONLY Invite C's entry, NEVER touching Invite A!
    await assert.rejects(
      () =>
        redeemInviteForAccount({
          ownerDid: 'did:dht:alice',
          inviteCode: 'ENBOX-INVITE-C-404',
          apiBase: DEFAULT_PUBLIC_API_ORIGIN,
          storage,
          fetchFn,
          redeemOnGateway: async () => {
            throw new Error('Should not reach gateway on 404');
          },
        }),
      /invalid, already used, or expired/i,
    );
    assert.equal(await hasMatchingPreparedBatch('ENBOX-INVITE-C-404', undefined, storage), false);
    assert.equal(await hasMatchingPreparedBatch('ENBOX-INVITE-A-AI', undefined, storage), true);

    // 4. Simulate reload (fresh Mint config cache, same browser storage):
    //    Invite A is STILL resumable even while Invite B's storage tokens are pending,
    //    and replays byte-identical blinded outputs to Mint!
    clearMintConfigCache();
    const previewA = await inspectInviteForRedemption('ENBOX-INVITE-A-AI', { storage, fetchFn });
    assert.equal(previewA.valid, true);
    assert.equal(previewA.resumable, true);
    assert.equal(previewA.remainingUses, 0);

    let gatewayCalls = 0;
    const recoveredA = await redeemInviteForAccount({
      ownerDid: 'did:dht:alice',
      inviteCode: 'ENBOX-INVITE-A-AI',
      inviteInfo: previewA,
      apiBase: DEFAULT_PUBLIC_API_ORIGIN,
      storage,
      fetchFn,
      redeemOnGateway: async tokens => {
        gatewayCalls += 1;
        assert.equal(tokens.length, 1);
        return {
          redeemed: { addedWeeks: 13, totalWeeks: 26, aiExpiresAt: null, vmSeatExpiresAt: null },
          overview,
        };
      },
    });
    assert.equal(recoveredA.appliedAi, true);
    assert.equal(gatewayCalls, 1);
    assert.equal(consumedUsesByCode.get('ENBOX-INVITE-A-AI'), 1);
    const outputsA = seenOutputsByCode.get('ENBOX-INVITE-A-AI')!;
    assert.equal(outputsA.length, 2);
    assert.equal(outputsA[0], outputsA[1], 'Invite A MUST replay byte-identical blinded outputs');
    // Unrelated pending storage from Invite B remains intact!
    assert.equal(getPendingStorageHandoff('did:dht:alice', storage)?.handoffId, 'handoff_invite_b_1');
    // Storage key is removed once the last prepared batch finishes!
    assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);
  });

  it('prunes expired entries past TTL, caps to 16 newest entries, and handles legacy single-entry or corrupt shapes safely', () => {
    const storage = createMemoryStorage();
    const baseNow = 1_800_000_000_000;
    const makeBatch = (id: string, createdAtMs: number, mintUrl = 'https://mint.enbox.id') => ({
      inviteCodeHash: `hash-${id}`,
      mintUrl,
      createdAtMs,
      states: [
        {
          inviteCodeHash: `hash-${id}`,
          kid: 'briand:plan-13w:2027-Q1',
          aud: 'briand',
          unit: 'plan-13w',
          preparedMsg: `pm-${id}`,
          blindedMsg: `bm-${id}`,
          inv: `inv-${id}`,
        },
      ],
    });

    // 1. Legacy single-entry shape is read without throwing and upgraded safely
    storage.setItem(PREPARED_BLIND_STATE_KEY, JSON.stringify(makeBatch('legacy', baseNow - 10_000)));
    const legacyRead = readPreparedBlindBatch('https://mint.enbox.id/', 'hash-legacy', storage, baseNow);
    assert.ok(legacyRead);
    assert.equal(legacyRead.inviteCodeHash, 'hash-legacy');

    // 2. Corrupt JSON is safely ignored (no throw)
    storage.setItem(PREPARED_BLIND_STATE_KEY, '{not-valid-json');
    assert.deepEqual(readPreparedBlindBatches(storage, baseNow), {});
    storage.setItem(PREPARED_BLIND_STATE_KEY, JSON.stringify({ entries: 'bad-shape' }));
    assert.deepEqual(readPreparedBlindBatches(storage, baseNow), {});

    // 3. Cap at MAX_PREPARED_BLIND_BATCHES (16) newest entries; retain 10m..24h expired batches without resuming; prune >24h
    storage.removeItem(PREPARED_BLIND_STATE_KEY);
    // Between 10m and 24h: retained for support guidance, NOT returned as resumable
    writePreparedBlindBatch(makeBatch('expired-10m', baseNow - PREPARED_BLIND_RECOVERY_TTL_MS - 1), storage, baseNow);
    assert.equal(readPreparedBlindBatch('https://mint.enbox.id', 'hash-expired-10m', storage, baseNow), null);
    assert.ok(readRetainedPreparedBlindBatch('https://mint.enbox.id', 'hash-expired-10m', storage, baseNow));

    // Past 24h retention: pruned cleanly from storage
    storage.removeItem(PREPARED_BLIND_STATE_KEY);
    writePreparedBlindBatch(
      makeBatch('expired-24h', baseNow - PREPARED_BLIND_EXPIRED_RETENTION_MS - 1),
      storage,
      baseNow,
    );
    assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);
    assert.deepEqual(readRetainedPreparedBlindBatches(storage, baseNow), {});

    for (let i = 0; i < MAX_PREPARED_BLIND_BATCHES + 4; i += 1) {
      writePreparedBlindBatch(makeBatch(`item-${i}`, baseNow - 50_000 + i * 1_000), storage, baseNow);
    }
    const all = readPreparedBlindBatches(storage, baseNow);
    assert.equal(Object.keys(all).length, MAX_PREPARED_BLIND_BATCHES);
    assert.equal(all[preparedBlindBatchKey('https://mint.enbox.id', 'hash-item-0')], undefined);
    assert.equal(all[preparedBlindBatchKey('https://mint.enbox.id', 'hash-item-3')], undefined);
    assert.ok(all[preparedBlindBatchKey('https://mint.enbox.id', 'hash-item-4')]);
    assert.ok(all[preparedBlindBatchKey('https://mint.enbox.id', `hash-item-${MAX_PREPARED_BLIND_BATCHES + 3}`)]);

    // Removing one entry leaves all other entries intact
    removePreparedBlindBatch('https://mint.enbox.id', 'hash-item-10', storage, baseNow);
    const afterRemove = readPreparedBlindBatches(storage, baseNow);
    assert.equal(Object.keys(afterRemove).length, MAX_PREPARED_BLIND_BATCHES - 1);
    assert.equal(afterRemove[preparedBlindBatchKey('https://mint.enbox.id', 'hash-item-10')], undefined);
    assert.ok(afterRemove[preparedBlindBatchKey('https://mint.enbox.id', 'hash-item-11')]);
  });

  it('Round 3 P2 #3 & #4 & simplification: tie-order pruning is strictly idempotent after needsRewrite, entitlement details propagate in media/voice/job ApiErrors, and hasPendingHold is unified', async () => {
    // 1. P2 #3: Equal-createdAtMs entries stay strictly ordered across needsRewrite read + next write!
    const tieStorage = createMemoryStorage();
    const now = Date.now();
    const makeTiedBatch = (id: string, createdAtMs = now) => ({
      inviteCodeHash: `hash-${id}`,
      mintUrl: 'https://mint.enbox.id',
      createdAtMs,
      states: [
        {
          inviteCodeHash: `hash-${id}`,
          kid: 'briand:plan-13w:2027-Q1',
          aud: 'briand',
          unit: 'plan-13w',
          preparedMsg: `pm-${id}`,
          blindedMsg: `bm-${id}`,
          inv: `inv-${id}`,
        },
      ],
    });
    const rawEntries: Record<string, ReturnType<typeof makeTiedBatch>> = {
      [preparedBlindBatchKey('https://mint.enbox.id', 'hash-expired')]: makeTiedBatch(
        'expired',
        now - PREPARED_BLIND_RECOVERY_TTL_MS - 10_000,
      ),
    };
    for (let i = 0; i < MAX_PREPARED_BLIND_BATCHES; i += 1) {
      rawEntries[preparedBlindBatchKey('https://mint.enbox.id', `hash-b${i}`)] = makeTiedBatch(`b${i}`, now);
    }
    tieStorage.setItem(PREPARED_BLIND_STATE_KEY, JSON.stringify({ entries: rawEntries }));

    // Real-clock read triggers needsRewrite (prunes expired entry and persists map)
    const afterFirstRead = readPreparedBlindBatches(tieStorage);
    assert.equal(Object.keys(afterFirstRead).length, MAX_PREPARED_BLIND_BATCHES);
    // Repeated reads preserve exact key order (strictly idempotent)
    const afterSecondRead = readPreparedBlindBatches(tieStorage);
    assert.deepEqual(Object.keys(afterSecondRead), Object.keys(afterFirstRead));

    // Writing a 17th entry at the exact same timestamp MUST evict oldest (b0), NEVER newest prior (b15)!
    writePreparedBlindBatch(makeTiedBatch('b16', now), tieStorage);
    const afterWrite17 = readPreparedBlindBatches(tieStorage);
    assert.equal(Object.keys(afterWrite17).length, MAX_PREPARED_BLIND_BATCHES);
    assert.equal(afterWrite17[preparedBlindBatchKey('https://mint.enbox.id', 'hash-b0')], undefined);
    assert.ok(afterWrite17[preparedBlindBatchKey('https://mint.enbox.id', 'hash-b1')]);
    assert.ok(afterWrite17[preparedBlindBatchKey('https://mint.enbox.id', 'hash-b15')]);
    assert.ok(afterWrite17[preparedBlindBatchKey('https://mint.enbox.id', 'hash-b16')]);

    // 2. P2 #4: parseMediaApprovalResponse preserves EntitlementErrorDetails for bucket/reset errorText copy
    const mediaLimitRes = new Response(
      JSON.stringify({
        error: 'Weekly video limit reached',
        code: 'WEEKLY_LIMIT_REACHED',
        bucket: 'video_gen',
        isFinalWeek: true,
        resetsAt: '2027-01-08T12:00:00.000Z',
      }),
      { status: 402, headers: { 'content-type': 'application/json' } },
    );
    await assert.rejects(
      () => parseMediaApprovalResponse(mediaLimitRes),
      err => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, 'WEEKLY_LIMIT_REACHED');
        assert.deepEqual(err.details, {
          bucket: 'video_gen',
          isFinalWeek: true,
          resetsAt: '2027-01-08T12:00:00.000Z',
        });
        assert.match(errorText(err), /Video allowance during your final week/i);
        assert.doesNotMatch(errorText(err), /Private AI|\$\d|credits/i);
        return true;
      },
    );

    // Verify useChatVoice and useChatMutations wire extractEntitlementErrorDetails into ApiError
    const voiceSource = readFileSync(new URL('../src/voice/useChatVoice.ts', import.meta.url), 'utf8');
    assert.match(voiceSource, /extractEntitlementErrorDetails\(data\)/);
    const mutationsSource = readFileSync(new URL('../src/chat/useChatMutations.ts', import.meta.url), 'utf8');
    assert.match(mutationsSource, /extractEntitlementErrorDetails\(job\.error\)/);
    assert.deepEqual(extractEntitlementErrorDetails({ bucket: 'safety', resetsAt: '2027-01-08T12:00:00.000Z' }), {
      bucket: 'safety',
      resetsAt: '2027-01-08T12:00:00.000Z',
    });

    // 3. Unified hasPendingHold helper
    const basePlan = makePlan();
    assert.equal(hasPendingHold(null), false);
    assert.equal(hasPendingHold(basePlan), false);
    assert.equal(
      hasPendingHold({
        buckets: {
          ...basePlan.buckets,
          imageGen: { ...basePlan.buckets.imageGen, admissionState: 'pending_hold', hasPendingHold: true },
        },
      }),
      true,
    );
  });

  it('Simplification #1: enforces fixed 10m recovery window from createdAtMs (never sliding), retains 10m..24h expired batches for Support ID guidance, and redeems unused multi-use invites fresh past 10m', async () => {
    clearMintConfigCache();
    assert.equal(PREPARED_BLIND_RECOVERY_TTL_MS, 10 * 60_000);
    const MINT_IDEMPOTENCY_TTL_MS = 15 * 60_000;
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
    const t0 = 1_800_000_000_000;
    const t4m30s = t0 + 4 * 60_000 + 30_000;
    const t5m10s = t0 + 5 * 60_000 + 10_000;
    const t10m10s = t0 + 10 * 60_000 + 10_000;
    const t24h1m = t0 + PREPARED_BLIND_EXPIRED_RETENTION_MS + 60_000;
    const tpl = TEMPLATES['briand-ai-13w']!;
    const cachedPreview = {
      valid: true,
      template: tpl.id,
      label: tpl.label,
      grants: tpl.grants,
      remainingUses: 1,
      expiresAt: null,
    };

    // Case 1: 0:00 lost request -> 4:30 commit/lost reply -> 5:10 retry recovers cleanly with byte-identical blinded outputs!
    {
      const storage = createMemoryStorage();
      const code = 'ENBOX-FIXED-10M-1';
      const codeHash = createHash('sha256').update(code).digest('hex');
      let nowMs = t0;
      let consumedUses = 0;
      let redeemCalls = 0;
      const seenOutputs: string[] = [];
      let receipt: {
        outputsJson: string;
        committedAtMs: number;
        signatures: Array<{ kid: string; blindSig: string }>;
      } | null = null;

      const fetchFn: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          return new Response(
            JSON.stringify({
              ...cachedPreview,
              valid: consumedUses === 0,
              remainingUses: consumedUses === 0 ? 1 : 0,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v1/invites/redeem')) {
          redeemCalls += 1;
          const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
          const outputsJson = JSON.stringify(body.outputs);
          seenOutputs.push(outputsJson);

          if (redeemCalls === 1) {
            // 0:00 — request lost BEFORE reaching Mint
            throw new TypeError('Request lost before reaching Mint');
          }
          if (redeemCalls === 2) {
            // 4:30 — Mint commits and starts its 15m receipt clock, then reply drops!
            consumedUses += 1;
            receipt = {
              outputsJson,
              committedAtMs: nowMs,
              signatures: body.outputs.map(o => ({
                kid: o.kid,
                blindSig: blindSign(keys.get(o.kid)!.privateKey, o.blindedMsg),
              })),
            };
            throw new TypeError('Reply lost after Mint commit');
          }
          // 5:10 — Mint replays its 15m receipt from 4:30 (only 40s elapsed!)
          if (
            receipt &&
            receipt.outputsJson === outputsJson &&
            nowMs - receipt.committedAtMs <= MINT_IDEMPOTENCY_TTL_MS
          ) {
            return new Response(JSON.stringify({ signatures: receipt.signatures }), { status: 200 });
          }
          return new Response(JSON.stringify({ code: 'InviteExhausted', message: 'Already redeemed' }), {
            status: 409,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      // 0:00 — request lost
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: cachedPreview, storage, fetchFn, nowMs }),
        /Request lost/,
      );
      assert.equal(consumedUses, 0);
      const afterAttempt1 = readPreparedBlindBatch('https://mint.enbox.id', codeHash, storage, nowMs)!;
      assert.equal(afterAttempt1.createdAtMs, t0);
      assert.equal('lastAttemptAtMs' in afterAttempt1, false);

      // 4:30 — retry reaches Mint, commits, and reply is lost; fixed createdAtMs stays at 0:00
      nowMs = t4m30s;
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: cachedPreview, storage, fetchFn, nowMs }),
        /Reply lost/,
      );
      assert.equal(consumedUses, 1);
      const afterAttempt2 = readPreparedBlindBatch('https://mint.enbox.id', codeHash, storage, nowMs)!;
      assert.equal(afterAttempt2.createdAtMs, t0);

      // 5:10 — well within fixed 10m window -> STILL resumable and recovers byte-identical blinded outputs!
      nowMs = t5m10s;
      assert.equal(await hasMatchingPreparedBatch(code, undefined, storage, nowMs), true);
      const resumablePreview = await inspectInviteForRedemption(code, { storage, fetchFn, nowMs });
      assert.equal(resumablePreview.valid, true);
      assert.equal(resumablePreview.resumable, true);

      const recovered = await redeemTypedInvite({
        inviteCode: code,
        inviteInfo: cachedPreview,
        storage,
        fetchFn,
        nowMs,
      });
      assert.equal(consumedUses, 1);
      assert.equal(recovered.aiTokens.length, 1);
      assert.equal(seenOutputs.length, 3);
      assert.equal(seenOutputs[0], seenOutputs[1], '4:30 retry must reuse 0:00 blinded outputs');
      assert.equal(seenOutputs[1], seenOutputs[2], '5:10 retry must replay identical blinded outputs');
      assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);
    }

    // Case 2: 0:00 commit/lost reply -> 4:30 lost reply -> 10:10 retry does NOT extend the window and does NOT replay
    // (surfaces Support ID guidance instead, preventing any multi-use double-consume!), and 24h retention prunes cleanly.
    {
      const storage = createMemoryStorage();
      const code = 'ENBOX-FIXED-10M-2';
      const codeHash = createHash('sha256').update(code).digest('hex');
      let nowMs = t0;
      let consumedUses = 0;
      let redeemCalls = 0;
      const seenOutputs: string[] = [];
      let receipt: {
        outputsJson: string;
        committedAtMs: number;
        signatures: Array<{ kid: string; blindSig: string }>;
      } | null = null;

      const fetchFn: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          return new Response(
            JSON.stringify({
              ...cachedPreview,
              valid: consumedUses === 0,
              remainingUses: consumedUses === 0 ? 1 : 0,
            }),
            { status: 200 },
          );
        }
        if (url.endsWith('/v1/invites/redeem')) {
          redeemCalls += 1;
          const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
          const outputsJson = JSON.stringify(body.outputs);
          seenOutputs.push(outputsJson);

          if (redeemCalls === 1) {
            consumedUses += 1;
            receipt = {
              outputsJson,
              committedAtMs: nowMs,
              signatures: body.outputs.map(o => ({
                kid: o.kid,
                blindSig: blindSign(keys.get(o.kid)!.privateKey, o.blindedMsg),
              })),
            };
            throw new TypeError('Reply lost after commit at 0:00');
          }
          if (redeemCalls === 2) {
            // 4:30 retry hits Mint receipt, reply drops again — must NEVER slide the 10m window!
            throw new TypeError('Reply lost again at 4:30');
          }
          if (
            receipt &&
            receipt.outputsJson === outputsJson &&
            nowMs - receipt.committedAtMs <= MINT_IDEMPOTENCY_TTL_MS
          ) {
            return new Response(JSON.stringify({ signatures: receipt.signatures }), { status: 200 });
          }
          return new Response(JSON.stringify({ code: 'InviteExhausted', message: 'Already redeemed' }), {
            status: 409,
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      };

      // 0:00 — Mint commits, reply lost
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: cachedPreview, storage, fetchFn, nowMs }),
        /Reply lost after commit at 0:00/,
      );
      assert.equal(consumedUses, 1);
      assert.equal(seenOutputs.length, 1);

      // 4:30 — retry replays identical outputs, reply drops again; createdAtMs remains fixed at 0:00
      nowMs = t4m30s;
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: cachedPreview, storage, fetchFn, nowMs }),
        /Reply lost again at 4:30/,
      );
      assert.equal(seenOutputs.length, 2);
      assert.equal(seenOutputs[1], seenOutputs[0], '4:30 retry within 10m must replay identical outputs');
      assert.equal(readPreparedBlindBatch('https://mint.enbox.id', codeHash, storage, nowMs)?.createdAtMs, t0);

      // 10:10 — past fixed 10m window (4:30 retry did NOT extend it!): NOT resumable, retained for Support ID guidance
      nowMs = t10m10s;
      assert.equal(await hasMatchingPreparedBatch(code, undefined, storage, nowMs), false);
      assert.equal(readPreparedBlindBatch('https://mint.enbox.id', codeHash, storage, nowMs), null);
      const retainedAt10m10s = readRetainedPreparedBlindBatch('https://mint.enbox.id', codeHash, storage, nowMs);
      assert.ok(retainedAt10m10s, 'expired batch must be retained between 10m and 24h for Support ID guidance');
      assert.equal(retainedAt10m10s.createdAtMs, t0);

      // 2a: /v1/invites/info returning valid:false / remainingUses:0 surfaces Support ID guidance
      await assert.rejects(
        () => inspectInviteForRedemption(code, { storage, fetchFn, nowMs }),
        err => {
          assert.ok(err instanceof MintProtocolError);
          assert.equal(err.status, 409);
          assert.equal(err.code, 'InviteReceiptExpired');
          assert.equal(err.message, INVITE_RECEIPT_EXPIRED_MESSAGE);
          assert.match(err.message, /10-minute recovery window has passed/i);
          assert.match(err.message, /Support ID/i);
          assert.equal(errorText(err), INVITE_RECEIPT_EXPIRED_MESSAGE);
          assert.doesNotMatch(err.message, /\$\d|credits/i);
          return true;
        },
      );
      assert.equal(seenOutputs.length, 2, 'inspectInviteForRedemption must never call /redeem');

      // 2b: redeemTypedInvite without cached preview rejects via /info with Support ID guidance and ZERO /redeem replay
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, storage, fetchFn, nowMs }),
        err => err instanceof MintProtocolError && err.code === 'InviteReceiptExpired',
      );
      assert.equal(seenOutputs.length, 2, 'must never replay expired batch when /info reports 0 uses');

      // 2c: redeemTypedInvite WITH already-loaded preview ({ valid: true, remainingUses: 1 }) generates FRESH outputs
      //     (never replays expired outputs) and surfaces Support ID guidance on 409 InviteExhausted!
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: cachedPreview, storage, fetchFn, nowMs }),
        err => {
          assert.ok(err instanceof MintProtocolError);
          assert.equal(err.status, 409);
          assert.equal(err.code, 'InviteReceiptExpired');
          assert.equal(err.message, INVITE_RECEIPT_EXPIRED_MESSAGE);
          assert.doesNotMatch(err.message, /\$\d|credits/i);
          return true;
        },
      );
      assert.equal(seenOutputs.length, 3);
      assert.notEqual(seenOutputs[2], seenOutputs[0], 'must NEVER replay expired blinded outputs after 10m');
      assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);

      // 2d: Past 24h retention, an expired batch is pruned cleanly and /info falls back to standard invalid state
      writePreparedBlindBatch(retainedAt10m10s, storage, t10m10s);
      assert.equal(readRetainedPreparedBlindBatch('https://mint.enbox.id', codeHash, storage, t24h1m), null);
      const after24h = await inspectInviteForRedemption(code, { storage, fetchFn, nowMs: t24h1m });
      assert.equal(after24h.valid, false);
      assert.equal(after24h.resumable, undefined);
    }

    // Case 3: Unused multi-use invite (0:00 lost request, remainingUses: 2) retried past 10m still redeems fresh cleanly!
    {
      const storage = createMemoryStorage();
      const code = 'ENBOX-FIXED-10M-MULTI';
      const multiPreview = { ...cachedPreview, remainingUses: 2 };
      let nowMs = t0;
      let calls = 0;
      let remainingUses = 2;
      const seenOutputs: string[] = [];

      const fetchFn: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          return new Response(JSON.stringify({ ...multiPreview, remainingUses }), { status: 200 });
        }
        if (url.endsWith('/v1/invites/redeem')) {
          calls += 1;
          const body = JSON.parse(String(init?.body)) as { outputs: Array<{ kid: string; blindedMsg: string }> };
          seenOutputs.push(JSON.stringify(body.outputs));
          if (calls === 1) throw new TypeError('Offline at 0:00');
          remainingUses -= 1;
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
        throw new Error(`Unexpected URL: ${url}`);
      };

      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: multiPreview, storage, fetchFn, nowMs }),
        /Offline/,
      );
      nowMs = t10m10s;
      assert.equal(await hasMatchingPreparedBatch(code, undefined, storage, nowMs), false);
      const freshInfo = await inspectInviteForRedemption(code, { storage, fetchFn, nowMs });
      assert.equal(freshInfo.valid, true);
      assert.equal(freshInfo.remainingUses, 2);
      assert.equal(freshInfo.resumable, undefined);

      const ok = await redeemTypedInvite({ inviteCode: code, inviteInfo: freshInfo, storage, fetchFn, nowMs });
      assert.equal(ok.aiTokens.length, 1);
      assert.equal(remainingUses, 1);
      assert.equal(seenOutputs.length, 2);
      assert.notEqual(seenOutputs[1], seenOutputs[0], 'must generate fresh blinded outputs past 10m');
      assert.equal(storage.getItem(PREPARED_BLIND_STATE_KEY), null);
    }

    // Case 4: Multi-use invite (remainingUses: 4) with stale resumable: true inviteInfo past 10m MUST reject
    // with InviteReceiptExpired and send ZERO /v1/invites/redeem calls instead of consuming another use!
    {
      const storage = createMemoryStorage();
      const code = 'ENBOX-STALE-RESUMABLE-MULTI';
      const staleMultiResumableInfo = { ...cachedPreview, remainingUses: 4, resumable: true };
      let nowMs = t0;
      let redeemCalls = 0;

      const fetchFn: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/.well-known/mint-config.json')) return new Response(JSON.stringify(config), { status: 200 });
        if (url.endsWith('/v1/invites/info')) {
          return new Response(JSON.stringify({ ...cachedPreview, remainingUses: 4 }), { status: 200 });
        }
        if (url.endsWith('/v1/invites/redeem')) {
          redeemCalls += 1;
          if (redeemCalls === 1) throw new TypeError('Dropped 200 at 0:00');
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
        throw new Error(`Unexpected URL: ${url}`);
      };

      await assert.rejects(
        () =>
          redeemTypedInvite({
            inviteCode: code,
            inviteInfo: { ...cachedPreview, remainingUses: 4 },
            storage,
            fetchFn,
            nowMs,
          }),
        /Dropped 200/,
      );
      assert.equal(redeemCalls, 1);

      nowMs = t10m10s;
      await assert.rejects(
        () => redeemTypedInvite({ inviteCode: code, inviteInfo: staleMultiResumableInfo, storage, fetchFn, nowMs }),
        err =>
          err instanceof MintProtocolError &&
          err.status === 409 &&
          err.code === 'InviteReceiptExpired' &&
          err.message === INVITE_RECEIPT_EXPIRED_MESSAGE,
      );
      assert.equal(redeemCalls, 1, 'stale resumable: true past 10m must never send a fresh /v1/invites/redeem');
    }
  });
});
