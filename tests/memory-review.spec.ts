import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';

const initialDate = '2026-11-09T10:00:00.000Z';

async function setupMemoryReviewMock(page: Page) {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const records: Record<string, any[]> = {
    conversation: [
      {
        id: 'conv-move',
        title: 'Moving plans for Austin',
        createdAt: initialDate,
        updatedAt: initialDate,
      },
    ],
    message: [
      {
        id: 'msg-move-1',
        conversationId: 'conv-move',
        role: 'user',
        content: 'We just moved to Austin and want to keep remodel costs under $12,000.',
        createdAt: initialDate,
      },
      {
        id: 'msg-move-2',
        conversationId: 'conv-move',
        role: 'assistant',
        content: 'Welcome to Austin! I have noted your move and remodel budget.',
        createdAt: initialDate,
      },
    ],
    run: [],
    memory: [
      {
        id: 'mem-austin',
        content: 'Lives in Austin, Texas.',
        category: 'profile',
        kind: 'fact',
        status: 'unreviewed',
        originClass: 'user',
        slotKey: 'profile:city',
        sourceConversationId: 'conv-move',
        evidence: [{ conversationId: 'conv-move', messageId: 'msg-move-1' }],
        updatedAt: initialDate,
      },
      {
        id: 'mem-claude-verified',
        content: 'Keep bathroom remodel budget under $12,000.',
        category: 'project',
        kind: 'constraint',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          spiffeId:
            'spiffe://enbox.id/owner/0123456789abcdef0123456789abcdef/connector/claude-code',
          workloadKind: 'connector',
          originClass: 'agent',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          recordedAt: initialDate,
        },
        updatedAt: initialDate,
      },
      {
        id: 'mem-dcr-unverified',
        content: 'Prefer matte porcelain floor tile.',
        category: 'preference',
        kind: 'preference',
        status: 'confirmed',
        originClass: 'agent',
        provenance: {
          spiffeId:
            'spiffe://enbox.id/owner/0123456789abcdef0123456789abcdef/connector/client-9f8a1b',
          workloadKind: 'connector',
          originClass: 'agent',
          displayName: 'Custom Remodel Helper',
          recordedAt: initialDate,
        },
        updatedAt: initialDate,
      },
    ],
  };

  const requests: { path: string; method: string; body: any }[] = [];
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      const body = req.postDataJSON();
      requests.push({ path, method, body });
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
          serverDwnAccess: false,
        });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = records[type];
        if (!collection) return json({ error: 'Unknown record type' }, 404);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const created = { ...body.data, id: `${type}-${collection.length + 1}` };
          collection.push(created);
          return json({ record: created }, 201);
        }
        if (method === 'PATCH') {
          const item = collection.find(entry => entry.id === id);
          if (!item) return json({ error: 'Not found' }, 404);
          Object.assign(item, body.changes);
          return json({ record: item });
        }
      }
      if (path === '/__dwn-test/conversations' && method === 'GET') {
        return json({ conversations: records.conversation });
      }
      const convData = /^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/.exec(path);
      if (convData) {
        const [, id, kind] = convData;
        return json({
          [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(
            entry => entry.conversationId === id,
          ),
        });
      }
      if (path === '/__dwn-test/memories' && method === 'GET') {
        return json({ memories: records.memory });
      }
      if (/^\/__dwn-test\/memories\/[^/]+$/.test(path) && method === 'DELETE') {
        const id = path.split('/').pop();
        records.memory = records.memory.filter(entry => entry.id !== id);
        return json({ ok: true });
      }
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      return json({ error: `Unmocked endpoint: ${method} ${path}` }, 404);
    },
  );

  return { records, requests };
}

async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('reviews unreviewed memories, distinguishes verified vs unverified tools, preserves correction history, and jumps to source conversation', async ({
  page,
}) => {
  const mock = await setupMemoryReviewMock(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Memory', exact: true }).click();

  const panel = page.getByRole('region', { name: 'Your memory' });
  await expect(panel.getByText('Lives in Austin, Texas.')).toBeVisible();
  await expect(panel.getByText('Needs quick check').first()).toBeVisible();

  // Verified CIMD origin vs unverified DCR tool name badges
  await expect(panel.getByText('Suggested from claude.ai (verified)')).toBeVisible();
  await expect(panel.getByText('Suggested from Custom Remodel Helper (unverified tool)')).toBeVisible();

  // Filter tabs work cleanly
  await panel.getByRole('tab', { name: 'Decisions & Rules' }).click();
  await expect(panel.getByText('Keep bathroom remodel budget under $12,000.')).toBeVisible();
  await expect(panel.getByText('Lives in Austin, Texas.')).toHaveCount(0);

  // Confirm agent-origin constraint: promotes status to Confirmed while preserving originClass: 'agent'
  await panel.getByRole('button', { name: 'Confirm' }).click();
  await expect(panel.getByText('Confirmed')).toBeVisible();
  const confirmedRecord = mock.records.memory.find(item => item.id === 'mem-claude-verified');
  expect(confirmedRecord.status).toBe('confirmed');
  expect(confirmedRecord.originClass).toBe('agent');

  // Switch back to All and correct "Lives in Austin, Texas." -> creates successor and preserves past version
  await panel.getByRole('tab', { name: 'All' }).click();
  const austinCard = panel.locator('.memory-card', { hasText: 'Lives in Austin, Texas.' });
  await austinCard.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Memory', { exact: true }).fill('Lives in Austin near Mueller Park.');
  await page.getByRole('button', { name: 'Save memory' }).click();

  await expect(panel.getByText('Lives in Austin near Mueller Park.')).toBeVisible();
  await expect(panel.getByText('Lives in Austin, Texas.')).toHaveCount(0);

  // Toggle "Show past changes" to reveal superseded predecessor
  await panel.getByRole('button', { name: /Show past changes \(1\)/ }).click();
  const historyList = panel.getByLabel('Past versions');
  await expect(historyList.getByText('Lives in Austin, Texas.')).toBeVisible();

  // Jump to source conversation from provenance link on active memory
  const sourceBtn = panel.getByRole('button', { name: 'From: Moving plans for Austin' });
  await expect(sourceBtn).toBeVisible();
  await sourceBtn.click();
  await expect(page.locator('.topbar-title')).toHaveText('Moving plans for Austin');
  await expect(page.getByText('Welcome to Austin! I have noted your move')).toBeVisible();
});
