import { test, expect, type Page } from '@playwright/test';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { mockBrowserData } from './browser-data-mock';
import { mockStandardApiRoutes, openNavigation } from './background-api-mock';

const EVENTS_URI = PROTOCOL_CATALOG.find(b => b.id === 'events')!.definition.module;

const ts = '2026-11-10T12:00:00.000Z';

async function setupConnectorsMock(page: Page, options?: { mcpReady?: boolean }) {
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
          actorId: 'spiffe://enbox.id/owner/abc123/connector/cimd-claude.ai-11223344',
          originClass: 'agent',
          clientId: 'cimd-claude.ai-11223344',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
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

  await mockStandardApiRoutes(page, records, {
    ...(options?.mcpReady !== undefined ? { status: { mcpReady: options.mcpReady } } : {}),
    background: { modules: [EVENTS_URI] },
    connectors: {
      connectors,
      setup: {
        mcpUrl: 'https://api.briand.app/mcp',
        claudeCodeCommand: 'claude mcp add --transport http briand https://api.briand.app/mcp',
        codexCommand: 'codex mcp add briand --url https://api.briand.app/mcp',
        openCodeCommand: 'opencode mcp add briand --url https://api.briand.app/mcp',
        cursorDeepLink: 'cursor://anysphere.cursor-deeplink/mcp/install?name=briand&config=e30=',
        vscodeDeepLink: 'vscode:mcp/install?%7B%7D',
        claudeWebSettingsUrl: 'https://claude.ai/settings/connectors',
        chatGptWebSettingsUrl: 'https://chatgpt.com/#settings/Connectors',
      },
    },
    onRoute: async ({ path, method, body, json }) => {
      const actionMatch = /^\/api\/connectors\/([^/]+)\/(modules\/grant|revoke)$/.exec(path);
      if (actionMatch && method === 'POST') {
        const entryId = decodeURIComponent(actionMatch[1]);
        const target = connectors.find(c => c.entryId === entryId);
        if (!target) {
          await json({ error: 'Not found' }, 404);
          return true;
        }
        if (actionMatch[2] === 'modules/grant') {
          const modUri = String(body?.module || '');
          const access = String(body?.access || 'read');
          target.moduleAccess = { ...(target.moduleAccess ?? {}), [modUri]: access };
          grantedCalls.push({ entryId, module: modUri, access });
        } else {
          target.grantGeneration += 1;
          target.revokedAt = new Date().toISOString();
          revokedEntryIds.push(entryId);
        }
        await json({ connector: target });
        return true;
      }
      return false;
    },
    onUnmatched: async ({ method, path, json }) => {
      await json({ error: `Unmocked: ${method} ${path}` }, 404);
    },
  });

  return { connectors, revokedEntryIds, grantedCalls, records };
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
  await expect(verifiedCard.locator('.tool-icon img')).toBeVisible();
  await expect(verifiedCard).toContainText('Claude');
  await expect(verifiedCard).toContainText('Verified domain: claude.ai');
  await expect(verifiedCard).toContainText('Decisions, Preferences, Session summaries');
  await expect(verifiedCard).toContainText('home inventory');

  // Unverified DCR client claiming "Claude Code" renders explicit unverified badge
  const unverifiedCard = panel.getByTestId('connector-card-dcr-9988776655443322');
  await expect(unverifiedCard.locator('.tool-icon img')).toHaveCount(0);
  await expect(unverifiedCard.locator('.tool-icon svg')).toBeVisible();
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

test('Connected tools panel renders credential-free OAuth setup and SKILL.md copy actions (Plan 02)', async ({
  page,
}) => {
  await setupConnectorsMock(page);
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();

  const icons = panel.locator('.tool-card .tool-icon img');
  await expect(icons).toHaveCount(7);
  await expect
    .poll(() =>
      icons.evaluateAll(images =>
        images.every(
          image =>
            image instanceof HTMLImageElement &&
            image.naturalWidth > 0 &&
            (image.src.startsWith('data:') || new URL(image.src).origin === location.origin),
        ),
      ),
    )
    .toBe(true);
  await expect(panel.getByTestId('quick-connect-cursor').locator('.tool-icon img')).toHaveCount(2);
  await expect(panel.getByTestId('quick-connect-claude')).toContainText('Connected');

  // Public OAuth setup bar surfaces credential-free public /mcp endpoint without personal bearer tokens
  const setupBar = panel.getByTestId('public-oauth-setup-bar');
  await expect(setupBar).toBeVisible();
  await expect(setupBar.getByLabel('Public OAuth MCP Server URL')).toBeHidden();
  await setupBar.getByText('Manual setup and developer tools').click();
  await expect(setupBar.getByLabel('Public OAuth MCP Server URL')).toBeVisible();
  await expect(setupBar.getByLabel('Public OAuth MCP Server URL')).toHaveValue('https://private-mcp.briand.app/mcp');
  const html = await panel.innerHTML();
  expect(html).not.toContain('/mcp/c/');
  expect(html).not.toContain('enbox_mcp_');

  // Opening a preset or connected tool's Setup link uses the public OAuth setup bundle without calling enrollment routes
  await panel
    .getByTestId('quick-connect-chatgpt')
    .getByRole('button', { name: /Connect ChatGPT/ })
    .click();
  await expect(panel.getByTestId('connector-setup-card')).toBeFocused();
  await expect(panel.getByTestId('connector-setup-card')).toBeInViewport();
  await expect(panel.getByTestId('connector-setup-card').getByLabel('Briand MCP URL')).toHaveValue(
    'https://private-mcp.briand.app/mcp',
  );

  const verifiedCard = panel.getByTestId('connector-card-cimd-claude.ai-11223344');
  await verifiedCard.getByRole('button', { name: 'Setup link' }).click();
  await expect(panel.getByTestId('connector-setup-card')).toBeFocused();
  await expect(panel.getByTestId('connector-setup-card')).toBeInViewport();
  await expect(panel.getByTestId('connector-setup-card').getByLabel('Briand MCP URL')).toHaveValue(
    'https://private-mcp.briand.app/mcp',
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

test('Connected tools panel falls back cleanly to static confidential MCP setup when /api/connectors returns 404', async ({
  page,
}) => {
  await mockBrowserData(page, { connected: true, bitemporal: true });
  await mockStandardApiRoutes(
    page,
    { conversation: [], message: [], run: [], purge: [], memory: [] },
    {
      background: { modules: [EVENTS_URI] },
      onRoute: async ({ path, json }) => {
        if (path === '/api/connectors') {
          await json({ error: 'Not found' }, 404);
          return true;
        }
        return false;
      },
      onUnmatched: async ({ method, path, json }) => {
        await json({ error: `Unmocked: ${method} ${path}` }, 404);
      },
    },
  );

  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);

  const setupBar = panel.getByTestId('public-oauth-setup-bar');
  await expect(setupBar).toBeVisible();
  await setupBar.getByText('Manual setup and developer tools').click();
  await expect(setupBar.getByLabel('Public OAuth MCP Server URL')).toHaveValue('https://private-mcp.briand.app/mcp');
  await expect(setupBar.getByLabel('Claude Code CLI command')).toHaveValue(
    'claude mcp add --transport http briand https://private-mcp.briand.app/mcp',
  );
  await expect(setupBar.getByLabel('Codex CLI command')).toHaveValue(
    'codex mcp add briand --url https://private-mcp.briand.app/mcp',
  );
});

test('Connected tools panel shows unavailable notice and hides MCP setup when mcpReady is false while keeping connector revocation working', async ({
  page,
}) => {
  const mock = await setupConnectorsMock(page, { mcpReady: false });
  await page.goto('/');
  await openNavigation(page);
  await page.getByRole('button', { name: 'Connected tools' }).click();

  const panel = page.getByRole('region', { name: 'Connected tools' });
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('mcp-unavailable-notice')).toBeVisible();
  await expect(panel.getByTestId('quick-connect-claude')).toHaveCount(0);
  await expect(panel.getByTestId('quick-connect-chatgpt')).toHaveCount(0);
  await expect(panel.getByTestId('public-oauth-setup-bar')).toHaveCount(0);
  await expect(panel.getByTestId('connector-default-instructions-card')).toHaveCount(0);

  const verifiedCard = panel.getByTestId('connector-card-cimd-claude.ai-11223344');
  await expect(verifiedCard).toBeVisible();
  await expect(verifiedCard.getByRole('button', { name: 'Setup link' })).toHaveCount(0);

  const unverifiedCard = panel.getByTestId('connector-card-dcr-9988776655443322');
  await unverifiedCard.getByRole('button', { name: 'Revoke access' }).click();
  await expect(unverifiedCard).toContainText('Access revoked');
  expect(mock.revokedEntryIds).toEqual(['conn-dcr-spoof']);
});
