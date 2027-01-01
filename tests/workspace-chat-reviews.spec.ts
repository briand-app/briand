import { test, expect } from '@playwright/test';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { createBackgroundSseServer, deferred, makeJob, makeReview, seedConversation } from './background-api-mock';
import { appModules, date, mockWorkspace, navigation, STOCKS_PROTOCOL_URI, tasks, watchlist } from './workspace-mock';

function seedPlanMyWeekReviews(mock: Awaited<ReturnType<typeof mockWorkspace>>) {
  const asked = {
    id: 'm-ask',
    role: 'user',
    content: 'Remind me to call the dentist and renew my passport.',
    createdAt: date,
  };
  const conversation = seedConversation(mock.records, { id: 'c-tasks', title: 'Plan my week' }, [asked], date);
  const userMessage = mock.records.message.at(-1);
  const turn = makeJob({
    id: 'job-turn',
    kind: 'assistant.turn',
    status: 'waiting_review',
    progress: { conversation, userMessage },
  });
  mock.jobs.push(turn);
  const task = (id: string, title: string) =>
    makeReview({
      reviewId: id,
      jobId: turn.id,
      module: tasks.protocol,
      path: 'task',
      data: { title, state: 'todo' },
      evidence: { source: 'site', sourceId: asked.id, excerpt: asked.content },
    });
  mock.reviews.push(task('dentist', 'Call the dentist'), task('passport', 'Renew my passport'));
  return { conversation, asked: userMessage, turn };
}

test('inline wallet access requests show Briand explanation first, open wallet only on click, and pause recoverably if closed', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-inline-access';
  const job = makeJob({
    id: 'job-native',
    kind: 'assistant.turn',
    status: 'waiting_permission',
    origin: { channel: 'site', actorId: 'actor-site' },
    progress: {
      conversation: { id: convId, title: 'Check my watchlist', createdAt: date, updatedAt: date },
      userMessage: {
        id: 'msg-user-1',
        logicalId: 'job-native-user',
        conversationId: convId,
        role: 'user',
        content: 'Show my saved stocks.',
        createdAt: date,
      },
      draftText: 'I need access to your **Stock Watchlists** collection to read the symbols you saved.',
    },
    result: { permissionRequest: { modules: [STOCKS_PROTOCOL_URI], access: 'write' } },
  });
  mock.jobs.push(job);
  await page.route('**/api/background/jobs', route =>
    route.fulfill({
      status: route.request().method() === 'POST' ? 202 : 200,
      json: route.request().method() === 'POST' ? { job } : { jobs: mock.jobs },
    }),
  );
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: false } }));
  let walletRequests = 0;
  await page.route('**/__dwn-test/wallet/connect', route => {
    walletRequests++;
    return route.fulfill({ status: 403, json: { error: '[@enbox/browser] Connect cancelled.' } });
  });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Show my saved stocks.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  // Briand displays its inline explanation and the inline Allow access prompt without auto-opening the wallet.
  await expect(page.getByText('I need access to your')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow access', exact: true })).toBeVisible();
  expect(walletRequests).toBe(0);
  // Clicking Allow access explicitly opens the wallet modal; cancelling the wallet keeps the request paused.
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect.poll(() => walletRequests).toBe(1);
  await navigation(page);
  await expect(page.getByTestId('sidebar-inbox-count')).toHaveText('1');
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-native/cancel')).toBe(false);
  expect(mock.requests.some(request => request.path.endsWith('/authorize'))).toBe(false);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  expect(walletRequests).toBe(1);
  // Opening the paused request shows recoverable Allow access + explicit Cancel without auto-opening the wallet.
  await page.goto('/?view=activity&job=job-native');
  await expect(page.getByRole('button', { name: 'Allow access', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Request cancelled' })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-native/cancel')).toBe(true);
  expect(walletRequests).toBe(1);
});

test('inline review displays research findings above proposed records and opens the wallet only on Save, never on Dismiss', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-inline-review';
  const job = makeJob({
    id: 'job-events-review',
    kind: 'assistant.turn',
    status: 'waiting_review',
    origin: { channel: 'site', actorId: 'actor-site' },
    progress: {
      conversation: { id: convId, title: 'AI & Identity conferences', createdAt: date, updatedAt: date },
      userMessage: {
        id: 'msg-ev-user',
        logicalId: 'job-events-review-user',
        conversationId: convId,
        role: 'user',
        content: 'Find AI and Identity conferences and save them.',
        createdAt: date,
      },
      draftText:
        'Here is a great self-sovereign identity conference:\n\n- **Internet Identity Workshop 42** in Mountain View, CA',
    },
    result: { reviewId: 'rev-iiw', reviewIds: ['rev-iiw'], requiredAccess: { [STOCKS_PROTOCOL_URI]: 'write' } },
  });
  mock.jobs.push(job);
  mock.reviews.push(
    makeReview({
      reviewId: 'rev-iiw',
      jobId: 'job-events-review',
      candidateId: 'cand-iiw',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      data: { name: 'AI & Identity' },
      reason: 'Review these fields and enable wallet access to Stock Watchlists before saving.',
      requiredAccess: { [STOCKS_PROTOCOL_URI]: 'write' },
      evidence: {
        source: 'site',
        sourceId: 'msg-ev-user',
        conversationId: convId,
        excerpt: 'Find AI and Identity conferences',
      },
    }),
  );
  await page.route('**/api/background/jobs', route =>
    route.fulfill({
      status: route.request().method() === 'POST' ? 202 : 200,
      json: route.request().method() === 'POST' ? { job } : { jobs: mock.jobs },
    }),
  );
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: false } }));
  let walletRequests = 0;
  await page.route('**/__dwn-test/wallet/connect', route => {
    walletRequests++;
    return route.fulfill({ status: 403, json: { error: '[@enbox/browser] Connect cancelled.' } });
  });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Find AI and Identity conferences and save them.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  // Both the draft findings and the proposed record card appear inline with the wallet hint, and zero wallet popups fire automatically.
  await expect(page.getByText('Internet Identity Workshop 42')).toBeVisible();
  await expect(page.getByText('AI & Identity', { exact: true })).toBeVisible();
  await expect(page.getByText(/allow access to Stock Watchlists only when you save/i)).toBeVisible();
  expect(walletRequests).toBe(0);
  // Dismissing proposed records never opens the wallet.
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect
    .poll(() => mock.requests.some(request => request.path === '/api/background/reviews' && request.method === 'POST'))
    .toBe(true);
  expect(walletRequests).toBe(0);
});

test('a reload detaches the observer without cancelling accepted chat work', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Continue while I am away');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect
    .poll(() => mock.requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST'))
    .toBe(true);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await navigation(page);
  await page.getByRole('button', { name: 'Continue while I am away', exact: true }).click({ timeout: 12_000 });
  await expect(page.getByText('Saved after you left.')).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/cancel'))).toBe(false);
});

test('capture review makes routine saving an explicit per-module choice', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.reviews.push(
    makeReview({
      reviewId: 'first-module-review',
      jobId: 'capture-job',
      candidateId: 'candidate-1',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      data: { name: 'EXAMPLE' },
      reason: 'Review these fields before saving.',
      evidence: { source: 'site', sourceId: 'message-1', excerpt: 'Watch EXAMPLE.' },
    }),
  );
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save this watchlist to Stock Watchlists' });
  await expect(card.getByText('EXAMPLE', { exact: true })).toBeVisible();
  const optIn = card.getByRole('checkbox', { name: /Auto-save routine Stock Watchlists next time/ });
  await expect(optIn).not.toBeChecked();
  await optIn.check();
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(card).toHaveCount(0);
  const policy = mock.requests.findIndex(
    request => request.path === '/api/background/policies' && request.method === 'POST',
  );
  const verdict = mock.requests.findIndex(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(policy).toBeGreaterThan(-1);
  expect(verdict).toBeGreaterThan(policy);
  expect(mock.requests[policy].body).toMatchObject({ module: STOCKS_PROTOCOL_URI, mode: 'automatic' });
  expect(mock.requests[verdict].body.decisions).toEqual([
    { reviewId: 'first-module-review', verdict: 'approved', data: { name: 'EXAMPLE' } },
  ]);
});

test('one request saves its records together, skipping the ones left unticked', async ({ page }) => {
  const bills = 'https://enbox.id/modules/bills/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), bills],
  });
  const bill = (id: string, payee: string, amount: string) =>
    makeReview({
      reviewId: id,
      jobId: 'bills-job',
      module: bills,
      path: 'bill',
      data: { payee, amount: { amount, currency: 'USD' }, state: 'due', recurrence: { frequency: 'monthly' } },
      reason: 'Automatic saving is not enabled for this module version. This change contains sensitive data.',
      evidence: {
        source: 'site',
        sourceId: 'm1',
        excerpt: 'Track rent at $3,350 a month and electricity at $125 a month.',
      },
    });
  mock.reviews.push(bill('rent', 'Rent', '3350'), bill('power', 'Electricity', '125'), bill('extra', 'Parking', '80'));
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save 3 bills to Bills' });
  await expect(card.getByText('Bills can hold private details, so Briand checks first.')).toBeVisible();
  await expect(card.getByText('$3,350.00', { exact: true })).toBeVisible();
  await expect(card.getByText('Monthly', { exact: true }).first()).toBeVisible();
  await expect(card.getByText(/recordId|contextId/)).toHaveCount(0);
  await card.getByRole('checkbox', { name: 'Include Parking' }).uncheck();
  await card.getByRole('button', { name: 'Save 2 selected' }).click();
  await expect(card).toHaveCount(0);
  const decisions = mock.requests.filter(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(decisions).toHaveLength(1);
  expect(decisions[0].body.decisions.map((decision: any) => [decision.reviewId, decision.verdict])).toEqual([
    ['rent', 'approved'],
    ['power', 'approved'],
    ['extra', 'dismissed'],
  ]);
});

test('a live change stream replaces polling: pushed jobs and reviews apply directly, and nothing polls while it is up', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  // Playwright route mocks cannot hold a response open, so a real local server streams the events.
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);
    const jobReads = () =>
      mock.requests.filter(request => request.path === '/api/background/jobs' && request.method === 'GET').length;
    await page.waitForTimeout(500);
    const before = jobReads();
    send({ topic: 'jobs' });
    await expect.poll(jobReads).toBeGreaterThan(before);
    // Longer than the 3 s fallback cadence: a live stream means no polling at all.
    await page.waitForTimeout(4000);
    expect(mock.requests.filter(request => request.path === '/api/background/events')).toHaveLength(0);
    expect(jobReads()).toBe(before + 1);

    // A change that carries its data is applied directly: no read of /jobs or /reviews.
    const reads = () =>
      mock.requests.filter(
        request =>
          ['/api/background/jobs', '/api/background/reviews'].includes(request.path) && request.method === 'GET',
      ).length;
    await page.goto('/?view=activity');
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);
    await page.waitForTimeout(500);
    const settled = reads();
    const job = makeJob({
      id: 'job-pushed',
      kind: 'capture.records',
      status: 'running',
      stage: 'capturing',
      title: 'Organize conversation data',
      createdAt: '2026-11-19T09:00:00Z',
      updatedAt: '2026-11-19T09:00:01Z',
    });
    send({ jobs: [job], topic: 'jobs' });
    await expect(page.getByText('Organize conversation data')).toBeVisible();
    const review = makeReview({
      id: 'r1',
      reviewId: 'pushed-review',
      jobId: 'job-pushed',
      candidateId: 'c1',
      module: watchlist.protocol,
      path: 'watchlist',
      data: { name: 'Pushed list' },
      reason: 'Review these fields.',
      confidence: 0.9,
      ambiguous: false,
      createdAt: '2026-11-19T09:00:02Z',
      evidence: { source: 'site', sourceId: 's', excerpt: 'Make a list called Pushed list' },
    });
    send({ reviews: [review], topic: 'reviews' });
    await expect(page.getByText('Pushed list').first()).toBeVisible();
    expect(reads()).toBe(settled);
  } finally {
    closeSse();
  }
});

test('replies render GitHub-style tables, and a click in the chat pane focuses the composer on desktop only', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  seedConversation(mock.records, { id: 'budget', title: 'Budget' }, [
    { id: 'budget-reply', role: 'assistant', content: '| Expense | Monthly |\n|---|---|\n| Rent | $3,350 |' },
  ]);
  await page.goto('/?conversation=budget');
  await expect(page.getByRole('cell', { name: '$3,350' })).toBeVisible();
  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await expect(composer).toBeEnabled();
  await page.getByRole('cell', { name: '$3,350' }).click();
  // Touch devices keep the keyboard closed; a mouse or trackpad click starts typing.
  if (testInfo.project.name === 'mobile') await expect(composer).not.toBeFocused();
  else await expect(composer).toBeFocused();
});

test('a turn that saves to two collections is approved as one request', async ({ page }) => {
  const bills = 'https://enbox.id/modules/bills/v1',
    budgets = 'https://enbox.id/modules/budgets/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), bills, budgets],
  });
  const review = (id: string, module: string, path: string, data: Record<string, unknown>) =>
    makeReview({
      reviewId: id,
      jobId: 'turn',
      module,
      path,
      data,
      reason: 'This change contains sensitive data.',
      evidence: { source: 'site', sourceId: 'm1', excerpt: 'Keep track of my expenses.' },
    });
  mock.reviews.push(
    review('rent', bills, 'bill', {
      payee: 'Rent',
      amount: { amount: '3350', currency: 'USD' },
      state: 'due',
      recurrence: { frequency: 'monthly' },
    }),
    review('power', bills, 'bill', {
      payee: 'Electricity',
      amount: { amount: '125', currency: 'USD' },
      state: 'due',
      recurrence: { frequency: 'monthly' },
    }),
    review('food', budgets, 'budget', {
      name: 'Food',
      repeats: 'monthly',
      currency: 'USD',
      limit: { amount: '1200', currency: 'USD' },
    }),
  );
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save 2 bills and a budget' });
  await expect(card.getByText('These collections can hold private details, so Briand checks first.')).toBeVisible();
  await card.getByRole('tab', { name: 'Budgets (1)' }).click();
  await expect(card.getByText('$1,200.00', { exact: true })).toBeVisible();
  await card.locator('footer').getByRole('button', { name: 'Save all 3' }).click();
  await expect(card).toHaveCount(0);
  const decisions = mock.requests.filter(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(decisions).toHaveLength(1);
  expect(decisions[0].body.decisions.map((decision: any) => decision.reviewId)).toEqual(['rent', 'power', 'food']);
});

test('a secondary wallet approval explains itself and works in this browser and by phone', async ({
  page,
}, testInfo) => {
  await mockWorkspace(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  const mobile = testInfo.project.name === 'mobile';
  const open = (via: 'browser' | 'phone') =>
    page.evaluate(
      async ({ via, mobile }) => {
        const w = window as any;
        localStorage.removeItem('enbox:connect:sessionChoices');
        localStorage.setItem(
          'enbox:connect:lastChoice',
          JSON.stringify({ method: via, walletUrl: 'https://wallet.enbox.id' }),
        );
        const { requestWalletApproval } = await import('/src/wallet/WalletApprovalDialog.tsx' as string);
        const result = {
          connectedDid: 'did:dht:owner',
          delegatePortableDid: { uri: 'did:jwk:delegate' },
          delegateGrants: [],
          sessionRevocations: [],
        };
        w.outcome = requestWalletApproval(
          {
            appName: 'Briand',
            appIcon: '/favicon.svg',
            walletUrl: 'https://wallet.enbox.id',
            relayWalletPath: '/connect/app',
            permissionRequests: [
              {
                moduleDefinition: { module: 'https://enbox.id/modules/stock-watchlists/v1' },
                permissionScopes: [
                  { interface: 'Records', method: 'Read' },
                  { interface: 'Records', method: 'Write' },
                ],
              },
            ],
            delegatePortableDid: { uri: 'did:jwk:delegate' },
            expectedProviderDid: 'did:dht:owner',
            renewing: false,
            added: ['https://enbox.id/modules/stock-watchlists/v1'],
            reason: { said: 'I’d like for you to track these stocks for me: XYZ, GOOG, TGT, KDP, and NFLX' },
          },
          {
            isMobile: () => mobile,
            storage: localStorage,
            discoverConnectServerUrl: async () => 'https://relay.example',
            runPopup: (options: unknown) => {
              w.popupOptions = options;
              return new Promise(resolve => {
                w.finishPopup = () => resolve(result);
              });
            },
            runRelay: async (options: any) => {
              w.relayOptions = options;
              options.onWalletUriReady({
                walletUri: 'https://wallet.enbox.id/connect/app#request_uri=test',
                requestUri: 'test',
                expiresIn: 600,
              });
              await new Promise(resolve => {
                w.claim = resolve;
              });
              options.onClaimed();
              await new Promise(resolve => {
                w.handshake = resolve;
              });
              options.onVerificationReady([
                { id: 0, emoji: '🦊', label: 'Fox' },
                { id: 1, emoji: '🚀', label: 'Rocket' },
                { id: 2, emoji: '🎸', label: 'Guitar' },
              ]);
              await new Promise(resolve => {
                w.approve = resolve;
              });
              return result;
            },
          },
        ).then(
          (value: any) => ({ connected: value?.connectedDid }),
          (error: Error) => ({ error: error.message }),
        );
      },
      { via, mobile },
    );

  // In this browser: what is asked and why, then the wallet window.
  await open('browser');
  const dialog = page.getByRole('dialog', { name: 'Let Briand use Stock Watchlists' });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText('Briand would like to read and save records in Stock Watchlists.', { exact: false }),
  ).toBeVisible();
  await expect(dialog.getByText(/You asked.*track these stocks for me/)).toBeVisible();
  await expect(dialog.getByLabel('Can read and save')).toHaveText('ReadSave');
  await expect(dialog.getByText('New', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Let Briand use Stock Watchlists' })).toBeFocused();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `/tmp/briand-approval-${testInfo.project.name}.png` });
  await dialog.getByRole('button', { name: 'Open Enbox Wallet' }).click();
  await expect(dialog.getByText(/Finish in the Enbox Wallet (window|tab)/)).toBeVisible();
  expect(
    await page.evaluate(() => {
      const o = (window as any).popupOptions;
      return [o.requestType, o.expectedProviderDid, o.delegatePortableDid.uri, o.walletUrl];
    }),
  ).toEqual(['refresh', 'did:dht:owner', 'did:jwk:delegate', 'https://wallet.enbox.id']);
  await page.evaluate(() => (window as any).finishPopup());
  await expect(dialog.getByText('Done. Briand can now use Stock Watchlists.')).toBeVisible();
  expect(await page.evaluate(() => (window as any).outcome)).toEqual({ connected: 'did:dht:owner' });
  await expect(dialog).toBeHidden();
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem('enbox:connect:sessionChoices') ?? '[]'))).toEqual([
    {
      delegateDid: 'did:jwk:delegate',
      providerDid: 'did:dht:owner',
      method: 'browser',
      walletUrl: 'https://wallet.enbox.id',
    },
  ]);

  // By phone: a QR code to scan, then 3 pre-approval SAS symbols to match in the wallet.
  await open('phone');
  await expect(dialog.getByRole('tab', { name: mobile ? 'QR code' : 'Your phone' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(dialog.locator('.stage-qr-code svg')).toBeVisible();
  if (mobile)
    await expect(dialog.getByRole('link', { name: 'Continue in Enbox Wallet' })).toHaveAttribute(
      'href',
      /request_uri=test/,
    );
  else await expect(dialog.getByText('Scan with your phone’s camera')).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `/tmp/briand-approval-phone-${testInfo.project.name}.png` });
  await page.evaluate(() => (window as any).claim());
  await expect(dialog.getByText('Request received. Approve in Enbox Wallet')).toBeVisible();
  await page.evaluate(() => (window as any).handshake());
  await expect(dialog.getByText('Match these 3 symbols in Enbox Wallet')).toBeVisible();
  await expect(dialog.getByRole('list', { name: 'Verification symbols' })).toContainText('Fox');
  await expect(dialog.getByRole('list', { name: 'Verification symbols' })).toContainText('Rocket');
  await expect(dialog.getByRole('list', { name: 'Verification symbols' })).toContainText('Guitar');
  await page.evaluate(() => (window as any).approve());
  await expect(dialog.getByText('Done. Briand can now use Stock Watchlists.')).toBeVisible();
  expect(await page.evaluate(() => (window as any).relayOptions.walletUri)).toBe('https://wallet.enbox.id/connect/app');
  await expect(dialog).toBeHidden();

  // "Not now" cancels the way the SDK's modal does, so the waiting job can be declined.
  await open('browser');
  await dialog.getByRole('button', { name: 'Not now' }).last().click();
  expect(await page.evaluate(() => (window as any).outcome)).toEqual({ error: '[@enbox/browser] Connect cancelled.' });
});

test('a save that fails says why and unlocks, and pressing Save again sends it again', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const { turn } = seedPlanMyWeekReviews(mock);
  // The first save meets a worker that does not answer, then a connection that drops. The third goes through.
  const failures: Array<'timeout' | 'dropped'> = ['timeout', 'dropped'];
  let sent = 0;
  await page.route(
    url => url.pathname === '/api/background/reviews',
    async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      sent++;
      const failure = failures.shift();
      if (failure === 'timeout')
        return route.fulfill({
          status: 504,
          json: {
            error: 'Briand’s worker for your account did not answer in time. Try again.',
            code: 'WORKER_TIMEOUT',
          },
        });
      if (failure === 'dropped') return route.abort('connectionreset');
      return route.fallback();
    },
  );
  await page.goto('/');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  const card = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  const save = card.getByRole('button', { name: 'Save all 2' });

  await save.click();
  await expect(card.getByRole('alert')).toHaveText(
    'Briand’s worker for your account did not answer in time. Try again.',
  );
  await expect(save).toBeEnabled();
  await expect(card.getByRole('checkbox').first()).toBeEnabled();
  // The reason belongs to the request, not to this copy of the card: when the request runs again and the card is
  // shown anew (or the same request is opened in the Inbox), it still says what went wrong.
  await navigation(page);
  await page.locator('nav .nav-button:visible').filter({ hasText: 'Inbox' }).first().click();
  await expect(page.getByRole('article', { name: 'Save 2 tasks to Tasks' }).getByRole('alert')).toHaveText(
    'Briand’s worker for your account did not answer in time. Try again.',
  );
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(card.getByRole('alert')).toHaveText(
    'Briand’s worker for your account did not answer in time. Try again.',
  );

  // Pressing again is a new attempt, and a dropped connection is described in plain words.
  await save.click();
  await expect(card.getByRole('alert')).toHaveText('Briand could not be reached. Check your connection and try again.');
  await expect(save).toBeEnabled();
  expect(sent).toBe(2);

  Object.assign(turn, { status: 'running', stage: 'saving_requested_records' });
  await save.click();
  await expect(card).toHaveCount(0);
  expect(sent).toBe(3);
  await expect(page.getByRole('article', { name: 'Briand is working' }).getByRole('status')).toHaveText(
    'Saving to Enbox',
  );
});

test('a save request locks while it is being saved, and the chat shows the turn at work and then its reply', async ({
  page,
}) => {
  // Tasks is not granted yet, so saving goes through a wallet approval first.
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.filter(module => module !== tasks).map(module => module.protocol)],
  });
  const { conversation, asked, turn } = seedPlanMyWeekReviews(mock);
  // Hold the save open, as a real one is while each record is written to the wallet.
  const held = deferred();
  await page.route(
    url => url.pathname === '/api/background/reviews',
    async route => {
      if (route.request().method() === 'POST') await held.promise;
      return route.fallback();
    },
  );
  await page.goto('/');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  const card = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  await card.getByRole('button', { name: /Edit/ }).first().click();
  await card.getByRole('button', { name: 'Save all 2' }).click();

  // Through the wallet approval and the save itself, all mutating controls on the card stay locked.
  await expect(card.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(card.getByRole('status')).toHaveText('Saving…');
  for (const control of await card.locator('input, select, textarea, button:not(.review-more-fields)').all()) {
    await expect(control).toBeDisabled();
  }
  // The Inbox shows the same request, and it is locked there too.
  await navigation(page);
  await page.locator('nav .nav-button:visible').filter({ hasText: 'Inbox' }).first().click();
  const inboxCard = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  await expect(inboxCard.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(inboxCard.getByRole('checkbox').first()).toBeDisabled();
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Saving…' })).toBeDisabled();

  // Approved: the turn runs again. The card goes, and Briand is visibly at work in its place.
  Object.assign(turn, { status: 'running', stage: 'saving_requested_records' });
  held.resolve();
  await expect(card).toHaveCount(0);
  const working = page.getByRole('article', { name: 'Briand is working' });
  await expect(working.getByRole('status')).toHaveText('Saving to Enbox');
  expect(
    mock.requests.filter(request => request.path === '/api/background/reviews' && request.method === 'POST'),
  ).toHaveLength(1);

  // Finished: the reply shows from the job at once, before the wallet's copy of the chat has it.
  const reply = {
    id: 'm-reply',
    logicalId: `${turn.id}-assistant`,
    conversationId: conversation.id,
    role: 'assistant',
    content: 'Saved **both tasks** to Tasks.',
    createdAt: date,
  };
  Object.assign(turn, {
    status: 'succeeded',
    stage: 'completed',
    result: { conversation, userMessage: asked, assistantMessage: reply },
  });
  await page.reload();
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('Saved both tasks to Tasks.');
  await expect(working).toHaveCount(0);
  expect(mock.records.message.map((message: any) => message.id)).toEqual(['m-ask']);
});

test('in-conversation feedback dialog sends traces to backend + saves local DWN receipt and ResponseDetails renders rich traces', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-fb-1';
  const buildJobId = 'job-app-fb-1';
  seedConversation(mock.records, { id: convId, title: 'Calendar Event Feedback' }, [
    { id: 'msg-u1', role: 'user', content: 'Build a calendar app' },
    {
      id: 'msg-a1',
      role: 'assistant',
      content: 'I built your calendar app.',
      runId: 'turn-fb-1',
      appBuildJobIds: [buildJobId],
    },
  ]);
  mock.records.trace.push(
    {
      id: 'trace-turn-1',
      schemaVersion: 1,
      traceId: 'turn-fb-1',
      kind: 'assistant.turn',
      conversationId: convId,
      userMessageId: 'msg-u1',
      assistantMessageId: 'msg-a1',
      status: 'completed',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      durationMs: 1400,
      usage: { promptTokens: 120, completionTokens: 60, totalTokens: 180, cachedPromptTokens: 84 },
      recalledMemoryIds: ['mem-1'],
      recalledMemories: [{ id: 'mem-1', content: 'Prefers dark mode' }],
      systemPrompt: 'System prompt for testing.',
      rounds: [
        {
          round: 0,
          phase: 'act',
          model: 'deepseek/deepseek-v4.1-flash-1017',
          finishReason: 'tool_calls',
          durationMs: 900,
          usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
          reasoningDetails: [{ type: 'reasoning.text', text: 'Planning app build tool call.' }],
          toolCalls: [],
          toolRuns: [{ id: 'tc-1', name: 'app_build', status: 'completed', arguments: {}, durationMs: 45 }],
          subagents: [],
        },
      ],
      createdAt: date,
    },
    {
      id: 'trace-build-1',
      schemaVersion: 1,
      traceId: buildJobId,
      kind: 'apps.build',
      conversationId: convId,
      appId: 'app-preview-ui',
      status: 'completed',
      model: 'thinkingmachines/inkling-2-small',
      durationMs: 4200,
      planningAttempts: [
        {
          attempt: 1,
          startedAt: date,
          durationMs: 1200,
          model: 'thinkingmachines/inkling-2-small',
          outcome: 'planned',
        },
      ],
      codeAttempts: [
        {
          attempt: 1,
          kind: 'initial',
          startedAt: date,
          durationMs: 2800,
          model: 'thinkingmachines/inkling-2-small',
          buildCheck: { ok: true },
        },
      ],
      createdAt: date,
    },
  );
  mock.records.app.push({ id: 'app-rec-1', ...mock.app, buildJobId });
  mock.records.appVersion.push({
    id: 'ver-rec-1',
    appId: mock.app.appId,
    versionId: mock.versionId,
    source: { tsx: 'export default function App(){return null}', css: 'main{}' },
  });

  await page.goto('/?conversation=' + encodeURIComponent(convId));
  await expect(page.getByText('I built your calendar app.')).toBeVisible();

  // 1. Open Response details and inspect multi-trace metadata + collapsible raw JSON.
  await page.getByRole('button', { name: 'Used 1 memory', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Response details' });
  await expect(panel.getByText('Assistant turn', { exact: true })).toBeVisible();
  await expect(panel.locator('.run-card dd').filter({ hasText: '84 cached' })).toHaveText(
    '180 (120 in, 84 cached / 60 out)',
  );
  await expect(panel.getByText('App build', { exact: true })).toBeVisible();
  const buildCard = panel.locator('.run-card').filter({ has: page.locator('summary', { hasText: 'App build' }) });
  await buildCard.locator('> summary').click();
  await buildCard.getByText('Raw trace JSON', { exact: true }).click();
  await expect(buildCard.locator('pre.trace-pre')).toContainText('planningAttempts');
  await expect(buildCard.locator('pre.trace-pre')).toContainText('codeAttempts');
  await panel.getByRole('button', { name: 'Close panel' }).click();

  // 2. Click thumbs-down on assistant message -> FeedbackDialog opens with "Something went wrong" active + Attach diagnostics toggle and exports locally with zero server upload.
  await page.getByRole('button', { name: 'Thumbs down', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export diagnostics JSON' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Something went wrong' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('checkbox', { name: /Attach diagnostics/ })).toBeChecked();
  await expect(dialog).toContainText('2 messages · 2 traces');

  await dialog.getByLabel('Optional note to include in export').fill('Clicking a field hid the form.');
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export diagnostics JSON' }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let jsonText = '';
  for await (const chunk of stream!) jsonText += chunk.toString();
  const exported = JSON.parse(jsonText);
  expect(exported.rating).toBe('down');
  expect(exported.note).toBe('Clicking a field hid the form.');
  expect(exported.traces).toHaveLength(2);
  expect(mock.requests.some(r => r.path === '/api/feedback')).toBe(false);
  await expect(dialog).toContainText('Diagnostics JSON downloaded to your device.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
});

test('failed chat turns and failed background jobs offer Report issue with failure metadata, traces, and notes', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-fail-report-1';
  const failedTurnJobId = 'job-turn-fail-1';
  const standaloneJobId = 'job-standalone-fail-1';
  seedConversation(mock.records, { id: convId, title: 'Orlando Trip Itinerary' }, [
    {
      id: 'msg-u-fail',
      logicalId: `${failedTurnJobId}-user`,
      role: 'user',
      content: 'Save these itinerary items for Orlando.',
    },
  ]);
  mock.records.trace.push(
    {
      id: 'trace-fail-turn-1',
      schemaVersion: 1,
      traceId: failedTurnJobId,
      kind: 'assistant.turn',
      conversationId: convId,
      userMessageId: 'msg-u-fail',
      status: 'failed',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      durationMs: 12000,
      error: {
        code: 'EXECUTION_FAILED',
        message: 'DWN rate limit or transient failure',
        at: 'server/background-chat.ts:440',
      },
      rounds: [],
      createdAt: date,
    },
    {
      id: 'trace-standalone-1',
      schemaVersion: 1,
      traceId: standaloneJobId,
      kind: 'apps.build',
      appId: 'app-broken',
      status: 'failed',
      planningAttempts: [],
      codeAttempts: [],
      error: { code: 'BUILD_SANDBOX_FAILED', message: 'Sandbox exited early' },
      createdAt: date,
    },
  );
  mock.jobs.push(
    makeJob({
      id: failedTurnJobId,
      kind: 'assistant.turn',
      status: 'failed',
      title: 'Reply in Orlando Trip Itinerary',
      stage: 'answering',
      attempts: 3,
      createdAt: '2026-11-25T15:00:00Z',
      updatedAt: '2026-11-25T15:01:00Z',
      nextAttemptAt: '2026-11-25T15:01:00Z',
      completedAt: '2026-11-25T15:01:00Z',
      error: {
        code: 'EXECUTION_FAILED',
        message: 'The background operation could not finish. It will retry when possible.',
      },
      progress: {
        conversation: { id: convId, title: 'Orlando Trip Itinerary' },
        userMessage: { id: 'msg-u-fail' },
        steps: [{ id: 'tool-1', label: 'Saving to Trips', status: 'failed' }],
      },
    }),
    makeJob({
      id: standaloneJobId,
      kind: 'apps.build',
      status: 'failed',
      title: 'Broken standalone app build',
      stage: 'writing_app',
      attempts: 2,
      maxAttempts: 2,
      createdAt: '2026-11-25T14:55:00Z',
      updatedAt: '2026-11-25T14:56:00Z',
      nextAttemptAt: '2026-11-25T14:56:00Z',
      completedAt: '2026-11-25T14:56:00Z',
      error: { code: 'BUILD_SANDBOX_FAILED', message: 'App build failed after repairs.' },
    }),
  );

  // 1. Failed chat job shows both Retry and Report issue.
  await page.goto('/?conversation=' + encodeURIComponent(convId));
  const turnAlert = page.locator('.turn-feedback.is-error');
  await expect(turnAlert).toContainText('The background operation could not finish.');
  await expect(turnAlert.getByRole('button', { name: 'Retry' })).toBeVisible();
  await turnAlert.getByRole('button', { name: 'Report issue' }).click();

  const dialog = page.getByRole('dialog', { name: 'Export issue diagnostics' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('EXECUTION_FAILED', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Attempt 3 of 3/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Something went wrong' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByRole('checkbox', { name: /Attach diagnostics/ })).toBeChecked();
  await expect(dialog).toContainText('1 traces');

  await dialog
    .getByLabel('Optional note to include in export')
    .fill('Spun while saving itinerary items, failed twice.');
  const firstDownloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export diagnostics JSON' }).click();
  const firstDownload = await firstDownloadPromise;
  let firstJson = '';
  for await (const chunk of (await firstDownload.createReadStream())!) firstJson += chunk.toString();
  const firstExport = JSON.parse(firstJson);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  expect(firstExport.rating).toBe('down');
  expect(firstExport.targetTraceId).toBe(failedTurnJobId);
  expect(firstExport.note).toBe('Spun while saving itinerary items, failed twice.');
  expect(firstExport.failure?.errorCode).toBe('EXECUTION_FAILED');
  expect(firstExport.failure?.source).toBe('chat-job');
  expect(firstExport.jobs.map((j: { id: string }) => j.id)).toContain(failedTurnJobId);
  expect(firstExport.traces.map((t: { traceId: string }) => t.traceId)).toContain(failedTurnJobId);

  // 2. Failed standalone background job in Inbox also offers Report issue.
  await page.goto('/?view=activity');
  const jobCard = page.locator('.background-job').filter({ hasText: 'Broken standalone app build' });
  await expect(jobCard).toBeVisible();
  await jobCard.getByRole('button', { name: 'Report issue' }).click();

  const standaloneDialog = page.getByRole('dialog', { name: 'Export issue diagnostics' });
  await expect(standaloneDialog).toBeVisible();
  await expect(standaloneDialog.getByText('BUILD_SANDBOX_FAILED', { exact: true })).toBeVisible();
  await expect(standaloneDialog).toContainText('1 traces');
  await standaloneDialog.getByLabel('Optional note to include in export').fill('App build failed cleanly.');
  const secondDownloadPromise = page.waitForEvent('download');
  await standaloneDialog.getByRole('button', { name: 'Export diagnostics JSON' }).click();
  const secondDownload = await secondDownloadPromise;
  let secondJson = '';
  for await (const chunk of (await secondDownload.createReadStream())!) secondJson += chunk.toString();
  const secondExport = JSON.parse(secondJson);

  expect(mock.requests.some(r => r.path === '/api/feedback')).toBe(false);
  expect(secondExport.failure?.source).toBe('background-job');
  expect(secondExport.failure?.jobId).toBe(standaloneJobId);
  expect(secondExport.traces.map((t: { traceId: string }) => t.traceId)).toContain(standaloneJobId);
});

test('nested identity-document update review shows full wrapping before → after address diff and approves without recordId when unambiguous', async ({
  page,
}) => {
  const IDENTITY_DOCS = 'https://enbox.id/modules/identity-documents/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), IDENTITY_DOCS],
  });
  mock.reviews.push(
    makeReview({
      reviewId: 'id-doc-address-update',
      jobId: 'id-doc-update-job',
      module: IDENTITY_DOCS,
      path: 'document',
      operation: 'update',
      recordId: 'doc-dl-existing-1',
      before: {
        label: 'Driver License',
        documentType: 'drivers-licence',
        fields: {
          holder: {
            fullName: 'Jordan Rivera',
            dateOfBirth: '1991-06-15',
            address: {
              formatted: '123 Main St, Apt 4B, Austin, TX 78701',
            },
          },
          documentNumber: 'DL-99887766',
          drivingPrivileges: [{ category: 'C', restrictions: 'None' }],
        },
      },
      data: {
        documentType: 'drivers-licence',
        label: 'Driver License',
        fields: {
          drivingPrivileges: [{ restrictions: 'None', category: 'C' }],
          documentNumber: 'DL-99887766',
          holder: {
            address: {
              formatted: '456 N Oak Ave, Suite 1200, Austin, TX 78702',
            },
            dateOfBirth: '1991-06-15',
            fullName: 'Jordan Rivera',
          },
        },
      },
      reason: 'This change contains sensitive data.',
      evidence: { source: 'site', sourceId: 'm-id-1', excerpt: 'Update my driver license address.' },
    }),
  );

  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Update this document in Identity Documents' });
  await expect(card).toBeVisible();

  const diffList = card.getByRole('list', { name: 'Proposed changes' });
  const diffItems = diffList.locator('.review-diff');
  await expect(diffItems).toHaveCount(1);
  await expect(diffItems.first().locator('.review-diff-label')).toHaveText('Holder › Address › Formatted');
  await expect(diffItems.first().locator('del')).toHaveText('123 Main St, Apt 4B, Austin, TX 78701');
  await expect(diffItems.first().locator('ins')).toHaveText('456 N Oak Ave, Suite 1200, Austin, TX 78702');

  // Verify the diff wraps cleanly without single-line ellipsis truncation.
  const styles = await diffItems.first().evaluate(el => {
    const rowStyle = getComputedStyle(el);
    const delStyle = getComputedStyle(el.querySelector('del')!);
    const insStyle = getComputedStyle(el.querySelector('ins')!);
    return {
      rowTextOverflow: rowStyle.textOverflow,
      delWhiteSpace: delStyle.whiteSpace,
      insWhiteSpace: insStyle.whiteSpace,
    };
  });
  expect(styles.rowTextOverflow).not.toBe('ellipsis');
  expect(styles.delWhiteSpace).toBe('normal');
  expect(styles.insWhiteSpace).toBe('normal');

  await card.getByRole('button', { name: 'Update', exact: true }).click();
  await expect(card).toHaveCount(0);

  const reviewPost = mock.requests.find(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(reviewPost).toBeTruthy();
  expect(reviewPost!.body.decisions).toHaveLength(1);
  expect(reviewPost!.body.decisions[0]).toMatchObject({
    reviewId: 'id-doc-address-update',
    verdict: 'approved',
  });
  expect(reviewPost!.body.decisions[0].recordId).toBeUndefined();
});

test('update reviews expand beyond 6 diff rows (including later removals) and surface recurrence and record link changes without leaking IDs', async ({
  page,
}) => {
  const IDENTITY_DOCS = 'https://enbox.id/modules/identity-documents/v1';
  const EVENTS = 'https://enbox.id/modules/events/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), IDENTITY_DOCS, EVENTS],
  });

  mock.reviews.push(
    makeReview({
      reviewId: 'id-doc-eight-diffs',
      jobId: 'job-eight-diffs',
      module: IDENTITY_DOCS,
      path: 'document',
      operation: 'update',
      recordId: 'doc-dl-existing-2',
      before: {
        label: 'Driver License',
        documentType: 'drivers-licence',
        fields: {
          holder: {
            address: {
              formatted: '123 Main St, Austin, TX 78701, USA',
              street: '123 Main St',
              city: 'Austin',
              county: 'Travis',
              postalCode: '78701',
              region: 'TX',
              country: 'USA',
            },
          },
          issuingAuthority: 'Texas DPS',
        },
      },
      data: {
        label: 'Driver License',
        documentType: 'drivers-licence',
        fields: {
          holder: {
            address: {
              formatted: '456 Oak Ave, Dallas, TX 75201, United States',
              street: '456 Oak Ave',
              city: 'Dallas',
              county: 'Dallas County',
              postalCode: '75201',
              region: 'Texas',
              country: 'United States',
            },
          },
        },
      },
      reason: 'This change contains sensitive data.',
      evidence: { source: 'site', sourceId: 'm-id-2', excerpt: 'Update every field of my address.' },
    }),
    makeReview({
      reviewId: 'event-recurrence-and-link',
      jobId: 'job-event-diff',
      module: EVENTS,
      path: 'event',
      operation: 'update',
      recordId: 'event-club-1',
      before: {
        title: 'Club',
        startsOn: '2027-01-04',
        recurrence: { frequency: 'weekly', weekdays: ['MO'], until: '2027-01-31' },
        place: {
          recordId: 'rec-internal-place-old',
          modulePath: 'place',
          contextId: 'ctx-internal-old',
        },
      },
      data: {
        title: 'Reading Club',
        startsOn: '2027-01-04',
        recurrence: { frequency: 'weekly', weekdays: ['FR'], until: '2027-02-28' },
        place: {
          recordId: 'rec-internal-place-new',
          modulePath: 'place',
          contextId: 'ctx-internal-new',
        },
      },
      reason: 'Review these fields before updating.',
      evidence: { source: 'site', sourceId: 'm-ev-2', excerpt: 'Move Reading Club to Fridays and update venue.' },
    }),
  );

  await page.goto('/?view=activity');

  // 1. 7-field address update + 8th field removal: compact 6 rows initially + explicit expand control.
  const idCard = page.getByRole('article', { name: 'Update this document in Identity Documents' });
  await expect(idCard).toBeVisible();
  const idDiffList = idCard.getByRole('list', { name: 'Proposed changes' });
  await expect(idDiffList.locator('.review-diff')).toHaveCount(6);
  await expect(idDiffList).not.toContainText('Holder › Address › Country');
  await expect(idDiffList).not.toContainText('Issuing authority');
  await expect(idDiffList).not.toContainText('Texas DPS');

  const expandBtn = idCard.getByRole('button', { name: '+2 more changes (1 removal)' });
  await expect(expandBtn).toBeVisible();
  await expect(expandBtn).toHaveAttribute('aria-expanded', 'false');

  // Verify button renders cleanly in both light and dark themes (distinct foreground/background colors).
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => {
      document.documentElement.dataset.theme = t;
    }, theme);
    const colors = await expandBtn.evaluate(el => {
      const style = getComputedStyle(el);
      return { color: style.color, backgroundColor: style.backgroundColor, borderColor: style.borderColor };
    });
    expect(colors.color).not.toBe(colors.backgroundColor);
    expect(colors.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
  }

  // Expand to reveal the 7th changed field (Country) and 8th removed field (Issuing authority).
  await expandBtn.click();
  await expect(idDiffList.locator('.review-diff')).toHaveCount(8);
  await expect(idDiffList.locator('.review-diff').nth(6).locator('.review-diff-label')).toHaveText(
    'Holder › Address › Country',
  );
  await expect(idDiffList.locator('.review-diff').nth(6).locator('del')).toHaveText('USA');
  await expect(idDiffList.locator('.review-diff').nth(6).locator('ins')).toHaveText('United States');
  await expect(idDiffList.locator('.review-diff').nth(7).locator('.review-diff-label')).toHaveText('Issuing authority');
  await expect(idDiffList.locator('.review-diff').nth(7).locator('del')).toHaveText('− Texas DPS');

  const collapseBtn = idCard.getByRole('button', { name: 'Show fewer changes' });
  await expect(collapseBtn).toBeVisible();
  await expect(collapseBtn).toHaveAttribute('aria-expanded', 'true');
  await collapseBtn.click();
  await expect(idDiffList.locator('.review-diff')).toHaveCount(6);
  await expect(idCard.getByRole('button', { name: '+2 more changes (1 removal)' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  // 2. Recurrence edit + changed record link render clearly without leaking internal record/context IDs.
  const eventCard = page.getByRole('article', { name: 'Update this event in Events' });
  await expect(eventCard).toBeVisible();
  const eventDiffList = eventCard.getByRole('list', { name: 'Proposed changes' });
  await expect(eventDiffList.locator('.review-diff')).toHaveCount(3);
  await expect(eventDiffList).toContainText('Weekly on Mon');
  await expect(eventDiffList).toContainText('Weekly on Fri');
  await expect(eventDiffList).toContainText('Previous linked place');
  await expect(eventDiffList).toContainText('Different linked place');
  const eventText = await eventCard.innerText();
  expect(eventText).not.toContain('rec-internal-place-old');
  expect(eventText).not.toContain('rec-internal-place-new');
  expect(eventText).not.toContain('ctx-internal-old');
  expect(eventText).not.toContain('ctx-internal-new');
});
