import { constants, createPrivateKey, privateEncrypt } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { fromBase64Url, toBase64Url } from '@briand/shared/capability-contract';
import {
  EXTERNAL_MEDIA_CATALOG,
  MEDIA_GENERATION_APPROVAL_WAIT_CODE,
  projectPendingMedia,
  quoteExternalMedia,
} from '@briand/shared/external-media';
import { mockBrowserData } from './browser-data-mock';
import {
  deferred,
  expectNoHorizontalOverflow,
  makeAccountOverview,
  makeJob,
  mockBackgroundApi,
  mockStandardApiRoutes,
  openNavigation,
  seedConversation,
} from './background-api-mock';

async function createMockMintV2() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey = createPrivateKey({ key: privJwk as any, format: 'jwk' });
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const kid = 'briand:plan-13w:2027-Q1';
  const config = {
    version: 2,
    issuer: 'https://mint.enbox.id',
    suite: 'RSABSSA-SHA384-PSS-Randomized',
    units: [{ aud: 'briand', unit: 'plan-13w' }],
    currentEpoch: '2027-Q1',
    keys: [
      {
        kty: 'RSA',
        n: pubJwk.n,
        e: pubJwk.e,
        alg: 'PS384',
        use: 'sig',
        kid,
        aud: 'briand',
        unit: 'plan-13w',
        epoch: '2027-Q1',
        notAfter: future,
        redeemBefore: future,
        active: true,
      },
    ],
  };
  const blindSign = (blindedMsg: string) =>
    toBase64Url(
      new Uint8Array(
        privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, Buffer.from(fromBase64Url(blindedMsg))),
      ),
    );
  return { kid, config, blindSign };
}

test('renders prominent sidebar UsageWidget + UsagePopover, storage estimate, and zero-dollar 90%/buffer/100%/expired composer banners on desktop & mobile', async ({
  page,
}) => {
  const resetsAt = new Date(Date.now() + 3 * 86_400_000 + 4 * 3_600_000).toISOString();
  let currentOverview = makeAccountOverview({
    accountId: 'ac_usage_demo_01',
    plan: { active: true, weekNumber: 5, weekResetsAt: resetsAt },
    usage: {
      privateAi: { percent: 92, inBuffer: false, exhausted: false, resetsAt },
      imageGen: { percent: 40, inBuffer: false, exhausted: false, resetsAt },
      videoGen: { percent: 100, inBuffer: true, exhausted: true, resetsAt },
    },
  });

  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  await mockBrowserData(page, { connected: true, storageBytes: 42 * 1024 * 1024 });
  await mockStandardApiRoutes(page, records, { overview: () => currentOverview });
  await mockBackgroundApi(page, records);

  await page.goto('/');

  // >= 90% banner in ChatComposer
  const nearBanner = page.getByTestId('composer-near-limit-banner');
  await expect(nearBanner).toBeVisible();
  await expect(nearBanner).toContainText('92% of your weekly Private AI allowance');
  await expect(nearBanner).toContainText('Scheduled routines pause at 90%');
  await expect(nearBanner).not.toContainText(/\$|credits/i);

  // Open sidebar (on mobile drawer) & inspect UsageWidget + UsagePopover
  await openNavigation(page);
  const widget = page.getByTestId('sidebar-usage-widget');
  await expect(widget).toBeVisible();
  await expect(widget).toContainText('Week 5 of 13');
  await expect(widget).toContainText('92%');
  await expect(widget).toContainText('42 MB / 1 GB');
  await expect(widget).not.toContainText(/\$|credits/i);

  await widget.getByRole('button', { name: 'Usage and plan details' }).click();
  const popover = page.getByTestId('usage-popover');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('Near limit');
  await expect(popover).toContainText('Completion buffer');
  await expect(popover).toContainText('42 MB / 1 GB');
  await expect(popover).not.toContainText(/\$|credits/i);
  await expectNoHorizontalOverflow(page);

  await popover.getByRole('button', { name: 'Close usage details' }).click();
  await expect(popover).toHaveCount(0);
  const closeMenu = page.getByRole('button', { name: 'Close menu' });
  if (await closeMenu.isVisible()) await closeMenu.click();

  // Switch overview to live private-api completion-buffer payload ({ percent: 100, inBuffer: true, exhausted: true })
  currentOverview = makeAccountOverview({
    accountId: 'ac_usage_demo_01',
    plan: { active: true, weekNumber: 5, weekResetsAt: resetsAt },
    usage: {
      privateAi: { percent: 100, inBuffer: true, exhausted: true, resetsAt },
      imageGen: { percent: 40, inBuffer: false, exhausted: false, resetsAt },
      videoGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt },
    },
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('composer-buffer-banner')).toBeVisible();
  await expect(page.getByTestId('composer-buffer-banner')).toContainText('completion buffer');

  // Switch overview to 100% exhausted (buffer spent) and trigger focus refresh
  currentOverview = makeAccountOverview({
    accountId: 'ac_usage_demo_01',
    plan: { active: true, weekNumber: 5, weekResetsAt: resetsAt },
    usage: {
      privateAi: { percent: 100, inBuffer: false, exhausted: true, resetsAt },
      imageGen: { percent: 40, inBuffer: false, exhausted: false, resetsAt },
      videoGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt },
    },
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('composer-limit-banner')).toBeVisible();
  await expect(page.getByTestId('composer-limit-banner')).toContainText('100% of your weekly Private AI allowance');

  // Switch overview to expired plan and trigger focus refresh
  currentOverview = makeAccountOverview({
    accountId: 'ac_usage_demo_01',
    plan: { active: false, vmSeatActive: true, weekNumber: 13, weekResetsAt: null },
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('composer-plan-expired-banner')).toBeVisible();
  await expect(page.getByTestId('composer-plan-expired-banner')).toContainText('13-week Briand AI plan has ended');
  await expectNoHorizontalOverflow(page);
});

test('Settings PlanAndUsageSection renews via Mint v2 + /v1/entitlements/redeem, resists stale GET revert, and links Wallet storage handoff', async ({
  page,
}) => {
  const signer = await createMockMintV2();
  const staleGetGate = deferred();
  let holdNextOverviewGet = false;
  let heldOverviewCalls = 0;

  const expiredOverview = makeAccountOverview({
    accountId: 'ac_renew_support_99',
    plan: { active: false, vmSeatActive: true, weekNumber: 13, weekResetsAt: null },
    usage: {
      privateAi: { percent: 100, inBuffer: false, exhausted: true, resetsAt: null },
      imageGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt: null },
      videoGen: { percent: 0, inBuffer: false, exhausted: false, resetsAt: null },
    },
  });
  const freshOverview = makeAccountOverview({
    accountId: 'ac_renew_support_99',
    plan: { active: true, vmSeatActive: true, weekNumber: 1 },
    usage: {
      privateAi: {
        percent: 0,
        inBuffer: false,
        exhausted: false,
        resetsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
      imageGen: {
        percent: 0,
        inBuffer: false,
        exhausted: false,
        resetsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
      videoGen: {
        percent: 0,
        inBuffer: false,
        exhausted: false,
        resetsAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
    },
  });

  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  await mockBrowserData(page, { connected: true, storageBytes: null });
  await mockStandardApiRoutes(page, records, {
    onRoute: async ({ path, json }) => {
      if (path === '/api/account/overview') {
        if (holdNextOverviewGet) {
          holdNextOverviewGet = false;
          heldOverviewCalls += 1;
          // Hold this GET in flight so it finishes AFTER redeem's applyOverview -> must NOT revert fresh state!
          await staleGetGate.promise;
          await json(expiredOverview);
          return true;
        }
        await json(expiredOverview);
        return true;
      }
      return false;
    },
  });
  await mockBackgroundApi(page, records);

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route =>
    route.fulfill({ json: signer.config }),
  );
  await page.route('https://mint.enbox.id/v1/invites/check', route =>
    route.fulfill({
      json: {
        valid: true,
        template: 'briand-early-access',
        expiresAt: null,
        scopes: {
          storage: { remainingUses: 1, grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }] },
          briand: { remainingUses: 1, grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }] },
        },
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/handoff', route =>
    route.fulfill({
      json: {
        handoffId: 'hoff_settings_storage_24c',
        expiresAt: '2027-01-02T01:00:00.000Z',
        grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }],
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/redeem', async route => {
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: {
        epoch: '2027-Q1',
        scope: 'briand',
        signatures: [{ kid: body.outputs[0]!.kid, blindSig: signer.blindSign(body.outputs[0]!.blindedMsg) }],
      },
    });
  });
  await page.route('**/v1/entitlements/redeem', route =>
    route.fulfill({ json: { redeemed: true, overview: freshOverview } }),
  );

  await page.goto('/?view=settings');
  const planSection = page.locator('.settings-section', { hasText: 'Plan & Usage' });
  await expect(planSection).toBeVisible();
  await expect(planSection).toContainText('AI plan ended');
  await expect(planSection).toContainText('Unavailable');
  await expect(planSection.getByTestId('support-id-value')).toHaveText('ac_renew_support_99');
  await expect(planSection.getByRole('button', { name: 'Copy Support ID' })).toBeVisible();

  // Trigger stale GET (stays pending), then redeem invite immediately
  holdNextOverviewGet = true;
  await planSection.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => heldOverviewCalls).toBe(1);

  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-RENEW-2027');
  await planSection.getByRole('button', { name: 'Redeem', exact: true }).click();

  await expect(planSection).toContainText('Week 1 of 13');
  const walletStorageLink = planSection.getByRole('link', { name: /Apply included 1 GB storage in Wallet/ });
  await expect(walletStorageLink).toBeVisible();
  await expect(walletStorageLink).toHaveAttribute(
    'href',
    'https://wallet.enbox.id/storage?st=hoff_settings_storage_24c',
  );

  // Release stale in-flight GET #2 -> monotonic revision guard MUST prevent reverting back to expired!
  staleGetGate.resolve();
  await page.waitForTimeout(80);
  await expect(planSection).toContainText('Week 1 of 13');
  await expect(planSection).not.toContainText('AI plan ended');
  await expect(planSection).not.toContainText(/\$|credits/i);
  await expectNoHorizontalOverflow(page);

  // AI-only invite (409 ScopeUnavailable on /v1/handoff) redeems cleanly without showing Wallet storage CTA
  await page.route('https://mint.enbox.id/v1/invites/check', route =>
    route.fulfill({
      json: {
        valid: true,
        template: 'briand-ai-13w',
        expiresAt: null,
        scopes: { briand: { remainingUses: 1, grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }] } },
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/handoff', route =>
    route.fulfill({ status: 409, json: { code: 'ScopeUnavailable' } }),
  );
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-AI-ONLY');
  await planSection.getByRole('button', { name: 'Redeem', exact: true }).click();
  await expect(planSection).toContainText('Your 13-week Briand AI plan is active.');
  await expect(planSection.getByRole('link', { name: /Apply included 1 GB storage in Wallet/ })).toHaveCount(0);
});

test('MediaApprovalCard shows percentage of weekly allowance with zero dollars', async ({ page }) => {
  const quote = quoteExternalMedia({
    kind: 'image',
    model: EXTERNAL_MEDIA_CATALOG.defaultImageModel,
    aspectRatio: '1:1',
    resolution: '1K',
  });
  const pendingMedia = projectPendingMedia({
    requestId: 'req-img-zero-dollar',
    revision: 1,
    draft: {
      kind: 'image',
      prompt: 'A quiet harbor lighthouse at dawn',
      model: quote.model,
      filename: 'harbor.png',
      aspectRatio: quote.aspectRatio,
      resolution: quote.resolution,
      quote,
    },
  });
  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  const conv = seedConversation(records, { id: 'conv-media-pct', title: 'Lighthouse art' }, [
    { id: 'msg-u1', role: 'user', content: 'Create a lighthouse image' },
  ]);
  const waitingJob = makeJob({
    id: 'job-media-approval-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'media_draft_staged',
    conversationId: conv.id,
    error: { code: MEDIA_GENERATION_APPROVAL_WAIT_CODE, message: 'Review media prompt' },
    progress: { conversation: conv, pendingMedia },
  });

  await mockBrowserData(page, { connected: true });
  await mockStandardApiRoutes(page, records, {
    overview: makeAccountOverview(),
    background: { jobs: [waitingJob] },
  });

  await page.goto(`/?conversation=${conv.id}`);
  const card = page.getByRole('article', { name: 'Approve external image generation' });
  await expect(card).toBeVisible();
  await expect(card).toContainText(/of weekly image allowance/i);
  await expect(card).not.toContainText(/\$|\busd\b|\bcents?\b|credit/i);
});

for (const storage of [false, true]) {
  test(`Settings recovers dropped Mint AI redeem response across reload (storage=${storage})`, async ({ page }) => {
    const signer = await createMockMintV2();
    const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [] };
    const expired = makeAccountOverview({
      plan: { active: false, vmSeatActive: true, weekNumber: 13, weekResetsAt: null },
    });
    await mockBrowserData(page, { connected: true });
    await mockStandardApiRoutes(page, records, {
      onRoute: async ({ path, json }) => {
        if (path === '/api/account/overview') {
          await json(expired);
          return true;
        }
        return false;
      },
    });
    await mockBackgroundApi(page, records);

    let originalBody = '';
    let uses = 0;
    let posts = 0;
    let grants = 0;
    await page.route('https://mint.enbox.id/.well-known/mint-config.json', r => r.fulfill({ json: signer.config }));
    await page.route('https://mint.enbox.id/v1/invites/check', r =>
      r.fulfill({
        json: {
          valid: storage || !uses,
          template: storage ? 'briand-early-access' : 'briand-ai-13w',
          scopes: {
            ...(storage
              ? { storage: { remainingUses: 1, grants: [{ aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 }] } }
              : {}),
            briand: { remainingUses: 1 - uses, grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }] },
          },
        },
      }),
    );
    await page.route('https://mint.enbox.id/v1/handoff', r =>
      r.fulfill({
        json: {
          handoffId: 'hoff_settings_storage_24c',
          expiresAt: new Date(Date.now() + 900_000).toISOString(),
          grants: [],
        },
      }),
    );
    await page.route('https://mint.enbox.id/v1/invites/redeem', r => {
      posts += 1;
      if (!uses) {
        originalBody = r.request().postData() ?? '';
        uses += 1;
        return r.abort('failed');
      }
      if (r.request().postData() !== originalBody) return r.fulfill({ status: 409, json: { code: 'ScopeExhausted' } });
      const out = r.request().postDataJSON().outputs[0] as { kid: string; blindedMsg: string };
      return r.fulfill({ json: { signatures: [{ kid: out.kid, blindSig: signer.blindSign(out.blindedMsg) }] } });
    });
    await page.route('**/v1/entitlements/redeem', r => {
      grants += 1;
      return r.fulfill({ json: { redeemed: true, overview: makeAccountOverview({ plan: { weekNumber: 1 } }) } });
    });

    await page.goto('/?view=settings');
    const section = page.locator('.settings-section', { hasText: 'Plan & Usage' });
    await section.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DROP');
    await section.getByRole('button', { name: 'Redeem', exact: true }).click();
    await expect.poll(() => uses).toBe(1);
    await expect(section.getByRole('button', { name: 'Redeem', exact: true })).toBeEnabled();

    await page.reload();
    await section.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DROP');
    await section.getByRole('button', { name: 'Redeem', exact: true }).click();
    await expect.poll(() => grants).toBe(1);
    await expect(section).toContainText('Week 1 of 13');
    expect(posts).toBe(2);
    expect(await page.evaluate(() => Object.keys(localStorage).some(k => k.includes('redeem-replay')))).toBe(false);
  });
}

test('pending AI token stays isolated to Alice across Alice -> Bob redeem -> Alice return and completes when Alice returns', async ({
  page,
}) => {
  const signer = await createMockMintV2();
  const posts: Array<{ owner: string; msg: string }> = [];
  let aliceMsg = '';
  let bobMsg = '';

  for (const step of [
    { name: 'alice', failGateway: true },
    { name: 'bob', failGateway: false },
    { name: 'alice', failGateway: false },
  ] as const) {
    await page.unrouteAll({ behavior: 'wait' });
    const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
    await mockBrowserData(page, { connected: true, did: `did:dht:${step.name}` });
    await mockStandardApiRoutes(page, records, {
      overview: makeAccountOverview({ accountId: `ac_${step.name}` }),
    });
    await mockBackgroundApi(page, records);
    await page.route('https://mint.enbox.id/.well-known/mint-config.json', r => r.fulfill({ json: signer.config }));
    await page.route('https://mint.enbox.id/v1/invites/check', r =>
      r.fulfill({
        json: {
          valid: true,
          template: 'briand-ai-13w',
          scopes: { briand: { remainingUses: 1, grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }] } },
        },
      }),
    );
    await page.route('https://mint.enbox.id/v1/invites/redeem', r => {
      const output = r.request().postDataJSON().outputs[0] as { kid: string; blindedMsg: string };
      return r.fulfill({
        json: { signatures: [{ kid: output.kid, blindSig: signer.blindSign(output.blindedMsg) }] },
      });
    });
    await page.route('**/v1/entitlements/redeem', r => {
      const wireToken = r.request().postDataJSON().tokens?.[0] as { kid: string; msg: string; sig: string };
      expect(wireToken).not.toHaveProperty('ownerDid');
      posts.push({ owner: step.name, msg: wireToken.msg });
      return step.failGateway
        ? r.fulfill({ status: 503, json: { error: 'offline' } })
        : r.fulfill({ json: { redeemed: true, overview: makeAccountOverview({ accountId: `ac_${step.name}` }) } });
    });

    await page.goto('/?view=settings');
    const section = page.locator('.settings-section', { hasText: 'Plan & Usage' });
    await expect(section).toBeVisible();
    await expect(section).toContainText(`ac_${step.name}`);

    if (step.name === 'alice' && step.failGateway) {
      await section.getByRole('textbox', { name: 'Invite code' }).fill('CODE-A');
      await section.getByRole('button', { name: 'Redeem', exact: true }).click();
      await expect.poll(() => posts.length).toBe(1);
      aliceMsg = posts[0]!.msg;
      await expect(section).toContainText('waiting to finish');
      const saved = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('briand:pending-ai-redeem:did:dht:alice') || 'null'),
      );
      expect(saved?.ownerDid).toBe('did:dht:alice');
      expect(saved?.msg).toBe(aliceMsg);
      expect(await page.evaluate(() => localStorage.getItem('briand:pending-ai-redeem'))).toBeNull();
    } else if (step.name === 'bob') {
      await page.waitForTimeout(400);
      expect(posts).toHaveLength(1);
      await expect(section).not.toContainText('waiting to finish');

      // Bob redeems his own invite -> writes & clears did:dht:bob key without overwriting Alice's pending slot!
      await section.getByRole('textbox', { name: 'Invite code' }).fill('CODE-B');
      await section.getByRole('button', { name: 'Redeem', exact: true }).click();
      await expect.poll(() => posts.length).toBe(2);
      bobMsg = posts[1]!.msg;
      expect(bobMsg).not.toBe(aliceMsg);
      await expect(section).toContainText('Your 13-week Briand AI plan is active.');
      expect(await page.evaluate(() => localStorage.getItem('briand:pending-ai-redeem:did:dht:bob'))).toBeNull();
      const aliceSaved = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('briand:pending-ai-redeem:did:dht:alice') || 'null'),
      );
      expect(aliceSaved?.ownerDid).toBe('did:dht:alice');
      expect(aliceSaved?.msg).toBe(aliceMsg);
    } else {
      await expect.poll(() => posts.length).toBe(3);
      expect(posts).toEqual([
        { owner: 'alice', msg: aliceMsg },
        { owner: 'bob', msg: bobMsg },
        { owner: 'alice', msg: aliceMsg },
      ]);
      await expect
        .poll(() =>
          page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('briand:pending-ai-redeem'))),
        )
        .toEqual([]);
      await expect(section).not.toContainText('waiting to finish');
    }
  }
});
