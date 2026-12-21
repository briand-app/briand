import { test, expect } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi } from './background-api-mock';

test('a new wallet starts with chat and data without a worker setup wizard', async ({ page }) => {
  await mockBrowserData(page, { connected: true });
  const requests: Array<{ path: string; method: string; body: any }> = [];
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request(),
        path = new URL(request.url()).pathname;
      requests.push({ path, method: request.method(), body: request.postDataJSON() });
      const json = (value: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
      if (path === '/api/status')
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      if (path === '/api/connectors')
        return json({ connectors: [], serverProposals: [], preparedDrafts: [], backgroundSync: true });
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/__dwn-test/conversations') return json({ conversations: [] });
      if (path === '/__dwn-test/memories') return json({ memories: [] });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path.startsWith('/__dwn-test/records/')) return json({ records: [] });
      return json({ ok: true });
    },
  );
  await mockBackgroundApi(page, { conversation: [], message: [], memory: [], run: [] }, { requests });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeEnabled();
  expect(requests.some(request => request.path === '/api/fleet/workers' && request.method === 'POST')).toBe(false);
});
