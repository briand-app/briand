import { constants, createHash, createPrivateKey, privateEncrypt, type KeyObject } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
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

const futureSeatExpiry = (days = 365) => new Date(Date.now() + days * 86_400_000).toISOString();
const futureAiExpiry = (days = 91) => new Date(Date.now() + days * 86_400_000).toISOString();

const EARLY_ACCESS_INFO = {
  valid: true,
  template: 'briand-early-access',
  label: 'Early Access',
  grants: [
    { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
    { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
    { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
    { aud: 'briand', unit: 'plan-13w', count: 1 },
  ],
  remainingUses: 1,
  expiresAt: null,
};

const STORAGE_ONLY_INFO = {
  valid: true,
  template: 'dwn-storage-1gb-1yr',
  label: '1 GB Cloud Storage',
  grants: [
    { aud: 'dwn-cf-east', unit: 'storage-1gb-1yr', count: 1 },
    { aud: 'dwn-cf-east', unit: 'storage-50mb-1yr', count: 1 },
    { aud: 'dwn-cf-west', unit: 'storage-1gb-1yr', count: 1 },
    { aud: 'dwn-cf-west', unit: 'storage-50mb-1yr', count: 1 },
  ],
  remainingUses: 1,
  expiresAt: null,
};

const makeRedeemSuccess = (overview = makeAccountOverview()) => ({
  redeemed: {
    addedWeeks: 13,
    totalWeeks: 13,
    aiExpiresAt: futureAiExpiry(91),
    vmSeatExpiresAt: futureSeatExpiry(365),
  },
  overview,
});

async function setupOnboardingFixture(
  page: Page,
  options: {
    connected?: boolean;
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
  await mockBrowserData(page, { connected: options.connected ?? false, profile: options.profile !== undefined });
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

test('shows invite-first onboarding card with Mint v2 starter preview and avoids horizontal overflow on mobile and dark mode', async ({
  page,
}) => {
  await setupOnboardingFixture(page, { connected: false });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByText('lives in your own Enbox Node')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save a watchlist' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Find a saved task' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Build a personal app' })).toHaveCount(0);

  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await expect(onboarding).toBeVisible();
  await expect(onboarding).toContainText('Enter invite code');
  await expect(onboarding).toContainText('Create or connect wallet');
  await expect(onboarding).toContainText('Start chatting');
  await expect(onboarding).toContainText('Start with your invite code');

  const inviteInput = onboarding.getByRole('textbox', { name: 'Invite code' });
  await expect(inviteInput).toBeVisible();
  const requestInviteLink = onboarding.getByRole('link', { name: 'Request an invite' });
  await expect(requestInviteLink).toBeVisible();
  await expect(requestInviteLink).toHaveAttribute('href', 'https://briand.app/#request-invite');

  await page.route('https://mint.enbox.id/v1/invites/info', route => route.fulfill({ json: EARLY_ACCESS_INFO }));
  await inviteInput.fill('ENBOX-EARLY-ACCESS');
  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(onboarding).toContainText('Early Access');
  await expect(onboarding).toContainText('1 GB cloud storage for 1 year (across East & West Enbox Nodes)');
  await expect(onboarding).toContainText('13 weeks of Private AI, Images & Videos (plus 1-year workspace access)');
  await expect(onboarding).not.toContainText(/\$\d|credits/i);
  await expect(requestInviteLink).toHaveCount(0);
  await expect(onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' })).toBeEnabled();
  await expect(onboarding.getByRole('button', { name: 'Sign in with Enbox Wallet' })).toBeEnabled();

  await page.getByText('How does sign-in work?').click();
  await expect(onboarding).toContainText('match the 3 symbols shown in Briand');
  await expect(onboarding).toContainText('Create wallet');
  await expect(onboarding).toContainText(
    'Briand’s private workspace and connected AI tools can read and update only collections you approve',
  );
  await expect(onboarding).toContainText('Settings → Plan & Usage');
  await expect(onboarding).not.toContainText(/\$\d|credits/i);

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

test('shows friendly weekly allowance message on 402 and renders Plan & Usage, Workspace, and Cloud Storage in Settings', async ({
  page,
}) => {
  await setupOnboardingFixture(page, {
    connected: true,
    inferError: {
      status: 402,
      body: {
        error: 'Weekly Private AI limit reached.',
        code: 'WEEKLY_LIMIT_REACHED',
        bucket: 'private_ai',
        resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
        isFinalWeek: false,
      },
    },
    overview: makeAccountOverview({
      accountId: 'ac_demo_support_42',
      plan: {
        label: 'Early Access',
        currentWeek: 2,
        totalWeeks: 13,
        buckets: {
          privateAi: {
            percentUsed: 42,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
            isFinalWeek: false,
          },
          imageGen: {
            percentUsed: 15,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
            isFinalWeek: false,
          },
          videoGen: {
            percentUsed: 80,
            admissionState: 'available',
            hasPendingHold: false,
            resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
            isFinalWeek: false,
          },
        },
      },
      workspace: {
        provisioned: true,
        status: 'running',
        region: 'us-central1',
        activeComputeSeconds: 5400,
        updatedAt: '2026-11-24T00:00:00.000Z',
      },
    }),
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello Briand');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('You’ve reached this week’s Private AI allowance.');

  await expect(page.locator('.skip-link')).toHaveAttribute('href', '#main-content');
  await page.goto('/?view=settings');
  await expect(page.getByRole('heading', { name: 'Plan & Usage' })).toBeVisible();
  const planSection = page.getByTestId('plan-and-usage-section');
  await expect(planSection).toContainText('Active');
  await expect(planSection).toContainText('42%');
  await expect(planSection).toContainText('ac_demo_support_42');
  await expect(planSection.getByRole('button', { name: 'Copy Support ID' })).toBeVisible();
  await expect(planSection).not.toContainText(/\$\d|credits/i);
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeVisible();

  const workspaceSection = page
    .locator('.settings-section')
    .filter({ has: page.getByRole('heading', { name: 'Briand Workspace' }) });
  await expect(workspaceSection).toBeVisible();
  await expect(workspaceSection).toContainText('Awake');
  await expect(workspaceSection).toContainText('1.50 hrs');

  const storageSection = page.getByTestId('node-storage-section');
  await expect(storageSection.getByRole('heading', { name: 'Cloud Storage' })).toBeVisible();
  await expect(storageSection).toContainText('~0 MB / 1 GB');
  await expect(storageSection.getByRole('link', { name: /Manage in Enbox Wallet/ })).toHaveAttribute(
    'href',
    'https://wallet.enbox.id/settings/storage',
  );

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
  await expect(wizard.getByLabel('Display name')).toHaveValue('Keen Lynx');
  await expect(wizard.getByLabel('Profile preview')).toContainText('Keen Lynx');
  await expect(wizard.getByLabel('Profile preview')).toContainText('Wallet default');

  await wizard.getByLabel('Display name').fill('Liran');
  await expect(wizard.getByLabel('Profile preview')).not.toContainText('Wallet default');
  await wizard.getByLabel(/Real name/).fill('Liran Cohen');
  await wizard.getByLabel(/Pronouns/).fill('he/him');
  await wizard.getByLabel(/Tagline/).fill('Building on Enbox');
  await wizard
    .getByLabel('Choose avatar image')
    .setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: TINY_PNG });
  await wizard
    .getByLabel('Choose hero banner image')
    .setInputFiles({ name: 'hero.png', mimeType: 'image/png', buffer: TINY_PNG });
  await expect(wizard).toContainText('avatar.png');
  await expect(wizard).toContainText('hero.png');
  await wizard.getByLabel(/Bio/).fill('Designing portable user-owned apps.');
  await wizard.getByLabel(/Location/).fill('Tel Aviv');
  await wizard.getByLabel(/Website/).fill('liran.example.test');
  await wizard.getByRole('button', { name: 'Add link' }).click();
  await wizard.getByLabel('Link 1 title').fill('GitHub');
  await wizard.getByLabel('Link 1 URL').fill('github.com/liran');
  await wizard.getByRole('button', { name: 'Save profile', exact: true }).click();

  await expect(wizard).toHaveCount(0);
  expect(fixture.profileSaves).toHaveLength(1);
  expect(fixture.profileSaves[0].data).toEqual({
    displayName: 'Liran',
    pronouns: 'he/him',
    tagline: 'Building on Enbox',
    bio: 'Designing portable user-owned apps.',
    location: 'Tel Aviv',
    website: 'https://liran.example.test',
  });
  expect(fixture.profileSaves[0].data).not.toHaveProperty('realName');
  expect(
    fixture.records.memory.some(mem => mem.slotKey === 'profile:real_name' && mem.content === 'Real name: Liran Cohen'),
  ).toBe(true);

  await openNavigation(page);
  const accountButton = page.getByRole('button', { name: /Settings and identity/ });
  await expect(accountButton).toContainText('Liran');
  await expect(accountButton.locator('img.account-avatar-img')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Set up your profile' })).toHaveCount(0);
  await openNavigation(page);
  await expect(page.getByRole('button', { name: /Settings and identity/ })).toContainText('Liran');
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

  await expect(page.getByRole('heading', { name: 'Your profile' })).toBeVisible();
  await page.getByRole('button', { name: 'Set up profile', exact: true }).click();

  const editWizard = page.getByRole('dialog', { name: 'Edit your profile' });
  await expect(editWizard).toBeVisible();
  await editWizard.getByLabel('Display name').fill('Morgan');
  await editWizard.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(editWizard).toHaveCount(0);
  expect(fixture.profileSaves[0]?.data.displayName).toBe('Morgan');

  await expect(page.locator('.settings-profile-card')).toContainText('Morgan');
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);
});

test('opens the profile onboarding wizard pre-filled with wallet placeholder name, avatar, and hero, and allows keeping them', async ({
  page,
}) => {
  const fixture = await setupOnboardingFixture(page, {
    connected: true,
    profile: {
      exists: true,
      data: { displayName: 'Mystic Ember' },
      avatarB64: TINY_PNG.toString('base64'),
      avatarFormat: 'image/png',
      heroB64: TINY_PNG.toString('base64'),
      heroFormat: 'image/png',
    },
  });

  await page.goto('/');
  const wizard = page.getByRole('dialog', { name: 'Set up your profile' });
  await expect(wizard).toBeVisible();
  await expect(wizard).toContainText('Your wallet started with the default name “Mystic Ember”');
  await expect(wizard.getByLabel('Display name')).toHaveValue('Mystic Ember');
  await expect(wizard.getByLabel('Profile preview')).toContainText('Mystic Ember');
  await expect(wizard).toContainText('Default avatar from your wallet');
  await expect(wizard).toContainText('Default banner from your wallet');
  await expect(wizard.getByRole('img', { name: 'Selected avatar preview' })).toBeVisible();
  await expect(wizard.getByRole('img', { name: 'Selected hero banner preview' })).toBeVisible();

  await wizard.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(wizard).toHaveCount(0);
  expect(fixture.profileSaves).toHaveLength(1);
  expect(fixture.profileSaves[0].data.displayName).toBe('Mystic Ember');
});

test('updating profile in Settings immediately updates Settings card and Sidebar without reloading', async ({
  page,
}) => {
  await setupOnboardingFixture(page, {
    connected: true,
    profile: {
      exists: true,
      data: { displayName: 'Liran', tagline: 'Initial tagline' },
      avatarB64: TINY_PNG.toString('base64'),
      avatarFormat: 'image/png',
    },
  });

  await page.goto('/?view=settings');
  await expect(page.locator('.settings-profile-card')).toContainText('Liran');
  await expect(page.locator('.settings-profile-card')).toContainText('Initial tagline');

  await page.getByRole('button', { name: 'Edit profile', exact: true }).click();
  const editWizard = page.getByRole('dialog', { name: 'Edit your profile' });
  await expect(editWizard).toBeVisible();
  await editWizard.getByLabel('Display name').fill('Liran Cohen');
  await editWizard.getByLabel(/Tagline/).fill('Updated in Settings');
  await editWizard.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(editWizard).toHaveCount(0);

  await expect(page.locator('.settings-profile-card')).toContainText('Liran Cohen');
  await expect(page.locator('.settings-profile-card')).toContainText('Updated in Settings');

  await openNavigation(page);
  const accountButton = page.getByRole('button', { name: /Settings and identity/ });
  await expect(accountButton).toContainText('Liran Cohen');
});

test('keeps invite draft separate from confirmed state, ignores out-of-order checks, and validates a deep link once', async ({
  page,
}) => {
  await setupOnboardingFixture(page, { connected: false });
  const checkedCodes: string[] = [];
  const firstCheckGate = deferred();

  await page.route('https://mint.enbox.id/v1/invites/info', async route => {
    const body = route.request().postDataJSON() as { inviteCode?: string };
    const code = body?.inviteCode ?? '';
    checkedCodes.push(code);
    if (code === 'ENBOX-SLOW-DWN') {
      await firstCheckGate.promise;
      return route.fulfill({ json: STORAGE_ONLY_INFO });
    }
    return route.fulfill({ json: EARLY_ACCESS_INFO });
  });

  await page.goto('/?invite=ENBOX-DEEP-EA');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await expect(onboarding).toContainText('Early Access');
  expect(checkedCodes).toEqual(['ENBOX-DEEP-EA']);

  const inviteInput = onboarding.getByRole('textbox', { name: 'Invite code' });
  await inviteInput.fill('ENBOX-SLOW-DWN');
  await expect(onboarding).not.toContainText('Early Access');
  expect(checkedCodes).toEqual(['ENBOX-DEEP-EA']);

  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect.poll(() => checkedCodes.length).toBe(2);
  await inviteInput.fill('ENBOX-NEW-DRAFT');
  firstCheckGate.resolve();
  await page.waitForTimeout(50);
  await expect(onboarding).not.toContainText('1 GB Cloud Storage');

  await inviteInput.press('Enter');
  await expect(onboarding).toContainText('Early Access');
  expect(checkedCodes).toEqual(['ENBOX-DEEP-EA', 'ENBOX-SLOW-DWN', 'ENBOX-NEW-DRAFT']);
});

test('prioritizes pending AI plan activation in Settings, blocks competing invites, retains 409s, and applies once with intentId without hitting Mint', async ({
  page,
}) => {
  let redeemCalls = 0;
  let mintCalls = 0;
  let redeemMode: 'ambiguous409' | 'ok' = 'ambiguous409';
  const seenIntents: string[] = [];

  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({
        intentId: 'intent-recovery-1',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'pending-ai-msg', sig: 'pending-ai-sig' },
        boundOwnerDid: 'did:jwk:user',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
  });

  await page.route(
    'https://mint.enbox.id/**',
    route => ((mintCalls += 1), route.fulfill({ status: 500, json: { error: 'Mint should not be called' } })),
  );

  await setupOnboardingFixture(page, {
    connected: true,
    overview: () => makeAccountOverview({ plan: null }),
  });
  await page.route('**/api/entitlements/redeem', route => {
    redeemCalls += 1;
    const body = route.request().postDataJSON() as { intentId?: string };
    if (body?.intentId) seenIntents.push(body.intentId);
    if (redeemMode === 'ambiguous409') {
      return route.fulfill({ status: 409, json: { error: 'Token already spent.', code: 'TOKEN_ALREADY_SPENT' } });
    }
    return route.fulfill({ json: makeRedeemSuccess(makeAccountOverview()) });
  });

  await page.goto('/?view=settings');
  const finishBtn = page.getByRole('button', { name: 'Finish applying' });
  await expect(finishBtn).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check', exact: true })).toBeDisabled();

  const planSection = page.getByTestId('plan-and-usage-section');
  const callsBeforeClick = redeemCalls;
  await finishBtn.click();
  await expect(planSection.getByRole('alert')).toContainText('Token already spent.');
  await expect(finishBtn).toBeVisible();

  redeemMode = 'ok';
  await finishBtn.click();
  await expect(planSection.getByText(/13-week Private AI plan/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Finish applying' })).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeEnabled();
  expect(redeemCalls - callsBeforeClick).toBe(2);
  expect(seenIntents.every(id => id === 'intent-recovery-1')).toBe(true);
  expect(mintCalls).toBe(0);
});

test('recovers from temporary workspace setup failure, releases busy controls, and sends messages across reload without a second setup prompt', async ({
  page,
}) => {
  let failSession = true;
  let walletConnects = 0;
  const fixture = await setupOnboardingFixture(page, {
    connected: false,
  });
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
  await expect(retryBtn).toBeEnabled();

  failSession = false;
  await retryBtn.click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Remember my dentist appointment tomorrow');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page.getByRole('paragraph').filter({ hasText: 'Remember my dentist appointment tomorrow' }),
  ).toBeVisible();
  await expect(page.getByText('Start with your goal.')).toBeVisible();
  expect(fixture.records.conversation.length).toBeGreaterThanOrEqual(1);

  const walletConnectsBeforeReload = walletConnects;
  await mockBrowserData(page, { connected: true });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in with Enbox Wallet' })).toHaveCount(0);
  await expect(
    page.getByRole('paragraph').filter({ hasText: 'Remember my dentist appointment tomorrow' }),
  ).toBeVisible();
  const restoredComposer = page.getByRole('textbox', { name: 'Message Briand' });
  await expect(restoredComposer).toBeVisible();
  await expect(restoredComposer).toBeEnabled();
  await restoredComposer.fill('Add lunch with Alex at noon');
  await expect(restoredComposer).toHaveValue('Add lunch with Alex at noon');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('paragraph').filter({ hasText: 'Add lunch with Alex at noon' })).toBeVisible();
  await expect.poll(() => fixture.records.message.filter(m => m.role === 'assistant').length).toBe(2);
  await expect(page.getByText('Start with your goal.').first()).toBeVisible();
  expect(walletConnects).toBe(walletConnectsBeforeReload);
});

test('editing a prefilled invite and clicking Continue directly claims only the typed code before wallet launch', async ({
  page,
}) => {
  const events: string[] = [];
  const claimedCodes: string[] = [];
  const previewCodes: string[] = [];
  await setupOnboardingFixture(page, { connected: false });

  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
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

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route =>
    route.fulfill({
      json: {
        version: 2,
        issuer: 'https://mint.enbox.id',
        suite: 'RSABSSA-SHA384-PSS-Randomized',
        units: specs,
        templates: {
          'briand-early-access': { id: 'briand-early-access', label: 'Early Access', grants: EARLY_ACCESS_INFO.grants },
        },
        currentEpoch: '2027-Q1',
        keys,
        issuedAt: '2027-01-01T00:00:00Z',
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/info', async route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    previewCodes.push(body.inviteCode);
    events.push(`preview:${body.inviteCode}`);
    return route.fulfill({ json: EARLY_ACCESS_INFO });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', async route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    claimedCodes.push(body.inviteCode);
    events.push(`redeem:${body.inviteCode}`);
    return route.fulfill({ status: 400, json: { code: 'GrantMismatch', message: 'INTERCEPTED_CLAIM_FOR_TEST' } });
  });
  await page.route('**/__dwn-test/wallet/connect', async route => {
    events.push('wallet:connect');
    return route.fulfill({ json: { ok: true } });
  });

  await page.goto('/?invite=FIRST');
  await expect(page.getByText('Early Access')).toBeVisible();
  expect(previewCodes).toEqual(['FIRST']);

  const input = page.getByRole('textbox', { name: 'Invite code' });
  await input.fill('SECOND');
  await page.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();

  await expect.poll(() => claimedCodes.length).toBe(1);
  expect(claimedCodes).toEqual(['SECOND']);
  expect(events).not.toContain('redeem:FIRST');
  expect(events.filter(e => e === 'wallet:connect')).toHaveLength(0);
});

test('gateway-only pending AI retry on reload makes zero Mint calls and confirms success', async ({ page }) => {
  let mintCalls = 0;
  let redeemCalls = 0;
  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({
        intentId: 'intent-reload-1',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'm1', sig: 's1' },
        boundOwnerDid: 'did:jwk:user',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
  });
  await setupOnboardingFixture(page, { connected: true });
  await page.route('https://mint.enbox.id/**', route => {
    mintCalls += 1;
    return route.fulfill({ status: 503, json: { error: 'Mint unreachable' } });
  });
  await page.route('**/api/entitlements/redeem', route => {
    redeemCalls += 1;
    return route.fulfill({ json: makeRedeemSuccess() });
  });

  await page.goto('/');
  await expect.poll(() => redeemCalls).toBe(1);
  await expect(page.getByText('Couldn’t apply your starter invite yet')).toHaveCount(0);
  expect(mintCalls).toBe(0);
});

test('two-tab stale Clear pending preserves replacement pending AI activation', async ({ browser }) => {
  const context = await browser.newContext();
  try {
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();
    const pendingA = {
      intentId: 'intent-a',
      token: { kid: 'briand:plan-13w:2027-Q1', msg: 'batch-a', sig: 'sig-a' },
      boundOwnerDid: 'did:jwk:user',
      createdAt: '2027-01-01T00:00:00.000Z',
    };
    const pendingB = {
      intentId: 'intent-b',
      token: { kid: 'briand:plan-13w:2027-Q1', msg: 'batch-b', sig: 'sig-b' },
      boundOwnerDid: 'did:jwk:user',
      createdAt: '2027-01-01T00:01:00.000Z',
    };
    let redeemBehavior: 'ambiguous409' | 'ok' = 'ambiguous409';
    const appliedIntents: string[] = [];

    const setupSettingsTab = async (p: typeof tab1) => {
      await setupOnboardingFixture(p, {
        connected: true,
        overview: makeAccountOverview({ plan: null }),
      });
      await p.route(
        url => url.pathname === '/api/entitlements/redeem',
        route => {
          const body = route.request().postDataJSON() as { intentId?: string };
          if (redeemBehavior === 'ambiguous409') {
            return route.fulfill({ status: 409, json: { error: 'Token already spent.', code: 'TOKEN_ALREADY_SPENT' } });
          }
          if (body.intentId) appliedIntents.push(body.intentId);
          return route.fulfill({ json: makeRedeemSuccess() });
        },
      );
    };

    await setupSettingsTab(tab1);
    await setupSettingsTab(tab2);
    await tab1.goto('/?view=settings');
    await tab1.evaluate(item => {
      localStorage.setItem('briand:pending-ai-redeem', JSON.stringify(item));
    }, pendingA);
    await tab1.reload();
    await tab2.goto('/?view=settings');

    await expect(tab1.getByRole('button', { name: 'Clear pending' })).toHaveCount(0);
    await expect(tab2.getByRole('button', { name: 'Clear pending' })).toHaveCount(0);

    await tab1.getByRole('button', { name: 'Finish applying' }).click();
    await expect(tab1.getByRole('button', { name: 'Clear pending' })).toBeVisible();
    await tab2.getByRole('button', { name: 'Finish applying' }).click();
    await expect(tab2.getByRole('button', { name: 'Clear pending' })).toBeVisible();

    // Tab 2 replaces storage locally before clicking stale Clear pending -> refuses to wipe replacement!
    await tab2.evaluate(item => {
      localStorage.setItem('briand:pending-ai-redeem', JSON.stringify(item));
    }, pendingB);
    await tab2.getByRole('button', { name: 'Clear pending' }).click();
    await expect(tab2.getByTestId('plan-and-usage-section').getByRole('alert')).toContainText(
      'Pending activation changed in another tab.',
    );
    const preserved = await tab2.evaluate(() => JSON.parse(localStorage.getItem('briand:pending-ai-redeem') || 'null'));
    expect(preserved?.intentId).toBe('intent-b');

    // Now finish applying batch B cleanly
    redeemBehavior = 'ok';
    await tab2.getByRole('button', { name: 'Finish applying' }).click();
    await expect(tab2.getByRole('button', { name: 'Finish applying' })).toHaveCount(0);
    expect(appliedIntents).toEqual(['intent-b']);
  } finally {
    await context.close();
  }
});

test('Finding #4: OnboardingForm recovers dropped 200 after page reload with Resume activation (1 grant, 1 consumed use)', async ({
  page,
}) => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey: KeyObject = createPrivateKey({ key: privJwk as never, format: 'jwk' });
  const future = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const specs = [{ aud: 'briand', unit: 'plan-13w' }];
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

  const blindSign = (blindedMsgB64u: string) => {
    const bytes = Buffer.from(blindedMsgB64u, 'base64url');
    const sig = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, bytes);
    return Buffer.from(sig).toString('base64url');
  };

  const receipts = new Map<string, Array<{ kid: string; blindSig: string }>>();
  let consumedUses = 0;
  let gatewayGrants = 0;

  await setupOnboardingFixture(page, { connected: false });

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
    const valid = body.inviteCode === 'ENBOX-DROP-ONBOARD' && consumedUses === 0;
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
        body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(o.blindedMsg) })),
      );
      return route.abort('failed');
    }
    return route.fulfill({ json: { signatures: receipts.get(key) } });
  });
  await page.route('**/api/entitlements/redeem', route => {
    gatewayGrants += 1;
    return route.fulfill({ json: makeRedeemSuccess() });
  });

  await page.goto('/');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await onboarding.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-DROP-ONBOARD');
  await onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect.poll(() => consumedUses).toBe(1);
  expect(gatewayGrants).toBe(0);

  // Page reload while Mint /info reports { valid: false, remainingUses: 0 }!
  await page.reload();
  const resumeBtn = onboarding.getByRole('button', { name: /Resume activation/ });
  await expect(resumeBtn).toBeVisible();
  await resumeBtn.click();

  await expect.poll(() => gatewayGrants).toBe(1);
  expect(consumedUses).toBe(1);
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
});

async function makeOnboardingMintFixture() {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const privateKey: KeyObject = createPrivateKey({ key: privJwk as never, format: 'jwk' });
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
  const blindSign = (blindedMsgB64u: string) => {
    const bytes = Buffer.from(blindedMsgB64u, 'base64url');
    const sig = privateEncrypt({ key: privateKey, padding: constants.RSA_NO_PADDING }, bytes);
    return Buffer.from(sig).toString('base64url');
  };
  return {
    blindSign,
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

test('P0 #2: cancelling Wallet Connect after Mint commit resets draft and retries Connect cleanly without re-submitting code', async ({
  page,
}) => {
  const { blindSign, config } = await makeOnboardingMintFixture();
  let mintRedeemCalls = 0;
  let connectAttempts = 0;
  let gatewayRedeems = 0;

  await setupOnboardingFixture(page, { connected: false });
  await page.route('**/__dwn-test/wallet/connect', async route => {
    connectAttempts += 1;
    if (connectAttempts === 1) {
      return route.fulfill({ status: 400, json: { error: '[@enbox/browser] Connect cancelled.' } });
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      json: { ...EARLY_ACCESS_INFO, valid: mintRedeemCalls === 0, remainingUses: mintRedeemCalls === 0 ? 1 : 0 },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    mintRedeemCalls += 1;
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: { signatures: body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(o.blindedMsg) })) },
    });
  });
  await page.route('**/api/onboarding/storage-handoff', route =>
    route.fulfill({
      status: 201,
      json: {
        handoffId: 'handoff_cancel_retry_1',
        reclaimSecret: 'sec_cr_1',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
    }),
  );
  await page.route('**/api/onboarding/storage-handoff/*', route =>
    route.fulfill({ json: { available: true, claimed: true } }),
  );
  await page.route('**/api/entitlements/redeem', route => {
    gatewayRedeems += 1;
    return route.fulfill({ json: makeRedeemSuccess() });
  });

  await page.goto('/');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await onboarding.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-CANCEL-RETRY');
  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(onboarding).toContainText('Early Access');

  // 1st click: Mint redeems once, Wallet Connect is cancelled -> UI transitions cleanly to prepared state!
  await onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect(onboarding).toContainText('Finish setting up your wallet');
  await expect(page.getByText('Connection cancelled — nothing was shared.')).toBeVisible();
  expect(mintRedeemCalls).toBe(1);
  expect(connectAttempts).toBe(1);

  // 2nd click: MUST NOT re-submit stale ENBOX-CANCEL-RETRY or hit SAME_OWNER_PENDING_STORAGE_ERROR!
  await onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect.poll(() => gatewayRedeems).toBe(1);
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  expect(mintRedeemCalls).toBe(1);
  expect(connectAttempts).toBe(2);
});

test('P1 #12: transient relay 503 after Mint commit switches cleanly to prepared state and retries handoff upload without re-calling Mint', async ({
  page,
}) => {
  const { blindSign, config } = await makeOnboardingMintFixture();
  let mintRedeemCalls = 0;
  let handoffPosts = 0;

  await setupOnboardingFixture(page, { connected: false });
  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      json: { ...EARLY_ACCESS_INFO, valid: mintRedeemCalls === 0, remainingUses: mintRedeemCalls === 0 ? 1 : 0 },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    mintRedeemCalls += 1;
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: { signatures: body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(o.blindedMsg) })) },
    });
  });
  await page.route('**/api/onboarding/storage-handoff', route => {
    handoffPosts += 1;
    if (handoffPosts === 1) {
      return route.fulfill({ status: 503, json: { error: 'Storage relay temporarily busy.' } });
    }
    return route.fulfill({
      status: 201,
      json: {
        handoffId: 'handoff_retry_503_ok',
        reclaimSecret: 'sec_503',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
      },
    });
  });
  await page.route('**/api/onboarding/storage-handoff/*', route =>
    route.fulfill({ json: { available: true, claimed: true } }),
  );
  await page.route('**/api/entitlements/redeem', route => route.fulfill({ json: makeRedeemSuccess() }));

  await page.goto('/');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await onboarding.getByRole('textbox', { name: 'Invite code' }).fill('ENBOX-RELAY-503');
  await onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();

  // Relay 503 after Mint commit must surface error AND flip cleanly into prepared state!
  await expect(page.getByRole('alert')).toContainText('Storage relay temporarily busy.');
  await expect(onboarding).toContainText('Finish setting up your wallet');
  expect(mintRedeemCalls).toBe(1);
  expect(handoffPosts).toBe(1);

  // Clicking Connect retries ONLY the relay upload (zero 2nd Mint call) and completes onboarding!
  await onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  expect(mintRedeemCalls).toBe(1);
  expect(handoffPosts).toBe(2);
});

test('P2 #23: expired resumable PreparedBlindBatch clears Resume activation CTA label once Check rejects it', async ({
  page,
}) => {
  await setupOnboardingFixture(page, { connected: false });
  const code = 'ENBOX-EXPIRED-RESUME';
  const codeHash = createHash('sha256').update(code).digest('hex');

  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      json: {
        valid: false,
        template: 'briand-ai-13w',
        label: '13-Week Private AI',
        grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
        remainingUses: 0,
        expiresAt: null,
      },
    }),
  );

  await page.goto('/');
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
                  preparedMsg: 'pm',
                  blindedMsg: 'bm',
                  inv: 'inv',
                },
              ],
            },
          },
        }),
      );
    },
    { hash: codeHash },
  );

  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await onboarding.getByRole('textbox', { name: 'Invite code' }).fill(code);
  await expect(onboarding.getByRole('button', { name: /Resume activation/ })).toBeVisible();

  // Simulate tab remaining open past the 10-minute window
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

  await onboarding.getByRole('button', { name: /Resume activation/ }).click();
  await expect(onboarding.getByRole('alert')).toContainText('10-minute recovery window has passed');
  await expect(onboarding.getByRole('alert')).toContainText('Support ID');
  await expect(onboarding.getByRole('button', { name: /Resume activation/ })).toHaveCount(0);
  await expect(onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' })).toBeVisible();
});

test('Round 2 P1 #1: applyOnboardingInvite clears pendingInviteCode after Mint commit so retrying transient /entitlements/redeem 503 never double-consumes', async ({
  page,
}) => {
  const { blindSign, config } = await makeOnboardingMintFixture();
  let mintRedeemCalls = 0;
  let gatewayCalls = 0;

  await setupOnboardingFixture(page, { connected: true });
  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route => route.fulfill({ json: config }));
  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      json: {
        valid: true,
        template: 'briand-ai-13w',
        label: '13-Week Private AI',
        grants: [{ aud: 'briand', unit: 'plan-13w', count: 1 }],
        remainingUses: 5, // Multi-use invite that WOULD double-consume if pendingInviteCode lingered!
        expiresAt: null,
      },
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/redeem', route => {
    mintRedeemCalls += 1;
    const body = route.request().postDataJSON() as { outputs: Array<{ kid: string; blindedMsg: string }> };
    return route.fulfill({
      json: { signatures: body.outputs.map(o => ({ kid: o.kid, blindSig: blindSign(o.blindedMsg) })) },
    });
  });
  await page.route('**/api/entitlements/redeem', route => {
    gatewayCalls += 1;
    if (gatewayCalls === 1) {
      return route.fulfill({ status: 503, json: { error: 'Workspace waking up', code: 'SERVICE_WAKING' } });
    }
    return route.fulfill({ json: makeRedeemSuccess() });
  });

  await page.goto('/?invite=ENBOX-MULTI-GW-503');
  const retryBtn = page.getByRole('button', { name: 'Retry applying invite' });
  await expect(retryBtn).toBeVisible();
  expect(mintRedeemCalls).toBe(1);
  expect(gatewayCalls).toBe(1);

  // pendingInviteCode in sessionStorage MUST already be cleared after Mint commit!
  const remainingCode = await page.evaluate(() => sessionStorage.getItem('briand:pending-invite-code:v1'));
  expect(remainingCode).toBeNull();

  // Clicking Retry applying invite retries ONLY the saved pending AI token on gateway — ZERO 2nd Mint call!
  await retryBtn.click();
  await expect.poll(() => gatewayCalls).toBe(2);
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await page.waitForTimeout(150);
  expect(mintRedeemCalls).toBe(1);
  expect(gatewayCalls).toBe(2);
});

test('Round 2 P2 #5: editing a prefilled ?invite= code while starterPrepared is true keeps the input open until emptied', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({
        intentId: 'intent-unbound-edit',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'm-edit', sig: 's-edit' },
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
  });
  await setupOnboardingFixture(page, { connected: false });
  await page.route('https://mint.enbox.id/v1/invites/info', route => route.fulfill({ json: STORAGE_ONLY_INFO }));

  await page.goto('/?invite=ENBOX-EDIT-1');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  const input = onboarding.getByRole('textbox', { name: 'Invite code' });
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('ENBOX-EDIT-1');

  // Pressing Backspace and typing a replacement MUST NOT collapse the input under the user's cursor!
  await input.focus();
  await input.press('Backspace');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('ENBOX-EDIT-');
  await input.type('2');
  await expect(input).toHaveValue('ENBOX-EDIT-2');

  // Clearing the input completely returns cleanly to "Finish setting up your wallet"
  await input.fill('');
  await expect(onboarding).toContainText('Finish setting up your wallet');
});

test('Round 3 Rev 2 #8 + P2 #5: transient pending AI failure does not block workspace startup and resolving it in Settings clears stale ChatWelcome error', async ({
  page,
}) => {
  let redeemCalls = 0;
  let sessionCalls = 0;
  let failRedeem = true;

  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-ai-redeem',
      JSON.stringify({
        intentId: 'intent-nonblocking-load-1',
        token: { kid: 'briand:plan-13w:2027-Q1', msg: 'm-nonblock', sig: 's-nonblock' },
        boundOwnerDid: 'did:jwk:user',
        createdAt: '2027-01-01T00:00:00.000Z',
      }),
    );
  });

  await setupOnboardingFixture(page, { connected: true });
  await page.route('**/api/entitlements/redeem', route => {
    redeemCalls += 1;
    if (failRedeem) {
      return route.fulfill({ status: 503, json: { error: 'Workspace waking up', code: 'SERVICE_WAKING' } });
    }
    return route.fulfill({ json: makeRedeemSuccess() });
  });
  await page.route(
    url => url.pathname === '/api/background/session',
    route => {
      sessionCalls += 1;
      return route.fulfill({ json: { ready: true, modules: [] } });
    },
  );

  await page.goto('/');
  // Even though saved plan redemption failed transiently with 503, workspace startup MUST proceed!
  await expect.poll(() => redeemCalls).toBe(1);
  await expect.poll(() => sessionCalls).toBeGreaterThanOrEqual(1);
  await expect(page.getByRole('button', { name: 'Retry applying invite' })).toBeVisible();
  // Sidebar & composer remain accessible because background workspace started instead of staying idle.
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();

  // P2 #5: Resolve pending AI in Settings -> returning to Chat clears stale inviteApplyError & restores ChatStarters!
  failRedeem = false;
  await openNavigation(page);
  await page.getByRole('button', { name: /Settings and identity/ }).click();
  const finishBtn = page.getByRole('button', { name: 'Finish applying' });
  await expect(finishBtn).toBeVisible();
  await finishBtn.click();
  await expect(finishBtn).toHaveCount(0);

  await openNavigation(page);
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Chat' }).click();
  await expect(page.getByRole('button', { name: 'Retry applying invite' })).toHaveCount(0);
  await expect(
    page.getByText(/Couldn’t apply your starter invite yet|Couldn't apply your starter invite yet/),
  ).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Chat suggestions' })).toBeVisible();
});

test('OnboardingFlow blocks stale Resume activation on multi-use invite past 10m with cached valid preview and zero Mint redeem calls', async ({
  page,
}) => {
  const code = 'ENBOX-MULTI-ONBOARD-EXPIRED';
  const codeHash = createHash('sha256').update(code).digest('hex');
  let mintRedeemCalls = 0;
  let walletConnectCalls = 0;

  await page.addInitScript(
    ({ hash }) => {
      if (localStorage.getItem('briand:prepared-blind-state:v1')) return;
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
                  preparedMsg: 'pm-onboard-multi',
                  blindedMsg: 'bm-onboard-multi',
                  inv: 'inv-onboard-multi',
                },
              ],
            },
          },
        }),
      );
    },
    { hash: codeHash },
  );

  await setupOnboardingFixture(page, {
    connected: false,
    onWalletConnect: async () => {
      walletConnectCalls += 1;
    },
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

  await page.goto(`/?invite=${code}`);
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await expect(onboarding.locator('.onboarding-included')).toContainText('Resume activation');
  const resumeBtn = onboarding.getByRole('button', { name: /Resume activation/ });
  await expect(resumeBtn).toBeVisible();

  // Tab stays open past 10m while cached valid preview & "Resume activation" CTA remain visible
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
  await expect(onboarding.getByRole('alert')).toContainText(
    "That invite code was already attempted here and the 10-minute recovery window has passed. Contact support with your Support ID if your plan didn't activate.",
  );
  await expect(onboarding.getByRole('button', { name: /Resume activation/ })).toHaveCount(0);
  await expect(onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' })).toBeVisible();
  await expect(onboarding.locator('.onboarding-included')).toHaveCount(0);
  await page.waitForTimeout(100);
  await expect(onboarding.getByRole('alert')).toContainText('10-minute recovery window has passed');
  expect(await page.evaluate(() => sessionStorage.getItem('briand:pending-invite-code:v1'))).toBeNull();
  expect(mintRedeemCalls).toBe(0);
  expect(walletConnectCalls).toBe(0);
});
