import { test, expect, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
import { cp, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

// A real origin serves the production build. Changing only the worker bytes
// lets the browser exercise install/wait/activate instead of mocking its APIs.
const sourceDirectory = resolve('apps/web/dist');
let directory = '';
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.wasm': 'application/wasm',
};
const pageCsp =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https: wss:; worker-src 'self' blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
let server: Server;
let origin = '';
let workerRevision = 0;
let apiRequests = 0;

test.beforeAll(async () => {
  await stat(resolve(sourceDirectory, 'sw.js'));
  directory = await mkdtemp(join(tmpdir(), 'enbox-sw-build-'));
  await cp(sourceDirectory, directory, { recursive: true });
  server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url || '/', 'http://local.test');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Content-Security-Policy', pageCsp);
      if (url.pathname.startsWith('/api/')) {
        apiRequests++;
        response.setHeader('Content-Type', 'application/json');
        if (url.pathname === '/api/status')
          response.end(JSON.stringify({ connected: false, inferenceReady: false, serverDid: 'did:test:sw-preview' }));
        else
          response.end(JSON.stringify({ marker: 'private-api-response-must-not-enter-cache', request: apiRequests }));
        return;
      }
      if (url.pathname === '/dwn/private-sentinel') {
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ ciphertext: 'synthetic-private-dwn-response' }));
        return;
      }
      const path = resolve(directory, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      if (!path.startsWith(directory + sep)) {
        response.writeHead(403).end();
        return;
      }
      let data = await readFile(path);
      if (url.pathname === '/sw.js') {
        response.setHeader('Service-Worker-Allowed', '/');
        data = Buffer.concat([data, Buffer.from(`\n// test-worker-revision-${workerRevision}\n`)]);
      }
      response.setHeader('Content-Type', contentTypes[extname(path)] || 'application/octet-stream');
      response.end(data);
    } catch {
      response.writeHead(404).end('Not found');
    }
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
test.afterAll(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((done, reject) => server.close(error => (error ? reject(error) : done())));
  }
  if (directory) await rm(directory, { recursive: true, force: true });
});
test.beforeEach(() => {
  workerRevision = 0;
  apiRequests = 0;
});

async function openControlled(page: Page) {
  await page.goto(origin + '/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toBe(origin + '/sw.js');
}
async function cacheKeys(page: Page) {
  return page.evaluate(async () => {
    const names = await caches.keys();
    return Promise.all(
      names.map(async name => ({ name, urls: (await (await caches.open(name)).keys()).map(request => request.url) })),
    );
  });
}

test('first visit is service-worker controlled before Enbox opens its browser stores', async ({ page }) => {
  await page.addInitScript(() => {
    const records: { name: string; controlled: boolean }[] = [];
    (window as any).__databaseOpenControl = records;
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args: Parameters<IDBFactory['open']>) {
      records.push({ name: String(args[0]), controlled: !!navigator.serviceWorker.controller });
      return open.apply(this, args);
    };
  });
  await openControlled(page);
  await expect.poll(() => page.evaluate(() => (window as any).__databaseOpenControl.length)).toBeGreaterThan(0);
  const opened = await page.evaluate(
    () => (window as any).__databaseOpenControl as { name: string; controlled: boolean }[],
  );
  expect(opened.every(item => item.controlled)).toBe(true);
  const registration = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    return { scope: registration?.scope, state: registration?.active?.state, waiting: !!registration?.waiting };
  });
  expect(registration).toEqual({ scope: origin + '/', state: 'activated', waiting: false });
});

test('offline reload restores the cached shell while network-dependent operations still fail', async ({
  page,
  context,
}) => {
  await openControlled(page);
  const cached = (await cacheKeys(page)).flatMap(cache => cache.urls);
  expect(cached.some(url => new URL(url).pathname === '/index.html')).toBe(true);
  expect(cached.some(url => /\/assets\/main-.*\.js$/.test(new URL(url).pathname))).toBe(true);
  for (const icon of ['claude-color', 'openai', 'gemini-color', 'grok', 'cursor', 'vscode', 'opencode']) {
    expect(cached.some(url => new URL(url).pathname.startsWith(`/assets/${icon}-`) && url.endsWith('.svg'))).toBe(true);
  }
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  const apiAvailable = await page.evaluate(async () => {
    try {
      await fetch('/api/status', { cache: 'no-store' });
      return true;
    } catch {
      return false;
    }
  });
  expect(apiAvailable).toBe(false);
  await expect(page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true })).toBeVisible();
  await context.setOffline(false);
});

test('API, auth, DWN, and third-party responses are never added to the shell cache', async ({ page, context }) => {
  await context.route('https://dwn.example.test/private', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: '{"ciphertext":"synthetic-third-party-data"}',
    }),
  );
  await openControlled(page);
  const requestsBefore = apiRequests;
  const blockedPlaintext = await page.evaluate(async () => {
    await fetch('/api/status');
    await fetch('/api/auth/challenge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    await fetch('/dwn/private-sentinel');
    await fetch('https://dwn.example.test/private');
    try {
      await fetch('/api/background/private-sentinel');
      return false;
    } catch (err) {
      return (err as { code?: string })?.code === 'CONFIDENTIAL_PLAINTEXT_BLOCKED';
    }
  });
  expect(blockedPlaintext).toBe(true);
  expect(apiRequests).toBeGreaterThanOrEqual(requestsBefore + 2);
  const cached = await cacheKeys(page);
  for (const url of cached.flatMap(cache => cache.urls)) {
    expect(new URL(url).origin).toBe(origin);
    expect(new URL(url).pathname).not.toMatch(/^\/(api|dwn)\//);
    expect(new URL(url).pathname).not.toBe('/_worker.js');
    expect(new URL(url).pathname).not.toBe('/_routes.json');
  }
  expect(await page.evaluate(async () => !!(await caches.match('/api/status')))).toBe(false);
  expect(await page.evaluate(async () => !!(await caches.match('/dwn/private-sentinel')))).toBe(false);
});

test('Enbox DRL requests are handled by the service worker without resolving the dweb hostname', async ({
  page,
  context,
}) => {
  await context.route('https://identity.example.test/.well-known/did.json', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: JSON.stringify({
        '@context': 'https://www.w3.org/ns/did/v1',
        id: 'did:web:identity.example.test',
        service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: ['https://dwn.example.test'] }],
      }),
    }),
  );
  await context.route('https://dwn.example.test/did:web:identity.example.test/records/synthetic', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/octet-stream',
      headers: { 'Access-Control-Allow-Origin': '*' },
      body: 'synthetic-private-record-body',
    }),
  );
  await openControlled(page);
  const responsePromise = page.waitForResponse(response => response.url() === 'https://dweb/did:unsupported:enbox');
  const result = await page.evaluate(async () => {
    const response = await fetch('https://dweb/did:unsupported:enbox');
    return { status: response.status, body: await response.text() };
  });
  const response = await responsePromise;
  expect(response.fromServiceWorker()).toBe(true);
  expect(result.status).toBe(200);
  expect(JSON.parse(result.body).didResolutionMetadata.error).toBeTruthy();
  const recordResponse = await page.evaluate(async () => {
    const response = await fetch('https://dweb/did:web:identity.example.test/records/synthetic');
    return { status: response.status, body: await response.text() };
  });
  expect(recordResponse).toEqual({ status: 200, body: 'synthetic-private-record-body' });
  const drlCache = (await cacheKeys(page)).find(cache => cache.name === 'drl');
  expect(drlCache?.urls || []).toEqual([]);
});

test('a waiting update preserves the current worker and in-flight work until the app approves activation', async ({
  page,
}) => {
  await openControlled(page);
  await page.evaluate(() => {
    (window as any).__initialController = navigator.serviceWorker.controller;
    (window as any).__pageMarker = 'keep-this-document';
  });
  // Enter wallet connecting phase so updateBlocked prevents activating a waiting SW mid-flow.
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Cancel', exact: true }).or(page.getByRole('dialog'))).toBeVisible();
  workerRevision++;
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/');
    await registration!.update();
  });
  await expect
    .poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('/'))?.waiting))
    .toBe(true);
  await expect(page.getByRole('button', { name: 'Update now', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Update now', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => navigator.serviceWorker.controller === (window as any).__initialController)).toBe(
    true,
  );
  expect(await page.evaluate(() => (window as any).__pageMarker)).toBe('keep-this-document');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Update now', exact: true })).toBeEnabled();
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Update now', exact: true }).click()]);
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).__pageMarker)).toBeUndefined();
  expect(await page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('/'))?.waiting)).toBe(false);
});

test('unsupported service-worker environments fail visibly before opening wallet stores', async ({ page }) => {
  await page.addInitScript(() => {
    delete (Navigator.prototype as unknown as Record<string, unknown>).serviceWorker;
    (window as any).__walletDatabaseOpens = 0;
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (...args: Parameters<IDBFactory['open']>) {
      (window as any).__walletDatabaseOpens++;
      return open.apply(this, args);
    };
  });
  await page.goto(origin + '/');
  await expect(page.getByRole('alert')).toContainText(/service worker/i);
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__walletDatabaseOpens)).toBe(0);
});
