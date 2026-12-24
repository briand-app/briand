import { test, expect } from '@playwright/test';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import {
  appModules,
  appRequirements,
  creator,
  date,
  mockWorkspace,
  navigation,
  STOCKS_PROTOCOL_URI,
  tasks,
  watchlist,
} from './workspace-mock';

test('data, apps and background activity replace worker setup and preserve module saving controls', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByText('Think together', { exact: true })).toHaveCount(0);
  await navigation(page);
  await page.getByRole('button', { name: 'Data', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your data', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Stock Watchlist/ }).click();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  await page.getByLabel('Capture policy').selectOption('automatic');
  await expect(page.getByRole('status')).toContainText('Routine saves are automatic');
  expect(
    mock.requests.some(request => request.path === '/api/background/policies' && request.body?.mode === 'automatic'),
  ).toBe(true);
  await navigation(page);
  await page.getByRole('button', { name: 'Apps', exact: true }).click();
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  await creator(page).getByRole('checkbox', { name: watchlist.label, exact: true }).check();
  await expect(creator(page).getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
  expect(mock.jobs).toHaveLength(0);
  await expect(creator(page).getByLabel(appRequirements)).toBeEmpty();
  await creator(page).getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');
  const submittedBuild = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submittedBuild).toMatchObject({ modules: [STOCKS_PROTOCOL_URI], request: '' });
  expect(submittedBuild).not.toHaveProperty('writeModules');
  await expect(page.getByRole('heading', { name: 'Your apps', exact: true })).toBeVisible();
  await page.screenshot({ path: `/tmp/briand-activity-${testInfo.project.name}.png`, fullPage: true });
});

test('a child collection offers to add its parent before requesting wallet access', async ({ page }) => {
  const mock = await mockWorkspace(page, { granted: [] });
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  await form.getByRole('checkbox', { name: 'Warranties', exact: true }).check();
  await expect(form.getByRole('button', { name: 'Build app', exact: true })).toBeDisabled();
  await expect(form.getByRole('checkbox', { name: 'Belongings', exact: true })).not.toBeChecked();
  expect(
    mock.requests.some(request => request.path === '/__dwn-test/wallet/connect' && request.body.modules.length),
  ).toBe(false);
  await form.getByRole('button', { name: 'Add Belongings', exact: true }).click();
  await expect(form.getByRole('checkbox', { name: 'Belongings', exact: true })).toBeChecked();
  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toBeVisible();
  const expected = appModules
    .filter(module => ['warranties', 'belongings'].includes(module.id))
    .map(module => module.protocol)
    .sort();
  expect(mock.requests.find(request => request.body?.kind === 'apps.build')?.body.input.modules).toEqual(expected);
});

test('an already-authorized connection stays ready after reload without another enable action', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await navigation(page);
  await expect(page.getByRole('button', { name: 'Settings and identity' })).toContainText('Wallet connected');
  await expect(page.getByRole('button', { name: /Enable background work/ })).toHaveCount(0);
  await page.reload();
  await navigation(page);
  await expect(page.getByRole('button', { name: 'Settings and identity' })).toContainText('Wallet connected');
  expect(mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect')).toHaveLength(0);
});

test('the initial wallet connection automatically supplies worker access without a second approval dialog', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, { connected: false });
  let ready = false,
    transfers = 0;
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') {
      transfers++;
      ready = true;
    }
    return route.fulfill({ json: { ready, modules: ready ? [APPS_PROTOCOL_URI] : [] } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).first().click();
  await navigation(page);
  await expect(page.getByRole('button', { name: 'Settings and identity' })).toContainText('Wallet connected');
  expect(mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect')).toHaveLength(1);
  expect(transfers).toBe(1);
  await expect(page.getByRole('heading', { name: 'Enable background work', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Enable background work/ })).toHaveCount(0);
});

test('a confirmed save in chat opens its collection with the saved records already visible', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const conversation = { id: 'conversation-1', title: 'My watchlist', createdAt: date, updatedAt: date };
  mock.records.conversation.push(conversation);
  mock.records.message.push({
    id: 'message-1',
    role: 'assistant',
    content: 'Saved EXAMPLE to your watchlist.',
    conversationId: conversation.id,
    savedModules: [STOCKS_PROTOCOL_URI],
    savedReceipts: [
      { operationId: 'op-1', module: STOCKS_PROTOCOL_URI, path: 'watchlist', operation: 'create', status: 'saved' },
    ],
    createdAt: date,
  });
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await navigation(page);
  await page.getByRole('button', { name: 'My watchlist', exact: true }).click();
  await page.getByRole('button', { name: 'View saved records' }).click();
  await expect(page.getByRole('heading', { name: /Stock Watchlist/ })).toBeVisible();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/__dwn-test/wallet/connect')).toBe(false);
  await page.reload();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
});

test('a collection link stays on its records when the wallet becomes available after navigation', async ({ page }) => {
  await mockWorkspace(page, { connected: false });
  await page.goto('/?view=data&module=' + encodeURIComponent(STOCKS_PROTOCOL_URI));
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Stock Watchlist/ })).toBeVisible();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('module')).toBe(STOCKS_PROTOCOL_URI);
});

test('Data shows watchlists by name and loads each one’s stocks when it is opened', async ({ page }, testInfo) => {
  await mockWorkspace(page);
  const requests: Array<string | null> = [];
  await page.route(
    url => url.pathname === '/__dwn-test/protocols/stock-watchlists/records',
    route => {
      const url = new URL(route.request().url());
      const parent = url.searchParams.get('parentContextId');
      const records =
        url.searchParams.get('path') === 'watchlist'
          ? ['Research', 'Energy'].map((name, i) => ({ id: 'list' + i, contextId: 'list' + i, data: { name } }))
          : (requests.push(parent),
            [
              {
                id: 'ticker',
                contextId: parent + '/ticker',
                data: { symbol: parent === 'list0' ? 'GOOG' : 'NEE', state: 'watching' },
              },
            ]);
      return route.fulfill({ json: { records } });
    },
  );
  await page.goto('/?view=data');
  await page.getByLabel('Search module directory').fill('Stock');
  await page.getByRole('button', { name: /Stock Watchlist/ }).click();
  const research = page.getByRole('button', { name: /^Research/ });
  await expect(research).toBeVisible();
  await expect(page.getByRole('button', { name: /^Energy/ })).toBeVisible();
  expect(requests).toEqual([]);
  await research.click();
  await expect(page.getByRole('heading', { name: 'Stocks' })).toBeVisible();
  await expect(page.getByText('GOOG', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^Energy/ }).click();
  await expect(page.getByText('NEE', { exact: true })).toBeVisible();
  expect(requests).toEqual(['list0', 'list1']);
  await expect(page.locator('.record-tree').getByText(/list0|contextId|record ID/i)).toHaveCount(0);
  await page.screenshot({ path: '/tmp/briand-directory-' + testInfo.project.name + '.png', fullPage: true });
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('button', { name: 'All modules' }).click();
    await expect(page.getByLabel('Search module directory')).toBeFocused();
    await expect(page.getByLabel('Search module directory')).toHaveValue('Stock');
  }
});

test('Data reads a composed collection from its selected parent module', async ({ page }) => {
  await mockWorkspace(page);
  const reads: string[] = [];
  await page.route(
    url => url.pathname.endsWith('/records') && url.pathname.startsWith('/__dwn-test/protocols/'),
    route => {
      const url = new URL(route.request().url());
      const path = url.searchParams.get('path');
      reads.push([url.pathname, path, url.searchParams.get('parentContextId')].join(' '));
      const records =
        path === 'item'
          ? [{ id: 'b1', contextId: 'b1', data: { name: 'Espresso Machine' } }]
          : [{ id: 'w1', data: { provider: 'Acme Care' } }];
      return route.fulfill({ json: { records } });
    },
  );
  await page.goto('/?view=data&module=warranties');
  await expect(page.getByText('Warranties is organised by item in Belongings')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Espresso Machine/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('Acme Care', { exact: true })).toBeVisible();
  expect(reads).toEqual([
    '/__dwn-test/protocols/belongings/records item ',
    '/__dwn-test/protocols/warranties/records item/warranty b1',
  ]);
});

test('Data lists installed collections first, most recently written on top, each with an Installed badge', async ({
  page,
}) => {
  await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, watchlist.protocol, tasks.protocol, appModules[7].protocol],
  });
  await page.goto('/?view=data');
  const wallet = page.getByRole('group', { name: 'In your Enbox Node' }).getByRole('button');
  await expect(wallet).toHaveCount(3);
  const installed = await wallet.allInnerTexts();
  expect(installed.map(text => text.match(/Tasks|Stock Watchlists|Belongings/)?.[0])).toEqual([
    'Tasks',
    'Stock Watchlists',
    'Belongings',
  ]);
  expect(installed.every(text => text.includes('Installed'))).toBe(true);
  expect(installed[0]).toMatch(/Updated .+ ago/);
  expect(installed[2]).toContain('No records yet');
  const available = await page.getByRole('group', { name: 'Available to add' }).getByRole('button').allInnerTexts();
  expect(available.length).toBe(appModules.length - 3);
  expect(available.some(text => text.includes('Installed'))).toBe(false);
});

test('collections are grouped by category, and platform modules are never offered', async ({ page }) => {
  await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, watchlist.protocol] });
  await page.goto('/?view=data');
  const available = page.getByRole('group', { name: 'Available to add' });
  await expect(available.getByRole('heading', { name: 'Food and shopping' })).toBeVisible();
  await expect(available.getByRole('heading', { name: 'Plans and tasks' })).toBeVisible();
  const chips = page.getByRole('group', { name: 'Filter by category' });
  await chips.getByRole('button', { name: 'Food and shopping' }).click();
  await expect(chips.getByRole('button', { name: 'Food and shopping' })).toHaveAttribute('aria-pressed', 'true');
  expect(
    (await available.getByRole('button').allInnerTexts())
      .map(text => text.match(/Pantry|Recipes|\w+/g)?.find(word => word.length > 1))
      .sort(),
  ).toEqual(['Pantry', 'Recipes']);
  await expect(page.getByRole('group', { name: 'In your Enbox Node' })).toHaveCount(0);
  await chips.getByRole('button', { name: 'All' }).click();
  await expect(
    page.getByRole('group', { name: 'In your Enbox Node' }).getByRole('button', { name: /Stock Watchlists/ }),
  ).toBeVisible();

  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  await form.getByRole('checkbox', { name: 'Pantry', exact: true }).check();
  await form.getByRole('checkbox', { name: 'Recipes', exact: true }).check();
  await expect(form.getByRole('button', { name: 'Selected (2)' })).toBeVisible();
});

test('Data tab shows installed and workspace-accessible collections in your Enbox Node with one-click access unlock', async ({
  page,
}) => {
  const contacts = appModules.find(module => module.id === 'contacts')!;
  const bookmarks = appModules.find(module => module.id === 'bookmarks')!;
  const belongings = appModules.find(module => module.id === 'belongings')!;
  const unlocked = new Set<string>([watchlist.protocol]);
  const workspaceReady = new Set<string>([watchlist.protocol, tasks.protocol]);
  const nodeInstalled = new Set<string>([watchlist.protocol, tasks.protocol, bookmarks.protocol, contacts.protocol]);

  await mockWorkspace(page, { granted: [watchlist.protocol] });
  const connectCalls: string[][] = [];
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      for (const uri of body?.modules ?? []) workspaceReady.add(uri);
    }
    return route.fulfill({ json: { ready: true, modules: [...workspaceReady] } });
  });
  await page.route('**/__dwn-test/wallet/connect', route => {
    const body = route.request().postDataJSON();
    const modules = (body?.modules ?? []) as string[];
    connectCalls.push(modules);
    for (const uri of modules) {
      unlocked.add(uri);
      workspaceReady.add(uri);
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/__dwn-test/protocols', route =>
    route.fulfill({
      json: {
        protocols: [watchlist, tasks, bookmarks, contacts, belongings].map(module => ({
          ...module,
          authorized: unlocked.has(module.protocol),
          installed: nodeInstalled.has(module.protocol),
          ...(unlocked.has(module.protocol) && module.id === watchlist.id ? { lastWrite: date } : {}),
        })),
      },
    }),
  );

  await page.goto('/?view=data');
  const inNodeGroup = page.getByRole('group', { name: 'In your Enbox Node' });
  const availableGroup = page.getByRole('group', { name: 'Available to add' });

  await expect(inNodeGroup).toContainText('Stock Watchlists');
  await expect(inNodeGroup).toContainText('Tasks');
  await expect(inNodeGroup).toContainText('Accessible via workspace');
  await expect(inNodeGroup).toContainText('Bookmarks');
  await expect(inNodeGroup).toContainText('Contacts');
  await expect(inNodeGroup).toContainText('On Enbox Node · allow access to view');
  await expect(availableGroup).toContainText('Belongings');
  await expect(availableGroup).not.toContainText('Bookmarks');

  const unlockBanner = inNodeGroup.getByRole('region', { name: 'Installed collections needing access' });
  await expect(unlockBanner).toContainText('2 collections are on your Enbox Node without access in this browser.');
  await unlockBanner.getByRole('button', { name: 'Allow access' }).click();

  await expect(unlockBanner).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Enabled browser reading for 2 collections.');
  expect(connectCalls).toHaveLength(1);
  expect(connectCalls[0].sort()).toEqual([bookmarks.protocol, contacts.protocol].sort());
});

test('in-memory Search filters loaded memories and conversations without trace scans or IndexedDB', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({
    id: 'conv-search-1',
    title: 'Weekend bike route',
    createdAt: date,
    updatedAt: date,
  });
  mock.records.message.push({
    id: 'msg-bike-detail',
    conversationId: 'conv-search-1',
    role: 'user',
    content: 'Remember to pack the titanium tire levers for Marin headlands.',
    createdAt: date,
  });
  mock.records.memory.push(
    {
      id: 'mem-cobalt',
      content: 'Cobalt bicycle',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: date,
      updatedAt: date,
    },
    {
      id: 'mem-crimson',
      content: 'Crimson kettle',
      category: 'fact',
      kind: 'fact',
      status: 'confirmed',
      originClass: 'user',
      createdAt: date,
      updatedAt: date,
    },
  );

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();

  await navigation(page);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const searchInput = page.getByRole('searchbox', { name: 'Search', exact: true });
  await searchInput.fill('Cobalt');
  await expect(page.locator('.search-results')).toContainText('Cobalt bicycle');
  await expect(page.locator('.search-results')).not.toContainText('Crimson kettle');

  await searchInput.fill('Weekend bike');
  await expect(page.locator('.search-results')).toContainText('Weekend bike route');

  await searchInput.fill('titanium tire levers');
  await expect(page.locator('.search-results')).toContainText('Marin headlands');

  await searchInput.fill('nonexistent-xyz');
  await expect(page.locator('.search-results')).toContainText('No matches');

  // Zero DWN trace scans ever occur for search
  expect(
    mock.requests.filter(request => request.method === 'GET' && request.path === '/__dwn-test/records/trace'),
  ).toHaveLength(0);

  // Clicking Open on a message hit opens the conversation and forwards messageId
  await searchInput.fill('titanium tire levers');
  await page.locator('.search-result').first().getByRole('button', { name: 'Open' }).click();
  await expect(page).toHaveURL(/conversation=conv-search-1/);
  await expect(page).toHaveURL(/message=msg-bike-detail/);
  await expect(page.getByText('Remember to pack the titanium tire levers for Marin headlands.')).toBeVisible();
});

test('Search keeps newest duplicate logicalId, tolerates non-string content, recovers on Retry, and refreshes on conversations-updated', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({
    id: 'conv-dedup',
    title: 'Trip plan',
    createdAt: date,
    updatedAt: date,
  });
  mock.records.message.push(
    {
      id: 'msg-bad-content',
      conversationId: 'conv-dedup',
      role: 'user',
      content: { unexpected: true },
      createdAt: '2026-11-15T00:05:00Z',
    },
    {
      id: 'msg-older-copy',
      logicalId: 'logical-trip-note',
      conversationId: 'conv-dedup',
      role: 'user',
      content: 'Outdated itinerary draft alpha-old',
      createdAt: '2026-11-15T00:01:00Z',
    },
    {
      id: 'msg-newer-copy',
      logicalId: 'logical-trip-note',
      conversationId: 'conv-dedup',
      role: 'user',
      content: 'Updated itinerary beta-newest',
      createdAt: '2026-11-15T00:02:00Z',
    },
  );

  let failMessageList = true;
  await page.route('**/__dwn-test/records/message', async route => {
    if (route.request().method() === 'GET' && failMessageList) {
      return route.fulfill({ status: 500, json: { error: 'DWN temporarily unreachable' } });
    }
    await route.fallback();
  });

  await page.goto('/?view=search');
  const alert = page.getByRole('alert');
  await expect(alert).toContainText('Couldn’t load conversation messages');
  failMessageList = false;
  await alert.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(alert).toHaveCount(0);

  const searchInput = page.getByRole('searchbox', { name: 'Search', exact: true });
  await searchInput.fill('beta-newest');
  await expect(page.locator('.search-results')).toContainText('Updated itinerary beta-newest');
  await searchInput.fill('alpha-old');
  await expect(page.locator('.search-results')).toContainText('No matches');

  // Re-fetch when enbox:conversations-updated fires while Search stays open.
  mock.records.message.push({
    id: 'msg-fresh-import',
    conversationId: 'conv-dedup',
    role: 'assistant',
    content: 'Imported packing checklist gamma-live',
    createdAt: '2026-11-15T00:09:00Z',
  });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('enbox:conversations-updated')));
  await searchInput.fill('gamma-live');
  await expect(page.locator('.search-results')).toContainText('Imported packing checklist gamma-live');

  // Tombstone-deleted message whose physical DWN row remains must not appear in Search while surviving messages do.
  mock.records.message.push({
    id: 'msg-tombstoned',
    logicalId: 'logical-removed-prism',
    conversationId: 'conv-dedup',
    role: 'user',
    content: 'Tombstoned secret delta-deleted',
    createdAt: '2026-11-15T00:10:00Z',
  });
  await page.evaluate(() => {
    (window as any).__enboxCrdtViews = { 'conv-dedup': { deletedMessageIds: ['logical-removed-prism'] } };
    window.dispatchEvent(new CustomEvent('enbox:conversations-updated'));
  });
  await searchInput.fill('delta-deleted');
  await expect(page.locator('.search-results')).toContainText('No matches');
  await searchInput.fill('gamma-live');
  await expect(page.locator('.search-results')).toContainText('Imported packing checklist gamma-live');
});

test('Search hides a tombstoned message after its thread was opened', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const cid = 'conv-search-opened';
  mock.records.conversation.push({ id: cid, title: 'Weekend bike route', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-opened-1',
    logicalId: 'logical-removed-prism',
    conversationId: cid,
    role: 'user',
    content: 'Searchable removed-prism',
    createdAt: date,
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  const openSearch = async () => {
    await navigation(page);
    await page.getByRole('button', { name: 'Search', exact: true }).click();
  };
  await openSearch();
  const box = page.getByRole('searchbox', { name: 'Search', exact: true });
  await box.fill('removed-prism');
  await page.locator('.search-result').first().getByRole('button', { name: 'Open' }).click();
  await expect(page.getByText('Searchable removed-prism')).toBeVisible();
  await openSearch();
  mock.records.message.push({
    id: 'msg-surviving-1',
    conversationId: cid,
    role: 'user',
    content: 'Searchable retained-orchid',
    createdAt: date,
  });
  await page.evaluate(() => {
    (window as any).__enboxCrdtViews = { 'conv-search-opened': { deletedMessageIds: ['logical-removed-prism'] } };
    window.dispatchEvent(new CustomEvent('enbox:conversations-updated'));
  });
  await box.fill('retained-orchid');
  await expect(page.locator('.search-results')).toContainText('Searchable retained-orchid');
  await box.fill('removed-prism');
  await expect(page.locator('.search-results')).not.toContainText('Searchable removed-prism');
});
