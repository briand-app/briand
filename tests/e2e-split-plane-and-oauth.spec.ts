import { test, expect } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockStandardApiRoutes, openNavigation } from './background-api-mock';

const ts = '2026-11-11T12:00:00.000Z';

test('Inbox surfaces browser-synced unreviewed memories in Needs your review and clears them on confirm/dismiss', async ({
  page,
}) => {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [
      {
        id: 'mem-conn-1',
        content: 'Standardize API pagination cursors on opaque base64url tokens.',
        category: 'decision',
        kind: 'decision',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          actorId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          originClass: 'agent',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          recordedAt: ts,
        },
        createdAt: ts,
        updatedAt: ts,
      },
      {
        id: 'mem-conn-2',
        content: 'Discard unverified note from untrusted tool.',
        category: 'fact',
        kind: 'fact',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          actorId: 'spiffe://enbox.id/owner/abc123/connector/dcr-unverified',
          originClass: 'agent',
          displayName: 'Custom Tool',
          recordedAt: ts,
        },
        createdAt: ts,
        updatedAt: ts,
      },
    ],
  };

  await mockStandardApiRoutes(page, records, {
    background: {},
    onUnmatched: async ({ method, path, json }) => {
      await json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  });

  await page.goto('/');
  await openNavigation(page);

  await page
    .locator('.sidebar')
    .getByRole('button', { name: /^Inbox/ })
    .click();

  const inbox = page.getByRole('region', { name: 'Background activity' });
  await expect(inbox).toBeVisible();
  await expect(inbox.getByRole('heading', { name: 'Needs your review' })).toBeVisible();

  const confirmCard = inbox.locator('article.capture-review-card', {
    hasText: 'Standardize API pagination cursors on opaque base64url tokens.',
  });
  await expect(confirmCard).toBeVisible();
  await confirmCard.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirmCard).toHaveCount(0);
  expect(records.memory.find(m => m.id === 'mem-conn-1')?.status).toBe('confirmed');

  const dismissCard = inbox.locator('article.capture-review-card', {
    hasText: 'Discard unverified note from untrusted tool.',
  });
  await expect(dismissCard).toBeVisible();
  await dismissCard.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismissCard).toHaveCount(0);
  expect(records.memory.find(m => m.id === 'mem-conn-2')?.status).toBe('hidden');

  await expect(inbox).toContainText('You’re all caught up.');
});
