import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { expectNoHorizontalOverflow, mockStandardApiRoutes, openNavigation } from './background-api-mock';
import type { UsageResponse } from '@briand/shared/usage';

const owner = 'did:jwk:user';
const time = '2026-11-05T12:00:00.000Z';
const metric = (total: string | null) => ({ total, knownAttempts: 1, unknownAttempts: 1 });
const inputTokens = metric('120');
const outputTokens = metric('30');
const baseRow = {
  id: 'call-a',
  accountId: owner,
  startedAt: time,
  actualModel: 'actual/model' as string | null,
  requestedModel: 'requested/model',
  inputTokens: 120 as number | null,
  outputTokens: 30 as number | null,
};
async function fixture(page: Page, mismatched = false) {
  await mockBrowserData(page);
  const requests: URL[] = [];
  await mockStandardApiRoutes(
    page,
    {},
    {
      status: { ownerDid: owner },
      onRoute: async ({ url, json }) => {
        requests.push(url);
        if (url.pathname === '/api/usage') {
          const next = !!url.searchParams.get('cursor');
          const row = next
            ? { ...baseRow, id: 'call-b', actualModel: null, inputTokens: null, outputTokens: null }
            : baseRow;
          const result: UsageResponse = {
            accountId: mismatched ? 'did:jwk:another-account' : owner,
            trackingOnly: true,
            summary: {
              from: url.searchParams.get('from'),
              to: url.searchParams.get('to'),
              inputTokens,
              outputTokens,
              byModel: [
                {
                  actualModel: mismatched ? 'private/other-account-model' : 'actual/model',
                  inputTokens,
                  outputTokens,
                },
              ],
            },
            entries: [row],
            nextCursor: next ? null : '10',
          };
          await json(result);
          return true;
        }
        return false;
      },
      onUnmatched: async ({ json }) => {
        await json({ error: 'Unexpected request' }, 500);
      },
    },
  );
  return requests;
}
async function openUsage(page: Page) {
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Settings and identity' }).click();
}

test('shows own-account reported usage, unknown values, raw statistics and loaded-page export', async ({ page }) => {
  const requests = await fixture(page);
  await openUsage(page);
  const panel = page.getByRole('region', { name: 'AI activity' });
  await expect(panel.getByRole('heading', { name: 'AI activity', exact: true })).toBeVisible();
  await expect(panel.locator('.usage-metric').filter({ hasText: 'Input tokens' })).toContainText('120');
  await expect(panel.locator('.usage-metric').filter({ hasText: 'Output tokens' })).toContainText('30');
  await expect(panel).not.toContainText('Cached input');
  await expect(panel).not.toContainText('Reported by provider');
  await expect(panel).not.toContainText('safety');
  await panel.getByRole('button', { name: 'Load more calls', exact: true }).click();
  await expect(panel.locator('.usage-entry')).toHaveCount(2);
  const downloadPromise = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Download loaded JSON', exact: true }).click();
  const download = await downloadPromise;
  const stream = await download.createReadStream();
  let content = '';
  for await (const chunk of stream!) content += chunk.toString();
  const exported = JSON.parse(content);
  expect(exported.exportScope).toBe('Loaded entries only');
  expect(exported.entries).toHaveLength(2);
  expect(exported.entries[1].inputTokens).toBeNull();
  expect(JSON.stringify(exported)).not.toContain('providerStats');
  expect(exported.trackingOnly).toBe(true);
  expect(requests.some(url => url.pathname === '/api/inference' || url.pathname === '/api/inference/memory')).toBe(
    false,
  );
  expect(requests.filter(url => url.pathname === '/api/usage').every(url => !url.searchParams.has('accountId'))).toBe(
    true,
  );
  await expectNoHorizontalOverflow(page);
});

test('does not render or export a usage response for a different account', async ({ page }) => {
  await fixture(page, true);
  await openUsage(page);
  const panel = page.getByRole('region', { name: 'AI activity' });
  await expect(panel.getByRole('alert')).toContainText('does not match the connected account');
  await expect(panel).not.toContainText('private/other-account-model');
  await expect(panel.locator('.usage-entry')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Download loaded JSON' })).toHaveCount(0);
});
