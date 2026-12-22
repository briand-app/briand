import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import type { UsageEntry, UsageResponse, UsageTotals } from '@briand/shared/usage';
const owner = 'did:jwk:user';
const time = '2026-11-05T12:00:00.000Z';
const metric = (total: string | null, knownAttempts = 1, unknownAttempts = 1) => ({
  total,
  knownAttempts,
  unknownAttempts,
});
const totals: UsageTotals = {
  attempts: 2,
  inputTokens: metric('120'),
  outputTokens: metric('30'),
  cachedInputTokens: metric('80'),
  nonCachedInputTokens: metric('40'),
  reasoningTokens: metric('12'),
  providerReportedCost: metric('0.000000123456789'),
  statuses: { completed: 1, unknown: 1, pending: 0, failed: 0, cancelled: 0 },
};
const entry: UsageEntry = {
  id: 'call-a',
  accountId: owner,
  operationId: 'operation-a',
  purpose: 'answer',
  requestedModel: 'requested/model',
  actualModel: 'actual/model',
  provider: 'openrouter',
  streaming: true,
  startedAt: time,
  receivedAt: time,
  finishedAt: time,
  status: 'completed',
  generationId: 'generation-a',
  duplicateOf: null,
  usage: {
    prompt_tokens: 120,
    completion_tokens: 30,
    prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 8 },
  },
  providerStats: { provider_name: 'Groq', generation_time: 300, native_finish_reason: 'stop' },
  reportedCostDecimal: '0.000000123456789',
  costSource: 'reported-decimal',
  inputTokens: 120,
  outputTokens: 30,
  cachedInputTokens: 80,
  nonCachedInputTokens: 40,
  reasoningTokens: 12,
  httpStatus: 200,
  reconciliation: 'reconciled',
  reconcileAttempts: 0,
  lastReconcileError: null,
};
async function fixture(page: Page, mismatched = false) {
  await mockBrowserData(page);
  const requests: URL[] = [];
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const url = new URL(route.request().url());
      requests.push(url);
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      if (url.pathname === '/api/status')
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: owner,
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      if (url.pathname === '/api/usage') {
        const next = !!url.searchParams.get('cursor');
        const row = next
          ? {
              ...entry,
              id: 'call-b',
              generationId: null,
              status: 'unknown' as const,
              actualModel: null,
              usage: null,
              providerStats: null,
              reportedCostDecimal: null,
              inputTokens: null,
              outputTokens: null,
              cachedInputTokens: null,
              nonCachedInputTokens: null,
              reasoningTokens: null,
            }
          : entry;
        const result: UsageResponse = {
          accountId: mismatched ? 'did:jwk:another-account' : owner,
          trackingOnly: true,
          summary: {
            from: url.searchParams.get('from'),
            to: url.searchParams.get('to'),
            inputTokens: totals.inputTokens,
            outputTokens: totals.outputTokens,
            byModel: [
              {
                actualModel: mismatched ? 'private/other-account-model' : 'actual/model',
                inputTokens: totals.inputTokens,
                outputTokens: totals.outputTokens,
              },
            ],
          },
          entries: [
            {
              id: row.id,
              accountId: row.accountId,
              startedAt: row.startedAt,
              actualModel: row.actualModel,
              requestedModel: row.requestedModel,
              inputTokens: row.inputTokens,
              outputTokens: row.outputTokens,
            },
          ],
          nextCursor: next ? null : '10',
        };
        return json(result);
      }
      if (url.pathname === '/__dwn-test/conversations') return json({ conversations: [] });
      if (url.pathname === '/__dwn-test/memories') return json({ memories: [] });
      if (url.pathname.startsWith('/__dwn-test/records/')) return json({ records: [] });
      if (url.pathname === '/__dwn-test/protocols') return json({ protocols: [] });
      if (url.pathname === '/__dwn-test/sync') return json({ remaining: 0 });
      return json({ error: 'Unexpected request' }, 500);
    },
  );
  return requests;
}
async function openUsage(page: Page) {
  await page.goto('/');
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
  if (await menu.isVisible()) await menu.click();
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
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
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
