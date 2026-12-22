import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';

const TASKS_URI = 'https://enbox.id/modules/tasks/v1';

async function setupCitationMock(page: Page, options: { connected: boolean }) {
  await mockBrowserData(page, { connected: options.connected, bitemporal: true });

  const conversations = [
    { id: 'conv-1', title: 'Architecture Review', updatedAt: '2026-12-18T10:00:00.000Z' },
    { id: 'conv-2', title: 'Holiday Planning', updatedAt: '2026-12-18T09:00:00.000Z' },
  ];
  const messages = [
    {
      id: 'msg-1',
      conversationId: 'conv-1',
      role: 'user',
      content: 'Let us review the storage engine.',
      createdAt: '2026-12-18T10:00:00.000Z',
    },
    {
      id: 'msg-2',
      conversationId: 'conv-1',
      role: 'assistant',
      content: 'We chose SQLite WAL mode for local durability.',
      createdAt: '2026-12-18T10:01:00.000Z',
    },
    {
      id: 'msg-3',
      conversationId: 'conv-2',
      role: 'user',
      content: 'Book flights to Lisbon.',
      createdAt: '2026-12-18T09:00:00.000Z',
    },
  ];
  const memories = [
    {
      id: 'mem-decision-1',
      content: 'Use SQLite WAL mode for local state durability.',
      category: 'project',
      kind: 'decision',
      status: 'confirmed',
      slotKey: 'project:storage',
      originClass: 'user',
      updatedAt: '2026-12-18T10:05:00.000Z',
    },
    {
      id: 'mem-old-1',
      content: 'Use JSON flat files for local state.',
      category: 'project',
      kind: 'decision',
      status: 'superseded',
      slotKey: 'project:storage',
      supersededById: 'mem-decision-1',
      originClass: 'user',
      updatedAt: '2026-12-17T10:00:00.000Z',
    },
  ];
  const taskRecords = [
    {
      id: 'task-1',
      contextId: 'task-1',
      updatedAt: '2026-12-18T08:00:00.000Z',
      data: { title: 'Prepare release notes', state: 'todo' },
    },
    {
      id: 'task-2',
      contextId: 'task-2',
      updatedAt: '2026-12-18T08:30:00.000Z',
      data: { title: 'Verify backup encryption', state: 'todo' },
    },
  ];

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request();
      const parsed = new URL(req.url());
      const path = parsed.pathname;
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

      const tasksProtocol = {
        id: 'tasks',
        protocol: TASKS_URI,
        label: 'Tasks',
        description: 'Personal tasks and to-dos.',
        authorized: true,
        installed: true,
        source: 'catalog',
        definition: {
          module: TASKS_URI,
          published: false,
          types: {
            task: {
              schema: 'https://enbox.id/schemas/task/v1',
              dataFormats: ['application/json'],
              encryptionRequired: true,
            },
          },
          structure: { task: {} },
        },
        schemas: {
          'https://enbox.id/schemas/task/v1': {
            type: 'object',
            properties: { title: { type: 'string' }, state: { type: 'string' } },
            required: ['title'],
          },
        },
        paths: [
          {
            path: 'task',
            supported: true,
            encrypted: true,
            dataFormats: ['application/json'],
            schemaUri: 'https://enbox.id/schemas/task/v1',
            schema: {
              type: 'object',
              properties: { title: { type: 'string' }, state: { type: 'string' } },
              required: ['title'],
            },
          },
        ],
      };

      if (path === '/api/status') {
        return json({ authenticated: true, ownerDid: 'did:jwk:user', inferenceReady: true });
      }
      if (path === '/api/background/jobs') return json({ jobs: [] });
      if (path === '/api/background/reviews') return json({ reviews: [] });
      if (path === '/api/background/policies') return json({ policies: [] });
      if (path === '/api/background/memory/dream') {
        return json({
          schedule: null,
          config: { enabled: false },
          state: null,
          activeJob: null,
          journals: [],
          backgroundConnected: false,
        });
      }
      if (path === '/api/connectors') return json({ connectors: [], unreviewedProposals: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path === '/__dwn-test/wallet/connect') return json({ ok: true });
      if (path === '/__dwn-test/records/conversation') return json({ records: conversations });
      if (path === '/__dwn-test/records/message') return json({ records: messages });
      if (path === '/__dwn-test/records/memory') return json({ records: memories });
      if (path === '/__dwn-test/records/run') return json({ records: [] });
      if (path === '/__dwn-test/records/trace') return json({ records: [] });
      if (path === '/__dwn-test/records/feedback') return json({ records: [] });
      if (path === '/__dwn-test/records/purge') return json({ records: [] });
      if (path === '/__dwn-test/conversations') return json({ conversations });
      const convMsgs = /^\/__dwn-test\/conversations\/([^/]+)\/messages$/.exec(path);
      if (convMsgs) {
        return json({ messages: messages.filter(m => m.conversationId === convMsgs[1]) });
      }
      const convRuns = /^\/__dwn-test\/conversations\/([^/]+)\/runs$/.exec(path);
      if (convRuns) return json({ runs: [] });
      if (path === '/__dwn-test/memories') return json({ memories });
      if (path === '/__dwn-test/protocols') {
        return json({ protocols: [tasksProtocol] });
      }
      if (path === '/__dwn-test/protocols/tasks') {
        return json({ protocol: tasksProtocol });
      }
      if (path === '/__dwn-test/protocols/tasks/records') {
        return json({ records: taskRecords });
      }
      return json({ ok: true });
    },
  );
}

test('Plan 11: signed-out deep link holds memory citation through sign-in and first sync without reload', async ({
  page,
}) => {
  await setupCitationMock(page, { connected: false });
  await page.goto('/?view=memory&memory=mem-decision-1');

  // Signed-out user clicks Connect -> resolves cited decision immediately after first sync without reload
  await page
    .getByRole('button', { name: /Connect wallet/i })
    .first()
    .click();
  const citedMemory = page.locator('[data-memory-id="mem-decision-1"]');
  await expect(citedMemory).toBeVisible();
  await expect(citedMemory).toHaveAttribute('data-cited', 'true');
  await expect(citedMemory).toContainText('Use SQLite WAL mode for local state durability.');
});

test('Plan 11: superseded revision link shows changed-revision notice and forgotten memory shows unavailable without excerpt', async ({
  page,
}) => {
  await setupCitationMock(page, { connected: true });

  // Superseded revision link opens past versions and offers jump to active revision
  await page.goto('/?view=memory&memory=mem-old-1');
  await expect(page.getByTestId('citation-revision-changed')).toBeVisible();
  const oldCard = page.locator('[data-memory-id="mem-old-1"]');
  await expect(oldCard).toBeVisible();
  await expect(oldCard).toHaveAttribute('data-cited', 'true');

  // Jump to current version moves focus & citation to active revision
  await page.getByRole('button', { name: /Jump to current version/i }).click();
  await expect(page.locator('[data-memory-id="mem-decision-1"]')).toHaveAttribute('data-cited', 'true');

  // Forgotten / missing memory reveals no excerpt and shows unavailable state
  await page.goto('/?view=memory&memory=mem-forgotten-999');
  await expect(page.getByTestId('citation-unavailable')).toBeVisible();
});

test('Plan 11: signed-out message citation opens thread and focuses exact passage; missing message shows unavailable; Back/Forward preserves selection', async ({
  page,
}) => {
  await setupCitationMock(page, { connected: true });

  // Open exact message citation
  await page.goto('/?conversation=conv-1&message=msg-2');
  const citedMsg = page.locator('[data-message-id="msg-2"]');
  await expect(citedMsg).toBeVisible();
  await expect(citedMsg).toHaveAttribute('data-cited', 'true');
  await expect(citedMsg).toContainText('We chose SQLite WAL mode for local durability.');
  await expect(citedMsg).toBeFocused();

  // Navigate to Memory view, then Back -> restores conv-1 + msg-2 selection
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
  await page.getByRole('button', { name: 'Memory' }).click();
  await expect(page.getByRole('heading', { name: /Memory/i }).first()).toBeVisible();

  await page.goBack();
  await expect(page.locator('[data-message-id="msg-2"]')).toBeVisible();
  await expect(page.locator('[data-message-id="msg-2"]')).toHaveAttribute('data-cited', 'true');

  await page.goForward();
  await expect(page.getByRole('heading', { name: /Memory/i }).first()).toBeVisible();

  // Missing/deleted message reveals no excerpt and renders unavailable banner
  await page.goto('/?conversation=conv-1&message=msg-deleted-404');
  await expect(page.getByTestId('citation-unavailable')).toBeVisible();
});

test('Plan 11: data record deep link opens module and focuses exact record after sync', async ({ page }) => {
  await setupCitationMock(page, { connected: true });
  await page.goto(`/?view=data&module=${encodeURIComponent(TASKS_URI)}&record=task-2`);

  const citedRecord = page.locator('[data-record-id="task-2"]');
  await expect(citedRecord).toBeVisible();
  await expect(citedRecord).toHaveAttribute('data-cited', 'true');
  await expect(citedRecord).toContainText('Verify backup encryption');
  await expect(citedRecord).toBeFocused();
});
