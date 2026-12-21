import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi } from './background-api-mock';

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
    entitlements?: unknown;
    overview?: unknown;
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

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
          model: 'test/provider-model',
        });
      }
      if (path === '/api/account/overview') {
        return options.overview ? json(options.overview) : json({ error: 'Not found' }, 404);
      }
      if (path === '/api/entitlements') {
        return options.entitlements ? json(options.entitlements) : json({ error: 'Not found' }, 404);
      }
      if (path === '/api/connectors') {
        return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      }
      if (path === '/api/fleet/proposals') {
        return json({ proposals: [] });
      }
      if (path === '/__dwn-test/wallet/connect') {
        if (options.onWalletConnect) await options.onWalletConnect();
        if (options.walletConnectError) return json({ error: options.walletConnectError }, 400);
        return json({ ok: true });
      }
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation });
      if (path.startsWith('/__dwn-test/conversations/') && path.endsWith('/messages')) {
        const convId = decodeURIComponent(path.split('/')[3] ?? '');
        return json({ messages: records.message.filter(item => item.conversationId === convId) });
      }
      if (path.startsWith('/__dwn-test/conversations/') && path.endsWith('/runs')) {
        const convId = decodeURIComponent(path.split('/')[3] ?? '');
        return json({ runs: records.run.filter(item => item.conversationId === convId) });
      }
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/__dwn-test/profile') {
        if (request.method() === 'POST') {
          const body = request.postDataJSON();
          profileSaves.push(body);
          profileState = {
            exists: true,
            data: body.data,
            links: body.links ?? [],
            ...(body.avatarB64 ? { avatarB64: body.avatarB64, avatarFormat: body.avatarFormat } : {}),
            ...(body.heroB64 ? { heroB64: body.heroB64, heroFormat: body.heroFormat } : {}),
          };
          return json({ profile: profileState });
        }
        return json({ profile: profileState });
      }
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path.startsWith('/__dwn-test/records/memory')) {
        if (request.method() === 'POST') {
          const body = request.postDataJSON();
          const mem = { id: `memory-${records.memory.length + 1}`, ...(body?.data ?? {}) };
          records.memory.push(mem);
          return json({ record: mem }, 201);
        }
        if (request.method() === 'PATCH') {
          const id = path.split('/').pop();
          const body = request.postDataJSON();
          const target = records.memory.find(item => item.id === id);
          if (target) Object.assign(target, body?.changes ?? {});
          return json({ record: target });
        }
        return json({ records: records.memory });
      }
      if (path.startsWith('/__dwn-test/records/')) return json({ records: [] });
      return json({ ok: true });
    },
  );

  await mockBackgroundApi(page, records);

  if (options.onBackgroundSession || options.inferError) {
    await page.route('**/api/background/**', async route => {
      const path = new URL(route.request().url()).pathname;
      const method = route.request().method();
      if (path === '/api/background/session' && options.onBackgroundSession) {
        await options.onBackgroundSession();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ready: true, modules: [] }),
        });
      }
      if (path === '/api/background/jobs' && method === 'POST' && options.inferError) {
        return route.fulfill({
          status: options.inferError.status,
          contentType: 'application/json',
          body: JSON.stringify(options.inferError.body),
        });
      }
      return route.fallback();
    });
  }
  return { records, profileSaves };
}

test('shows invite-first onboarding card with starter preview and avoids horizontal overflow on mobile and dark mode', async ({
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

  // Invite input is front-and-center by default without opening a disclosure
  const inviteInput = onboarding.getByRole('textbox', { name: 'Invite code' });
  await expect(inviteInput).toBeVisible();

  await page.route('https://mint.enbox.id/v1/invites/info', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true, credits: 104, remainingUses: 1, expiresAt: null }),
    }),
  );
  await inviteInput.fill('ENBOX-STARTER-104');
  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(onboarding).toContainText('104 credits · $26.00');
  await expect(onboarding).toContainText('500 MiB/yr across 2 cloud Enbox Nodes');
  await expect(onboarding).toContainText('30-day Workspace Pass');
  await expect(onboarding).toContainText('$20.00 AI credits');
  await expect(onboarding.getByRole('button', { name: 'Create or connect Enbox Wallet' })).toBeEnabled();
  await expect(onboarding.getByRole('button', { name: 'Sign in with Enbox Wallet' })).toBeEnabled();

  await page.getByText('What happens when I click connect?').click();
  await expect(onboarding).toContainText('Choose how to connect:');
  await expect(onboarding).toContainText('Create wallet');
  await expect(onboarding).toContainText(
    'Briand’s private workspace and connected AI tools can read and update only collections you approve',
  );
  await expect(onboarding).toContainText('Settings → Plan & Credits');

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('walks through live wallet opening and workspace setup progress before showing the connected banner', async ({
  page,
}) => {
  let releaseWallet!: () => void;
  const walletGate = new Promise<void>(resolve => {
    releaseWallet = resolve;
  });
  let releaseWorkspace!: () => void;
  const workspaceGate = new Promise<void>(resolve => {
    releaseWorkspace = resolve;
  });

  await setupOnboardingFixture(page, {
    connected: false,
    onWalletConnect: () => walletGate,
    onBackgroundSession: () => workspaceGate,
  });

  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();

  await expect(page.getByText('Waiting for Enbox Wallet…')).toBeVisible();
  await expect(page.getByRole('button', { name: /Opening Enbox Wallet/ })).toBeDisabled();

  releaseWallet();
  await expect(page.getByText('Enbox Wallet connected')).toBeVisible();
  await expect(page.getByText('Checking your Briand workspace…')).toBeVisible();

  releaseWorkspace();
  await expect(page.getByText('Wallet connected.')).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save a watchlist' })).toBeVisible();
  await page.getByRole('button', { name: 'Dismiss welcome note' }).click();
  await expect(page.getByText('Wallet connected.')).toHaveCount(0);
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

test('shows friendly AI credits message on 402 and renders Plan & Credits, Workspace, and Enbox Node Storage in Settings', async ({
  page,
}) => {
  await setupOnboardingFixture(page, {
    connected: true,
    inferError: {
      status: 402,
      body: { error: 'Insufficient Briand LLM credits.', code: 'LLM_CREDITS_REQUIRED' },
    },
    overview: {
      accountId: 'did:jwk:user',
      mintUrl: 'https://mint.enbox.id',
      walletCreditsUrl: 'https://wallet.enbox.id/settings/credits',
      entitlements: {
        accountId: 'did:jwk:user',
        suspended: false,
        vmSeatExpiresAt: '2026-12-30T00:00:00.000Z',
        vmSeatActive: true,
        llmGrantedMicros: 5_000_000,
        llmSpentMicros: 1_500_000,
        llmRemainingMicros: 3_500_000,
        entitlementsEnforced: true,
        grants: [
          {
            grantId: 'g-1',
            accountId: 'did:jwk:user',
            kind: 'llm-credit',
            unit: 'llm-usd5',
            amount: 5_000_000,
            source: 'blind-token',
            createdAt: '2026-11-20T00:00:00.000Z',
          },
        ],
      },
      llmUsage: {
        totalSpentMicros: 1_500_000,
        periodSpentMicros: 1_500_000,
        periodInputTokens: 12000,
        periodOutputTokens: 3400,
        periodCalls: 14,
        from: '2026-10-25T00:00:00.000Z',
        to: '2026-11-24T00:00:00.000Z',
        byPurpose: [{ purpose: 'answer', calls: 14, inputTokens: 12000, outputTokens: 3400, spentMicros: 1_500_000 }],
      },
      workspace: {
        provisioned: true,
        provider: 'cloudflare',
        status: 'running',
        region: 'wnam',
        tier: 'starter',
        vcpus: 2,
        memoryMb: 2048,
        volumeGb: 1,
        activeComputeSeconds: 5400,
        activeHours: 1.5,
        activeStartedAt: '2026-11-24T00:00:00.000Z',
        updatedAt: '2026-11-24T00:00:00.000Z',
      },
      storage: {
        dwnNodes: [
          {
            endpoint: 'https://cf-east.dwn.enbox.id',
            provider: 'enbox-cf-east',
            reachable: true,
            registered: true,
            suspended: false,
            quotaEnforced: true,
            storage: {
              usedBytes: 12 * 1024 * 1024,
              limitBytes: 50 * 1024 * 1024,
              remainingBytes: 38 * 1024 * 1024,
              messageCount: 142,
              maxMessages: null,
            },
            leases: [{ bytes: 50 * 1024 * 1024, expiresAt: '2027-11-24T00:00:00.000Z' }],
            server: 'cf-dwn',
            maxFileSize: null,
            registrationRequired: true,
          },
        ],
      },
    },
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello Briand');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'You’re out of Briand AI credits. Redeem an invite code in Settings → Plan & Credits',
  );

  await expect(page.locator('.skip-link')).toHaveAttribute('href', '#main-content');
  await page.goto('/?view=settings');
  await expect(page.getByRole('heading', { name: 'Plan & Credits' })).toBeVisible();
  await expect(page.getByText('$3.50')).toBeVisible();
  await expect(page.locator('.settings-section', { hasText: 'Plan & Credits' })).toContainText('Active');
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeVisible();

  const workspaceSection = page
    .locator('.settings-section')
    .filter({ has: page.getByRole('heading', { name: 'Briand Workspace' }) });
  await expect(workspaceSection).toBeVisible();
  await expect(workspaceSection).toContainText('Awake');
  await expect(workspaceSection).toContainText('2 vCPU');
  await expect(workspaceSection).toContainText('1.50 hrs');

  await expect(page.getByRole('heading', { name: 'Enbox Node Storage' })).toBeVisible();
  await expect(page.locator('.settings-section', { hasText: 'Enbox Node Storage' })).toContainText(
    'cf-east.dwn.enbox.id',
  );
  await expect(page.locator('.settings-section', { hasText: 'Enbox Node Storage' })).toContainText('12 MiB');
  await expect(page.locator('.settings-section', { hasText: 'Enbox Node Storage' })).toContainText('50 MiB');
  await expect(page.getByRole('link', { name: /Manage storage in Enbox Wallet/ })).toHaveAttribute(
    'href',
    'https://wallet.enbox.id/settings/credits',
  );

  await page.getByText('Model details').click();
  await expect(page.getByText('Default reply model:')).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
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

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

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

  // Step 1: Identity — edit the pre-filled placeholder name
  await wizard.getByLabel('Display name').fill('Liran');
  await expect(wizard.getByLabel('Profile preview')).not.toContainText('Wallet default');
  await wizard.getByLabel(/Real name/).fill('Liran Cohen');
  await wizard.getByLabel(/Pronouns/).fill('he/him');
  await wizard.getByLabel(/Tagline/).fill('Building on Enbox');
  await wizard.getByRole('button', { name: 'Continue', exact: true }).click();

  // Step 2: Photos
  await wizard
    .getByLabel('Choose avatar image')
    .setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: TINY_PNG });
  await wizard
    .getByLabel('Choose hero banner image')
    .setInputFiles({ name: 'hero.png', mimeType: 'image/png', buffer: TINY_PNG });
  await expect(wizard).toContainText('avatar.png');
  await expect(wizard).toContainText('hero.png');
  await wizard.getByRole('button', { name: 'Continue', exact: true }).click();

  // Step 3: About & Links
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

  const openNavIfMobile = async () => {
    await page.locator('.app-shell').waitFor({ state: 'visible' });
    const menu = page.getByRole('button', { name: 'Open navigation' });
    if (await menu.isVisible()) await menu.click();
  };

  await openNavIfMobile();
  const accountButton = page.getByRole('button', { name: /Settings and identity/ });
  await expect(accountButton).toContainText('Liran');
  await expect(accountButton.locator('img.account-avatar-img')).toBeVisible();

  await page.reload();
  await expect(page.getByRole('dialog', { name: 'Set up your profile' })).toHaveCount(0);
  await openNavIfMobile();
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
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await wizard.getByRole('button', { name: 'Skip for now', exact: true }).click();
  await expect(wizard).toHaveCount(0);

  // Reconnect after reload (mock starts disconnected) and confirm onboarding dismissal persists.
  await page.reload();
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Set up your profile' })).toHaveCount(0);

  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: /Settings and identity/ }).click();

  await expect(page.getByRole('heading', { name: 'Your profile' })).toBeVisible();
  await page.getByRole('button', { name: 'Set up profile', exact: true }).click();

  const editWizard = page.getByRole('dialog', { name: 'Edit your profile' });
  await expect(editWizard).toBeVisible();
  await editWizard.getByLabel('Display name').fill('Morgan');
  await editWizard.getByRole('button', { name: 'Continue', exact: true }).click();
  await editWizard.getByRole('button', { name: 'Continue', exact: true }).click();
  await editWizard.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(editWizard).toHaveCount(0);
  expect(fixture.profileSaves[0]?.data.displayName).toBe('Morgan');

  await expect(page.locator('.settings-profile-card')).toContainText('Morgan');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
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
  await expect(wizard.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();

  // Step 2 shows the wallet-generated avatar & hero already loaded
  await wizard.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(wizard).toContainText('Default avatar from your wallet');
  await expect(wizard).toContainText('Default banner from your wallet');
  await expect(wizard.getByRole('img', { name: 'Selected avatar preview' })).toBeVisible();
  await expect(wizard.getByRole('img', { name: 'Selected hero banner preview' })).toBeVisible();

  // Keeping the pre-filled placeholder name and saving finishes onboarding cleanly
  await wizard.getByRole('button', { name: 'Continue', exact: true }).click();
  await wizard.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(wizard).toHaveCount(0);
  expect(fixture.profileSaves).toHaveLength(1);
  expect(fixture.profileSaves[0].data.displayName).toBe('Mystic Ember');
});

test('waits for initial profile sync currentness before opening the wizard pre-filled with the wallet profile', async ({
  page,
}) => {
  await setupOnboardingFixture(page, {
    connected: false,
    profile: { exists: false },
  });

  let syncResponse: Record<string, unknown> = { profile: { exists: false }, current: false };
  await page.route('**/__dwn-test/profile', async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(syncResponse),
      });
    }
    return route.fallback();
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();

  // While RecordView reports current: false, the onboarding wizard must not open empty.
  const wizard = page.getByRole('dialog', { name: 'Set up your profile' });
  await expect(wizard).toHaveCount(0);

  // Live sync delivers the wallet-created placeholder name + avatar + hero and marks current: true.
  syncResponse = {
    current: true,
    profile: {
      exists: true,
      data: { displayName: 'Mystic Ember' },
      avatarB64: TINY_PNG.toString('base64'),
      avatarFormat: 'image/png',
      heroB64: TINY_PNG.toString('base64'),
      heroFormat: 'image/png',
    },
  };
  await page.evaluate(() => (window as unknown as { __emitProfileSync?: () => void }).__emitProfileSync?.());

  await expect(wizard).toBeVisible();
  await expect(wizard.getByLabel('Display name')).toHaveValue('Mystic Ember');
  await expect(wizard.getByLabel('Profile preview')).toContainText('Mystic Ember');
  await expect(wizard.getByRole('img', { name: 'Profile hero preview' })).toBeVisible();
});

test('never clobbers user edits when live profile sync arrives while the wizard is open', async ({ page }) => {
  await setupOnboardingFixture(page, {
    connected: true,
    profile: { exists: false },
  });

  let currentProfile: Record<string, unknown> = { exists: false };
  await page.route('**/__dwn-test/profile', async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ profile: currentProfile }),
      });
    }
    return route.fallback();
  });

  await page.goto('/');
  const wizard = page.getByRole('dialog', { name: 'Set up your profile' });
  await expect(wizard).toBeVisible();

  // User edits Display name before the wallet's live sync delivery arrives.
  await wizard.getByLabel('Display name').fill('Liran');

  // Wallet pushes an update and Briand receives a live sync event.
  currentProfile = {
    exists: true,
    data: { displayName: 'Mystic Ember', tagline: 'From wallet' },
    avatarB64: TINY_PNG.toString('base64'),
    avatarFormat: 'image/png',
  };
  await page.evaluate(() => (window as unknown as { __emitProfileSync?: () => void }).__emitProfileSync?.());

  // Untouched tagline & avatar hydrate in real time; user's edited display name stays intact.
  await expect(wizard.getByLabel(/Tagline/)).toHaveValue('From wallet');
  await expect(wizard.getByLabel('Display name')).toHaveValue('Liran');
});

test('updates Sidebar and Settings profile in real time on live wallet sync without reloading', async ({ page }) => {
  await setupOnboardingFixture(page, {
    connected: true,
    profile: {
      exists: true,
      data: { displayName: 'Liran', tagline: 'Initial tagline' },
    },
  });

  let currentProfile: Record<string, unknown> = {
    exists: true,
    data: { displayName: 'Liran', tagline: 'Initial tagline' },
  };
  await page.route('**/__dwn-test/profile', async route => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ profile: currentProfile }),
      });
    }
    return route.fallback();
  });

  await page.goto('/?view=settings');
  await expect(page.locator('.settings-profile-card')).toContainText('Liran');
  await expect(page.locator('.settings-profile-card')).toContainText('Initial tagline');

  // Simulate profile edited in Enbox Wallet and delivered via live sync WebSocket.
  currentProfile = {
    exists: true,
    data: { displayName: 'Liran Cohen', tagline: 'Synced live from wallet' },
    avatarB64: TINY_PNG.toString('base64'),
    avatarFormat: 'image/png',
  };
  await page.evaluate(() => (window as unknown as { __emitProfileSync?: () => void }).__emitProfileSync?.());

  // Settings and Sidebar reflect the new name, tagline, and avatar immediately with no reload.
  await expect(page.locator('.settings-profile-card')).toContainText('Liran Cohen');
  await expect(page.locator('.settings-profile-card')).toContainText('Synced live from wallet');

  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  const accountButton = page.getByRole('button', { name: /Settings and identity/ });
  await expect(accountButton).toContainText('Liran Cohen');
  await expect(accountButton.locator('img.account-avatar-img')).toBeVisible();
});

test('keeps invite draft separate from confirmed state, ignores out-of-order checks, and validates a deep link once', async ({
  page,
}) => {
  await setupOnboardingFixture(page, { connected: false });
  const checkedCodes: string[] = [];
  let releaseFirstCheck!: () => void;
  const firstCheckGate = new Promise<void>(resolve => {
    releaseFirstCheck = resolve;
  });

  await page.route('https://mint.enbox.id/v1/invites/info', async route => {
    const body = route.request().postDataJSON() as { inviteCode?: string };
    const code = body?.inviteCode ?? '';
    checkedCodes.push(code);
    if (code === 'ENBOX-SLOW-2CR') {
      await firstCheckGate;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ valid: true, credits: 2, remainingUses: 1, expiresAt: null }),
      });
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true, credits: 104, remainingUses: 1, expiresAt: null }),
    });
  });

  // Deep link validates once automatically
  await page.goto('/?invite=ENBOX-DEEP-104');
  const onboarding = page.getByRole('region', { name: 'Get started with Briand' });
  await expect(onboarding).toContainText('104 credits · $26.00');
  expect(checkedCodes).toEqual(['ENBOX-DEEP-104']);

  // Typing a new draft clears confirmed preview without auto-calling Mint
  const inviteInput = onboarding.getByRole('textbox', { name: 'Invite code' });
  await inviteInput.fill('ENBOX-SLOW-2CR');
  await expect(onboarding).not.toContainText('104 credits · $26.00');
  expect(checkedCodes).toEqual(['ENBOX-DEEP-104']);

  // Start slow check, then edit draft before it resolves -> late response must be ignored
  await onboarding.getByRole('button', { name: 'Check', exact: true }).click();
  await expect.poll(() => checkedCodes.length).toBe(2);
  await inviteInput.fill('ENBOX-NEW-DRAFT');
  releaseFirstCheck();
  await page.waitForTimeout(50);
  await expect(onboarding).not.toContainText('2 credits');

  // Pressing Enter checks the current draft cleanly
  await inviteInput.press('Enter');
  await expect(onboarding).toContainText('104 credits · $26.00');
  expect(checkedCodes).toEqual(['ENBOX-DEEP-104', 'ENBOX-SLOW-2CR', 'ENBOX-NEW-DRAFT']);
});

test('prioritizes pending Briand credit recovery in Settings, blocks competing invites, retains ambiguous 409s, and applies once without hitting Mint', async ({
  page,
}) => {
  let overviewCalls = 0;
  let redeemCalls = 0;
  let mintCalls = 0;
  let redeemMode: 'ambiguous409' | 'ok' = 'ambiguous409';
  let llmRemainingMicros = 0;

  await mockBrowserData(page, { connected: true });
  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-briand-tokens:v1:did:jwk:user',
      JSON.stringify([
        {
          kid: 'briand:vm-seat-30d:2026-Q4',
          msg: 'pending-vm-msg',
          sig: 'pending-vm-sig',
          aud: 'briand',
          unit: 'vm-seat-30d',
        },
        {
          kid: 'briand:llm-usd5:2026-Q4',
          msg: 'pending-llm-msg',
          sig: 'pending-llm-sig',
          aud: 'briand',
          unit: 'llm-usd5',
        },
      ]),
    );
  });

  await page.route('https://mint.enbox.id/**', async route => {
    mintCalls += 1;
    return route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Mint should not be called' }),
    });
  });

  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      if (path === '/api/status') {
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      }
      if (path === '/api/account/overview') {
        overviewCalls += 1;
        return json({
          accountId: 'did:jwk:user',
          mintUrl: 'https://mint.enbox.id',
          walletCreditsUrl: 'https://wallet.enbox.id/settings/credits',
          entitlements: {
            accountId: 'did:jwk:user',
            suspended: false,
            vmSeatExpiresAt: llmRemainingMicros > 0 ? '2027-01-15T00:00:00.000Z' : null,
            vmSeatActive: llmRemainingMicros > 0,
            llmGrantedMicros: llmRemainingMicros,
            llmSpentMicros: 0,
            llmRemainingMicros,
            entitlementsEnforced: true,
            grants: [],
          },
          llmUsage: {
            totalSpentMicros: 0,
            periodSpentMicros: 0,
            periodInputTokens: 0,
            periodOutputTokens: 0,
            periodCalls: 0,
            from: '2026-11-01T00:00:00.000Z',
            to: '2026-12-16T00:00:00.000Z',
            byPurpose: [],
          },
          workspace: {
            provisioned: false,
            provider: 'cloudflare',
            status: 'none',
            region: null,
            tier: null,
            vcpus: null,
            memoryMb: null,
            volumeGb: null,
            activeComputeSeconds: 0,
            activeHours: 0,
            activeStartedAt: null,
            updatedAt: null,
          },
          storage: { dwnNodes: [] },
        });
      }
      if (path === '/api/entitlements/redeem' && request.method() === 'POST') {
        redeemCalls += 1;
        if (redeemMode === 'ambiguous409') {
          return json({ error: 'Token already spent.', code: 'TOKEN_ALREADY_SPENT' }, 409);
        }
        llmRemainingMicros = 5_000_000;
        return json({
          redeemed: { redeemedCount: 2, addedVmDays: 30, addedLlmMicros: 5_000_000 },
          status: {
            accountId: 'did:jwk:user',
            suspended: false,
            vmSeatExpiresAt: '2027-01-15T00:00:00.000Z',
            vmSeatActive: true,
            llmGrantedMicros: 5_000_000,
            llmSpentMicros: 0,
            llmRemainingMicros: 5_000_000,
            entitlementsEnforced: true,
            grants: [],
          },
        });
      }
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/__dwn-test/conversations') return json({ conversations: [] });
      if (path === '/__dwn-test/memories') return json({ memories: [] });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path.startsWith('/__dwn-test/records/')) return json({ records: [] });
      return json({ ok: true });
    },
  );
  await mockBackgroundApi(page, records);

  await page.goto('/?view=settings');
  const finishBtn = page.getByRole('button', { name: 'Finish applying' });
  await expect(finishBtn).toBeVisible();
  // Competing invite input and check/redeem controls are disabled while pending tokens wait
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Check', exact: true })).toBeDisabled();

  // First click returns ambiguous 409 -> retains pending tokens and explains next action
  const planSection = page.locator('.settings-section', { hasText: 'Plan & Credits' });
  const callsBeforeClick = redeemCalls;
  await finishBtn.click();
  await expect(planSection.getByRole('alert')).toContainText('could not confirm');
  await expect(finishBtn).toBeVisible();
  const stillPending = await page.evaluate(
    () => JSON.parse(localStorage.getItem('briand:pending-briand-tokens:v1:did:jwk:user') || '[]').length,
  );
  expect(stillPending).toBe(2);

  // Subsequent retry succeeds -> clears pending tokens, refreshes account balance, and never hits Mint
  redeemMode = 'ok';
  const overviewBefore = overviewCalls;
  await finishBtn.click();
  await expect(
    planSection.getByText('Applied 30-day Workspace Pass and $5.00 AI credits to your Briand account.'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Finish applying' })).toHaveCount(0);
  await expect(planSection.getByText('$5.00', { exact: true })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Invite code' })).toBeEnabled();
  expect(redeemCalls - callsBeforeClick).toBe(2);
  expect(mintCalls).toBe(0);
  expect(overviewCalls).toBeGreaterThanOrEqual(overviewBefore);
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

  // Override /api/background/session (including ?state=1) to fail until user clicks Retry connection
  await page.route(
    url => url.pathname === '/api/background/session',
    async route => {
      if (failSession) {
        return route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Workspace temporarily unavailable', code: 'WORKSPACE_UNAVAILABLE' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ready: true, modules: [] }),
      });
    },
  );

  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  // Temporary failure surfaces actionable recovery and releases controls
  const retryBtn = page.getByRole('button', { name: 'Retry connection', exact: true });
  await expect(retryBtn).toBeVisible();
  await expect(retryBtn).toBeEnabled();

  failSession = false;
  await retryBtn.click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();

  // Send a first message and confirm completed assistant reply
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Remember my dentist appointment tomorrow');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(
    page.getByRole('paragraph').filter({ hasText: 'Remember my dentist appointment tomorrow' }),
  ).toBeVisible();
  await expect(page.getByText('Start with your goal.')).toBeVisible();
  expect(fixture.records.conversation.length).toBeGreaterThanOrEqual(1);

  // Reload with the restored browser session and send a second message without any second setup prompt
  const walletConnectsBeforeReload = walletConnects;
  await mockBrowserData(page, { connected: true });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Sign in with Enbox Wallet' })).toHaveCount(0);
  // Wait for the restored conversation to finish loading before typing into the composer.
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

test('editing a prefilled invite and clicking Continue directly claims only the typed code before wallet launch, and empty-start Continue also prepares storage', async ({
  page,
}) => {
  const events: string[] = [];
  const claimedCodes: string[] = [];
  const previewCodes: string[] = [];
  await setupOnboardingFixture(page, { connected: false });

  // Generate one real RSA-PSS public key for mock mint-config.json so claimMintInvite completes
  // blinding and actually POSTs the exact inviteCode to /v1/invites/redeem.
  const pair = await crypto.subtle.generateKey(
    { name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const keys = ['c16', 'c4', 'c1'].map(unit => ({
    kty: 'RSA',
    n: pubJwk.n,
    e: pubJwk.e,
    alg: 'PS384',
    use: 'sig',
    kid: `mint:${unit}:2026-Q4`,
    aud: 'mint',
    unit,
    epoch: '2026-Q4',
    notAfter: future,
    redeemBefore: future,
    active: true,
  }));

  await page.route('https://mint.enbox.id/.well-known/mint-config.json', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        version: 1,
        issuer: 'https://mint.enbox.id',
        suite: 'RSABSSA-SHA384-PSS-Randomized',
        creditValueUsdCents: 25,
        mintDenominations: [
          { unit: 'c16', credits: 16 },
          { unit: 'c4', credits: 4 },
          { unit: 'c1', credits: 1 },
        ],
        tariffs: [
          { aud: 'briand', unit: 'vm-seat-30d', credits: 4 },
          { aud: 'briand', unit: 'llm-usd5', credits: 20 },
        ],
        currentEpoch: '2026-Q4',
        keys,
        issuedAt: '2026-12-01T00:00:00Z',
      }),
    }),
  );
  await page.route('https://mint.enbox.id/v1/invites/info', async route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    previewCodes.push(body.inviteCode);
    events.push(`preview:${body.inviteCode}`);
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ valid: true, credits: 104, remainingUses: 1, expiresAt: null }),
    });
  });
  await page.route('https://mint.enbox.id/v1/invites/redeem', async route => {
    const body = route.request().postDataJSON() as { inviteCode: string };
    claimedCodes.push(body.inviteCode);
    events.push(`redeem:${body.inviteCode}`);
    // Stop cleanly here after proving exact inviteCode reached /v1/invites/redeem before wallet launch
    return route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'INTERCEPTED_CLAIM_FOR_TEST' }),
    });
  });
  await page.route('**/__dwn-test/wallet/connect', async route => {
    events.push('wallet:connect');
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  // Case 1: Deep-linked FIRST -> preview settles -> replace with SECOND -> click Continue directly
  await page.goto('/?invite=FIRST');
  await expect(page.getByText('104 credits · $26.00')).toBeVisible();
  expect(previewCodes).toEqual(['FIRST']);

  const input = page.getByRole('textbox', { name: 'Invite code' });
  await input.fill('SECOND');
  await page.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();

  await expect.poll(() => claimedCodes.length).toBe(1);
  expect(claimedCodes).toEqual(['SECOND']);
  // Verify FIRST was never re-previewed or redeemed after editing to SECOND (claimMintInvite fetches /info once before /redeem)
  expect(previewCodes.filter(c => c === 'FIRST')).toEqual(['FIRST']);
  expect(events).not.toContain('redeem:FIRST');
  expect(events.filter(e => e === 'wallet:connect')).toHaveLength(0);

  // Case 2: Initially empty field -> type THIRD -> click Continue directly -> prepares THIRD BEFORE wallet launch
  events.length = 0;
  claimedCodes.length = 0;
  previewCodes.length = 0;
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Invite code' }).fill('THIRD');
  await page.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect.poll(() => claimedCodes.length).toBe(1);
  expect(claimedCodes).toEqual(['THIRD']);
  expect(events.at(-1)).toBe('redeem:THIRD');
  expect(events.filter(e => e === 'wallet:connect')).toHaveLength(0);

  // Case 3: Check FOURTH first, then click Continue -> prepares FOURTH once before wallet launch
  events.length = 0;
  claimedCodes.length = 0;
  previewCodes.length = 0;
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Invite code' }).fill('FOURTH');
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(page.getByText('104 credits · $26.00')).toBeVisible();
  await page.getByRole('button', { name: 'Create or connect Enbox Wallet' }).click();
  await expect.poll(() => claimedCodes.length).toBe(1);
  expect(claimedCodes).toEqual(['FOURTH']);
  expect(events.at(-1)).toBe('redeem:FOURTH');
  expect(events.filter(e => e === 'wallet:connect')).toHaveLength(0);
});

test('gateway-only pending credit retry on reload makes zero Mint config calls and still confirms success', async ({
  page,
}) => {
  let mintCalls = 0;
  let redeemCalls = 0;
  await page.addInitScript(() => {
    localStorage.setItem(
      'briand:pending-briand-tokens:v1:did:jwk:user',
      JSON.stringify([{ kid: 'briand:vm-seat-30d:2026-Q4', msg: 'm1', sig: 's1' }]),
    );
  });
  await setupOnboardingFixture(page, { connected: true });
  await page.route('https://mint.enbox.id/**', route => {
    mintCalls += 1;
    return route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Mint unreachable' }),
    });
  });
  await page.route('**/api/entitlements/redeem', route => {
    redeemCalls += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        redeemed: {
          addedVmDays: 30,
          addedLlmMicros: 0,
          vmSeatExpiresAt: '2027-01-16T23:59:59.000Z',
          llmGrantedMicros: 0,
        },
        status: {
          vmSeatActive: true,
          vmSeatExpiresAt: '2027-01-16T23:59:59.000Z',
          llmRemainingMicros: 0,
          llmGrantedMicros: 0,
          llmUsedMicros: 0,
          enforced: true,
        },
      }),
    });
  });

  await page.goto('/');
  await expect.poll(() => redeemCalls).toBe(1);
  await expect(page.getByText('Couldn’t apply your starter invite yet')).toHaveCount(0);
  expect(mintCalls).toBe(0);
});

test('two-tab stale Mark as resolved never clears a newer same-size pending batch, and storage-only 2-credit Retry fires a second request without reload', async ({
  browser,
}) => {
  const context = await browser.newContext();
  try {
    // --- Part 1 (Finding A): Two tabs open Settings for the same wallet ---
    const tab1 = await context.newPage();
    const tab2 = await context.newPage();
    const batchA = [
      { kid: 'briand:vm-seat-30d:2026-Q4', msg: 'batch-a-1', sig: 'sig-a-1' },
      { kid: 'briand:llm-usd5:2026-Q4', msg: 'batch-a-2', sig: 'sig-a-2' },
    ];
    const batchB = [
      { kid: 'briand:vm-seat-30d:2026-Q4', msg: 'batch-b-1', sig: 'sig-b-1' },
      { kid: 'briand:llm-usd5:2026-Q4', msg: 'batch-b-2', sig: 'sig-b-2' },
    ];
    let redeemBehavior: 'ambiguous409' | 'ok' = 'ambiguous409';
    let appliedBatches: string[][] = [];

    const setupSettingsTab = async (p: typeof tab1) => {
      await setupOnboardingFixture(p, { connected: true });
      await p.route(
        url => url.pathname === '/api/account/overview',
        route =>
          route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              accountId: 'did:jwk:user',
              mintUrl: 'https://mint.enbox.id',
              walletCreditsUrl: 'https://wallet.enbox.id/settings/credits',
              entitlements: {
                accountId: 'did:jwk:user',
                suspended: false,
                vmSeatExpiresAt: null,
                vmSeatActive: false,
                llmGrantedMicros: 0,
                llmSpentMicros: 0,
                llmRemainingMicros: 0,
                entitlementsEnforced: true,
                grants: [],
              },
              llmUsage: {
                totalSpentMicros: 0,
                periodSpentMicros: 0,
                periodInputTokens: 0,
                periodOutputTokens: 0,
                periodCalls: 0,
                from: '2026-11-01T00:00:00.000Z',
                to: '2026-12-16T00:00:00.000Z',
                byPurpose: [],
              },
              workspace: {
                provisioned: false,
                provider: 'cloudflare',
                status: 'none',
                region: null,
                tier: null,
                vcpus: null,
                memoryMb: null,
                volumeGb: null,
                activeComputeSeconds: 0,
                activeHours: 0,
                activeStartedAt: null,
                updatedAt: null,
              },
              storage: { dwnNodes: [] },
            }),
          }),
      );
      await p.route(
        url => url.pathname === '/api/entitlements/redeem',
        route => {
          const body = route.request().postDataJSON() as { blindTokens?: Array<{ msg: string }> };
          if (redeemBehavior === 'ambiguous409') {
            return route.fulfill({
              status: 409,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Token already spent.', code: 'TOKEN_ALREADY_SPENT' }),
            });
          }
          appliedBatches.push((body.blindTokens ?? []).map(t => t.msg));
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              redeemed: { redeemedCount: 2, addedVmDays: 30, addedLlmMicros: 5_000_000 },
              status: {
                accountId: 'did:jwk:user',
                suspended: false,
                vmSeatExpiresAt: '2027-01-16T23:59:59.000Z',
                vmSeatActive: true,
                llmGrantedMicros: 5_000_000,
                llmSpentMicros: 0,
                llmRemainingMicros: 5_000_000,
                entitlementsEnforced: true,
                grants: [],
              },
            }),
          });
        },
      );
    };

    await setupSettingsTab(tab1);
    await setupSettingsTab(tab2);
    await tab1.goto('/?view=settings');
    await tab1.evaluate(tokens => {
      localStorage.setItem('briand:pending-briand-tokens:v1:did:jwk:user', JSON.stringify(tokens));
    }, batchA);
    await tab1.reload();
    await tab2.goto('/?view=settings');

    // Both tabs hit ambiguous 409 for batch A -> both show "Mark as resolved"
    await tab1.getByRole('button', { name: 'Finish applying' }).click();
    await expect(tab1.getByRole('button', { name: 'Mark as resolved' })).toBeVisible();
    await tab2.getByRole('button', { name: 'Finish applying' }).click();
    await expect(tab2.getByRole('button', { name: 'Mark as resolved' })).toBeVisible();

    // Tab 1 resolves batch A and replaces storage with a NEW same-size batch B (e.g. after 503 on a 24-credit invite)
    await tab1.getByRole('button', { name: 'Mark as resolved' }).click();
    await expect(tab1.getByRole('button', { name: 'Finish applying' })).toHaveCount(0);
    await tab1.evaluate(tokens => {
      localStorage.setItem('briand:pending-briand-tokens:v1:did:jwk:user', JSON.stringify(tokens));
    }, batchB);

    // Tab 2 MUST automatically invalidate its stale "Mark as resolved" control via storage sync
    // and keep batch B intact with 2 tokens ready to apply!
    await expect(tab2.getByRole('button', { name: 'Mark as resolved' })).toHaveCount(0);
    await expect(tab2.getByRole('button', { name: 'Finish applying' })).toBeVisible();
    const storedAfterSync = await tab2.evaluate(
      () =>
        JSON.parse(localStorage.getItem('briand:pending-briand-tokens:v1:did:jwk:user') || '[]') as Array<{
          msg: string;
        }>,
    );
    expect(storedAfterSync.map(t => t.msg)).toEqual(['batch-b-1', 'batch-b-2']);

    // Now apply batch B cleanly exactly once
    redeemBehavior = 'ok';
    await tab2.getByRole('button', { name: 'Finish applying' }).click();
    await expect(tab2.getByRole('button', { name: 'Finish applying' })).toHaveCount(0);
    expect(appliedBatches).toEqual([['batch-b-1', 'batch-b-2']]);

    // --- Part 2 (Finding G1): 2-credit storage-only starter Retry fires a new DELETE request without reload ---
    const tab3 = await context.newPage();
    let deleteCalls = 0;
    await setupOnboardingFixture(tab3, { connected: true });
    await tab3.addInitScript(() => {
      const future = new Date(Date.now() + 600_000).toISOString();
      localStorage.setItem(
        'briand:onboarding-handoff:v1',
        JSON.stringify({
          handoffId: 'handoff-2cr-only',
          reclaimSecret: 'secret-2cr',
          apiBase: location.origin,
          expiresAt: future,
          token: 'handoff-2cr-only',
          boundOwnerDid: 'did:jwk:user',
        }),
      );
      localStorage.setItem(
        'briand:onboarding-storage-split:v1',
        JSON.stringify({
          mintUrl: 'https://mint.enbox.id',
          blindNodes: 2,
          blocksPerEndpoint: 1,
          storageMbPerNode: 50,
          tokens: [{ kid: 'mint:c2:2026-Q4', msg: 'storage-only-m1', sig: 'storage-only-s1' }],
          boundOwnerDid: 'did:jwk:user',
        }),
      );
    });
    await tab3.route('**/api/onboarding/storage-handoff/handoff-2cr-only', route => {
      deleteCalls += 1;
      if (deleteCalls === 1) {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Temporary gateway outage' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ found: true, reclaimed: false, claimed: true }),
      });
    });

    await tab3.goto('/');
    await expect.poll(() => deleteCalls).toBe(1);
    const retryBtn = tab3.getByRole('button', { name: 'Retry applying invite', exact: true });
    await expect(retryBtn).toBeVisible();
    await expect(tab3.getByText(/cloud storage credit handoff could not be confirmed/i)).toBeVisible();

    // Clicking Retry MUST clear the cached promise and issue a second DELETE request without reload!
    await retryBtn.click();
    await expect.poll(() => deleteCalls).toBe(2);
    await expect(tab3.getByText(/cloud storage credit handoff could not be confirmed/i)).toHaveCount(0);
    await expect(tab3.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  } finally {
    await context.close();
  }
});
