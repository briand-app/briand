import { test, expect, type Page } from '@playwright/test';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { mockBrowserData } from './browser-data-mock';

const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;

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
      allowedProtocols: ['https://briand.app/modules/briand/v1', 'https://enbox.id/protocols/home-inventory/v1'],
      allowedMemoryScopes: ['decision', 'preference', 'session'],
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
      grantGeneration: 1,
      defaultTtlSeconds: 300,
      createdAt: ts,
      updatedAt: ts,
    },
  ];

  const revokedEntryIds: string[] = [];
  const grantedCalls: Array<{ entryId: string; module: string; access: string }> = [];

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
          setup: {
            mcpUrl: 'https://api.briand.app/mcp',
            baseMcpUrl: 'https://api.briand.app/mcp',
            openApiUrl: 'https://api.briand.app/openapi.json',
            claudeDesktopBundleUrl: 'https://api.briand.app/mcp/briand.mcpb',
            claudeCodeCommand: 'claude mcp add --transport http briand https://api.briand.app/mcp',
            codexCommand: 'codex mcp add briand --url https://api.briand.app/mcp',
            openCodeCommand: 'opencode mcp add briand --url https://api.briand.app/mcp',
            cursorDeepLink: 'cursor://anysphere.cursor-deeplink/mcp/install?name=briand&config=e30=',
            vscodeDeepLink: 'vscode:mcp/install?%7B%7D',
            claudeWebSettingsUrl: 'https://claude.ai/settings/connectors',
            chatGptWebSettingsUrl: 'https://chatgpt.com/#settings/Connectors',
          },
          impacts: {
            'dcr-9988776655443322': {
              clientId: 'dcr-9988776655443322',
              displayName: 'Claude Code',
              grantGeneration: 1,
              pendingJobs: 2,
              ownedApps: 1,
              collectionCount: 1,
              collections: ['https://briand.app/modules/briand/v1'],
            },
          },
          unreviewedProposals: records.memory.filter(m => m.status === 'unreviewed' && m.originClass === 'agent'),
        });
      }
      if (path === '/api/background/session' && method === 'GET') {
        return json({ ready: true, modules: [EVENTS_URI] });
      }
      if (path === '/api/background/access' && method === 'GET') {
        return json({ ready: true });
      }
      const grantMatch = /^\/api\/connectors\/([^/]+)\/modules\/grant$/.exec(path);
      if (grantMatch && method === 'POST') {
        const entryId = decodeURIComponent(grantMatch[1]);
        const target = connectors.find(c => c.entryId === entryId);
        if (!target) return json({ error: 'Not found' }, 404);
        const modUri = String(body?.module || '');
        const access = String(body?.access || 'read');
        target.moduleAccess = { ...(target.moduleAccess ?? {}), [modUri]: access };
        grantedCalls.push({ entryId, module: modUri, access });
        return json({ connector: target });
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

  return { connectors, revokedEntryIds, grantedCalls, records };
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
  await expect(panel.getByText('Prefer Playwright role locators over brittle CSS selectors.')).toBeVisible();
  await expect(panel.getByText('Suggested from claude.ai (verified)')).toBeVisible();
  await panel.getByRole('button', { name: 'Confirm' }).click();
  await expect(panel.getByText(/Suggestions awaiting review/)).toHaveCount(0);

  // One-click Revoke access on the unverified DCR connector
  await unverifiedCard.getByRole('button', { name: 'Revoke access' }).click();
  await expect(unverifiedCard).toContainText('Access revoked');
  expect(mock.revokedEntryIds).toEqual(['conn-dcr-spoof']);
});

test('Connected tools panel renders credential-free OAuth setup and warns before replacing an active Tool ID (Plan 02)', async ({
  page,
}) => {
  await setupConnectorsMock(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  // Open manual wallet enrollment and enter an active clientId -> replacement impact warning appears
  await panel.getByRole('button', { name: /Approve new tool with Enbox Wallet/i }).click();
  const clientIdInput = panel.getByLabel('Tool client ID');
  await clientIdInput.fill('dcr-9988776655443322');

  const warning = panel.getByTestId('connector-replacement-impact');
  await expect(warning).toBeVisible();
  await expect(warning).toContainText('generation v1 → v2');
  await expect(warning).toContainText('2 pending job(s), 1 tool-owned app(s), and 1 approved collection(s)');
  await expect(warning).toContainText('Normal OAuth token refresh keeps the same generation');

  // Choosing a parallel separate Tool ID clears the replacement collision
  await warning.getByRole('button', { name: /Use a separate parallel Tool ID instead/i }).click();
  await expect(clientIdInput).toHaveValue('dcr-9988776655443322-2');
  await expect(panel.getByTestId('connector-replacement-impact')).toHaveCount(0);

  // Public OAuth setup bar surfaces credential-free public /mcp endpoint without personal bearer tokens
  const setupBar = panel.getByTestId('public-oauth-setup-bar');
  await expect(setupBar).toBeVisible();
  await expect(setupBar.getByLabel('Public OAuth MCP Server URL')).toHaveValue('https://api.briand.app/mcp');
  const html = await panel.innerHTML();
  expect(html).not.toContain('/mcp/c/');
  expect(html).not.toContain('enbox_mcp_');

  // Opening a connected tool's Setup link uses the public OAuth setup bundle without calling POST /connectors/:id/token
  const verifiedCard = panel.getByTestId('connector-card-cimd-claude.ai-11223344');
  await verifiedCard.getByRole('button', { name: 'Setup link' }).click();
  await expect(panel.getByTestId('connector-setup-card')).toBeVisible();
  await expect(panel.getByTestId('connector-setup-card').getByLabel('Briand MCP URL')).toHaveValue(
    'https://api.briand.app/mcp',
  );

  // Short instructions copy button lives alongside SKILL.md actions and stays <= 1,500 chars
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const skillCard = panel.getByTestId('connector-default-instructions-card');
  await skillCard.locator('summary').click();
  await expect(skillCard.getByRole('button', { name: 'Copy SKILL.md' })).toBeVisible();
  await expect(skillCard.getByRole('button', { name: 'Download SKILL.md' })).toBeVisible();
  await skillCard.getByRole('button', { name: 'Copy short instructions' }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.length).toBeGreaterThan(200);
  expect(copied.length).toBeLessThanOrEqual(1500);
  expect(copied).toContain('memory_recall');
  expect(copied).toContain('record_prepare');
});

test('Connected tools panel grants per-collection access inline and guides memory-only connections to reconnect', async ({
  page,
}) => {
  const mock = await setupConnectorsMock(page);
  mock.connectors[0].grantedScopes = ['memory:read', 'module:read', 'offline_access'];
  mock.connectors[1].grantedScopes = ['memory:read', 'offline_access'];

  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  // Memory-only connector shows reconnect hint and hides collection picker
  const memOnlyCard = panel.getByTestId('connector-card-dcr-9988776655443322');
  await expect(memOnlyCard.getByTestId('connector-grant-scope-hint-dcr-9988776655443322')).toContainText(
    'Read approved collections',
  );
  await expect(memOnlyCard.getByTestId('connector-grant-open-dcr-9988776655443322')).toHaveCount(0);

  // Connector with module:read grants Events inline and shows the new pill
  const verifiedCard = panel.getByTestId('connector-card-cimd-claude.ai-11223344');
  await expect(verifiedCard).toContainText('None yet');
  await verifiedCard.getByTestId('connector-grant-open-cimd-claude.ai-11223344').click();
  const form = verifiedCard.getByTestId('connector-grant-form-cimd-claude.ai-11223344');
  await form.getByLabel('Collection').selectOption(EVENTS_URI);
  await form.getByRole('button', { name: 'Allow' }).click();

  await expect(verifiedCard.getByTestId(`connector-module-cimd-claude.ai-11223344-${EVENTS_URI}`)).toContainText(
    'Events (Read)',
  );
  expect(mock.grantedCalls).toEqual([{ entryId: 'conn-verified-claude', module: EVENTS_URI, access: 'read' }]);
});
