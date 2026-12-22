import { test, expect } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';

test('failed gateway authentication prevents connector and fleet requests', async ({ page }) => {
  await mockBrowserData(page);
  await page.route('**/src/inference-auth.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
export const ensureGatewaySession=async()=>{throw new Error('Wallet permission check is unavailable.');};
export const ensureInferenceSession=ensureGatewaySession;
export const retrySignInNow=()=>{};
`,
    }),
  );
  const protectedRequests: string[] = [];
  await page.route('**/api/**', route => {
    protectedRequests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 401, json: { error: 'Unauthenticated request must not be sent.' } });
  });
  await page.route('**/auth-regression', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Authentication regression</title>' }),
  );
  await page.goto('/auth-regression');
  const results = await page.evaluate(
    async ([approvalModule, workersModule]) => {
      const { gatewayApi } = await import(approvalModule);
      const { browserWorkers } = await import(workersModule);
      return Promise.allSettled([
        gatewayApi('/connectors'),
        gatewayApi('/connectors/enroll', { method: 'POST', body: '{}' }),
        browserWorkers.listPendingProposals(),
      ]).then(values =>
        values.map(value => (value.status === 'rejected' ? value.reason.message : 'unexpected success')),
      );
    },
    ['/src/approval-service.ts', '/src/workers-client.ts'],
  );
  expect(results).toEqual(Array(3).fill('Wallet permission check is unavailable.'));
  expect(protectedRequests).toEqual([]);
});
