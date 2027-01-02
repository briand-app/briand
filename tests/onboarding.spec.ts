import { constants, createPrivateKey, privateEncrypt } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import { fromBase64Url, toBase64Url } from '@briand/shared/capability-contract';
import { mockBrowserData } from './browser-data-mock';
import {
  TINY_PNG_BASE64,
  deferred,
  expectNoHorizontalOverflow,
  makeAccountOverview,
  mockBackgroundApi,
  mockStandardApiRoutes,
  openNavigation,
} from './background-api-mock';

const EARLY_ACCESS_CHECK = {
  valid: true,
  template: 'briand-early-access',
  expiresAt: null,
  scopes: {
    storage: {
      remainingUses: 1,
      grants: [
        { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
        { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
      ],
    },
    briand: {
      remainingUses: 1,
      grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
    },
  },
};

async function createMockMintV2Signer() {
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
    units: [{ aud: 'briand', unit: 'plan-13w', description: '13-week Briand AI Plan' }],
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
    issuedAt: '2027-01-01T00:00:00.000Z',
  };
  const blindSign = (blindedMsgB64u: string) =>
    toBase64Url(
      new Uint8Array(
        privateEncrypt(
          { key: privateKey, padding: constants.RSA_NO_PADDING },
          Buffer.from(fromBase64Url(blindedMsgB64u)),
        ),
      ),
    );
  return { kid, config, blindSign };
}

async function setupOnboardingFixture(
  page: Page,
  options: {
    connected?: boolean;
    storageBytes?: number | null;
    profile?: {
      exists: boolean;
      data?: Record<string, unknown>;
      links?: Array<{ title: string; url: string }>;
      avatarB64?: string;
      avatarFormat?: string;
      heroB64?: string;
      heroFormat?: string;
    } | null;
    onWalletConnect?: () => Promise<void>;
    walletConnectError?: string;
    onBackgroundSession?: () => Promise<void>;
    overview?: unknown | (() => unknown);
    inferError?: { status: number; body: unknown };
  } = {},
) {
  await mockBrowserData(page, {
    connected: options.connected ?? false,
    profile: options.profile !== undefined,
    storageBytes: options.storageBytes,
  });
  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    memory: [],
  };
  let profileState: any = options.profile ?? null;
  const profileSaves: any[] = [];

  await mockStandardApiRoutes(page, records, {
    status: { model: 'test/provider-model' },
    overview: options.overview ?? null,
    onRoute: async ({ path, method, body, json }) => {
      if (path === '/__dwn-test/wallet/connect' && (options.onWalletConnect || options.walletConnectError)) {
        if (options.onWalletConnect) await options.onWalletConnect();
        if (options.walletConnectError) {
          await json({ error: options.walletConnectError }, 400);
          return true;
        }
        await json({ ok: true });
        return true;
      }
      if (path === '/__dwn-test/profile') {
        if (method === 'POST') {
          profileSaves.push(body);
          profileState = {
            exists: true,
            data: body.data,
            links: body.links ?? [],
            ...(body.avatarB64 ? { avatarB64: body.avatarB64, avatarFormat: body.avatarFormat } : {}),
            ...(body.heroB64 ? { heroB64: body.heroB64, heroFormat: body.heroFormat } : {}),
          };
        }
        await json({ profile: profileState });
        return true;
      }
      return false;
    },
  });

  await mockBackgroundApi(page, records);

  if (options.onBackgroundSession || options.inferError) {
    await page.route('**/api/background/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const method = route.request().method();
      if (path === '/api/background/session' && options.onBackgroundSession) {
        await options.onBackgroundSession();
        return route.fulfill({ json: { ready: true, modules: [] } });
      }
      if (path === '/api/background/jobs' && method === 'POST' && options.inferError) {
        return route.fulfill({ status: options.inferError.status, json: options.inferError.body });
      }
      return route.fallback();
    });
  }
  return { records, profileSaves };
}

test('shows invite-first onboarding card with zero-dollar v2 scope preview and avoids horizontal overflow on mobile and dark mode', async ({
  page,
}) => {
  await setupOnboardingFixture(page, { connected: false });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByText('lives in your own Enbox Node')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveCount(0);

  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await expect(onboarding).toBeVisible();
  await expect(onboarding).toContainText('Start with your invite code');

  const inviteInput = onboarding.getByRole('textbox', { name: 'Invite code' });
  await expect(inviteInput).toBeVisible();
  const requestInviteLink = onboarding.getByRole('link', { name: 'Request an invite' });
  await expect(requestInviteLink).toBeVisible();
  await expect(requestInviteLink).toHaveAttribute('href', 'https://briand.app/#request-invite');

  await page.route('https://mint.enbox.id/v1/invites/check', route => route.fulfill({ json: EARLY_ACCESS_CHECK }));
  await inviteInput.fill('ENBOX-EARLY-2027');
  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(onboarding).toContainText('1 GB Enbox Node storage (1 year) across 2 cloud nodes');
  await expect(onboarding).toContainText('13-week Briand AI plan');
  await expect(onboarding).toContainText('1-year private workspace access');
  await expect(onboarding).not.toContainText(/\$|credits/i);
  await expect(requestInviteLink).toHaveCount(0);
  await expect(onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' })).toBeEnabled();
  await expect(onboarding.getByRole('button', { name: 'Sign in with Enbox Wallet' })).toBeEnabled();

  await page.getByText('How does sign-in work?').click();
  await expect(onboarding).toContainText('match the 3 symbols shown in Briand');
  await expect(onboarding).toContainText('Settings → Plan & Usage');

  await expectNoHorizontalOverflow(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
});

test('walks through live wallet opening and workspace setup progress before showing the connected banner', async ({
  page,
}) => {
  const walletGate = deferred();
  const workspaceGate = deferred();

  await setupOnboardingFixture(page, {
    connected: false,
    onWalletConnect: () => walletGate.promise,
    onBackgroundSession: () => workspaceGate.promise,
  });

  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();

  await expect(page.getByText('Waiting for Enbox Wallet…')).toBeVisible();
  await expect(page.getByRole('button', { name: /Opening Enbox Wallet/ })).toBeDisabled();

  walletGate.resolve();
  await expect(page.getByText('Enbox Wallet connected')).toBeVisible();
  await expect(page.getByText('Starting your private workspace…')).toBeVisible();

  workspaceGate.resolve();
  await expect(page.getByText('Wallet connected.')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save a watchlist' })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss welcome note' }).click();
  await expect(page.getByText('Wallet connected.')).toHaveCount(0);
});

test('wallet setup network failures offer a retry without exposing internal identifiers', async ({ page }) => {
  await setupOnboardingFixture(page, {
    connected: false,
    walletConnectError: 'internalError: Failed to put Pkarr record for identifier test-id: Failed to fetch',
  });
  await page.goto('/');
  const signIn = page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true });
  await signIn.click();
  await expect(page.getByRole('alert')).toContainText('Check your connection and try again');
  await expect(page.getByRole('alert')).not.toContainText('test-id');
  await expect(signIn).toBeEnabled();
});

test('treats cancelled wallet approval calmly without an error alert', async ({ page }) => {
  await setupOnboardingFixture(page, {
    connected: false,
    walletConnectError: '[@enbox/browser] Connect cancelled.',
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();

  await expect(page.getByText('Connection cancelled — nothing was shared.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true })).toBeEnabled();
});

test('shows zero-dollar weekly limit message on 402 and renders Plan & Usage and Workspace in Settings', async ({
  page,
}) => {
  await setupOnboardingFixture(page, {
    connected: true,
    storageBytes: 18 * 1024 * 1024,
    inferError: {
      status: 402,
      body: {
        code: 'WEEKLY_LIMIT_REACHED',
        bucket: 'private_ai',
        resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        message: 'You have reached your weekly Private AI allowance.',
      },
    },
    overview: makeAccountOverview({
      accountId: 'ac_settings_001',
      plan: { weekNumber: 4 },
      usage: {
        privateAi: {
          percent: 100,
          inBuffer: false,
          exhausted: true,
          resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        },
        imageGen: {
          percent: 25,
          inBuffer: false,
          exhausted: false,
          resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        },
        videoGen: {
          percent: 10,
          inBuffer: false,
          exhausted: false,
          resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
        },
      },
    }),
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello Briand');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('You have reached your weekly Private AI allowance.');
  await expect(page.getByRole('alert')).not.toContainText(/\$|credits/i);

  await expect(page.locator('.skip-link')).toHaveAttribute('href', '#main-content');
  await page.goto('/?view=settings');
  const planSection = page.locator('.settings-section', { hasText: 'Plan & Usage' });
  await expect(page.getByRole('heading', { name: 'Plan & Usage' })).toBeVisible();
  await expect(planSection).toContainText('Week 4 of 13');
  await expect(planSection).toContainText('100%');
  await expect(planSection).toContainText('18 MB / 1 GB');
  await expect(planSection).toContainText('ac_settings_001');
  await expect(planSection).not.toContainText(/\$|credits/i);
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Manage storage in Enbox Wallet/ })).toHaveAttribute(
    'href',
    'https://wallet.enbox.id/storage',
  );

  const workspaceSection = page
    .locator('.settings-section')
    .filter({ has: page.getByRole('heading', { name: 'Briand Workspace' }) });
  await expect(workspaceSection).toBeVisible();

  await page.getByText('Model details').click();
  await expect(page.getByText('Default reply model:')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
});

test('shows friendly waking message on 503 SERVICE_WAKING and offline banner', async ({ page, context }) => {
  await setupOnboardingFixture(page, {
    connected: true,
    inferError: {
      status: 503,
      body: { error: 'Container restarting', code: 'SERVICE_WAKING' },
    },
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('Briand is waking up. Please try again in a few seconds.');

  await context.setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  await expect(page.getByText('You’re offline.')).toBeVisible();
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.getByText('You’re offline.')).toHaveCount(0);
});

const TINY_PNG = Buffer.from(TINY_PNG_BASE64, 'base64');

test('opens the profile onboarding wizard for a newly-created placeholder profile, saves public and private fields, and never repeats after reload', async ({
  page,
}) => {
  const fixture = await setupOnboardingFixture(page, {
    connected: true,
    profile: { exists: true, data: { displayName: 'Keen Lynx' } },
  });

  await page.goto('/');
  const wizard = page.getByRole('dialog', { name: 'Set up your profile' });
  await expect(wizard).toBeVisible();
  await expect(wizard).toContainText('Your wallet started with the default name “Keen Lynx”');
  await wizard.getByLabel('Display name').fill('Liran');
  await wizard.getByLabel(/Real name/).fill('Liran Cohen');
  await wizard.getByLabel(/Pronouns/).fill('he/him');
  await wizard.getByLabel(/Tagline/).fill('Building on Enbox');
  await wizard
    .getByLabel('Choose avatar image')
    .setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: TINY_PNG });
  await wizard
    .getByLabel('Choose hero banner image')
    .setInputFiles({ name: 'hero.png', mimeType: 'image/png', buffer: TINY_PNG });
  await wizard.getByLabel(/Bio/).fill('Designing portable user-owned apps.');
  await wizard.getByLabel(/Location/).fill('Tel Aviv');
  await wizard.getByLabel(/Website/).fill('liran.example.test');
  await wizard.getByRole('button', { name: 'Add link' }).click();
  await wizard.getByLabel('Link 1 title').fill('GitHub');
  await wizard.getByLabel('Link 1 URL').fill('github.com/liran');
  await wizard.getByRole('button', { name: 'Save profile', exact: true }).click();

  await expect(wizard).toHaveCount(0);
  expect(fixture.profileSaves).toHaveLength(1);
  expect(fixture.profileSaves[0].data.displayName).toBe('Liran');
  expect(
    fixture.records.memory.some(mem => mem.slotKey === 'profile:real_name' && mem.content === 'Real name: Liran Cohen'),
  ).toBe(true);

  await openNavigation(page);
  await expect(page.getByRole('button', { name: /Settings and identity/ })).toContainText('Liran');

  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Set up your profile' })).toHaveCount(0);
});

test('skipping profile onboarding remembers dismissal and allows editing later from Settings without horizontal overflow', async ({
  page,
}) => {
  const fixture = await setupOnboardingFixture(page, {
    connected: false,
    profile: { exists: false },
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();

  const wizard = page.getByRole('dialog', { name: 'Set up your profile' });
  await expect(wizard).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await wizard.getByRole('button', { name: 'Skip for now', exact: true }).click();
  await expect(wizard).toHaveCount(0);

  await page.reload();
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Set up your profile' })).toHaveCount(0);

  await openNavigation(page);
  await page.getByRole('button', { name: /Settings and identity/ }).click();
  await page.getByRole('button', { name: 'Set up profile', exact: true }).click();

  const editWizard = page.getByRole('dialog', { name: 'Edit your profile' });
  await editWizard.getByLabel('Display name').fill('Morgan');
  await editWizard.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(editWizard).toHaveCount(0);
  expect(fixture.profileSaves[0]?.data.displayName).toBe('Morgan');

  await expect(page.locator('.settings-profile-card')).toContainText('Morgan');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
});

test('keeps invite draft separate from confirmed state, ignores out-of-order checks, and validates a deep link once', async ({
  page,
}) => {
  await setupOnboardingFixture(page, { connected: false });
  const checkedCodes: string[] = [];
  const firstCheckGate = deferred();

  await page.route('https://mint.enbox.id/v1/invites/check', async route => {
    const body = route.request().postDataJSON() as { code?: string };
    const code = body?.code ?? '';
    checkedCodes.push(code);
    if (code === 'ENBOX-SLOW') {
      await firstCheckGate.promise;
      return route.fulfill({
        json: {
          valid: true,
          template: 'briand-ai-13w',
          expiresAt: null,
          scopes: { briand: { remainingUses: 1, grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }] } },
        },
      });
    }
    return route.fulfill({ json: EARLY_ACCESS_CHECK });
  });

  await page.goto('/?invite=ENBOX-DEEP');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await expect(onboarding).toContainText('1 GB Enbox Node storage');
  expect(checkedCodes).toEqual(['ENBOX-DEEP']);

  const inviteInput = onboarding.getByRole('textbox', { name: 'Invite code' });
  await inviteInput.fill('ENBOX-SLOW');
  await expect(onboarding).not.toContainText('1 GB Enbox Node storage');
  expect(checkedCodes).toEqual(['ENBOX-DEEP']);

  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect.poll(() => checkedCodes.length).toBe(2);
  await inviteInput.fill('ENBOX-NEW-DRAFT');
  firstCheckGate.resolve();
  await page.waitForTimeout(50);
  await expect(onboarding.locator('.onboarding-included')).toHaveCount(0);

  await inviteInput.press('Enter');
  await expect(onboarding.locator('.onboarding-included')).toContainText('1 GB Enbox Node storage');
  expect(checkedCodes).toEqual(['ENBOX-DEEP', 'ENBOX-SLOW', 'ENBOX-NEW-DRAFT']);
});

test('onboarding starter flow redeems briand:plan-13w, preserves ?st= handoff across cancelled connect retry, then activates via /v1/entitlements/redeem', async ({
  page,
}) => {
  const events: string[] = [];
  const signer = await createMockMintV2Signer();
  let redeemedTokens: any[] = [];
  let cancelFirstConnect = true;

  await setupOnboardingFixture(page, {
    connected: false,
    overview: () => makeAccountOverview({ accountId: 'ac_new_user', plan: { weekNumber: 1 } }),
  });

  await page.route('**/__dwn-test/wallet/connect', async route => {
    if (cancelFirstConnect) {
      cancelFirstConnect = false;
      events.push('wallet:cancel');
      return route.fulfill({ status: 400, json: { error: '[@enbox/browser] Connect cancelled.' } });
    }
    events.push('wallet:connect');
    return route.fulfill({ json: { ok: true } });
  });

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route =>
    route.fulfill({ json: signer.config }),
  );
  await page.route('https://mint.enbox.id/v1/invites/check', route => route.fulfill({ json: EARLY_ACCESS_CHECK }));
  await page.route('https://mint.enbox.id/v1/handoff', async route => {
    const body = route.request().postDataJSON() as { code: string; scope: string };
    events.push(`handoff:${body.code}:${body.scope}`);
    return route.fulfill({
      json: {
        handoffId: 'hoff_0123456789abcdefghij',
        expiresAt: '2027-01-02T01:00:00.000Z',
        grants: EARLY_ACCESS_CHECK.scopes.storage.grants,
      },
    });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', async route => {
    const body = route.request().postDataJSON() as {
      code: string;
      scope: string;
      requestId: string;
      outputs: Array<{ kid: string; blindedMsg: string }>;
    };
    events.push(`mint-redeem:${body.code}:${body.scope}`);
    expect(body.scope).toBe('briand');
    expect(body.outputs).toHaveLength(1);
    expect(body.requestId).toBeTruthy();
    return route.fulfill({
      json: {
        epoch: '2027-Q1',
        scope: 'briand',
        signatures: [{ kid: body.outputs[0]!.kid, blindSig: signer.blindSign(body.outputs[0]!.blindedMsg) }],
      },
    });
  });
  await page.route('**/v1/entitlements/redeem', async route => {
    const body = route.request().postDataJSON() as { tokens: any[] };
    redeemedTokens = body.tokens;
    events.push('gateway:redeem');
    return route.fulfill({
      json: {
        redeemed: true,
        overview: makeAccountOverview({ accountId: 'ac_new_user', plan: { weekNumber: 1 } }),
      },
    });
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-FRESH-1');
  await page.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();

  // First connect cancels -> handoffId must remain set in wallet-approval for QR/mobile retry!
  await expect(page.getByText('Connection cancelled — nothing was shared.')).toBeVisible();
  const handoffAfterCancel = await page.evaluate(async () => {
    const modPath = '/src/wallet-approval.ts';
    const mod = (await import(modPath)) as { getStarterHandoffToken: () => string | undefined };
    return mod.getStarterHandoffToken();
  });
  expect(handoffAfterCancel).toBe('hoff_0123456789abcdefghij');

  // Retry connect -> zero duplicate Mint calls, connects with preserved handoff, then clears after connect!
  await page.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  expect(events).toEqual([
    'handoff:ENBOX-FRESH-1:storage',
    'mint-redeem:ENBOX-FRESH-1:briand',
    'wallet:cancel',
    'wallet:connect',
    'gateway:redeem',
  ]);
  expect(redeemedTokens).toHaveLength(1);
  expect(redeemedTokens[0]?.kid).toBe(signer.kid);
  const remainingPending = await page.evaluate(() =>
    Object.keys(localStorage).filter(k => k.startsWith('briand:pending-ai-redeem')),
  );
  expect(remainingPending).toEqual([]);
  const handoffAfterSuccess = await page.evaluate(async () => {
    const modPath = '/src/wallet-approval.ts';
    const mod = (await import(modPath)) as { getStarterHandoffToken: () => string | undefined };
    return mod.getStarterHandoffToken();
  });
  expect(handoffAfterSuccess).toBeUndefined();
});

test('gateway-only pending AI token retry on boot makes zero Mint calls and never blocks workspace access on failure', async ({
  page,
}) => {
  let mintCalls = 0;
  let redeemCalls = 0;
  let failRedeem = true;

  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({ kid: 'briand:plan-13w:2027-Q1', msg: 'pending-msg', sig: 'pending-sig' }),
    );
  });
  await setupOnboardingFixture(page, {
    connected: true,
    overview: makeAccountOverview({ accountId: 'ac_boot_retry', plan: { active: false, weekResetsAt: null } }),
  });
  await page.route('https://mint.enbox.id/**', route => {
    mintCalls += 1;
    return route.fulfill({ status: 503, json: { error: 'Mint should not be called' } });
  });
  await page.route('**/v1/entitlements/redeem', route => {
    const wireToken = route.request().postDataJSON().tokens?.[0];
    expect(wireToken).not.toHaveProperty('ownerDid');
    redeemCalls += 1;
    if (failRedeem) {
      return route.fulfill({ status: 503, json: { error: 'Temporary gateway outage' } });
    }
    return route.fulfill({
      json: {
        redeemed: true,
        overview: makeAccountOverview({ accountId: 'ac_boot_retry', plan: { active: true, weekNumber: 1 } }),
      },
    });
  });

  await page.goto('/');
  await expect.poll(() => redeemCalls).toBe(1);
  // Pre-sign-in token is now bound and moved to the signed-in ownerDid key before submission.
  const boundPending = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('briand:pending-ai-redeem:did:jwk:user') || 'null'),
  );
  expect(boundPending?.ownerDid).toBe('did:jwk:user');
  expect(await page.evaluate(() => localStorage.getItem('briand:pending-ai-redeem'))).toBeNull();
  // Calm retry notice is shown, AND workspace composer stays completely accessible (non-blocking)!
  const retryBanner = page.getByTestId('pending-invite-retry-banner');
  await expect(retryBanner).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeEnabled();
  expect(mintCalls).toBe(0);

  // Clicking Retry succeeds without touching Mint, clears localStorage, and updates UI
  failRedeem = false;
  await retryBanner.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => redeemCalls).toBe(2);
  await expect(retryBanner).toHaveCount(0);
  expect(mintCalls).toBe(0);
  expect(
    await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('briand:pending-ai-redeem'))),
  ).toEqual([]);
});

test('recovers from temporary workspace setup failure and sends messages across reload without a second setup prompt', async ({
  page,
}) => {
  let failSession = true;
  let walletConnects = 0;
  await setupOnboardingFixture(page, { connected: false });
  await page.route('**/__dwn-test/wallet/connect', async route => {
    walletConnects += 1;
    return route.fallback();
  });

  await page.route(
    url => url.pathname === '/api/background/session',
    route =>
      failSession
        ? route.fulfill({
            status: 500,
            json: { error: 'Workspace temporarily unavailable', code: 'WORKSPACE_UNAVAILABLE' },
          })
        : route.fulfill({ json: { ready: true, modules: [] } }),
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  const retryBtn = page.getByRole('button', { name: 'Retry connection', exact: true });
  await expect(retryBtn).toBeVisible();

  failSession = false;
  await retryBtn.click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Remember my dentist appointment tomorrow');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page.getByRole('paragraph').filter({ hasText: 'Remember my dentist appointment tomorrow' }),
  ).toBeVisible();
  await expect(page.getByText('Start with your goal.')).toBeVisible();

  const walletConnectsBeforeReload = walletConnects;
  await mockBrowserData(page, { connected: true });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in with Enbox Wallet' })).toHaveCount(0);
  await expect(
    page.getByRole('paragraph').filter({ hasText: 'Remember my dentist appointment tomorrow' }),
  ).toBeVisible();
  expect(walletConnects).toBe(walletConnectsBeforeReload);
});
