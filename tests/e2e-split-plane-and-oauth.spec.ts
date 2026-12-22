import { test, expect, type Page } from '@playwright/test';
import { ASSISTANT_PROTOCOL_URI } from '@briand/shared/protocol';
import { mockBrowserData } from './browser-data-mock';

const ts = '2026-11-11T12:00:00.000Z';

async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const menu = page.getByRole('button', { name: 'Open navigation' });
  if (await menu.isVisible()) await menu.click();
}

test('ConnectorPanel confirms & dismisses server-staged MCP proposals and enrolls a tool via Enbox Wallet PIN', async ({
  page,
}) => {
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
      allowedProtocols: [ASSISTANT_PROTOCOL_URI, 'https://enbox.id/protocols/home-inventory/v1'],
      allowedMemoryScopes: ['decision', 'preference', 'fact'],
      grantGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: ts,
      updatedAt: ts,
    },
  ];

  const serverProposals: any[] = [
    {
      proposalId: 'srv-prop-confirm-1',
      status: 'pending',
      memory: {
        id: 'mem-staged-confirm-1',
        content: 'Adopt per-user containers with bubblewrap isolation for workspace execution.',
        category: 'decision',
        kind: 'decision',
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
        createdAt: ts,
        updatedAt: ts,
      },
    },
    {
      proposalId: 'srv-prop-dismiss-2',
      status: 'pending',
      memory: {
        id: 'mem-staged-dismiss-2',
        content: 'Store plaintext private keys in shared gateway memory.',
        category: 'decision',
        kind: 'decision',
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
        createdAt: ts,
        updatedAt: ts,
      },
    },
  ];

  const proposalVerdicts: Array<{ proposalId: string; verdict: string; committedRecordId?: string }> = [];
  const enrollEvents: Array<{ step: string; payload: any }> = [];
  let enrollStatusCalls = 0;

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
          const rec = { ...body.data, id: `dwn-${type}-${collection.length + 1}` };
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
      if (path === '/__dwn-test/protocols' && method === 'GET') {
        return json({ protocols: [] });
      }

      if (path === '/api/connectors' && method === 'GET') {
        return json({
          connectors,
          serverProposals,
        });
      }

      const propVerdictMatch = /^\/api\/connectors\/proposals\/([^/]+)\/verdict$/.exec(path);
      if (propVerdictMatch && method === 'POST') {
        const proposalId = decodeURIComponent(propVerdictMatch[1]);
        proposalVerdicts.push({ proposalId, ...body });
        const target = serverProposals.find(p => p.proposalId === proposalId);
        if (target) target.status = body.verdict;
        return json({ proposal: target });
      }

      if (path === '/api/connectors/enroll/start' && method === 'POST') {
        enrollEvents.push({ step: 'start', payload: body });
        return json(
          {
            transactionId: 'tx-wallet-enroll-1',
            walletUri:
              'https://enbox-wallet.pages.dev/connect#request_uri=https%3A%2F%2Fenbox.id%2Fwallet%2Fconnect%2Fauthorize%2Fhandle-1.jwt&encryption_key=encKeyBase64Url123',
            requestUri: 'https://enbox.id/wallet/connect/authorize/handle-1.jwt',
            expiresAt: '2099-01-01T00:00:00Z',
          },
          201,
        );
      }

      if (path === '/api/connectors/enroll/tx-wallet-enroll-1/status' && method === 'GET') {
        enrollStatusCalls += 1;
        return json({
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
      }

      if (path === '/api/connectors/enroll/verify' && method === 'POST') {
        enrollEvents.push({ step: 'verify', payload: body });
        if (body.transactionId !== 'tx-wallet-enroll-1') {
          return json({ error: 'Unknown wallet transaction.' }, 404);
        }
        const enrolled = {
          entryId: 'conn-codex-cli',
          ownerDid: 'did:jwk:user',
          parentSpiffeId: 'spiffe://enbox.id/owner/abc123/coordinator/cloud',
          spiffeId: 'spiffe://enbox.id/owner/abc123/connector/codex-cli',
          clientId: 'codex-cli',
          displayName: 'Codex CLI',
          allowedProtocols: [ASSISTANT_PROTOCOL_URI],
          allowedMemoryScopes: ['decision', 'preference', 'fact', 'session'],
          grantGeneration: 1,
          defaultTtlSeconds: 300,
          createdAt: ts,
          updatedAt: ts,
        };
        connectors.unshift(enrolled);
        return json({ connector: enrolled });
      }

      return json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  );

  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  // 1. Confirm first server-staged MCP proposal -> commits to browser DWN + records confirmed verdict
  const confirmCard = panel.getByTestId('suggestion-card-mem-staged-confirm-1');
  await expect(confirmCard).toContainText(
    'Adopt per-user containers with bubblewrap isolation for workspace execution.',
  );
  await confirmCard.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirmCard).toHaveCount(0);

  expect(records.memory).toHaveLength(1);
  expect(records.memory[0].content).toBe(
    'Adopt per-user containers with bubblewrap isolation for workspace execution.',
  );
  expect(records.memory[0].status).toBe('confirmed');
  expect(records.memory[0].originClass).toBe('agent');
  expect(proposalVerdicts).toEqual([
    {
      proposalId: 'srv-prop-confirm-1',
      verdict: 'confirmed',
      committedRecordId: 'dwn-memory-1',
    },
  ]);

  // 2. Dismiss second server-staged MCP proposal -> never writes to browser DWN
  const dismissCard = panel.getByTestId('suggestion-card-mem-staged-dismiss-2');
  await expect(dismissCard).toContainText('Store plaintext private keys in shared gateway memory.');
  await dismissCard.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismissCard).toHaveCount(0);

  expect(records.memory).toHaveLength(1);
  expect(proposalVerdicts).toHaveLength(2);
  expect(proposalVerdicts[1]).toEqual({
    proposalId: 'srv-prop-dismiss-2',
    verdict: 'dismissed',
  });

  // 3. Enroll a new external tool via Enbox Wallet fragment URI + SAS 3-symbol verification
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

test('Inbox surfaces active MCP staged memory proposals directly in Needs your review and clears the badge on confirm/dismiss', async ({
  page,
}) => {
  await mockBrowserData(page, { connected: true, bitemporal: true });

  const serverProposals: any[] = [
    {
      proposalId: 'conn-prop-1',
      status: 'pending',
      memory: {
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
    },
    {
      proposalId: 'conn-prop-2',
      status: 'pending',
      memory: {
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
    },
  ];

  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    run: [],
    purge: [],
    memory: [],
  };
  const proposalVerdicts: Array<{ proposalId: string; verdict: string; committedRecordId?: string }> = [];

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
      if (path === '/api/background/session') return json({ ready: true, modules: [] });
      if (path === '/api/background/jobs') return json({ jobs: [] });
      if (path === '/api/background/reviews') return json({ reviews: [] });
      if (path === '/api/background/receipts') return json({ receipts: [] });
      if (path === '/api/background/briefings') return json({ briefings: [], unreadCount: 0 });
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      const durable = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (durable) {
        const [, type, id] = durable;
        const collection = (records[type] ??= []);
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const rec = { ...body.data, id: `dwn-${type}-${collection.length + 1}` };
          collection.push(rec);
          return json({ record: rec }, 201);
        }
        if (method === 'PATCH') {
          const rec = collection.find(item => item.id === id);
          if (rec) Object.assign(rec, body.changes);
          return json({ record: rec });
        }
      }
      if (path === '/__dwn-test/conversations') return json({ conversations: [] });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      if (path === '/api/connectors' && method === 'GET') {
        return json({ connectors: [], serverProposals });
      }
      const connVerdict = /^\/api\/connectors\/proposals\/([^/]+)\/verdict$/.exec(path);
      if (connVerdict && method === 'POST') {
        const propId = decodeURIComponent(connVerdict[1]);
        proposalVerdicts.push({ proposalId: propId, ...body });
        const found = serverProposals.find(p => p.proposalId === propId);
        if (found) found.status = body.verdict;
        return json({ proposal: found });
      }
      return json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  );

  await page.goto('/');
  await openNavigation(page);

  await expect(page.getByTestId('sidebar-inbox-count')).toHaveText('2');
  await page
    .locator('.sidebar')
    .getByRole('button', { name: /^Inbox/ })
    .click();

  const inbox = page.getByRole('region', { name: 'Background activity' });
  await expect(inbox).toBeVisible();
  await expect(inbox.getByRole('heading', { name: 'Needs your review' })).toBeVisible();

  const confirmCard = inbox.getByTestId('inbox-connector-proposal-conn-prop-1');
  await expect(confirmCard).toContainText('Claude (claude.ai)');
  await expect(confirmCard).toContainText('Standardize API pagination cursors on opaque base64url tokens.');
  await confirmCard.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirmCard).toHaveCount(0);
  expect(records.memory).toHaveLength(1);
  expect(records.memory[0].content).toBe('Standardize API pagination cursors on opaque base64url tokens.');

  const dismissCard = inbox.getByTestId('inbox-connector-proposal-conn-prop-2');
  await expect(dismissCard).toContainText('Custom Tool (unverified)');
  await dismissCard.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismissCard).toHaveCount(0);

  expect(proposalVerdicts).toEqual([
    { proposalId: 'conn-prop-1', verdict: 'confirmed', committedRecordId: 'dwn-memory-1' },
    { proposalId: 'conn-prop-2', verdict: 'dismissed' },
  ]);
  await expect(page.getByTestId('sidebar-inbox-count')).toHaveCount(0);
  await expect(inbox).toContainText('You’re all caught up.');
});
