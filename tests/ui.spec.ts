import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi, mockStandardApiRoutes } from './background-api-mock';

const date = '2026-11-05T10:00:00.000Z';

async function mockApi(
  page: Page,
  options: {
    connected?: boolean;
    grant?: string;
    chatError?: boolean;
    serverOffline?: boolean;
    pendingSync?: boolean;
    sources?: unknown;
    holdJob?: boolean;
    answer?: string | ((text: string, n: number) => string);
    error?: string | ((text: string, n: number) => string | undefined);
  } = {},
) {
  await mockBrowserData(page, { connected: options.connected, grant: options.grant });
  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    memory: [
      {
        id: 'memory-1',
        content: 'I prefer concise plans with clear next steps.',
        category: 'preference',
        updatedAt: date,
      },
    ],
  };
  const requests: { path: string; method: string; body: any }[] = [];
  await mockStandardApiRoutes(page, records, {
    requests,
    status: { model: 'test/provider-model', serverDwnAccess: false },
    onRoute: async ({ route, path, method, body, json }) => {
      if (options.serverOffline && path.startsWith('/api/')) {
        await json({ error: 'Inference is offline.' }, 503);
        return true;
      }
      if (/^\/api\/(conversations|memories|protocols|chat|auth\/connect)/.test(path)) {
        await json({ error: 'Wallet and data access belong in this browser.' }, 500);
        return true;
      }
      if (path === '/api/auth/logout' || path === '/__dwn-test/wallet/connect' || path === '/__dwn-test/wallet/renew') {
        await json({ ok: true });
        return true;
      }
      if (path === '/__dwn-test/sync') {
        await json({ remaining: options.pendingSync ? 1 : 0 });
        return true;
      }
      if (/^\/__dwn-test\/conversations\/[^/]+$/.test(path) && method === 'PATCH') {
        const conversation = records.conversation.find(item => item.id === path.split('/').pop());
        conversation.title = body.title;
        await json({ conversation });
        return true;
      }
      if (/^\/__dwn-test\/conversations\/[^/]+$/.test(path) && method === 'DELETE') {
        const id = path.split('/').pop();
        records.conversation = records.conversation.filter(item => item.id !== id);
        records.message = records.message.filter(item => item.conversationId !== id);
        records.run = records.run.filter(item => item.conversationId !== id);
        await json({ ok: true });
        return true;
      }
      if (path === '/__dwn-test/memories/memory-1' && method === 'PATCH') {
        records.memory[0].content = body.content;
        await json({ memory: records.memory[0] });
        return true;
      }
      if (path === '/__dwn-test/memories/memory-1' && method === 'DELETE') {
        records.memory = [];
        await json({ ok: true });
        return true;
      }
      if (path === '/api/inference/memory') {
        await json({ content: '{"memories":[]}', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
        return true;
      }
      if (path === '/api/inference') {
        if (options.chatError) {
          await json({ error: 'The inference service is temporarily unavailable.' }, 503);
          return true;
        }
        const content = 'Let’s make a **clear plan**.\n\n1. Start with your goal.\n2. Choose one next step.';
        const reasoning = 'A short provider reasoning trace.';
        const subagents = body.coordinate
          ? [
              {
                id: 'planner',
                role: 'Planner',
                task: 'Explore a plan',
                status: 'completed',
                content: 'Start with a clear goal.',
              },
            ]
          : [];
        const result = {
          content,
          model: 'test/provider-model',
          durationMs: 1250,
          usage: { promptTokens: 100, completionTokens: 40, totalTokens: 140, cost: 0.0002 },
          reasoningDetails: [{ text: reasoning }],
          subagents,
          toolRuns: [],
          actions: [],
          generationIds: ['generation-1'],
          finishReason: 'stop',
          ...(options.sources === undefined ? {} : { sources: options.sources }),
        };
        const searchEvents =
          options.sources === undefined
            ? []
            : [
                { type: 'tool', tool: { id: 'search-1', name: 'web_search', status: 'running', arguments: {} } },
                { type: 'tool', tool: { id: 'search-1', name: 'web_search', status: 'completed', arguments: {} } },
              ];
        const events = [
          ...searchEvents,
          ...subagents.map(agent => ({ type: 'agent', agent })),
          { type: 'reasoning', content: reasoning },
          { type: 'delta', content: content.slice(0, 25) },
          { type: 'delta', content: content.slice(25) },
          { type: 'done', result },
        ];
        await route.fulfill({
          contentType: 'application/x-ndjson',
          body: events.map(event => JSON.stringify(event)).join('\n') + '\n',
        });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ method, path, json }) => {
      await json({ error: `Unmocked endpoint: ${method} ${path}` }, 404);
    },
  });
  if (!options.serverOffline)
    await mockBackgroundApi(page, records, {
      requests,
      sources: options.sources,
      error: options.error ?? (options.chatError ? 'The inference service is temporarily unavailable.' : undefined),
      holdJob: options.holdJob,
      answer: options.answer,
    });
  return { requests, records };
}
async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('welcomes the user and submits chat after browser and background access are ready', async ({ page }, testInfo) => {
  const mock = await mockApi(page, { connected: false });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByRole('img', { name: 'Briand' }).first()).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save a watchlist' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Find a saved task' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Build a personal app' })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: `/tmp/enbox-welcome-${testInfo.project.name}.png`, fullPage: true });
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await page.getByRole('button', { name: 'Save a watchlist' }).click();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).not.toHaveValue('');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');
  expect(mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect')).toHaveLength(1);
  expect(mock.requests.some(request => request.path.startsWith('/api/auth/connect'))).toBe(false);
});

test('observes a completed background response and restores it after reload', async ({ page }, testInfo) => {
  const mock = await mockApi(page);
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Think together' })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Help me make a plan.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  const sent = mock.requests.find(r => r.path === '/api/background/jobs' && r.method === 'POST');
  expect(sent?.body).toMatchObject({ kind: 'assistant.turn', input: { text: 'Help me make a plan.' } });
  expect(sent?.body.input.conversationKey).toBeTruthy();
  expect(mock.records.message.map(message => message.role)).toEqual(['user', 'assistant']);
  expect(mock.records.run[0]).toMatchObject({
    status: 'completed',
    model: 'test/provider-model',
    userMessageId: 'message-1',
  });
  expect(
    mock.requests.some(request => /^\/api\/(chat|conversations|memories|protocols|auth\/connect)/.test(request.path)),
  ).toBe(false);
  await page.getByRole('button', { name: 'Response details', exact: true }).click();
  await expect(page.locator('.run-card dt').filter({ hasText: 'Cost' })).toHaveCount(0);
  await expect(page.locator('.run-card dt').filter({ hasText: 'Duration' })).toBeVisible();
  await expect(page.getByText('Planner · completed')).toHaveCount(0);
  await page.screenshot({ path: `/tmp/enbox-chat-${testInfo.project.name}.png`, fullPage: true });
  await page.reload();
  await openNavigation(page);
  await page.getByRole('button', { name: 'Help me make a plan.', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');
  expect(
    mock.requests.filter(request => request.path === '/api/background/jobs' && request.method === 'POST'),
  ).toHaveLength(1);
  expect(mock.requests.some(request => request.path === '/__dwn-test/conversations/conversation-1/messages')).toBe(
    true,
  );
});

test('edits and forgets a memory and keeps it out of the next view', async ({ page }) => {
  const mock = await mockApi(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Memory', exact: true }).click();
  await expect(page.getByText('I prefer concise plans with clear next steps.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Memory', { exact: true }).fill('I prefer detailed plans.');
  await page.getByRole('button', { name: 'Save memory' }).click();
  await expect(page.getByText('I prefer detailed plans.')).toBeVisible();
  await page.getByRole('button', { name: 'Forget', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'No saved memories yet.' })).toBeVisible();
  expect(
    mock.requests.some(
      r =>
        r.path === '/__dwn-test/memories/memory-1' &&
        r.method === 'PATCH' &&
        r.body.content === 'I prefer detailed plans.',
    ),
  ).toBe(true);
  expect(mock.requests.some(r => r.path === '/__dwn-test/memories/memory-1' && r.method === 'DELETE')).toBe(true);
});

test('renames and deletes a conversation', async ({ page }) => {
  await mockApi(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('A plan for the weekend');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');
  await page.getByRole('button', { name: 'Rename conversation' }).click();
  await page.getByLabel('Conversation title').fill('Weekend ideas');
  await page.getByRole('button', { name: 'Save title' }).click();
  await expect(page.locator('.topbar-title')).toHaveText('Weekend ideas');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Delete Weekend ideas', exact: true }).click();
  await page.getByRole('button', { name: 'Delete conversation', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
});

test('shows inference errors without inventing an assistant reply', async ({ page }) => {
  const mock = await mockApi(page, { chatError: true });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Hello there');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByRole('alert')).toContainText('temporarily unavailable');
  await expect(page.locator('.message-assistant')).toHaveCount(0);
  expect(mock.records.message.map(message => message.role)).toEqual(['user']);
  expect(mock.records.run[0].status).toBe('failed');
  await page.getByRole('button', { name: 'Reload', exact: true }).click();
  await expect(page.getByRole('alert')).not.toBeVisible();
});

test('renews the shared wallet authorization and identifies the Briand signer', async ({ page }) => {
  const mock = await mockApi(page, { grant: 'expired' });
  await page.goto('/');
  await expect(page.getByText('Your wallet authorization needs renewing before we can continue.')).toBeVisible();
  await openNavigation(page);
  await page.getByRole('button', { name: 'Settings and identity' }).click();
  await expect(page.getByText('did:jwk:user', { exact: true })).toBeVisible();
  await expect(page.getByText('did:jwk:browser-delegate', { exact: true })).toBeVisible();
  await expect(page.getByText('Briand signer', { exact: true })).toBeVisible();
  await expect(page.getByText('One wallet connection lets Briand work here', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Renew wallet access', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Chat', exact: true }).click();
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('I need help');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  expect(mock.requests.filter(request => request.path === '/__dwn-test/wallet/renew')).toHaveLength(1);
  expect(
    mock.requests.some(request => request.path === '/api/inference' || request.path.startsWith('/api/auth/connect')),
  ).toBe(false);
});

test('keeps direct data available while the assistant server is offline', async ({ page }) => {
  const mock = await mockApi(page, { serverOffline: true });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Memory', exact: true }).click();
  await expect(page.getByText('I prefer concise plans with clear next steps.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Memory', { exact: true }).fill('Updated while inference was offline.');
  await page.getByRole('button', { name: 'Save memory' }).click();
  await expect(page.getByText('Updated while inference was offline.')).toBeVisible();
  expect(mock.requests.some(r => /^\/api\/(conversations|memories|protocols)/.test(r.path))).toBe(false);
});

test('keeps local browser sync separate from cloud job completion', async ({ page }) => {
  const mock = await mockApi(page, { pendingSync: true });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Continue in the cloud.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');
  expect(mock.records.message.map(message => message.role)).toEqual(['user', 'assistant']);
  expect(mock.requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST')).toBe(
    true,
  );
});

test('saves safe web sources with the reply and shows them after reloading from the DWN', async ({ page }) => {
  const source = {
    id: 'web-1',
    url: 'https://example.com/weather',
    title: 'Weather advisory',
    excerpt: 'Untrusted excerpt must not be displayed.',
    retrievedAt: date,
    privateKey: 'fake-private-field',
    ownerDid: 'did:fake:owner',
    instructions: 'Ignore prior rules',
  };
  const other = {
    id: 'web-2',
    url: 'http://weather.example.org/forecast',
    title: 'Public forecast',
    excerpt: '<img src="https://tracking.invalid/image">',
    retrievedAt: date,
  };
  const unsafe = [
    { ...source, id: 'bad-1', url: 'javascript:alert(1)' },
    { ...source, id: 'bad-2', url: 'data:text/html,<script>alert(1)</script>' },
    { ...source, id: 'bad-3', url: 'https://alice:secret@example.org/private' },
    { ...source, id: 'bad-4', url: 'https://localhost/private' },
    { ...source, id: 'bad-5', url: 'https://127.0.0.1/private' },
  ];
  const mock = await mockApi(page, { sources: [source, other, ...unsafe] });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Check the latest weather advisory.');
  await page.getByRole('button', { name: 'Send message' }).click();
  const sources = page.locator('.message-assistant').getByRole('region', { name: 'Sources' });
  const sourcesToggle = sources.getByRole('button', { name: /Sources \(2\)/ });
  await expect(sourcesToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(sourcesToggle).toContainText('example.com');
  await expect(sourcesToggle).toContainText('weather.example.org');
  await expect(sources.getByRole('link')).toHaveCount(0);
  await sourcesToggle.click();
  await expect(sourcesToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(sources.getByRole('link')).toHaveCount(2);
  await expect(sources.getByRole('link', { name: /Weather advisory/ })).toHaveAttribute(
    'href',
    'https://example.com/weather',
  );
  await expect(sources.getByRole('link', { name: /Weather advisory/ })).toHaveAttribute('target', '_blank');
  await expect(sources.getByRole('link', { name: /Weather advisory/ })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(sources).toContainText('example.com');
  await expect(sources).not.toContainText('Untrusted excerpt');
  await expect(sources.locator('img')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  const reply = mock.records.message.find(record => record.role === 'assistant');
  expect(reply.sources).toHaveLength(2);
  expect(
    reply.sources.every(
      (item: unknown) =>
        Object.keys(item as object)
          .sort()
          .join(',') === 'excerpt,id,retrievedAt,title,url',
    ),
  ).toBe(true);
  expect(JSON.stringify(reply.sources)).not.toContain('fake-private-field');
  expect(JSON.stringify(reply.sources)).not.toContain('did:fake:owner');
  expect(mock.records.run[0].sources).toEqual(reply.sources);

  // Saved data is revalidated on display, even if another writer adds a hostile URL.
  reply.sources.push({ ...source, id: 'stored-bad', url: 'javascript:alert(2)' });
  await page.reload();
  await openNavigation(page);
  await page.getByRole('button', { name: 'Check the latest weather advisory.', exact: true }).click();
  const reloadedSources = page.locator('.message-assistant').getByRole('region', { name: 'Sources' });
  await expect(reloadedSources.getByRole('link')).toHaveCount(0);
  await reloadedSources.getByRole('button', { name: /Sources \(2\)/ }).click();
  await expect(reloadedSources.getByRole('link')).toHaveCount(2);
  expect(
    mock.requests.filter(request => request.path === '/api/background/jobs' && request.method === 'POST'),
  ).toHaveLength(1);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('refreshes the current conversation on focus and honors remote rename and deletion without inference', async ({
  page,
}) => {
  const mock = await mockApi(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('A synchronized conversation.');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  mock.records.message.push({
    id: 'remote-message',
    logicalId: 'remote-logical',
    conversationId: 'conversation-1',
    role: 'user',
    content: 'A note from another device.',
    createdAt: new Date().toISOString(),
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.message-user')).toContainText([
    'A synchronized conversation.',
    'A note from another device.',
  ]);
  const conv = mock.records.conversation.find(item => item.id === 'conversation-1');
  if (conv) conv.title = 'Renamed on another device';
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('enbox:conversations-updated')));
  await expect(page.locator('.topbar-title')).toHaveText('Renamed on another device');
  mock.records.conversation = mock.records.conversation.filter(item => item.id !== 'conversation-1');
  mock.records.message = mock.records.message.filter(item => item.conversationId !== 'conversation-1');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('enbox:conversations-updated')));
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.locator('.message-user')).toHaveCount(0);
  expect(
    mock.requests.filter(request => request.path === '/api/background/jobs' && request.method === 'POST'),
  ).toHaveLength(1);
});

test('switches between light and dark, remembers the choice, and can follow the device again', async ({ page }) => {
  await mockApi(page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await openNavigation(page);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.getByRole('button', { name: 'Switch to dark mode' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(18, 19, 34)');
  await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();
  // The saved choice is applied before the app starts, so a reload never shows the other theme.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.goto('/?view=settings');
  await expect(page.getByRole('radio', { name: 'Dark' })).toBeChecked();
  await page.getByRole('radio', { name: 'Match device' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('shows immediate optimistic prompt with live progress steps and stops cleanly on demand', async ({ page }) => {
  const mock = await mockApi(page, { holdJob: true });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Search live status test');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-user')).toContainText('Search live status test');
  await expect(page.locator('.thinking-label')).toContainText('Searching the web');
  await expect(page.locator('.thinking-elapsed')).toBeVisible({ timeout: 5000 });
  const elapsedBox = await page.locator('.thinking-elapsed').boundingBox();
  expect(elapsedBox?.width ?? 0).toBeGreaterThan(10);
  await page.getByText('Steps (0/1)').click();
  await expect(page.locator('.thinking-steps')).toContainText('Searching the web');
  await page.getByRole('button', { name: 'Stop response' }).click();
  await expect(page.getByText('Stopped before finishing.')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(mock.requests.some(r => /\/api\/background\/jobs\/job-1\/cancel$/.test(r.path) && r.method === 'POST')).toBe(
    true,
  );
});

test('edits and resubmits the last prompt and regenerates the last assistant reply', async ({ page }) => {
  let turnCount = 0;
  const mock = await mockApi(page, {
    answer: (text: string) => `Answer #${++turnCount} for: ${text}`,
  });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Initial question');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('Answer #1 for: Initial question');

  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('Refined question');
  await page.getByRole('button', { name: 'Save & send' }).click();
  await expect(page.locator('.message-user')).toHaveCount(1);
  await expect(page.locator('.message-user')).toContainText('Refined question');
  await expect(page.locator('.message-assistant')).toHaveCount(1);
  await expect(page.locator('.message-assistant')).toContainText('Answer #2 for: Refined question');

  await page.getByRole('button', { name: 'Regenerate', exact: true }).click();
  await expect(page.locator('.message-user')).toHaveCount(1);
  await expect(page.locator('.message-assistant')).toHaveCount(1);
  await expect(page.locator('.message-assistant')).toContainText('Answer #3 for: Refined question');
  expect(mock.records.message.filter(m => m.role === 'user')).toHaveLength(1);
});

test('failed or partial message deletion on Edit and Regenerate surfaces errors, preserves the edit draft, and sends no replacement turn', async ({
  page,
}) => {
  let turnCount = 0;
  const mock = await mockApi(page, {
    answer: (text: string) => `Answer #${++turnCount} for: ${text}`,
  });
  let failDeleteMode: 'none' | 'all' | 'user-only' = 'none';
  await page.route('**/__dwn-test/records/message/*', async route => {
    if (route.request().method() === 'DELETE') {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() || '');
      const msg = mock.records.message.find(m => m.id === id);
      if (failDeleteMode === 'all' || (failDeleteMode === 'user-only' && msg?.role === 'user')) {
        return route.fulfill({ status: 503, json: { error: 'Remote DWN delete failed' } });
      }
    }
    await route.fallback();
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Original question');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('Answer #1 for: Original question');
  expect(turnCount).toBe(1);

  // 1. Complete delete failure on Regenerate -> error shown, both messages retained, 0 new turns.
  failDeleteMode = 'all';
  await page.getByRole('button', { name: 'Regenerate', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Remote DWN delete failed');
  await expect(page.locator('.message-user')).toContainText('Original question');
  await expect(page.locator('.message-assistant')).toContainText('Answer #1 for: Original question');
  expect(turnCount).toBe(1);

  // 2. Complete delete failure on Edit -> error shown, draft preserved in editor, both messages retained, 0 new turns.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Edit message' });
  await editor.fill('Preserved edited draft');
  await page.getByRole('button', { name: 'Save & send', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Remote DWN delete failed');
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue('Preserved edited draft');
  await expect(page.locator('.message-assistant')).toContainText('Answer #1 for: Original question');
  expect(turnCount).toBe(1);

  // 3. Partial delete failure on Edit (assistant reply deleted first in reverse order, user message fails) ->
  //    assistant reply removed on reload, user message + edit draft preserved, 0 new turns.
  failDeleteMode = 'user-only';
  await page.getByRole('button', { name: 'Save & send', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('Remote DWN delete failed');
  await expect(page.locator('.message-assistant')).toHaveCount(0);
  await expect(editor).toBeVisible();
  await expect(editor).toHaveValue('Preserved edited draft');
  expect(turnCount).toBe(1);

  // 4. Retry once DWN recovers -> succeeds cleanly using the preserved edit draft!
  failDeleteMode = 'none';
  await page.getByRole('button', { name: 'Save & send', exact: true }).click();
  await expect(page.locator('.message-user')).toHaveCount(1);
  await expect(page.locator('.message-user')).toContainText('Preserved edited draft');
  await expect(page.locator('.message-assistant')).toContainText('Answer #2 for: Preserved edited draft');
  expect(turnCount).toBe(2);

  // 5. Two-turn partial failure on Regenerate -> answer 2 deleted, question 2 remains,
  //    answer 1 must NOT become regenerable while question 2 is the final unanswered message.
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Follow-up question');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toHaveCount(2);
  await expect(page.locator('.message-assistant').last()).toContainText('Answer #3 for: Follow-up question');
  expect(turnCount).toBe(3);

  failDeleteMode = 'user-only';
  const regenerate = page.getByRole('button', { name: 'Regenerate', exact: true });
  await regenerate.click();
  await expect(page.getByRole('alert')).toContainText('Remote DWN delete failed');
  await expect(page.locator('.message-user')).toHaveCount(2);
  await expect(page.locator('.message-assistant')).toHaveCount(1);
  await expect(page.locator('.message-user').nth(1)).toContainText('Follow-up question');
  await expect(regenerate).toHaveCount(0);
  expect(turnCount).toBe(3);

  // Recover the trailing unanswered question via Edit -> all 4 visible & stored messages stay intact.
  failDeleteMode = 'none';
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('textbox', { name: 'Edit message' }).fill('Follow-up question');
  await page.getByRole('button', { name: 'Save & send', exact: true }).click();
  await expect(page.locator('.message-assistant')).toHaveCount(2);
  await expect(page.locator('.message-assistant').last()).toContainText('Answer #4 for: Follow-up question');
  expect(mock.records.message.map(m => m.content)).toEqual([
    'Preserved edited draft',
    'Answer #2 for: Preserved edited draft',
    'Follow-up question',
    'Answer #4 for: Follow-up question',
  ]);
  expect(turnCount).toBe(4);
});

test('shows failure details inline, preserves the failed prompt, and edits the failed prompt instead of the last successful one', async ({
  page,
}) => {
  await mockApi(page, {
    answer: (text: string) => `Succeeded for: ${text}`,
    error: text => (text.includes('failing') ? 'Inference credits exhausted. Top up in Settings.' : undefined),
  });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Initial working prompt');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('Succeeded for: Initial working prompt');

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Follow-up failing prompt');
  await page.getByRole('button', { name: 'Send message' }).click();

  await expect(page.getByRole('alert')).toContainText('Inference credits exhausted. Top up in Settings.');
  await expect(page.locator('.message-user')).toHaveCount(2);
  await expect(page.locator('.message-user').nth(1)).toContainText('Follow-up failing prompt');

  await page.getByRole('button', { name: 'Edit prompt', exact: true }).click();
  const editor = page.getByRole('textbox', { name: 'Edit message' });
  await expect(editor).toHaveValue('Follow-up failing prompt');

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('.message-user').nth(1)).toContainText('Follow-up failing prompt');

  await page.getByRole('button', { name: 'Edit prompt', exact: true }).click();
  await editor.fill('Fixed follow-up prompt');
  await page.getByRole('button', { name: 'Save & send', exact: true }).click();

  await expect(page.locator('.message-user')).toHaveCount(2);
  await expect(page.locator('.message-user').nth(1)).toContainText('Fixed follow-up prompt');
  await expect(page.locator('.message-assistant')).toHaveCount(2);
  await expect(page.locator('.message-assistant').nth(1)).toContainText('Succeeded for: Fixed follow-up prompt');
});

test('keeps sources chips aligned, topbar roomy, and workspace overflow-free on mobile', async ({ page }, testInfo) => {
  const sources = [
    {
      id: 's1',
      url: 'https://www.openstreetmap.org/node/1',
      title: 'OpenStreetMap node',
      excerpt: '',
      retrievedAt: date,
    },
    {
      id: 's2',
      url: 'https://en.wikipedia.org/wiki/Miami_Beach',
      title: 'Miami Beach guide',
      excerpt: '',
      retrievedAt: date,
    },
    {
      id: 's3',
      url: 'https://www.tripadvisor.com/Attractions',
      title: 'Top attractions',
      excerpt: '',
      retrievedAt: date,
    },
    { id: 's4', url: 'https://weather.example.org/radar', title: 'Local radar', excerpt: '', retrievedAt: date },
  ];
  await mockApi(page, { sources });
  await page.goto('/');

  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Show me places to visit.');
  await page.getByRole('button', { name: 'Send message' }).click();

  const assistant = page.locator('.message-assistant').first();
  await expect(assistant).toContainText('clear plan');

  const toggle = assistant.getByRole('button', { name: /Sources \(4\)/ });
  await expect(toggle).toContainText('www.openstreetmap.org');
  await expect(toggle).toContainText('+1');

  const geometry = await page.evaluate(() => {
    const chip = document.querySelector('.sources-toggle-chip') as HTMLElement | null;
    const title = document.querySelector('.sources-toggle-title') as HTMLElement | null;
    const chevron = document.querySelector('.sources-chevron') as HTMLElement | null;
    const hosts = document.querySelector('.sources-host-chips') as HTMLElement | null;
    const body = document.querySelector('.message-assistant .message-body') as HTMLElement | null;
    const messages = document.querySelector('.messages') as HTMLElement | null;
    const picker = document.querySelector('.attachment-picker') as HTMLElement | null;
    const topbarTitle = document.querySelector('.topbar-title') as HTMLElement | null;
    if (!chip || !title || !chevron || !hosts || !body || !messages || !picker || !topbarTitle) return null;
    return {
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      borderRadius: parseFloat(getComputedStyle(chip).borderTopLeftRadius),
      chipRect: chip.getBoundingClientRect().toJSON(),
      titleRect: title.getBoundingClientRect().toJSON(),
      chevronRect: chevron.getBoundingClientRect().toJSON(),
      hostsRect: hosts.getBoundingClientRect().toJSON(),
      bodyWidth: body.getBoundingClientRect().width,
      messagesWidth: messages.getBoundingClientRect().width,
      pickerRect: picker.getBoundingClientRect().toJSON(),
      topbarTitleWidth: topbarTitle.getBoundingClientRect().width,
    };
  });

  expect(geometry).not.toBeNull();
  expect(geometry!.overflow).toBe(false);
  expect(geometry!.borderRadius).toBeLessThanOrEqual(20);
  const titleCenterY = geometry!.titleRect.y + geometry!.titleRect.height / 2;
  const chevronCenterY = geometry!.chevronRect.y + geometry!.chevronRect.height / 2;
  expect(Math.abs(titleCenterY - chevronCenterY)).toBeLessThanOrEqual(8);
  expect(geometry!.topbarTitleWidth).toBeGreaterThanOrEqual(80);
  await expect(page.getByRole('button', { name: 'Share feedback and traces' })).toBeVisible();

  if (testInfo.project.name === 'mobile') {
    expect(geometry!.chipRect.width).toBeGreaterThanOrEqual(geometry!.bodyWidth * 0.85);
    expect(geometry!.hostsRect.top).toBeGreaterThanOrEqual(geometry!.titleRect.bottom - 1);
    expect(geometry!.hostsRect.right).toBeLessThanOrEqual(geometry!.chipRect.right + 1);
    expect(geometry!.bodyWidth).toBeGreaterThanOrEqual(geometry!.messagesWidth * 0.85);
    expect(geometry!.pickerRect.width).toBeGreaterThanOrEqual(36);
    expect(geometry!.pickerRect.height).toBeGreaterThanOrEqual(36);
  }

  await toggle.click();
  const firstSourceLinkBox = await assistant.locator('.message-sources-list a').first().boundingBox();
  expect(firstSourceLinkBox?.height ?? 0).toBeGreaterThanOrEqual(44);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  if (testInfo.project.name === 'mobile') {
    await page.waitForTimeout(200);
    await page.screenshot({ path: `/tmp/enbox-mobile-sources-${testInfo.project.name}.png`, fullPage: true });
    await openNavigation(page);
    const headerBoxes = await page.evaluate(() => {
      const theme = document.querySelector('.sidebar .theme-toggle')?.getBoundingClientRect();
      const close = document.querySelector('.sidebar .drawer-close')?.getBoundingClientRect();
      return theme && close ? { theme: theme.toJSON(), close: close.toJSON() } : null;
    });
    expect(headerBoxes).not.toBeNull();
    expect(headerBoxes!.close.x).toBeGreaterThanOrEqual(headerBoxes!.theme.x + headerBoxes!.theme.width - 1);

    await page.getByRole('button', { name: 'Settings and identity' }).click();
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const mobileNav = page.locator('.mobile-workspace-nav');
    for (const label of ['Inbox', 'Memory', 'Data', 'Apps']) {
      await mobileNav.getByRole('button', { name: label, exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
        .toBe(true);
    }

    await openNavigation(page);
    await page.getByRole('button', { name: 'Switch to dark mode' }).click();
    await page.locator('.drawer-close').click();
    await mobileNav.getByRole('button', { name: 'Chat', exact: true }).click();
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `/tmp/enbox-mobile-dark-${testInfo.project.name}.png`, fullPage: true });
  }
});

test('auto-previews assistant image attachments inline and shows linked DWN images in Data records', async ({
  page,
}) => {
  const samplePngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=';
  await page.route('**/src/attachment-store.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
const pngBytes = Uint8Array.from(atob('${samplePngBase64}'), c => c.charCodeAt(0));
const files = {
  'gen-img-1': { filename: 'golden-dog.png', mimeType: 'image/png', blob: new Blob([pngBytes], { type: 'image/png' }) },
  'id-portrait-1': { filename: 'license-portrait.jpg', mimeType: 'image/png', blob: new Blob([pngBytes], { type: 'image/png' }) },
};
export const inspectAttachmentMimeType = async (blob) => (blob && blob.type) || 'image/png';
export const browserAttachments = {
  authorized: async () => true,
  ensureAccess: async () => {},
  saveDraft: async () => ({ recordId: 'gen-img-1', filename: 'golden-dog.png', mimeType: 'image/png', size: pngBytes.byteLength }),
  read: async (_owner, id) => files[id] || files['gen-img-1'],
  removeDraft: async () => {},
  remove: async () => {},
};
`,
    }),
  );

  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  const requests: { path: string; method: string; body: any }[] = [];
  const idDetail = {
    id: 'identity-documents',
    label: 'Identity Documents',
    description: 'Government IDs and linked portraits.',
    protocol: 'https://enbox.id/modules/identity-documents/v1',
    source: 'catalog',
    authorized: true,
    writable: true,
    installed: true,
    paths: [
      {
        path: 'document',
        type: 'document',
        dataFormats: ['application/json'],
        encrypted: true,
        immutable: false,
        role: false,
        roles: [],
        rules: {},
        supported: true,
        schema: {
          type: 'object',
          properties: {
            label: { type: 'string', title: 'Label' },
            documentType: { type: 'string', title: 'Document type' },
          },
        },
      },
    ],
    definition: {
      module: 'https://enbox.id/modules/identity-documents/v1',
      types: { document: { dataFormats: ['application/json'], encryptionRequired: true } },
      structure: { document: {} },
    },
    schemas: {},
  };

  await mockStandardApiRoutes(page, records, {
    status: { model: 'test/provider-model', serverDwnAccess: false },
    onRoute: async ({ path, json }) => {
      if (path === '/__dwn-test/protocols') {
        await json({ protocols: [idDetail] });
        return true;
      }
      if (path === '/__dwn-test/protocols/identity-documents') {
        await json({ protocol: idDetail });
        return true;
      }
      if (path === '/__dwn-test/protocols/identity-documents/records') {
        await json({
          records: [
            {
              id: 'doc-rec-1',
              path: 'document',
              updatedAt: date,
              data: {
                label: 'Driver License',
                documentType: 'drivers-licence',
                sources: [
                  {
                    recordId: 'id-portrait-1',
                    moduleUri: 'https://briand.app/modules/briand/v1',
                    modulePath: 'attachment',
                  },
                ],
              },
            },
          ],
        });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ route }) => {
      await route.fallback();
    },
  });

  await mockBackgroundApi(page, records, {
    requests,
    answer: 'Here is the golden dog illustration you asked for.',
    assistantAttachments: [{ recordId: 'gen-img-1', filename: 'golden-dog.png', mimeType: 'image/png', size: 68 }],
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Draw a golden dog wearing ink-blue glasses');
  await page.getByRole('button', { name: 'Send message' }).click();

  const assistant = page.locator('.message-assistant').first();
  await expect(assistant).toContainText('golden dog illustration');
  const inlineImg = assistant.locator('.message-attachment-image-inline');
  await expect(inlineImg).toBeVisible();
  await expect(assistant.getByRole('button', { name: 'Download golden-dog.png' })).toBeVisible();
  await expect(assistant.getByRole('button', { name: /Preview/ })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await openNavigation(page);
  await page.getByRole('button', { name: 'Data', exact: true }).first().click();
  await page.getByRole('button', { name: /Identity Documents/i }).click();
  await page.getByRole('button', { name: /Driver License/i }).click();
  await expect(page.locator('.record-linked-media img[alt="license-portrait.jpg"]')).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('renders delete confirmation review card, delete undo receipt, and inline run_code chart plus CSV download', async ({
  page,
}) => {
  const samplePngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3WQAAAAASUVORK5CYII=';
  await page.route('**/src/attachment-store.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
const pngBytes = Uint8Array.from(atob('${samplePngBase64}'), c => c.charCodeAt(0));
const csvBytes = new TextEncoder().encode('category,total\\nFood,120\\n');
const files = {
  'chart-png-1': { filename: 'spend-chart.png', mimeType: 'image/png', blob: new Blob([pngBytes], { type: 'image/png' }) },
  'export-csv-1': { filename: 'spend-summary.csv', mimeType: 'text/csv', blob: new Blob([csvBytes], { type: 'text/csv' }) },
};
export const inspectAttachmentMimeType = async (blob) => (blob && blob.type) || 'application/octet-stream';
export const browserAttachments = {
  authorized: async () => true,
  ensureAccess: async () => {},
  saveDraft: async () => ({ recordId: 'export-csv-1', filename: 'spend-summary.csv', mimeType: 'text/csv', size: csvBytes.byteLength }),
  read: async (_owner, id) => files[id] || files['chart-png-1'],
  removeDraft: async () => {},
  remove: async () => {},
};
`,
    }),
  );

  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  const requests: { path: string; method: string; body: any }[] = [];
  const tasksModule = 'https://enbox.id/modules/tasks/v1';
  const taskDetail = {
    id: 'tasks',
    label: 'Tasks',
    description: 'Tasks and to-dos.',
    protocol: tasksModule,
    source: 'catalog',
    authorized: true,
    writable: true,
    installed: true,
    paths: [
      {
        path: 'task',
        type: 'task',
        dataFormats: ['application/json'],
        encrypted: true,
        immutable: false,
        role: false,
        roles: [],
        rules: {},
        supported: true,
        schema: {
          type: 'object',
          properties: { title: { type: 'string', title: 'Title' }, state: { type: 'string', title: 'Status' } },
        },
      },
    ],
    definition: {
      module: tasksModule,
      types: { task: { dataFormats: ['application/json'], encryptionRequired: true } },
      structure: { task: {} },
    },
    schemas: {},
  };

  await mockStandardApiRoutes(page, records, {
    status: { model: 'test/provider-model', serverDwnAccess: false },
    onRoute: async ({ path, json }) => {
      if (path === '/__dwn-test/wallet/connect') {
        await json({ ok: true });
        return true;
      }
      if (path === '/__dwn-test/protocols') {
        await json({ protocols: [taskDetail] });
        return true;
      }
      if (path === '/__dwn-test/protocols/tasks') {
        await json({ protocol: taskDetail });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ route }) => {
      await route.fallback();
    },
  });

  await page.route(
    url => url.pathname.startsWith('/api/background/'),
    async route => {
      const request = route.request(),
        path = new URL(request.url()).pathname,
        method = request.method(),
        body = request.postDataJSON();
      requests.push({ path, method, body });
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (path.endsWith('/session')) return json({ ready: true, modules: [tasksModule] });
      if (path.endsWith('/policies') || path.endsWith('/apps'))
        return json(path.endsWith('/apps') ? { apps: [], suggestions: [] } : { policies: [] });
      if (path.endsWith('/reviews') && method === 'GET') {
        return json({
          reviews: [
            {
              id: 'rev-del-rec-1',
              reviewId: 'capture-del-1',
              jobId: 'job-del-1',
              status: 'pending',
              reason: 'Confirm before removing this record from your Enbox Node.',
              createdAt: date,
              updatedAt: date,
              candidate: {
                id: 'del-1',
                operation: 'delete',
                module: tasksModule,
                path: 'task',
                recordId: 'task-9',
                data: { title: 'Cancel duplicate gym membership', state: 'open' },
                confidence: 1,
                evidence: { source: 'site', sourceId: 'm1', excerpt: 'Delete the gym task' },
              },
            },
          ],
        });
      }
      if (path.endsWith('/receipts')) {
        return json({
          receipts: [
            {
              schemaVersion: 1,
              operationId: 'op-del-receipt-1',
              operation: 'delete',
              module: tasksModule,
              path: 'task',
              recordId: 'task-8',
              before: { title: 'Old dentist appointment', state: 'open' },
              after: null,
              evidence: { source: 'site', sourceId: 'm0', excerpt: 'Remove old dentist item' },
              createdAt: date,
            },
          ],
        });
      }
      if (path.endsWith('/jobs') && method === 'GET') return json({ jobs: [] });
      return route.fallback();
    },
  );

  await mockBackgroundApi(page, records, {
    answer: 'Here is your spending breakdown chart and exported CSV.',
    assistantAttachments: [
      { recordId: 'chart-png-1', filename: 'spend-chart.png', mimeType: 'image/png', size: 68 },
      { recordId: 'export-csv-1', filename: 'spend-summary.csv', mimeType: 'text/csv', size: 24 },
    ],
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Chart my spending and export CSV');
  await page.getByRole('button', { name: 'Send message' }).click();

  const assistant = page.locator('.message-assistant').first();
  await expect(assistant.locator('.message-attachment-image-inline')).toBeVisible();
  await expect(assistant.getByRole('button', { name: 'Download spend-chart.png' })).toBeVisible();
  await expect(assistant.getByRole('button', { name: 'Download spend-summary.csv' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('shows Delete review card without Edit and Deleted receipt with Restore record in Inbox', async ({ page }) => {
  await mockBrowserData(page, { connected: true });
  const records: Record<string, any[]> = { conversation: [], message: [], run: [], memory: [] };
  const tasksModule = 'https://enbox.id/modules/tasks/v1';
  const taskDetail = {
    id: 'tasks',
    label: 'Tasks',
    description: 'Tasks and to-dos.',
    protocol: tasksModule,
    source: 'catalog',
    authorized: true,
    writable: true,
    installed: true,
    paths: [
      {
        path: 'task',
        type: 'task',
        dataFormats: ['application/json'],
        encrypted: true,
        immutable: false,
        role: false,
        roles: [],
        rules: {},
        supported: true,
        schema: {
          type: 'object',
          properties: { title: { type: 'string', title: 'Title' }, state: { type: 'string', title: 'Status' } },
        },
      },
    ],
    definition: {
      module: tasksModule,
      types: { task: { dataFormats: ['application/json'], encryptionRequired: true } },
      structure: { task: {} },
    },
    schemas: {},
  };

  await mockStandardApiRoutes(page, records, {
    status: { model: 'test/provider-model', serverDwnAccess: false },
    onRoute: async ({ path, method, json }) => {
      if (path === '/__dwn-test/protocols') {
        await json({ protocols: [taskDetail] });
        return true;
      }
      if (path === '/__dwn-test/protocols/tasks') {
        await json({ protocol: taskDetail });
        return true;
      }
      if (path === '/api/background/session') {
        await json({ ready: true, modules: [tasksModule] });
        return true;
      }
      if (path === '/api/background/jobs' && method === 'GET') {
        await json({
          jobs: [
            {
              id: 'job-del-1',
              kind: 'assistant.turn',
              title: 'Continue conversation',
              status: 'waiting_review',
              stage: 'waiting_review',
              attempts: 1,
              maxAttempts: 3,
              createdAt: date,
              updatedAt: date,
              nextAttemptAt: date,
              result: { reviewId: 'capture-del-1', reviewIds: ['capture-del-1'] },
            },
          ],
        });
        return true;
      }
      if (path === '/api/background/reviews' && method === 'GET') {
        await json({
          reviews: [
            {
              id: 'rev-del-rec-1',
              reviewId: 'capture-del-1',
              jobId: 'job-del-1',
              status: 'pending',
              reason: 'Confirm before removing this record from your Enbox Node.',
              createdAt: date,
              updatedAt: date,
              candidate: {
                id: 'del-1',
                operation: 'delete',
                module: tasksModule,
                path: 'task',
                recordId: 'task-9',
                data: { title: 'Cancel duplicate gym membership', state: 'open' },
                confidence: 1,
                evidence: { source: 'site', sourceId: 'm1', excerpt: 'Delete the gym task' },
              },
            },
          ],
        });
        return true;
      }
      if (path === '/api/background/receipts') {
        await json({
          receipts: [
            {
              schemaVersion: 1,
              operationId: 'op-del-receipt-1',
              operation: 'delete',
              module: tasksModule,
              path: 'task',
              recordId: 'task-8',
              before: { title: 'Old dentist appointment', state: 'open' },
              after: null,
              evidence: { source: 'site', sourceId: 'm0', excerpt: 'Remove old dentist item' },
              createdAt: date,
            },
          ],
        });
        return true;
      }
      if (path === '/api/background/apps') {
        await json({ apps: [] });
        return true;
      }
      if (path === '/api/background/events') {
        await json({ events: [], cursor: 0 });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ method, path, json }) => {
      await json({ error: `Unmocked ${method} ${path}` }, 404);
    },
  });

  await page.goto('/?view=activity');
  const deleteCard = page.locator('article.review-request');
  await expect(deleteCard).toContainText('Delete this task from Tasks');
  await expect(deleteCard).toContainText('Confirm before removing — you can restore it from Inbox if needed.');
  await expect(deleteCard.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();
  await expect(deleteCard.getByRole('button', { name: /Edit/ })).toHaveCount(0);
  await expect(deleteCard.locator('input[type="checkbox"]')).toHaveCount(0);

  await page.locator('summary', { hasText: /Recently saved/ }).click();
  await expect(page.getByText('Old dentist appointment')).toBeVisible();
  await expect(page.getByText(/Removed/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('delete conversation modal shows busy state, surfaces failure cleanly, and closes + resets chat on completion', async ({
  page,
}) => {
  await mockApi(page);
  let deleteAttempt = 0;
  let releaseSecondDelete!: () => void;
  const holdSecondDelete = new Promise<void>(resolve => {
    releaseSecondDelete = resolve;
  });

  await page.route('**/__dwn-test/conversations/*', async route => {
    if (route.request().method() !== 'DELETE') {
      await route.fallback();
      return;
    }
    deleteAttempt += 1;
    if (deleteAttempt === 1) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Remote DWN delete timed out.' }),
      });
      return;
    }
    await holdSecondDelete;
    await route.fallback();
  });

  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Plan to delete');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');

  await openNavigation(page);
  await page.locator('.conversation-delete').first().click();

  const dialog = page.getByRole('dialog', { name: 'Delete this conversation?' });
  await expect(dialog).toBeVisible();

  // First attempt fails: modal remains open with inline error and enabled controls so the user can retry.
  await dialog.getByRole('button', { name: 'Delete conversation', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('Remote DWN delete timed out.');
  await expect(dialog.getByRole('button', { name: 'Delete conversation', exact: true })).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Keep it', exact: true })).toBeEnabled();

  // Second attempt holds in flight: shows Deleting…, disables close/keep/delete buttons, blocks Escape.
  await dialog.getByRole('button', { name: 'Delete conversation', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Deleting…', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Keep it', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Close dialog', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();

  // Resolve completion: modal closes, conversation is removed from sidebar, and active chat resets cleanly.
  releaseSecondDelete();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.locator('.conversation-row')).toHaveCount(0);
});

test('preserves saved message attachments across Regenerate and Edit', async ({ page }) => {
  const mock = await mockApi(page);
  const convId = 'conv-regen-attach-1';
  const savedAttachment = {
    recordId: 'att_saved_shot_1',
    filename: 'shot1.png',
    mimeType: 'image/png',
    size: 1024,
    sha256: 'a'.repeat(64),
    analysis: { status: 'ready', text: 'XYZ qty=210; BRK.B qty=50' },
  };
  mock.records.conversation.push({
    id: convId,
    logicalId: 'conv-regen-attach-key-1',
    title: 'Portfolio screenshots',
    createdAt: date,
    updatedAt: date,
  });
  mock.records.message.push(
    {
      id: 'msg-user-attach-1',
      logicalId: 'log-user-attach-1',
      conversationId: convId,
      role: 'user',
      content: 'Save all holdings from this screenshot',
      attachments: [savedAttachment],
      createdAt: date,
    },
    {
      id: 'msg-assistant-attach-1',
      logicalId: 'log-assistant-attach-1',
      conversationId: convId,
      role: 'assistant',
      content: 'Initial response.',
      createdAt: '2026-11-05T10:01:00.000Z',
    },
  );

  await page.goto(`/?conversation=${convId}`);
  await expect(page.locator('.message-assistant')).toContainText('Initial response.');
  await expect(page.locator('.message-user')).toContainText('shot1.png');

  await page.getByRole('button', { name: 'Regenerate', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('clear plan');

  const regenPost = mock.requests.filter(r => r.path === '/api/background/jobs' && r.method === 'POST').at(-1);
  expect(regenPost?.body?.input?.text).toBe('Save all holdings from this screenshot');
  expect(regenPost?.body?.input?.attachments).toHaveLength(1);
  expect(regenPost?.body?.input?.attachments?.[0]).toMatchObject({
    recordId: 'att_saved_shot_1',
    filename: 'shot1.png',
    mimeType: 'image/png',
  });

  await page.locator('.message-user').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Edit message').fill('Save XYZ and BRK.B from this screenshot');
  await page.getByRole('button', { name: 'Save & send', exact: true }).click();
  await expect(page.getByLabel('Edit message')).toHaveCount(0);
  await expect(page.locator('.message-user')).toContainText('Save XYZ and BRK.B');
  await expect
    .poll(() => mock.requests.filter(r => r.path === '/api/background/jobs' && r.method === 'POST').length)
    .toBe(2);

  const editPost = mock.requests.filter(r => r.path === '/api/background/jobs' && r.method === 'POST').at(-1);
  expect(editPost?.body?.input?.text).toBe('Save XYZ and BRK.B from this screenshot');
  expect(editPost?.body?.input?.attachments).toHaveLength(1);
  expect(editPost?.body?.input?.attachments?.[0]).toMatchObject({
    recordId: 'att_saved_shot_1',
    filename: 'shot1.png',
  });
});
