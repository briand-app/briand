import { test, expect, type Page } from '@playwright/test';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { mockBrowserData } from './browser-data-mock';
import { mockStandardApiRoutes } from './background-api-mock';

const ts = '2026-11-11T12:00:00.000Z';

async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('ConnectorPanel enrolls a tool via Enbox Wallet fragment URI and SAS verification symbols', async ({ page }) => {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [],
  };

  const connectors: any[] = [
    {
      entryId: 'conn-claude-verified',
      ownerDid: 'did:jwk:user',
      parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
      spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      clientId: 'cimd-claude.ai-11223344',
      displayName: 'Claude',
      verifiedOrigin: 'https://claude.ai',
      allowedProtocols: [BRIAND_PROTOCOL_URI, 'https://enbox.id/protocols/home-inventory/v1'],
      allowedMemoryScopes: ['decision', 'preference', 'fact'],
      grantGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: ts,
      updatedAt: ts,
    },
  ];

  const enrollEvents: Array<{ step: string; payload: any }> = [];
  let enrollStatusCalls = 0;

  await mockStandardApiRoutes(page, records, {
    onRoute: async ({ path, method, body, json }) => {
      if (path === '/api/connectors' && method === 'GET') {
        await json({ connectors });
        return true;
      }
      if (path === '/api/connectors/enroll/start' && method === 'POST') {
        enrollEvents.push({ step: 'start', payload: body });
        await json(
          {
            transactionId: 'tx-wallet-enroll-1',
            walletUri:
              'https://enbox-wallet.pages.dev/connect#request_uri=https%3A%2F%2Fenbox.id%2Fwallet%2Fconnect%2Fauthorize%2Fhandle-1.jwt&encryption_key=encKeyBase64Url123',
            requestUri: 'https://enbox.id/wallet/connect/authorize/handle-1.jwt',
            expiresAt: '2099-01-01T00:00:00Z',
          },
          201,
        );
        return true;
      }
      if (path === '/api/connectors/enroll/tx-wallet-enroll-1/status' && method === 'GET') {
        enrollStatusCalls += 1;
        await json({
          transactionId: 'tx-wallet-enroll-1',
          status: enrollStatusCalls >= 2 ? 'callback_received' : 'awaiting_wallet',
          hasWalletResponse: enrollStatusCalls >= 2,
          verificationSymbols: [
            { id: 0, emoji: '🦊', label: 'Fox' },
            { id: 1, emoji: '🚀', label: 'Rocket' },
            { id: 2, emoji: '🎸', label: 'Guitar' },
          ],
          expiresAt: '2099-01-01T00:00:00Z',
        });
        return true;
      }
      if (path === '/api/connectors/enroll/verify' && method === 'POST') {
        enrollEvents.push({ step: 'verify', payload: body });
        if (body.transactionId !== 'tx-wallet-enroll-1') {
          await json({ error: 'Unknown wallet transaction.' }, 404);
          return true;
        }
        const enrolled = {
          entryId: 'conn-codex-cli',
          ownerDid: 'did:jwk:user',
          parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/codex-cli',
          clientId: 'codex-cli',
          displayName: 'Codex CLI',
          allowedProtocols: [BRIAND_PROTOCOL_URI],
          allowedMemoryScopes: ['decision', 'preference', 'fact', 'session'],
          grantGeneration: 1,
          defaultTtlSeconds: 300,
          createdAt: ts,
          updatedAt: ts,
        };
        connectors.unshift(enrolled);
        await json({ connector: enrolled });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ method, path, json }) => {
      await json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  });

  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  // Enroll a new external tool via Enbox Wallet fragment URI + SAS 3-symbol verification
  await panel.getByRole('button', { name: 'Approve new tool with Enbox Wallet' }).click();
  await panel.getByLabel('Tool client ID').fill('codex-cli');
  await panel.getByLabel('Tool display name').fill('Codex CLI');
  await panel.getByRole('button', { name: 'Start wallet approval' }).click();

  const walletLink = panel.getByRole('link', { name: 'Open Enbox Wallet' });
  await expect(walletLink).toBeVisible();
  const href = await walletLink.getAttribute('href');
  expect(href).toContain('#request_uri=');
  expect(href).toContain('encryption_key=');
  expect(href).not.toContain('?request_uri=');

  const symbolsList = panel.getByRole('list', { name: 'Verification symbols' });
  await expect(symbolsList).toBeVisible();
  await expect(symbolsList).toContainText('Fox');
  await expect(symbolsList).toContainText('Rocket');
  await expect(symbolsList).toContainText('Guitar');

  const codexCard = panel.getByTestId('connector-card-codex-cli');
  await expect(codexCard).toBeVisible();
  await expect(codexCard).toContainText('Codex CLI');
  expect(enrollEvents).toMatchObject([
    { step: 'start', payload: { clientId: 'codex-cli', displayName: 'Codex CLI' } },
    { step: 'verify', payload: { transactionId: 'tx-wallet-enroll-1' } },
  ]);
});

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
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          workloadKind: 'connector',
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
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/dcr-unverified',
          workloadKind: 'connector',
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
    onRoute: async ({ path, json }) => {
      if (path === '/api/background/session') {
        await json({ ready: true, modules: [] });
        return true;
      }
      if (path === '/api/background/jobs') {
        await json({ jobs: [] });
        return true;
      }
      if (path === '/api/background/reviews') {
        await json({ reviews: [] });
        return true;
      }
      if (path === '/api/background/receipts') {
        await json({ receipts: [] });
        return true;
      }
      if (path === '/api/background/briefings') {
        await json({ briefings: [], unreadCount: 0 });
        return true;
      }
      return false;
    },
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
