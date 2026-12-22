import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';

const ts = '2026-11-09T12:00:00.000Z';

async function setupPurgeMock(page: Page) {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [
      {
        id: 'claim-c1',
        content: 'Bathroom remodel budget is $5,000.',
        category: 'project',
        kind: 'constraint',
        status: 'confirmed',
        originClass: 'user',
        slotKey: 'remodel:budget',
        updatedAt: ts,
      },
      {
        id: 'derived-d1',
        content: 'Spend at most $2,500 on vanity under the $5,000 budget.',
        category: 'project',
        kind: 'fact',
        status: 'unreviewed',
        originClass: 'user',
        evidence: [{ recordId: 'claim-c1', excerpt: 'Derived from $5,000 budget' }],
        updatedAt: ts,
      },
      {
        id: 'claim-c2-unrelated',
        content: 'Use matte porcelain floor tile in bathroom.',
        category: 'project',
        kind: 'decision',
        status: 'confirmed',
        originClass: 'user',
        slotKey: 'remodel:tile',
        supersedesId: 'claim-c1',
        updatedAt: ts,
      },
    ],
  };

  const forgetCalls: any[] = [];

  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      const body = req.postDataJSON();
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
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [] });
      if (path === '/api/background/session') return json({ ready: true, modules: [] });
      if (path === '/api/background/jobs') return json({ jobs: [] });
      if (path === '/api/background/reviews') return json({ reviews: [] });
      if (path === '/api/background/dream')
        return json({
          schedule: null,
          config: { mode: 'off' },
          state: null,
          activeJob: null,
          journals: [],
          backgroundConnected: true,
        });
      if (path === '/api/background/forget' && method === 'POST') {
        forgetCalls.push(body);
        return json({
          ok: true,
          forgottenCount: Array.isArray(body?.recordIds) ? body.recordIds.length : 0,
          forgottenJobIds: [],
        });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = (records[type] ??= []);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const rec = { ...body.data, id: `${type}-${collection.length + 1}` };
          collection.push(rec);
          return json({ record: rec }, 201);
        }
        if (method === 'PATCH') {
          const rec = collection.find(item => item.id === id);
          if (rec) Object.assign(rec, body.changes);
          return json({ record: rec });
        }
      }
      if (path === '/__dwn-test/conversations' && method === 'GET') {
        return json({ conversations: records.conversation });
      }
      if (path === '/__dwn-test/memories' && method === 'GET') {
        return json({ memories: records.memory });
      }
      if (/^\/__dwn-test\/memories\/[^/]+$/.test(path) && method === 'DELETE') {
        const id = path.split('/').pop();
        records.memory = records.memory.filter(item => item.id !== id);
        return json({ ok: true });
      }
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      return json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  );

  return { records, forgetCalls };
}

async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('shows Clean Forget cascading impact preview, scrubs derived memories + background state, preserves superseding corrections, and blocks stale replica resurrection (AE6)', async ({
  page,
}) => {
  const mock = await setupPurgeMock(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Memory', exact: true }).click();

  const panel = page.getByRole('region', { name: 'Your memory' });
  await expect(panel.getByText('Spend at most $2,500 on vanity under the $5,000 budget.')).toBeVisible();
  await expect(panel.getByText('Use matte porcelain floor tile in bathroom.')).toBeVisible();

  // Reveal past version C1 ("Bathroom remodel budget is $5,000.") and click Forget on it
  await panel.getByRole('button', { name: /Show past changes \(1\)/ }).click();
  const pastSection = panel.getByLabel('Past versions');
  await expect(pastSection.getByText('Bathroom remodel budget is $5,000.')).toBeVisible();
  await pastSection.getByRole('button', { name: 'Forget', exact: true }).click();

  // Forget preview dialog shows derived memory impact
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Forget and remove related items' })).toBeVisible();
  await expect(dialog).toContainText('1 derived memory');
  await expect(dialog).toContainText('Spend at most $2,500 on vanity under the $5,000 budget.');

  // Confirm Forget permanently
  await dialog.getByRole('button', { name: /Forget permanently/ }).click();
  await expect(dialog).toHaveCount(0);

  // Derived memory D1 and C1 are gone, while superseding head C2 remains intact!
  await expect(panel.getByText('Spend at most $2,500 on vanity under the $5,000 budget.')).toHaveCount(0);
  await expect(panel.getByText('Use matte porcelain floor tile in bathroom.')).toBeVisible();
  expect(mock.forgetCalls).toHaveLength(1);
  expect(mock.forgetCalls[0].recordIds.sort()).toEqual(['claim-c1', 'derived-d1']);
  expect(mock.forgetCalls[0].memoryIds.sort()).toEqual(['claim-c1', 'derived-d1']);
  expect(mock.forgetCalls[0].targetType).toBe('memory');
  expect(mock.forgetCalls[0].targetId).toBe('claim-c1');
  expect(mock.records.purge).toHaveLength(1);

  // Simulate stale offline replica re-injecting `derived-d1` into raw DWN storage:
  // hashed purge tombstone keeps it suppressed on reload!
  mock.records.memory.push({
    id: 'derived-d1',
    content: 'Spend at most $2,500 on vanity under the $5,000 budget.',
    category: 'project',
    status: 'confirmed',
    updatedAt: ts,
  });
  await page.reload();
  await openNavigation(page);
  await page.getByRole('button', { name: 'Memory', exact: true }).click();
  await expect(panel.getByText('Use matte porcelain floor tile in bathroom.')).toBeVisible();
  await expect(panel.getByText('Spend at most $2,500 on vanity under the $5,000 budget.')).toHaveCount(0);
});
