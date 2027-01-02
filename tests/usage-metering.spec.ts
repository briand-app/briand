import { constants, createHash, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { MEDIA_GENERATION_APPROVAL_WAIT_CODE, quoteExternalMedia } from '@briand/shared/external-media';
import { FILES_PROTOCOL_URI } from '@briand/shared/files-protocol';
import { mockBrowserData } from './browser-data-mock';
import { makeAccountOverview, makeJob, mockStandardApiRoutes, openNavigation } from './background-api-mock';

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function fromBase64Url(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input, 'base64url'));
}

function blindSign(privateKey: KeyObject, blindedMsgB64u: string): string {
  const bytes = Buffer.from(fromBase64Url(blindedMsgB64u));
  const sig = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, bytes);
  return toBase64Url(new Uint8Array(sig));
}

/**
 * Extracts all visible product-owned chrome text (excluding user/assistant chat message contents)
 * and asserts ZERO matches for `/\$\d|credits/i`.
 */
async function assertZeroDollarsOrCreditsInChrome(page: Page) {
  const chromeText = await page.evaluate(() => {
    const clone = document.body.cloneNode(true) as HTMLElement;
    for (const el of clone.querySelectorAll('.message-user .markdown, .message-assistant .markdown, textarea')) {
      el.remove();
    }
    return clone.innerText || '';
  });
  const match = chromeText.match(/\$\d|credits/i);
  expect(
    match,
    `Unexpected dollar/credit text in product chrome: ${match?.[0]} (context: ${chromeText.slice(0, 600)})`,
  ).toBeNull();
}

async function setupUsageFixture(
  page: Page,
  options: {
    overview: unknown | (() => unknown);
    storageRecordSizes?: number[];
    jobs?: Array<Record<string, unknown>>;
    routines?: Array<Record<string, unknown>>;
    conversations?: Array<Record<string, unknown>>;
    messages?: Array<Record<string, unknown>>;
  },
) {
  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = {
    conversation: options.conversations ?? [],
    message: options.messages ?? [],
    run: [],
    memory: [],
  };
  await mockStandardApiRoutes(page, records, {
    overview: options.overview,
    background: {
      jobs: options.jobs ?? [],
    },
    onRoute: async ({ path, json }) => {
      if (path === '/__dwn-test/storage-records') {
        const list = (options.storageRecordSizes ?? [12 * 1024 * 1024]).map((size, idx) => ({
          id: `rec-${idx}`,
          descriptor: { dataSize: size },
        }));
        await json({ records: list });
        return true;
      }
      if (path === '/api/background/routines') {
        await json({ routines: options.routines ?? [], briefings: [], unreadCount: 0 });
        return true;
      }
      if (path === '/api/background/push/config') {
        await json({
          vapidPublicKey: '',
          subscriptions: [],
          preferences: {
            pushEnabled: true,
            notifyRoutineBriefing: true,
            notifyWatchAlert: true,
            notifyJobNeedsYou: true,
            notifyAppReady: true,
          },
        });
        return true;
      }
      return false;
    },
  });
  return { records };
}

test('Sidebar UsageWidget (expanded + compact) & UsagePopover display 3 AI buckets, Cloud Storage estimate, and omit Dreaming', async ({
  page,
  isMobile,
}) => {
  await setupUsageFixture(page, {
    storageRecordSizes: [15 * 1024 * 1024, 9 * 1024 * 1024], // ~24 MB
    overview: makeAccountOverview({
      accountId: 'ac_widget_01',
      plan: {
        label: 'Early Access',
        currentWeek: 4,
        totalWeeks: 13,
        buckets: {
          privateAi: {
            percentUsed: 78,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
            isFinalWeek: false,
          },
          imageGen: {
            percentUsed: 30,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
            isFinalWeek: false,
          },
          videoGen: {
            percentUsed: 80,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
            isFinalWeek: false,
          },
        },
      },
    }),
  });

  await page.goto('/');
  await openNavigation(page);
  const widget = page.getByTestId('sidebar-usage-widget');
  await expect(widget).toBeVisible();
  await expect(widget).toHaveClass(/is-warn/); // amber at >= 75%!
  await expect(widget).toContainText('78%');
  await expect(widget).toContainText('Videos 80%');

  // Open UsagePopover in expanded mode
  await widget.click();
  const popover = page.getByTestId('usage-popover');
  await expect(popover).toBeVisible();
  await expect(popover.getByTestId('usage-bucket-private_ai')).toContainText('78%');
  await expect(popover.getByTestId('usage-bucket-image_gen')).toContainText('30%');
  await expect(popover.getByTestId('usage-bucket-video_gen')).toContainText('80%');
  await expect(popover).not.toContainText(/dream/i); // Free Dreaming omitted!
  await expect(popover.getByTestId('usage-popover-storage')).toContainText('~24 MB / 1 GB');
  await expect(popover.getByRole('link', { name: /Manage in Enbox Wallet/ })).toHaveAttribute(
    'href',
    'https://wallet.enbox.id/settings/storage',
  );
  await assertZeroDollarsOrCreditsInChrome(page);

  // Close popover, collapse sidebar into compact mode, and verify compact ring widget opens popover cleanly
  await popover.getByRole('button', { name: 'Close usage' }).click();
  await expect(popover).toHaveCount(0);
  if (isMobile) return;
  await page.getByRole('button', { name: 'Collapse sidebar' }).click();

  const compactWidget = page.getByTestId('sidebar-usage-widget-compact');
  await expect(compactWidget).toBeVisible();
  await expect(compactWidget).toHaveClass(/is-warn/);
  await compactWidget.click();
  await expect(page.getByTestId('usage-popover')).toBeVisible();
  await expect(page.getByTestId('usage-popover')).toContainText('~24 MB / 1 GB');
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('focused tab automatically recovers across resetsAt while keeping composer draft text intact', async ({
  page,
}) => {
  let resetsAtMs: number | null = null;
  let overviewCalls = 0;

  await setupUsageFixture(page, {
    overview: () => {
      overviewCalls += 1;
      if (resetsAtMs === null) {
        resetsAtMs = Date.now() + 2_000;
      }
      const pastReset = overviewCalls > 1 && Date.now() >= resetsAtMs;
      return makeAccountOverview({
        plan: {
          currentWeek: pastReset ? 3 : 2,
          totalWeeks: 13,
          cycleResetsAt: pastReset
            ? new Date(resetsAtMs + 7 * 86_400_000).toISOString()
            : new Date(resetsAtMs).toISOString(),
          buckets: {
            privateAi: {
              percentUsed: pastReset ? 0 : 100,
              admissionState: pastReset ? 'available' : 'weekly_limit',
              hasPendingHold: false,
              resetsAt: pastReset
                ? new Date(resetsAtMs + 7 * 86_400_000).toISOString()
                : new Date(resetsAtMs).toISOString(),
              isFinalWeek: false,
            },
          },
        },
      });
    },
  });

  await page.goto('/');
  const pausedBanner = page.getByTestId('composer-usage-paused-banner');
  await expect(pausedBanner).toBeVisible();
  await expect(pausedBanner).toHaveAttribute('data-usage-state', 'weekly_limit');

  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await composer.fill('Draft that must survive automatic weekly reset');
  await expect(page.getByRole('button', { name: 'Private AI paused' })).toBeDisabled();

  // Wait for single setTimeout at resetsAt + 1_500 ms to fire automatically on the open tab!
  await expect(pausedBanner).toHaveCount(0, { timeout: 7_000 });
  await expect(composer).toHaveValue('Draft that must survive automatic weekly reset');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  expect(overviewCalls).toBeGreaterThanOrEqual(2);
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('shows distinct pending_hold banner and unlocks composer cleanly once work settles', async ({ page }) => {
  let held = true;
  await setupUsageFixture(page, {
    overview: () =>
      makeAccountOverview({
        plan: {
          buckets: {
            privateAi: {
              percentUsed: 88,
              admissionState: held ? 'pending_hold' : 'available',
              hasPendingHold: held,
              resetsAt: new Date(Date.now() + 4 * 86_400_000).toISOString(),
              isFinalWeek: false,
            },
          },
        },
      }),
  });

  await page.goto('/');
  const banner = page.getByTestId('composer-usage-paused-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute('data-usage-state', 'pending_hold');
  await expect(banner).toContainText('temporarily held by work in progress');

  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await composer.fill('My held draft');
  await expect(page.getByRole('button', { name: 'Private AI paused' })).toBeDisabled();

  held = false;
  await banner.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(banner).toHaveCount(0);
  await expect(composer).toHaveValue('My held draft');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('final-week 13/13 expiry preserves draft text and keeps Library, Apps, and Settings interactive', async ({
  page,
}) => {
  await setupUsageFixture(page, {
    overview: makeAccountOverview({
      vmSeatActive: true,
      plan: {
        label: 'Early Access',
        aiActive: false,
        aiExpiresAt: '2026-12-31T00:00:00.000Z',
        weeksRemaining: 0,
        totalWeeks: 13,
        currentWeek: 13,
        cycleResetsAt: null,
        isFinalWeek: true,
        buckets: {
          privateAi: {
            percentUsed: 100,
            admissionState: 'plan_expired',
            hasPendingHold: false,
            resetsAt: '2026-12-31T00:00:00.000Z',
            isFinalWeek: true,
          },
          imageGen: {
            percentUsed: 20,
            admissionState: 'plan_expired',
            hasPendingHold: false,
            resetsAt: '2026-12-31T00:00:00.000Z',
            isFinalWeek: true,
          },
          videoGen: {
            percentUsed: 10,
            admissionState: 'plan_expired',
            hasPendingHold: false,
            resetsAt: '2026-12-31T00:00:00.000Z',
            isFinalWeek: true,
          },
        },
      },
    }),
  });

  await page.goto('/');
  const banner = page.getByTestId('composer-usage-paused-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute('data-usage-state', 'plan_expired');
  await expect(banner).toContainText('Your Private AI plan has ended.');

  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await composer.fill('Keep my draft safe after expiry');
  await expect(page.getByRole('button', { name: 'Private AI paused' })).toBeDisabled();

  // Library & Apps remain interactive!
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Library' }).click();
  await expect(page.getByRole('heading', { name: 'Library' })).toBeVisible();
  await assertZeroDollarsOrCreditsInChrome(page);

  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Apps' }).click();
  await expect(page.getByRole('heading', { name: 'Your apps' })).toBeVisible();
  await assertZeroDollarsOrCreditsInChrome(page);

  // Return to Chat -> draft is still intact!
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveValue('Keep my draft safe after expiry');
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('exhausted Video leaves Private AI chat open, near-limit 92% banner & MediaApprovalCard show percentages, and routines show paused_limit / paused_expired badges', async ({
  page,
}) => {
  const quote = quoteExternalMedia({
    kind: 'video',
    model: 'google/veo-3.1-lite',
    aspectRatio: '16:9',
    resolution: '720p',
    durationSeconds: 6,
    generateAudio: true,
  });
  const convId = 'conv-media-pct';
  const waitingJob = makeJob({
    id: 'job-media-pct-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'waiting_review',
    error: { code: MEDIA_GENERATION_APPROVAL_WAIT_CODE, message: 'Approval required' },
    progress: {
      conversation: { id: convId, title: 'Video clip' },
      pendingMedia: {
        requestId: 'req-pct-1',
        revision: 1,
        status: 'pending',
        draft: {
          kind: 'video',
          prompt: 'Golden hour waves crashing against sea cliffs',
          model: quote.model,
          filename: 'waves.mp4',
          aspectRatio: quote.aspectRatio,
          resolution: quote.resolution,
          durationSeconds: quote.durationSeconds,
          generateAudio: quote.generateAudio,
          quote,
        },
      },
    },
  });

  await setupUsageFixture(page, {
    conversations: [
      { id: convId, title: 'Video clip', createdAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:00:00Z' },
    ],
    messages: [
      {
        id: 'm-user-1',
        conversationId: convId,
        role: 'user',
        // Intentionally include "$99 credits" inside user chat text to prove our chrome audit excludes chat content!
        content: 'Make a video for my $99 credits ad campaign',
        createdAt: '2026-11-15T00:00:01Z',
      },
    ],
    jobs: [waitingJob],
    routines: [
      {
        id: 'rt-1',
        name: 'Morning briefing',
        kind: 'briefing',
        prompt: 'Summarize my day',
        cadence: 'daily',
        allowWebSearch: false,
        stageReviews: false,
        notifyPush: false,
        enabled: true,
        lastStatus: 'paused_limit',
        nextRunAt: '2027-01-09T08:00:00.000Z',
        createdAt: '2026-11-15T00:00:00Z',
        updatedAt: '2026-11-15T00:00:00Z',
      },
      {
        id: 'rt-2',
        name: 'Portfolio watch',
        kind: 'watch',
        prompt: 'Check price changes',
        cadence: 'weekdays',
        allowWebSearch: true,
        stageReviews: false,
        notifyPush: false,
        enabled: true,
        lastStatus: 'paused_expired',
        createdAt: '2026-11-15T00:00:00Z',
        updatedAt: '2026-11-15T00:00:00Z',
      },
    ],
    overview: makeAccountOverview({
      plan: {
        buckets: {
          privateAi: {
            percentUsed: 92,
            admissionState: 'near_limit',
            hasPendingHold: false,
            resetsAt: '2027-01-08T12:00:00.000Z',
            isFinalWeek: false,
          },
          imageGen: {
            percentUsed: 10,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: '2027-01-08T12:00:00.000Z',
            isFinalWeek: false,
          },
          videoGen: {
            percentUsed: 96,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: '2027-01-08T12:00:00.000Z',
            isFinalWeek: false,
          },
        },
      },
    }),
  });

  await page.goto(`/?conversation=${convId}`);
  // 90-99% near-limit calm notice while Private AI composer stays enabled!
  const nearLimit = page.getByTestId('composer-near-limit-banner');
  await expect(nearLimit).toBeVisible();
  await expect(nearLimit).toContainText("You've used 92% of this week's Private AI allowance.");
  await expect(page.getByTestId('composer-usage-paused-banner')).toHaveCount(0);

  // MediaApprovalCard displays percentage impact & "may use the rest" copy with zero dollars
  const impact = page.getByTestId('media-approval-impact');
  await expect(impact).toBeVisible();
  await expect(impact).toContainText('Uses ~4% — may use the rest of this week’s Video allowance');
  await assertZeroDollarsOrCreditsInChrome(page);

  // Check Routines paused_limit & paused_expired badges in Inbox
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Inbox' }).click();
  await page.getByRole('tab', { name: /Routines/ }).click();
  await expect(page.getByTestId('routine-status-rt-1')).toContainText('Paused — weekly limit');
  await expect(page.getByTestId('routine-status-rt-2')).toContainText('Paused — plan ended');
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('exhausted Video bucket keeps Private AI chat open and functional', async ({ page }) => {
  await setupUsageFixture(page, {
    overview: makeAccountOverview({
      plan: {
        buckets: {
          privateAi: {
            percentUsed: 35,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: '2027-01-08T12:00:00.000Z',
            isFinalWeek: false,
          },
          videoGen: {
            percentUsed: 100,
            admissionState: 'weekly_limit',
            hasPendingHold: false,
            resetsAt: '2027-01-08T12:00:00.000Z',
            isFinalWeek: false,
          },
        },
      },
    }),
  });

  await page.goto('/');
  await expect(page.getByTestId('composer-usage-paused-banner')).toHaveCount(0);
  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await composer.fill('Chat still works when Video is at 100%');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('Settings redeems briand-ai-13w directly without Wallet handoff and redeems dwn-storage-1gb-1yr with Wallet claim link', async ({
  page,
}) => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey = createPrivateKey({ key: privJwk as never, format: 'jwk' });
  const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const specs = [
    { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr' },
    { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr' },
    { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr' },
    { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr' },
    { aud: 'briand', unit: 'plan-13w' },
  ];
  const keys = specs.map(s => ({
    kty: 'RSA',
    n: pubJwk.n,
    e: pubJwk.e,
    alg: 'PS384',
    use: 'sig',
    kid: `${s.aud}:${s.unit}:2027-Q1`,
    aud: s.aud,
    unit: s.unit,
    epoch: '2027-Q1',
    notAfter: future,
    redeemBefore: future,
    active: true,
  }));

  let handoffCalls = 0;
  let redeemCalls = 0;
  const overviewAfterRedeem = makeAccountOverview({
    accountId: 'ac_settings_redeem',
    plan: { currentWeek: 1, totalWeeks: 26, weeksRemaining: 26 },
  });

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_settings_redeem', plan: { currentWeek: 1, totalWeeks: 13 } }),
  });

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route =>
    route.fulfill({
      json: {
        version: 2,
        issuer: 'https://mint.enbox.id',
        suite: 'RSABSSA-SHA384-PSS-Randomized',
        units: specs,
        templates: {},
        currentEpoch: '2027-Q1',
        keys,
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/info', route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    if (body.inviteCode === 'ENBOX-AI-ONLY') {
      return route.fulfill({
        json: {
          valid: true,
          template: 'briand-ai-13w',
          label: '13-Week Private AI',
          grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
          remainingUses: 1,
          expiresAt: null,
        },
      });
    }
    return route.fulfill({
      json: {
        valid: true,
        template: 'dwn-storage-1gb-1yr',
        label: '1 GB Cloud Storage',
        grants: specs.filter(s => s.aud.startsWith('dwn-')).map(s => ({ ...s, count: 1 })),
        remainingUses: 1,
        expiresAt: null,
      },
    });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: {
        signatures: body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(privateKey, o.blindedMsg) })),
      },
    });
  });
  await page.route('**/api/entitlements/redeem', route => {
    redeemCalls += 1;
    const body = route.request().postDataJSON() as { blindTokens: unknown[]; intentId?: string };
    expect(body.blindTokens).toHaveLength(1);
    expect(typeof body.intentId).toBe('string');
    return route.fulfill({
      json: {
        redeemed: {
          addedWeeks: 13,
          totalWeeks: 26,
          aiExpiresAt: overviewAfterRedeem.plan?.aiExpiresAt ?? null,
          vmSeatExpiresAt: overviewAfterRedeem.vmSeatExpiresAt,
        },
        overview: overviewAfterRedeem,
      },
    });
  });
  await page.route('**/api/onboarding/storage-handoff', route => {
    handoffCalls += 1;
    const body = route.request().postDataJSON() as { mintUrl: string; tokens: unknown[] };
    expect(body.tokens).toHaveLength(4);
    return route.fulfill({
      status: 201,
      json: {
        handoffId: 'handoff_settings_1234',
        reclaimSecret: 'sec_s',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
    });
  });

  await page.goto('/?view=settings');
  const planSection = page.getByTestId('plan-and-usage-section');
  await expect(planSection).toBeVisible();

  // 1. briand-ai-13w bypasses Wallet handoff completely
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-AI-ONLY');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(planSection).toContainText('Added 13 weeks of Private AI (26 weeks total)');
  expect(redeemCalls).toBe(1);
  expect(handoffCalls).toBe(0);

  // 2. dwn-storage-1gb-1yr prepares Wallet storage handoff and shows Claim in Enbox Wallet link
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DWN-1GB');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(page.getByTestId('pending-storage-handoff-box')).toBeVisible();
  await expect(
    page.getByTestId('pending-storage-handoff-box').getByRole('link', { name: /Claim in Enbox Wallet/ }),
  ).toHaveAttribute('href', /\/settings\/storage\?st=handoff_settings_1234/);
  expect(handoffCalls).toBe(1);
  expect(redeemCalls).toBe(1);

  await assertZeroDollarsOrCreditsInChrome(page);
});

async function makeMintKeyFixture() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey = createPrivateKey({ key: privJwk as never, format: 'jwk' });
  const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const specs = [
    { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr' },
    { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr' },
    { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr' },
    { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr' },
    { aud: 'briand', unit: 'plan-13w' },
  ];
  const keys = specs.map(s => ({
    kty: 'RSA',
    n: pubJwk.n,
    e: pubJwk.e,
    alg: 'PS384',
    use: 'sig',
    kid: `${s.aud}:${s.unit}:2027-Q1`,
    aud: s.aud,
    unit: s.unit,
    epoch: '2027-Q1',
    notAfter: future,
    redeemBefore: future,
    active: true,
  }));
  return {
    privateKey,
    specs,
    config: {
      version: 2,
      issuer: 'https://mint.enbox.id',
      suite: 'RSABSSA-SHA384-PSS-Randomized',
      units: specs,
      templates: {},
      currentEpoch: '2027-Q1',
      keys,
    },
  };
}

test('Finding #2: Settings blocks second storage invite (same & foreign identity), permits AI-only invite, and offline Dismiss retains tokens across 15m link expiry', async ({
  page,
}) => {
  const { privateKey, specs, config } = await makeMintKeyFixture();
  const dwnGrants = specs.filter(s => s.aud.startsWith('dwn-')).map(s => ({ ...s, count: 1 }));
  let mintRedeemCalls = 0;
  let handoffPosts = 0;
  let gatewayAiCalls = 0;
  let relayOffline = false;
  let relayClaimed = false;

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_slot_e2e', plan: { currentWeek: 1, totalWeeks: 13 } }),
  });

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    if (body.inviteCode === 'ENBOX-AI-EXT') {
      return route.fulfill({
        json: {
          valid: true,
          template: 'briand-ai-13w',
          label: '13-Week Private AI',
          grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
          remainingUses: 1,
          expiresAt: null,
        },
      });
    }
    return route.fulfill({
      json: {
        valid: true,
        template: 'dwn-storage-1gb-1yr',
        label: '1 GB Cloud Storage',
        grants: dwnGrants,
        remainingUses: 1,
        expiresAt: null,
      },
    });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    mintRedeemCalls += 1;
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: {
        signatures: body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(privateKey, o.blindedMsg) })),
      },
    });
  });
  await page.route('**/api/entitlements/redeem', route => {
    gatewayAiCalls += 1;
    return route.fulfill({
      json: {
        redeemed: { addedWeeks: 13, totalWeeks: 26, aiExpiresAt: null, vmSeatExpiresAt: null },
        overview: makeAccountOverview({
          accountId: 'ac_slot_e2e',
          plan: { currentWeek: 1, totalWeeks: 26, weeksRemaining: 26 },
        }),
      },
    });
  });
  await page.route('**/api/onboarding/storage-handoff', route => {
    handoffPosts += 1;
    return route.fulfill({
      status: 201,
      json: {
        handoffId: `handoff_e2e_${handoffPosts}`,
        reclaimSecret: `sec_${handoffPosts}`,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
    });
  });
  await page.route('**/api/onboarding/storage-handoff/*', route => {
    if (relayOffline) return route.abort('failed');
    return route.fulfill({ json: { available: true, claimed: relayClaimed } });
  });

  await page.goto('/?view=settings');
  const planSection = page.getByTestId('plan-and-usage-section');

  // 1. Redeem first storage invite
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DWN-FIRST');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(page.getByTestId('pending-storage-handoff-box')).toBeVisible();
  expect(mintRedeemCalls).toBe(1);
  expect(handoffPosts).toBe(1);

  // 2. Dismiss while offline -> inline box hides, localStorage tokens MUST remain intact!
  relayOffline = true;
  await page.getByTestId('pending-storage-handoff-box').getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('pending-storage-handoff-box')).toHaveCount(0);
  await expect(page.getByTestId('pending-storage-minimized')).toBeVisible();
  const storedAfterDismiss = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('briand:pending-storage-handoff') || 'null'),
  );
  expect(storedAfterDismiss?.tokens).toHaveLength(4);

  // 3. Second storage invite MUST be blocked BEFORE Mint /redeem and re-surface the claim banner!
  relayOffline = false;
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DWN-SECOND');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(planSection.getByRole('alert')).toContainText(/Finish claiming your pending 1 GB cloud storage/i);
  await expect(page.getByTestId('pending-storage-handoff-box')).toBeVisible();
  expect(mintRedeemCalls).toBe(1);

  // 4. AI-only invite MUST still succeed while storage #1 is pending!
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-AI-EXT');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(planSection).toContainText('Added 13 weeks of Private AI (26 weeks total)');
  expect(mintRedeemCalls).toBe(2);
  expect(gatewayAiCalls).toBe(1);

  // 5. Expire the 15-minute link + reload -> retained tokens reissue a brand new relay link!
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('briand:pending-storage-handoff') || 'null');
    localStorage.setItem(
      'briand:pending-storage-handoff',
      JSON.stringify({ ...raw, expiresAt: new Date(Date.now() - 60_000).toISOString() }),
    );
  });
  await page.reload();
  await page.evaluate(() => {
    (window as unknown as { __openedUrls?: string[] }).__openedUrls = [];
    window.open = ((url?: string | URL) => {
      (window as unknown as { __openedUrls: string[] }).__openedUrls.push(String(url ?? ''));
      return null;
    }) as typeof window.open;
  });
  const claimBtn = page.getByTestId('pending-storage-handoff-box').getByRole('button', {
    name: /Claim in Enbox Wallet/,
  });
  await expect(claimBtn).toBeVisible();
  await claimBtn.click();
  await expect.poll(() => handoffPosts).toBe(2);
  const opened = await page.evaluate(() => (window as unknown as { __openedUrls: string[] }).__openedUrls);
  expect(opened[0]).toContain('/settings/storage?st=handoff_e2e_2');

  // 6. Switch to foreign-owned pending storage -> blocks storage invite BEFORE Mint with distinct foreign message!
  await page.evaluate(() => {
    const raw = JSON.parse(localStorage.getItem('briand:pending-storage-handoff') || 'null');
    localStorage.setItem(
      'briand:pending-storage-handoff',
      JSON.stringify({ ...raw, boundOwnerDid: 'did:jwk:other-wallet' }),
    );
  });
  await page.reload();
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DWN-FOREIGN');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(planSection.getByRole('alert')).toContainText(
    /Another wallet’s cloud storage handoff is still pending/i,
  );
  expect(mintRedeemCalls).toBe(2);
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('Finding #4: Settings InviteRedeemCard recovers dropped 200 after page reload with Resume activation (1 grant, 1 consumed use)', async ({
  page,
}) => {
  const { privateKey, config } = await makeMintKeyFixture();
  const receipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
  let consumedUses = 0;
  let gatewayGrants = 0;

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_resume_e2e', plan: null }),
  });

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    const isTarget = body.inviteCode === 'ENBOX-DROP-SETTINGS';
    const valid = isTarget && consumedUses === 0;
    return route.fulfill({
      json: {
        valid,
        template: 'briand-ai-13w',
        label: '13-Week Private AI',
        grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
        remainingUses: valid ? 1 : 0,
        expiresAt: null,
      },
    });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    const body = route.request().postDataJSON() as {
      inviteCode: string;
      outputs: Array<{ kid: string; blindedMsg: string }>;
    };
    const key = createHash('sha256')
      .update(`redeem:${body.inviteCode}:${JSON.stringify(body.outputs)}`)
      .digest('hex');
    if (!receipts.has(key)) {
      consumedUses += 1;
      receipts.set(
        key,
        body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(privateKey, o.blindedMsg) })),
      );
      // Drop the HTTP 200 response AFTER Mint committed!
      return route.abort('failed');
    }
    return route.fulfill({ json: { signatures: receipts.get(key) } });
  });
  await page.route('**/api/entitlements/redeem', route => {
    gatewayGrants += 1;
    return route.fulfill({
      json: {
        redeemed: { addedWeeks: 13, totalWeeks: 13, aiExpiresAt: null, vmSeatExpiresAt: null },
        overview: makeAccountOverview({ accountId: 'ac_resume_e2e', plan: { currentWeek: 1, totalWeeks: 13 } }),
      },
    });
  });

  await page.goto('/?view=settings');
  const planSection = page.getByTestId('plan-and-usage-section');
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DROP-SETTINGS');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect.poll(() => consumedUses).toBe(1);
  expect(gatewayGrants).toBe(0);

  // Page reload while Mint /info now returns { valid: false, remainingUses: 0 }!
  await page.reload();

  // Verify unrelated exhausted code is still rejected normally and does NOT show Resume activation
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-OTHER-EXHAUSTED');
  await expect(planSection.getByRole('button', { name: 'Apply invite' })).toBeVisible();
  await planSection.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(planSection.getByRole('alert')).toContainText('invalid, already used, or expired');

  // Re-enter the interrupted code -> shows Resume activation -> recovers cleanly with 1 grant & 1 consumed use!
  const resumeBtn = planSection.getByRole('button', { name: 'Resume activation' });
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DROP-SETTINGS');
  await expect(resumeBtn).toBeVisible();
  await resumeBtn.click();
  await expect(planSection).toContainText(/13-week Private AI plan/i);
  expect(consumedUses).toBe(1);
  expect(gatewayGrants).toBe(1);
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('Finding #8: delegated browser queries authorized Briand & Files modules explicitly and renders Unavailable when storage query fails', async ({
  page,
}) => {
  const seenModules: string[] = [];
  let failStorageQuery = false;

  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  await mockStandardApiRoutes(page, records, {
    overview: makeAccountOverview({ accountId: 'ac_storage_mod_1' }),
    background: { jobs: [] },
    onRoute: async ({ path, url, json }) => {
      if (path === '/__dwn-test/storage-records') {
        if (failStorageQuery) {
          await json({ error: 'Local DWN storage unavailable' }, 500);
          return true;
        }
        const mod = url.searchParams.get('module');
        if (mod) seenModules.push(mod);
        // Simulate delegated grant enforcement: unscoped queries omit all private records!
        if (mod === BRIAND_PRIVATE_PROTOCOL_URI) {
          await json({
            records: [{ id: 'priv-att-1', descriptor: { dataSize: 18 * 1024 * 1024 } }],
          });
          return true;
        }
        if (mod === FILES_PROTOCOL_URI) {
          await json({
            records: [{ id: 'priv-file-1', descriptor: { dataSize: 6 * 1024 * 1024 } }],
          });
          return true;
        }
        await json({ records: [] });
        return true;
      }
      if (path === '/api/background/routines') {
        await json({ routines: [], briefings: [], unreadCount: 0 });
        return true;
      }
      if (path === '/api/background/push/config') {
        await json({
          vapidPublicKey: '',
          subscriptions: [],
          preferences: {
            pushEnabled: true,
            notifyRoutineBriefing: true,
            notifyWatchAlert: true,
            notifyJobNeedsYou: true,
            notifyAppReady: true,
          },
        });
        return true;
      }
      return false;
    },
  });

  await page.goto('/');
  await openNavigation(page);
  await page.getByTestId('sidebar-usage-widget').click();
  await expect(page.getByTestId('usage-popover-storage')).toContainText('~24 MB / 1 GB');
  expect(seenModules).toContain(BRIAND_PRIVATE_PROTOCOL_URI);
  expect(seenModules).toContain(FILES_PROTOCOL_URI);

  // Now simulate storage query failure -> widget, popover, and Settings Cloud Storage render "Unavailable"!
  failStorageQuery = true;
  await page.getByTestId('usage-popover').getByRole('button', { name: 'Refresh usage' }).click();
  await expect(page.getByTestId('usage-popover-storage')).toContainText('Unavailable');
  await expect(page.getByTestId('usage-popover-storage')).not.toContainText('~0 MB / 1 GB');
  await expect(page.getByTestId('usage-widget-storage-unavailable')).toContainText('Unavailable');
  await assertZeroDollarsOrCreditsInChrome(page);

  await page
    .getByTestId('usage-popover')
    .getByRole('button', { name: /Plan & Usage/ })
    .click();
  await expect(page.getByTestId('plan-storage-unavailable')).toContainText('Unavailable');
  const storageSection = page.getByTestId('node-storage-section');
  await expect(storageSection).toContainText('Unavailable');
  await expect(storageSection).not.toContainText('~0 MB / 1 GB');
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('P1 #13: focus reconciles pending storage within 15m and 2-step explicit clear unblocks expired >15m relay 404 without accidental Dismiss wipe', async ({
  page,
}) => {
  let relayStatus: 'unclaimed' | 'claimed' | '404' = 'unclaimed';
  let reconcileGets = 0;

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_clear_storage_e2e' }),
  });

  await page.route('**/api/onboarding/storage-handoff/*', route => {
    reconcileGets += 1;
    if (relayStatus === '404') {
      return route.fulfill({ status: 404, json: { error: 'Handoff expired' } });
    }
    return route.fulfill({ json: { available: relayStatus === 'unclaimed', claimed: relayStatus === 'claimed' } });
  });

  const seedPendingStorage = async (handoffId: string) => {
    await page.evaluate(id => {
      localStorage.setItem(
        'briand:pending-storage-handoff',
        JSON.stringify({
          mintUrl: 'https://mint.enbox.id',
          tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: `msg-${id}`, sig: `sig-${id}` }],
          handoffId: id,
          apiBase: window.location.origin,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          handoffToken: id,
          boundOwnerDid: 'did:jwk:user',
          createdAt: '2027-01-01T00:00:00.000Z',
        }),
      );
    }, handoffId);
  };

  // Part 1: Focus reconcile within 15m clears banner automatically when Wallet confirmed claim
  await page.goto('/?view=settings');
  await seedPendingStorage('handoff_focus_clear');
  await page.reload();
  await expect(page.getByTestId('pending-storage-handoff-box')).toBeVisible();

  relayStatus = 'claimed';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('pending-storage-handoff-box')).toHaveCount(0);
  const afterFocus = await page.evaluate(() => localStorage.getItem('briand:pending-storage-handoff'));
  expect(afterFocus).toBeNull();
  expect(reconcileGets).toBeGreaterThanOrEqual(1);

  // Part 2: Expired >15m relay tombstone (404) — Dismiss stays safe, 2-step explicit confirmation clears cleanly!
  relayStatus = '404';
  await seedPendingStorage('handoff_expired_404');
  await page.reload();
  const box = page.getByTestId('pending-storage-handoff-box');
  await expect(box).toBeVisible();

  // Dismiss MUST NOT wipe tokens or reveal clear step!
  await box.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('pending-storage-minimized')).toBeVisible();
  const afterDismiss = await page.evaluate(() => localStorage.getItem('briand:pending-storage-handoff'));
  expect(afterDismiss).not.toBeNull();

  // Re-open banner and use 2-step escape hatch: Step 1 -> Cancel keeps tokens, Step 1 -> Step 2 clears them
  await page.getByTestId('pending-storage-minimized').getByRole('button', { name: 'Show claim link' }).click();
  await expect(box).toBeVisible();
  await page.getByTestId('pending-storage-clear-trigger').click();
  await expect(page.getByTestId('pending-storage-clear-confirm')).toBeVisible();
  // Tokens must STILL be present before Step 2 confirmation!
  expect(await page.evaluate(() => localStorage.getItem('briand:pending-storage-handoff'))).not.toBeNull();

  await page.getByTestId('pending-storage-clear-confirm').getByRole('button', { name: 'Keep pending' }).click();
  await expect(page.getByTestId('pending-storage-clear-confirm')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('briand:pending-storage-handoff'))).not.toBeNull();

  await page.getByTestId('pending-storage-clear-trigger').click();
  await page.getByTestId('confirm-clear-pending-storage').click();
  await expect(page.getByTestId('pending-storage-handoff-box')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('briand:pending-storage-handoff'))).toBeNull();
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('P2 #22: expired plan does not fire a duplicate overview fetch on mount or bypass the 60s focus throttle', async ({
  page,
}) => {
  let overviewCalls = 0;
  await setupUsageFixture(page, {
    overview: () => {
      overviewCalls += 1;
      return makeAccountOverview({
        accountId: 'ac_expired_throttle',
        plan: {
          aiActive: false,
          aiExpiresAt: '2026-12-01T00:00:00.000Z',
          weeksRemaining: 0,
          currentWeek: 13,
          totalWeeks: 13,
          cycleResetsAt: null,
          isFinalWeek: true,
          buckets: {
            privateAi: {
              percentUsed: 100,
              admissionState: 'plan_expired',
              hasPendingHold: false,
              resetsAt: '2026-12-01T00:00:00.000Z',
              isFinalWeek: true,
            },
            imageGen: {
              percentUsed: 0,
              admissionState: 'plan_expired',
              hasPendingHold: false,
              resetsAt: '2026-12-01T00:00:00.000Z',
              isFinalWeek: true,
            },
            videoGen: {
              percentUsed: 0,
              admissionState: 'plan_expired',
              hasPendingHold: false,
              resetsAt: '2026-12-01T00:00:00.000Z',
              isFinalWeek: true,
            },
          },
        },
      });
    },
  });

  await page.goto('/');
  await expect(page.getByTestId('composer-usage-paused-banner')).toBeVisible();
  // Capture post-mount baseline (Vite React StrictMode runs mount effect twice, so check deltas from settled mount).
  await page.waitForTimeout(100);
  const callsAfterMount = overviewCalls;
  expect(callsAfterMount).toBeLessThanOrEqual(2);

  // No immediate setTimeout(..., 0) recovery timer fires after mount
  await page.waitForTimeout(250);
  expect(overviewCalls).toBe(callsAfterMount);

  // Dispatching focus, visibilitychange, and opening Settings MUST stay throttled by the 60s window!
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForTimeout(200);
  expect(overviewCalls).toBe(callsAfterMount);

  await openNavigation(page);
  await page.getByRole('button', { name: /Settings and identity/ }).click();
  await expect(page.getByTestId('plan-and-usage-section')).toBeVisible();
  await page.waitForTimeout(200);
  expect(overviewCalls).toBe(callsAfterMount);
});

test('Round 2 P2 #2: InviteRedeemCard syncs same-tab AI auto-recovery and dedupes focus/visibilitychange storage reconciliation after Dismiss', async ({
  page,
}) => {
  let resolveRedeem!: () => void;
  const redeemGate = new Promise<void>(resolve => {
    resolveRedeem = resolve;
  });
  let relayClaimed = false;
  let reconcileGets = 0;

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_sync_e2e', plan: null }),
  });

  await page.route('**/api/entitlements/redeem', async route => {
    await redeemGate;
    return route.fulfill({
      json: {
        redeemed: { addedWeeks: 13, totalWeeks: 13, aiExpiresAt: null, vmSeatExpiresAt: null },
        overview: makeAccountOverview({ accountId: 'ac_sync_e2e', plan: { currentWeek: 1, totalWeeks: 13 } }),
      },
    });
  });
  await page.route('**/api/onboarding/storage-handoff/*', route => {
    reconcileGets += 1;
    return route.fulfill({ json: { available: !relayClaimed, claimed: relayClaimed } });
  });

  await page.goto('/?view=settings');
  await page.evaluate(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({
        intentId: 'intent-same-tab-1',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'ai-same-tab', sig: 'sig-same-tab' },
        boundOwnerDid: 'did:jwk:user',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
    localStorage.setItem(
      'briand:pending-storage-handoff',
      JSON.stringify({
        mintUrl: 'https://mint.enbox.id',
        tokens: [{ kid: 'dwn-cf-east:storage-1gb-1yr:2027-Q1', msg: 'st-same-tab', sig: 'sig-st-same-tab' }],
        handoffId: 'handoff_same_tab_1',
        apiBase: window.location.origin,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        handoffToken: 'handoff_same_tab_1',
        boundOwnerDid: 'did:jwk:user',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
  });
  await page.reload();

  // Part A: InviteRedeemCard starts with pendingAi locking the form; same-tab auto-recovery unlocks it immediately!
  await expect(page.getByTestId('pending-ai-redeem-box')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeDisabled();
  resolveRedeem();
  await expect(page.getByTestId('pending-ai-redeem-box')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeEnabled();

  // Part B: Dismiss pending storage banner, claim in Wallet, fire BOTH visibilitychange + focus ->
  // strictly 1 deduped reconcile GET clears pending-storage-minimized via subscribeInviteStateChanges!
  const box = page.getByTestId('pending-storage-handoff-box');
  await expect(box).toBeVisible();
  await box.getByRole('button', { name: 'Dismiss' }).click();
  await expect(page.getByTestId('pending-storage-minimized')).toBeVisible();

  relayClaimed = true;
  reconcileGets = 0;
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await expect(page.getByTestId('pending-storage-minimized')).toHaveCount(0);
  await page.waitForTimeout(150);
  expect(reconcileGets).toBe(1);
});

test('Round 3 Rev 1 P2 #2 + Rev 2 #11: delayed overview GET never reverts applied renewal (or injects stale error) and mid-flight forced refresh queues one follow-up GET', async ({
  page,
}) => {
  const { privateKey, config } = await makeMintKeyFixture();
  const initialOverview = makeAccountOverview({
    accountId: 'ac_stale_race',
    plan: { currentWeek: 1, totalWeeks: 13, weeksRemaining: 13 },
  });
  const renewedOverview = makeAccountOverview({
    accountId: 'ac_stale_race',
    plan: { currentWeek: 1, totalWeeks: 26, weeksRemaining: 26 },
  });
  const postQueuedRefreshOverview = makeAccountOverview({
    accountId: 'ac_stale_race',
    plan: { currentWeek: 2, totalWeeks: 26, weeksRemaining: 25 },
  });

  let overviewCalls = 0;
  let holdNextOverview = false;
  const gateControl: { release: (() => void) | null; arrived: (() => void) | null } = {
    release: null,
    arrived: null,
  };
  let delayedPayload: { status: number; body: unknown } = { status: 200, body: initialOverview };
  let liveOverview = initialOverview;

  await setupUsageFixture(page, {
    overview: () => liveOverview,
  });

  await page.route('**/api/account/overview', async route => {
    overviewCalls += 1;
    if (holdNextOverview) {
      holdNextOverview = false;
      const gate = new Promise<void>(resolve => {
        gateControl.release = resolve;
      });
      gateControl.arrived?.();
      gateControl.arrived = null;
      await gate;
      return route.fulfill({ status: delayedPayload.status, json: delayedPayload.body });
    }
    return route.fulfill({ json: liveOverview });
  });

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      json: {
        valid: true,
        template: 'briand-ai-13w',
        label: '13-Week Private AI',
        grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
        remainingUses: 1,
        expiresAt: null,
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: { signatures: body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(privateKey, o.blindedMsg) })) },
    });
  });
  await page.route('**/api/entitlements/redeem', route => {
    liveOverview = renewedOverview;
    return route.fulfill({
      json: {
        redeemed: {
          addedWeeks: 13,
          totalWeeks: 26,
          aiExpiresAt: renewedOverview.plan?.aiExpiresAt ?? null,
          vmSeatExpiresAt: renewedOverview.vmSeatExpiresAt,
        },
        overview: renewedOverview,
      },
    });
  });

  const releaseDelayedOverview = () => {
    const fn = gateControl.release;
    gateControl.release = null;
    fn?.();
  };

  // Part 1 (Rev 1 P2 #2): Start a delayed Settings GET ("Week 1 of 13"), apply 13-week extension
  // ("Week 1 of 26"), then release the older delayed GET -> heading MUST stay "Week 1 of 26"!
  await page.goto('/?view=settings');
  const planSection = page.getByTestId('plan-and-usage-section');
  await expect(planSection).toContainText('Week 1 of 13');

  holdNextOverview = true;
  delayedPayload = { status: 200, body: initialOverview };
  const getStarted = new Promise<void>(resolve => {
    gateControl.arrived = resolve;
  });
  await planSection.getByRole('button', { name: 'Refresh usage' }).click();
  await getStarted;

  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-EXT-13W');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(planSection).toContainText('Week 1 of 26');
  await expect(planSection).toContainText('Added 13 weeks of Private AI (26 weeks total)');

  // Release the older delayed GET returning "Week 1 of 13"
  releaseDelayedOverview();
  await page.waitForTimeout(200);
  await expect(planSection).toContainText('Week 1 of 26');
  await expect(planSection).not.toContainText('Week 1 of 13');

  // Part 1b: A delayed GET that settles with an error after applyOverview MUST also be ignored!
  holdNextOverview = true;
  delayedPayload = { status: 500, body: { error: 'Stale overview 500 should be ignored' } };
  const errGetStarted = new Promise<void>(resolve => {
    gateControl.arrived = resolve;
  });
  await planSection.getByRole('button', { name: 'Refresh usage' }).click();
  await errGetStarted;

  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-EXT-13W-2');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(planSection).toContainText('Week 1 of 26');

  releaseDelayedOverview();
  await page.waitForTimeout(200);
  await expect(planSection).toContainText('Week 1 of 26');
  await expect(planSection).not.toContainText('Stale overview 500 should be ignored');

  // Part 2 (Rev 2 #11): While an earlier GET is in flight, a forced refresh (e.g. from terminal media change)
  // queues ONE follow-up GET instead of returning the stale in-flight response!
  holdNextOverview = true;
  delayedPayload = { status: 200, body: renewedOverview };
  liveOverview = postQueuedRefreshOverview;
  const callsBeforeQueue = overviewCalls;
  const inFlightStarted = new Promise<void>(resolve => {
    gateControl.arrived = resolve;
  });
  await planSection.getByRole('button', { name: 'Refresh usage' }).click();
  await inFlightStarted;
  expect(overviewCalls).toBe(callsBeforeQueue + 1);

  // Trigger two forced refreshes mid-flight (via WorkspaceSection onStopped -> reloadOverview)
  // while GET #1 is still held open -> must queue strictly ONE follow-up GET!
  const stopBgBtn = page.getByRole('button', { name: 'Stop background work' });
  await stopBgBtn.click();
  await expect(page.getByText('Background work is stopped.')).toBeVisible();
  await stopBgBtn.click();
  await page.waitForTimeout(100);
  // Follow-up GET waits for the first in-flight GET to settle (and dedupes multiple forced calls into 1)
  expect(overviewCalls).toBe(callsBeforeQueue + 1);

  // Release the first GET -> exactly ONE queued follow-up GET runs and updates the UI to "Week 2 of 26"!
  releaseDelayedOverview();
  await expect(planSection).toContainText('Week 2 of 26');
  await page.waitForTimeout(150);
  expect(overviewCalls).toBe(callsBeforeQueue + 2);
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('Round 3 Rev 1 P1 #1: Settings preserves Invite A recovery batch after Invite B succeeds and replays identical outputs across reload', async ({
  page,
}) => {
  const { privateKey, specs, config } = await makeMintKeyFixture();
  const dwnGrants = specs.filter(s => s.aud.startsWith('dwn-')).map(s => ({ ...s, count: 1 }));
  const receipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
  const outputsA: string[] = [];
  let consumedA = 0;
  let gatewayGrants = 0;

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_keyed_e2e', plan: null }),
  });

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    if (body.inviteCode === 'ENBOX-B-STORAGE') {
      return route.fulfill({
        json: {
          valid: true,
          template: 'dwn-storage-1gb-1yr',
          label: '1 GB Cloud Storage',
          grants: dwnGrants,
          remainingUses: 1,
          expiresAt: null,
        },
      });
    }
    const valid = body.inviteCode === 'ENBOX-A-LOST' && consumedA === 0;
    return route.fulfill({
      json: {
        valid,
        template: 'briand-ai-13w',
        label: '13-Week Private AI',
        grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
        remainingUses: valid ? 1 : 0,
        expiresAt: null,
      },
    });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    const body = route.request().postDataJSON() as {
      inviteCode: string;
      outputs: Array<{ kid: string; blindedMsg: string }>;
    };
    const serialized = JSON.stringify(body.outputs);
    if (body.inviteCode === 'ENBOX-A-LOST') {
      outputsA.push(serialized);
    }
    const key = createHash('sha256').update(`redeem:${body.inviteCode}:${serialized}`).digest('hex');
    if (!receipts.has(key)) {
      receipts.set(
        key,
        body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(privateKey, o.blindedMsg) })),
      );
      if (body.inviteCode === 'ENBOX-A-LOST') {
        consumedA += 1;
        return route.abort('failed');
      }
    }
    return route.fulfill({ json: { signatures: receipts.get(key) } });
  });
  await page.route('**/api/onboarding/storage-handoff', route =>
    route.fulfill({
      status: 201,
      json: {
        handoffId: 'handoff_b_ok',
        reclaimSecret: 'sec_b',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
    }),
  );
  await page.route('**/api/onboarding/storage-handoff/*', route =>
    route.fulfill({ json: { available: true, claimed: false } }),
  );
  await page.route('**/api/entitlements/redeem', route => {
    gatewayGrants += 1;
    return route.fulfill({
      json: {
        redeemed: { addedWeeks: 13, totalWeeks: 13, aiExpiresAt: null, vmSeatExpiresAt: null },
        overview: makeAccountOverview({ accountId: 'ac_keyed_e2e', plan: { currentWeek: 1, totalWeeks: 13 } }),
      },
    });
  });

  await page.goto('/?view=settings');
  const planSection = page.getByTestId('plan-and-usage-section');

  // 1. Invite A commits on Mint, then response drops
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-A-LOST');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect.poll(() => consumedA).toBe(1);
  expect(gatewayGrants).toBe(0);

  // 2. Invite B (storage-only) starts AND succeeds -> MUST NOT overwrite or delete Invite A's recovery batch!
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-B-STORAGE');
  await planSection.getByRole('button', { name: 'Apply invite' }).click();
  await expect(page.getByTestId('pending-storage-handoff-box')).toBeVisible();

  // 3. Reload -> Invite A MUST still show "Resume activation" and replay byte-identical blinded outputs
  //    even while Invite B's storage tokens remain pending!
  await page.reload();
  await expect(page.getByTestId('pending-storage-handoff-box')).toBeVisible();
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-A-LOST');
  const resumeBtn = planSection.getByRole('button', { name: 'Resume activation' });
  await expect(resumeBtn).toBeVisible();
  await resumeBtn.click();
  await expect(planSection).toContainText(/13-week Private AI plan/i);
  expect(consumedA).toBe(1);
  expect(gatewayGrants).toBe(1);
  expect(outputsA).toHaveLength(2);
  expect(outputsA[0]).toBe(outputsA[1]);
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('Round 3 P2 #2: applyOverview beating initial GET #1 still populates local Cloud Storage estimate', async ({
  page,
}) => {
  const releases: Array<() => void> = [];
  let initialGetCount = 0;

  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({
        intentId: 'intent-storage-race-1',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'm-storage-race', sig: 's-storage-race' },
        boundOwnerDid: 'did:jwk:user',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
  });

  await setupUsageFixture(page, {
    storageRecordSizes: [16 * 1024 * 1024, 8 * 1024 * 1024], // ~24 MB
    overview: makeAccountOverview({ accountId: 'ac_storage_race', plan: { currentWeek: 1, totalWeeks: 13 } }),
  });

  await page.route('**/api/account/overview', async route => {
    initialGetCount += 1;
    // Hold initial GET(s) open so retryPendingAiRedeem -> applyOverview beats them!
    const gate = new Promise<void>(resolve => {
      releases.push(resolve);
    });
    await gate;
    return route.fulfill({
      json: makeAccountOverview({ accountId: 'ac_storage_race', plan: { currentWeek: 1, totalWeeks: 13 } }),
    });
  });

  await page.route('**/api/entitlements/redeem', route =>
    route.fulfill({
      json: {
        redeemed: { addedWeeks: 13, totalWeeks: 26, aiExpiresAt: null, vmSeatExpiresAt: null },
        overview: makeAccountOverview({
          accountId: 'ac_storage_race',
          plan: { currentWeek: 1, totalWeeks: 26, weeksRemaining: 26 },
        }),
      },
    }),
  );

  await page.goto('/?view=settings');
  const planSection = page.getByTestId('plan-and-usage-section');
  // applyOverview beat the held initial GET and rendered Week 1 of 26
  await expect(planSection).toContainText('Week 1 of 26');
  expect(initialGetCount).toBeGreaterThanOrEqual(1);

  // Cloud Storage estimate MUST already show ~24 MB / 1 GB (NOT stuck at ~0 MB / 1 GB!)
  await expect(page.getByTestId('node-storage-section')).toContainText('~24 MB / 1 GB');

  // Release all held initial GET(s) -> plan stays Week 1 of 26 AND storage estimate stays ~24 MB / 1 GB!
  for (const release of releases.splice(0)) release();
  await page.waitForTimeout(150);
  await expect(planSection).toContainText('Week 1 of 26');
  await expect(page.getByTestId('node-storage-section')).toContainText('~24 MB / 1 GB');
  await assertZeroDollarsOrCreditsInChrome(page);
});

test('Settings InviteRedeemCard blocks stale Resume activation on multi-use invite past 10m with zero Mint redeem calls', async ({
  page,
}) => {
  const code = 'ENBOX-MULTI-RESUME-EXPIRED';
  const codeHash = createHash('sha256').update(code).digest('hex');
  let mintRedeemCalls = 0;

  await setupUsageFixture(page, {
    overview: makeAccountOverview({ accountId: 'ac_resume_guard_settings', plan: null }),
  });

  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      json: {
        valid: true,
        template: 'briand-ai-13w',
        label: '13-Week Private AI',
        grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
        remainingUses: 4,
        expiresAt: null,
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    mintRedeemCalls += 1;
    return route.fulfill({ status: 500, json: { error: 'Must not consume a new use' } });
  });

  await page.goto('/?view=settings');
  await page.evaluate(
    ({ hash }) => {
      const key = `https://mint.enbox.id::${hash}`;
      localStorage.setItem(
        'briand:prepared-blind-state:v1',
        JSON.stringify({
          entries: {
            [key]: {
              inviteCodeHash: hash,
              mintUrl: 'https://mint.enbox.id',
              createdAtMs: Date.now() - 60_000,
              states: [
                {
                  inviteCodeHash: hash,
                  kid: 'briand:plan-13w:2027-Q1',
                  aud: 'briand',
                  unit: 'plan-13w',
                  preparedMsg: 'pm-multi',
                  blindedMsg: 'bm-multi',
                  inv: 'inv-multi',
                },
              ],
            },
          },
        }),
      );
    },
    { hash: codeHash },
  );

  const planSection = page.getByTestId('plan-and-usage-section');
  await planSection.getByRole('textbox', { name: 'Invite code' }).fill(code);
  await planSection.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(planSection.getByTestId('invite-preview-box')).toBeVisible();
  await expect(planSection.getByTestId('invite-preview-box')).toContainText('Resume activation');
  const resumeBtn = planSection.getByRole('button', { name: 'Resume activation' });
  await expect(resumeBtn).toBeVisible();

  // Tab stays open past the 10-minute recovery deadline while cached valid preview & "Resume activation" remain visible
  await page.evaluate(
    ({ hash }) => {
      const key = `https://mint.enbox.id::${hash}`;
      const raw = JSON.parse(localStorage.getItem('briand:prepared-blind-state:v1') || 'null');
      const entry = raw?.entries?.[key];
      localStorage.setItem(
        'briand:prepared-blind-state:v1',
        JSON.stringify({
          entries: {
            [key]: { ...entry, createdAtMs: Date.now() - 11 * 60_000 },
          },
        }),
      );
    },
    { hash: codeHash },
  );

  await resumeBtn.click();
  await expect(planSection.getByRole('alert')).toContainText(
    "That invite code was already attempted here and the 10-minute recovery window has passed. Contact support with your Support ID if your plan didn't activate.",
  );
  await expect(planSection.getByRole('button', { name: 'Resume activation' })).toHaveCount(0);
  await expect(planSection.getByRole('button', { name: 'Apply invite' })).toBeVisible();
  await expect(planSection.getByTestId('invite-preview-box')).toHaveCount(0);
  expect(mintRedeemCalls).toBe(0);

  // User can explicitly re-check if they genuinely want a brand-new redemption on the remaining uses
  await planSection.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(planSection.getByTestId('invite-preview-box')).toContainText('13-Week Private AI');
  await expect(planSection.getByTestId('invite-preview-box')).not.toContainText('Resume activation');
  await expect(planSection.getByRole('button', { name: 'Apply invite' })).toBeVisible();
  expect(mintRedeemCalls).toBe(0);
  await assertZeroDollarsOrCreditsInChrome(page);
});
