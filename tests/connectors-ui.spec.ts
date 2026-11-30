import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';

const ts = '2026-11-10T12:00:00.000Z';

async function setupConnectorsMock(page: Page) {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [
      {
        id: 'mem-conn-suggestion-1',
        content: 'Prefer Playwright role locators over brittle CSS selectors.',
        category: 'preference',
        kind: 'preference',
        status: 'unreviewed',
        originClass: 'agent',
        provenance: {
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          workloadKind: 'connector',
          originClass: 'agent',
          clientId: 'cimd-claude.ai-11223344',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          taintLabels: ['untrusted-external'],
          recordedAt: ts,
        },
        updatedAt: ts,
      },
    ],
  };

  const connectors: any[] = [
    {
      entryId: 'conn-verified-claude',
      ownerDid: 'did:jwk:user',
      parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
      spiffeId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
      clientId: 'cimd-claude.ai-11223344',
      displayName: 'Claude',
      verifiedOrigin: 'https://claude.ai',
      allowedProtocols: [
        'https://briand.app/modules/briand/v1',
        'https://enbox.id/protocols/home-inventory/v1',
      ],
      allowedMemoryScopes: ['decision', 'preference', 'session'],
      allowedCapabilities: ['inference', 'validator'],
      fidesPolicy: { allowWithPrivateDwnTaint: true, taintAdded: ['untrusted-external'] },
      grantGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: ts,
      updatedAt: ts,
    },
    {
      entryId: 'conn-dcr-spoof',
      ownerDid: 'did:jwk:user',
      parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
      spiffeId: 'spiffe://enbox.id/owner/abc123/connector/dcr-9988776655443322',
      clientId: 'dcr-9988776655443322',
      displayName: 'Claude Code',
      allowedProtocols: ['https://briand.app/modules/briand/v1'],
      allowedMemoryScopes: ['fact'],
      allowedCapabilities: ['inference'],
      fidesPolicy: { allowWithPrivateDwnTaint: true, taintAdded: ['untrusted-external'] },
      grantGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: ts,
      updatedAt: ts,
    },
  ];

  const revokedEntryIds: string[] = [];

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
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      if (path === '/api/connectors' && method === 'GET') {
        return json({
          connectors,
          unreviewedProposals: records.memory.filter(
            m => m.status === 'unreviewed' && m.originClass === 'agent',
          ),
        });
      }
      const revokeMatch = /^\/api\/connectors\/([^/]+)\/revoke$/.exec(path);
      if (revokeMatch && method === 'POST') {
        const entryId = decodeURIComponent(revokeMatch[1]);
        const target = connectors.find(c => c.entryId === entryId);
        if (!target) return json({ error: 'Not found' }, 404);
        target.grantGeneration += 1;
        target.revokedAt = new Date().toISOString();
        revokedEntryIds.push(entryId);
        return json({ connector: target });
      }
      return json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  );

  return { connectors, revokedEntryIds, records };
}

async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('Connected tools panel distinguishes verified CIMD domains from unverified DCR names, displays unreviewed suggestions, and revokes access in one click (AE8)', async ({
  page,
}) => {
  const mock = await setupConnectorsMock(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  // Verified CIMD client renders verified domain badge
  const verifiedCard = panel.getByTestId('connector-card-cimd-claude.ai-11223344');
  await expect(verifiedCard).toContainText('Claude');
  await expect(verifiedCard).toContainText('Verified domain: claude.ai');
  await expect(verifiedCard).toContainText('Decisions, Preferences, Session summaries');
  await expect(verifiedCard).toContainText('home inventory');

  // Unverified DCR client claiming "Claude Code" renders explicit unverified badge
  const unverifiedCard = panel.getByTestId('connector-card-dcr-9988776655443322');
  await expect(unverifiedCard).toContainText('Claude Code');
  await expect(unverifiedCard).toContainText('Unverified tool name (self-registered)');

  // Recent unreviewed suggestion from connected tool is visible and can be confirmed
  await expect(
    panel.getByText('Prefer Playwright role locators over brittle CSS selectors.'),
  ).toBeVisible();
  await expect(panel.getByText('Suggested from claude.ai (verified)')).toBeVisible();
  await panel.getByRole('button', { name: 'Confirm' }).click();
  await expect(
    panel.getByText(/Suggestions awaiting review/),
  ).toHaveCount(0);

  // One-click Revoke access on the unverified DCR connector
  await unverifiedCard.getByRole('button', { name: 'Revoke access' }).click();
  await expect(unverifiedCard).toContainText('Access revoked');
  expect(mock.revokedEntryIds).toEqual(['conn-dcr-spoof']);
});
