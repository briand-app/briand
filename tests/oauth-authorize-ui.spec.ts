import { createServer, type Server } from 'node:http';
import { test, expect } from '@playwright/test';
import { renderOAuthAuthorizeHtml, renderOAuthUpgradeConfirmHtml } from '../packages/server/src/mcp/consent/pages';

const TEST_NONCE = 'pw-nonce-123456';

test.describe.configure({ mode: 'serial' });

let server: Server;
let walletServer: Server;
let baseUrl: string;
let walletOrigin: string;
let nextStatus: Record<string, unknown> = { status: 'pending', has_wallet_response: false };
let lastVerifyBody = '';
let popupRequestCalls = 0;
let popupResponseCalls = 0;
let walletMode: 'approve' | 'stay-open' = 'approve';
let walletSawAck = false;

test.beforeAll(async () => {
  walletServer = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/dweb-connect') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <p id="w">Wallet mock</p>
        <script>
          const openerOrigin = ${JSON.stringify(baseUrl || '')} || new URL(document.referrer).origin;
          const mode = ${JSON.stringify(walletMode)};
          let pinnedOrigin = null;
          window.addEventListener('message', (event) => {
            if (!event.data || typeof event.data !== 'object') return;
            if (event.data.type === 'enbox-connect-hello' && !pinnedOrigin) {
              pinnedOrigin = event.origin;
              window.opener.postMessage({
                type: 'enbox-connect-loaded',
                walletOrigin: location.origin,
                walletEpk: { kty: 'OKP', crv: 'X25519', x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
              }, pinnedOrigin);
            } else if (event.data.type === 'enbox-connect-request' && pinnedOrigin === event.origin) {
              if (${`location.search.includes('stay=1')`}) return;
              fetch('/__wallet-event?k=req').catch(() => {});
              setTimeout(() => {
                window.opener.postMessage({
                  type: 'enbox-connect-response',
                  payload: 'p1.p2.p3.p4.p5',
                }, pinnedOrigin);
              }, 80);
            } else if (event.data.type === 'enbox-connect-ack' && pinnedOrigin === event.origin) {
              fetch('/__wallet-event?k=ack').finally(() => window.close());
            }
          });
        </script>
      </body></html>`);
      return;
    }
    if (url.pathname === '/__wallet-event') {
      if (url.searchParams.get('k') === 'ack') walletSawAck = true;
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>(resolve => walletServer.listen(0, '127.0.0.1', () => resolve()));
  const walletAddr = walletServer.address() as { port: number };
  walletOrigin = `http://127.0.0.1:${walletAddr.port}`;

  server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/oauth/authorize') {
      const nonce = TEST_NONCE;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'`,
      });
      res.end(
        renderOAuthAuthorizeHtml({
          transactionId: 'wtx_pw_1',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          redirectUri: 'https://claude.ai/api/mcp/auth_callback',
          walletUri: `${walletOrigin}/connect/app?req=pw-test`,
          walletOrigin,
          requestedScopes: [
            'memory:read',
            'memory:propose',
            'module:read',
            'module:prepare',
            'apps:publish',
            'offline_access',
          ],
          cspNonce: nonce,
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/upgrade') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy':
          "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      });
      res.end(
        renderOAuthUpgradeConfirmHtml({
          transactionId: 'wtx_pw_upg',
          displayName: 'Claude',
          verifiedOrigin: 'https://claude.ai',
          redirectUri: 'https://claude.ai/api/mcp/auth_callback',
          consentCsrf: 'tok-pw-1',
          existingScopes: ['memory:read', 'module:read', 'offline_access'],
          requestedScopes: ['module:prepare', 'apps:publish'],
          existingMemoryScopes: ['fact', 'preference'],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/authorize/wtx_pw_1/popup-request' && req.method === 'POST') {
      popupRequestCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jwe: 'r1.r2.r3.r4.r5', wallet_origin: walletOrigin }));
      return;
    }
    if (url.pathname === '/oauth/authorize/wtx_pw_1/popup-response' && req.method === 'POST') {
      popupResponseCalls += 1;
      nextStatus = { status: 'callback_received', has_wallet_response: true, verification_symbols: null };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ received: true, denied: false }));
      return;
    }
    if (url.pathname === '/oauth/authorize/wtx_pw_1/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(nextStatus));
      return;
    }
    if (url.pathname === '/oauth/authorize/wtx_pw_1/verify' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        lastVerifyBody = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('verified-ok');
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await new Promise<void>(resolve => walletServer.close(() => resolve()));
});

test.beforeEach(() => {
  nextStatus = { status: 'pending', has_wallet_response: false };
  lastVerifyBody = '';
  popupRequestCalls = 0;
  popupResponseCalls = 0;
  walletMode = 'approve';
  walletSawAck = false;
});

test('OAuth authorize screen: calm initial state, presets, advanced drawer, apps:publish dependency, and relay symbols fallback', async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/oauth/authorize`);

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'open');
  await expect(page.locator('#open-wallet-btn')).toBeVisible();
  await expect(page.locator('#connect-submit-btn')).toBeHidden();
  await expect(page.locator('#wallet-status')).toBeHidden();
  await expect(page.locator('#advanced-permissions')).not.toHaveAttribute('open', '');
  await expect(page.locator('#access-mode-badge')).toHaveText('Recommended');
  await expect(page.locator('[data-preset="recommended"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#requested-optin-hint')).toContainText('Publish personal apps to the web');
  await expect(page.getByText('Match 3 symbols')).toHaveCount(0);

  await page.locator('[data-preset="readonly"]').click();
  await expect(page.locator('#access-mode-badge')).toHaveText('Read only');
  await expect(page.locator('[data-preset="readonly"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#access-summary-list')).toContainText('nothing is changed');
  const readOnlyChecked = await page
    .locator('input[name="approved_scopes"]:checked')
    .evaluateAll(els => els.map(el => (el as HTMLInputElement).value).sort());
  expect(readOnlyChecked).toEqual(['memory:read', 'module:read', 'offline_access']);

  await page.locator('#advanced-permissions > summary').click();
  await expect(page.locator('#advanced-permissions')).toHaveAttribute('open', '');
  await page.locator('input[name="approved_scopes"][value="apps:publish"]').check();
  await expect(page.locator('input[name="approved_scopes"][value="apps:manage"]')).toBeChecked();
  await expect(page.locator('#access-mode-badge')).toHaveText('Custom');
  await expect(page.locator('#access-summary-list')).toContainText('public web links');

  await page.locator('input[name="approved_scopes"][value="apps:manage"]').uncheck();
  await expect(page.locator('input[name="approved_scopes"][value="apps:publish"]')).not.toBeChecked();

  await page.locator('input[name="allowed_memory_scopes"][value="decision"]').uncheck();
  await expect(page.locator('input[name="allowed_memory_scopes"][value="decision"]')).not.toBeChecked();

  // Relay fallback: polling returns 3 verification symbols -> switches cleanly to stage=symbols
  nextStatus = {
    status: 'pending',
    has_wallet_response: false,
    verification_symbols: [
      { id: 1, emoji: '🦊', label: 'Fox' },
      { id: 2, emoji: '🌙', label: 'Moon' },
      { id: 3, emoji: '🌲', label: 'Pine' },
    ],
  };
  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'symbols', { timeout: 5000 });
  await expect(page.locator('#verify-symbols li')).toHaveCount(3);
  await expect(page.locator('#open-wallet-btn')).toBeHidden();
  await expect(page.locator('#symbols-popup-btn')).toBeVisible();
  await expect(page.locator('#wallet-status')).toBeVisible();

  nextStatus = { status: 'cancelled', has_wallet_response: false };
  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'terminal', { timeout: 5000 });
  await expect(page.locator('#terminal-pill')).toHaveText('Request cancelled');
  await expect(page.locator('#verify-symbols')).toBeHidden();

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('Same-browser dweb-connect popup approves with zero emojis, sends ack, and submits verify', async ({ page }) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/oauth/authorize`);
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#open-wallet-btn').click();
  await popupPromise;

  await expect(page.locator('#verify-symbols')).toBeHidden();
  await page.waitForFunction(() => document.body.innerText === 'verified-ok', null, { timeout: 6000 });
  expect(popupRequestCalls).toBe(1);
  expect(popupResponseCalls).toBe(1);
  expect(walletSawAck).toBe(true);
  expect(lastVerifyBody).toContain('consent_submitted=1');
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('Closing the popup before approval returns cleanly to stage=open with retry hint', async ({ page }) => {
  // Replace popup server route temporarily via page.addInitScript isn't needed — intercept request to stay open
  await page.route('**/oauth/authorize/wtx_pw_1/popup-request', async route => {
    // Fulfill with a stalled request so user closes popup before responding
    await new Promise(r => setTimeout(r, 8000)).catch(() => undefined);
    await route.abort().catch(() => undefined);
  });
  await page.goto(`${baseUrl}/oauth/authorize`);
  const popupPromise = page.waitForEvent('popup');
  await page.locator('#open-wallet-btn').click();
  const popup = await popupPromise;
  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'popup');
  await popup.close();
  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'open', { timeout: 5000 });
  await expect(page.locator('#popup-closed-note')).toBeVisible();
});

test('OAuth authorize screen: upgrade prefill pauses for explicit Continue instead of auto-submitting', async ({
  page,
}) => {
  await page.goto(`${baseUrl}/oauth/authorize`);
  nextStatus = {
    status: 'callback_received',
    has_wallet_response: true,
    is_upgrade: true,
    prefill_scopes: ['memory:read', 'module:read', 'apps:manage', 'apps:publish'],
    existing_memory_scopes: ['fact'],
  };
  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'verified', { timeout: 5000 });
  await expect(page.locator('#connect-submit-btn')).toBeVisible();
  await expect(page.locator('#advanced-permissions')).toHaveAttribute('open', '');
  await expect(page.locator('input[name="approved_scopes"][value="apps:publish"]')).toBeChecked();
  await expect(page.locator('input[name="allowed_memory_scopes"][value="preference"]')).not.toBeChecked();
  expect(lastVerifyBody).toBe('');
});

test('OAuth authorize screen renders cleanly in dark mode and upgrade confirmation page has zero errors', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto(`${baseUrl}/oauth/authorize`);
  await expect(page.locator('#action-card')).toHaveAttribute('data-stage', 'open');
  const overflowDark = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflowDark).toBeLessThanOrEqual(0);

  await page.goto(`${baseUrl}/oauth/upgrade`);
  await expect(page.getByText('What’s changing')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue to Claude' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Keep current access' })).toBeVisible();
  const overflowUpg = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflowUpg).toBeLessThanOrEqual(0);
});

test('OAuth authorize screen tracks scopes_edited and memory_scopes_edited independently', async ({ page }) => {
  await page.goto(`${baseUrl}/oauth/authorize`);
  await expect(page.locator('input[name="scopes_edited"]')).toHaveValue('0');
  await expect(page.locator('input[name="memory_scopes_edited"]')).toHaveValue('0');

  // Preset edit flips scopes_edited only
  await page.locator('[data-preset="readonly"]').click();
  await expect(page.locator('input[name="scopes_edited"]')).toHaveValue('1');
  await expect(page.locator('input[name="memory_scopes_edited"]')).toHaveValue('0');

  // Scope checkbox edit flips scopes_edited only
  await page.goto(`${baseUrl}/oauth/authorize`);
  await page.locator('#advanced-permissions > summary').click();
  await page.locator('input[name="approved_scopes"][value="apps:publish"]').check();
  await expect(page.locator('input[name="scopes_edited"]')).toHaveValue('1');
  await expect(page.locator('input[name="memory_scopes_edited"]')).toHaveValue('0');

  // Memory-category edit flips memory_scopes_edited only
  await page.goto(`${baseUrl}/oauth/authorize`);
  await page.locator('#advanced-permissions > summary').click();
  await page.locator('input[name="allowed_memory_scopes"][value="preference"]').uncheck();
  await expect(page.locator('input[name="scopes_edited"]')).toHaveValue('0');
  await expect(page.locator('input[name="memory_scopes_edited"]')).toHaveValue('1');
});
