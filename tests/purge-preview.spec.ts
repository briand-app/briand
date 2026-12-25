import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockStandardApiRoutes, openNavigation } from './background-api-mock';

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

  await mockStandardApiRoutes(page, records, {
    background: {
      dream: { config: { mode: 'off' }, backgroundConnected: true },
      onForget: body => forgetCalls.push(body),
    },
    onUnmatched: async ({ method, path, json }) => {
      await json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  });

  return { records, forgetCalls };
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
  expect(Object.keys(mock.forgetCalls[0]).sort()).toEqual(['recordIds']);
  expect(mock.forgetCalls[0].recordIds.sort()).toEqual(['claim-c1', 'derived-d1']);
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
