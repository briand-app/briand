import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isPlatformModule } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { appModuleParentOptions } from '@briand/shared/personal-apps';

const date = '2026-11-15T00:00:00Z';
const appModules = [
  'stock-watchlists',
  'tasks',
  'bookmarks',
  'contacts',
  'pantry',
  'recipes',
  'warranties',
  'belongings',
].map(id => {
  const bundle = PROTOCOL_CATALOG.find(entry => entry.id === id)!;
  return { ...bundle, protocol: bundle.definition.module, paths: protocolPaths(bundle) };
});
const [watchlist, tasks] = appModules;
const STOCKS_PROTOCOL_URI = watchlist.protocol;
const artifactFile = (path: string, text: string) => ({
  path,
  data: Buffer.from(text).toString('base64'),
  size: Buffer.byteLength(text),
  sha256: 'test',
});
const fallbackPreviewJpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64',
).toString('base64');
let desktopPreviewJpeg = fallbackPreviewJpeg;
let mobilePreviewJpeg = fallbackPreviewJpeg;

test.beforeAll(async ({ browser }) => {
  // Render genuine nontrivial 1280x800 desktop and 390x844 mobile preview JPEGs so held-preview
  // thumbnails and AppPreview inspection tests validate real readable imagery, aspect ratio, and sizing.
  const previewHtml = `<!doctype html><html><head><meta charset="utf-8"/><style>
    *{box-sizing:border-box;font-family:system-ui,-apple-system,sans-serif}
    body{margin:0;background:#f4f7f3;color:#1b2c22;min-height:100vh}
    header{display:flex;align-items:center;justify-content:space-between;padding:18px 24px;background:#fff;border-bottom:1px solid #d9e4dc}
    h1{margin:0;font-size:20px;font-weight:700}
    .pill{background:#e3f3e8;color:#175933;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:600}
    main{max-width:960px;margin:0 auto;padding:24px;display:grid;gap:14px}
    .card{background:#fff;border:1px solid #d9e4dc;border-radius:14px;padding:16px 18px;box-shadow:0 2px 6px rgba(18,41,28,.05)}
    .card h2{margin:0 0 6px;font-size:16px}
    .meta{color:#4b6355;font-size:13px;display:flex;gap:14px;flex-wrap:wrap}
  </style></head><body>
    <header><h1>Conference Itinerary</h1><span class="pill">Sample data</span></header>
    <main>
      <section class="card"><h2>Opening Keynote · Decentralized Identity</h2><div class="meta"><span>Dec 17 · 10:00 AM</span><span>Main Auditorium</span></div></section>
      <section class="card"><h2>Workshop · Personal Micro-Apps</h2><div class="meta"><span>Dec 17 · 1:30 PM</span><span>Studio B</span></div></section>
      <section class="card"><h2>Speaker Dinner</h2><div class="meta"><span>Dec 17 · 7:00 PM</span><span>Harbor Bistro</span></div></section>
    </main>
  </body></html>`;
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  try {
    const p = await ctx.newPage();
    await p.setContent(previewHtml);
    desktopPreviewJpeg = (await p.screenshot({ type: 'jpeg', quality: 82 })).toString('base64');
    await p.setViewportSize({ width: 390, height: 844 });
    mobilePreviewJpeg = (await p.screenshot({ type: 'jpeg', quality: 82 })).toString('base64');
  } finally {
    await ctx.close();
  }
});
async function mockWorkspace(page: Page, options: { connected?: boolean; granted?: string[] } = {}) {
  await mockBrowserData(page, options);
  const granted = new Set(options.granted ?? [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol)]);
  const lastWrites: Record<string, string> = {
    [watchlist.id]: date,
    [tasks.id]: new Date(Date.now() - 3 * 3600_000).toISOString(),
  };
  const state = (module: typeof watchlist) => ({
    ...module,
    authorized: granted.has(module.protocol),
    installed: granted.has(module.protocol) ? true : null,
    ...(granted.has(module.protocol) && lastWrites[module.id] ? { lastWrite: lastWrites[module.id] } : {}),
  });
  const stockRecord = { id: 'watchlist-1', data: { name: 'EXAMPLE' }, updatedAt: date };
  if (options.granted) {
    await page.route('**/src/workers-client.ts*', route =>
      route.fulfill({
        contentType: 'application/javascript',
        body: "export const browserWorkers={getStatus:async()=>({machine:{machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}}}),verifyAndPinMachineEnclave:async()=>({kty:'EC'}),listPendingProposals:async()=>({proposals:[]})};",
      }),
    );
  }
  const records: Record<string, any[]> = {
    conversation: [],
    message: [],
    memory: [],
    run: [],
    trace: [],
    feedback: [],
    app: [],
    appVersion: [],
    review: [],
    receipt: [],
  };
  const jobs: any[] = [];
  const policies: any[] = [];
  const reviews: any[] = [];
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const versionId = `v-${'a'.repeat(40)}`;
  const app = {
    schemaVersion: 1,
    appId: 'app-preview-ui',
    name: 'My watchlist',
    description: 'A personal dashboard.',
    status: 'preview',
    currentVersion: versionId,
    createdAt: date,
    updatedAt: date,
    manifest: {
      schemaVersion: 1,
      appId: 'app-preview-ui',
      name: 'My watchlist',
      description: 'A personal dashboard.',
      runtimeVersion: 1,
      bindings: [
        {
          module: STOCKS_PROTOCOL_URI,
          fingerprint: 'example',
          paths: ['watchlist', 'watchlist/stock'],
          permissions: ['read'],
        },
      ],
      dataSources: [],
    },
  };
  const artifact: {
    appId: string;
    versionId: string;
    digest: string;
    files: ReturnType<typeof artifactFile>[];
    previews?: Array<{
      id: string;
      caption: string;
      width: number;
      height: number;
      viewport?: 'desktop' | 'mobile';
      mimeType: 'image/jpeg';
      data: string;
    }>;
  } = {
    appId: app.appId,
    versionId,
    digest: 'test',
    files: [artifactFile('manifest.json', JSON.stringify(app.manifest))],
    previews: [
      {
        id: 'desktop-overview',
        caption: 'Desktop · Overview (sample data)',
        width: 1280,
        height: 800,
        viewport: 'desktop',
        mimeType: 'image/jpeg',
        data: desktopPreviewJpeg,
      },
      {
        id: 'mobile-overview',
        caption: 'Mobile · Overview (sample data)',
        width: 390,
        height: 844,
        viewport: 'mobile',
        mimeType: 'image/jpeg',
        data: mobilePreviewJpeg,
      },
    ],
  };
  await page.route(
    url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'),
    async route => {
      const request = route.request(),
        url = new URL(request.url()),
        path = url.pathname,
        method = request.method(),
        body = request.postDataJSON();
      requests.push({ path, method, body });
      const json = (value: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      if (path === '/api/status')
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
          model: 'test',
        });
      if (path === '/api/connectors')
        return json({ connectors: [], serverProposals: [], preparedDrafts: [], backgroundSync: true });
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/background/session') return json({ ready: true, modules: [...granted] });
      if (path === '/api/background/access') return json({ ready: granted.has(url.searchParams.get('module') || '') });
      if (path === '/api/background/policies') {
        if (method === 'POST') {
          policies.splice(0, policies.length, {
            ...body,
            schemaVersion: 1,
            moduleFingerprint: 'test',
            updatedAt: date,
          });
          return json({ policy: policies[0] });
        }
        return json({ policies });
      }
      if (path === '/api/background/records') return json({ records: [stockRecord] });
      if (path === '/api/background/receipts') return json({ receipts: [] });
      if (path === '/api/background/reviews' && method === 'POST') {
        const decided = body.decisions.map((decision: any) =>
          Object.assign(
            reviews.find(item => item.reviewId === decision.reviewId),
            { status: decision.verdict === 'approved' ? 'committed' : 'dismissed' },
          ),
        );
        return json({ reviews: decided });
      }
      if (path === '/api/background/reviews') return json({ reviews });
      if (path.startsWith('/api/background/reviews/') && method === 'POST') {
        const review = reviews.find(item => path.endsWith(item.reviewId));
        Object.assign(review, { status: 'committed' });
        return json({ review });
      }
      if (path === '/api/background/apps')
        return json({
          apps: [app],
          suggestions: [
            {
              schemaVersion: 1,
              suggestionId: 'idea-1',
              name: 'Watchlist dashboard',
              description: 'Create a table from my saved watchlist.',
              modules: [STOCKS_PROTOCOL_URI],
              recordCount: 1,
              status: 'available',
              createdAt: date,
            },
          ],
        });
      if (path.endsWith('/versions'))
        return json({
          versions: [
            {
              schemaVersion: 1,
              appId: app.appId,
              versionId,
              manifest: app.manifest,
              createdAt: date,
              artifactDigest: 'test',
            },
          ],
        });
      if (path.endsWith('/artifact')) return json(artifact);
      if (path.endsWith('/refresh-schedule')) return json({ schedule: null });
      if (path === '/api/background/jobs' && method === 'GET') return json({ jobs, inferenceReady: true });
      if (path === '/api/background/jobs' && method === 'POST') {
        const job: any = {
          id: `job-${jobs.length + 1}`,
          kind: body.kind,
          appContext: body.input.context,
          status: 'queued',
          title: body.kind === 'assistant.turn' ? 'Continue conversation' : 'Build your app',
          stage: 'queued',
          attempts: 0,
          maxAttempts: 3,
          createdAt: date,
          updatedAt: date,
          nextAttemptAt: date,
        };
        jobs.unshift(job);
        if (body.kind === 'assistant.turn')
          setTimeout(() => {
            const conversation = {
              id: 'conversation-cloud',
              logicalId: body.input.conversationKey,
              title: body.input.text.slice(0, 40),
              createdAt: date,
              updatedAt: date,
            };
            const userMessage = {
              id: 'message-user',
              logicalId: `${job.id}-user`,
              conversationId: conversation.id,
              role: 'user',
              content: body.input.text,
              createdAt: date,
            };
            const assistantMessage = {
              id: 'message-assistant',
              logicalId: `${job.id}-assistant`,
              conversationId: conversation.id,
              role: 'assistant',
              content: 'Saved after you left.',
              createdAt: date,
            };
            records.conversation.push(conversation);
            records.message.push(userMessage, assistantMessage);
            Object.assign(job, {
              status: 'succeeded',
              stage: 'completed',
              result: { conversation, userMessage, assistantMessage },
            });
          }, 700);
        return json({ job }, 202);
      }
      if (path.startsWith('/api/background/jobs/')) {
        const [, id, action] =
          path.match(/^\/api\/background\/jobs\/([^/]+)(?:\/(authorize|cancel|retry|answer))?$/) || [];
        const job = jobs.find(job => job.id === id);
        if (!job) return json({ error: 'Request unavailable.' }, 404);
        if (action && method === 'POST')
          job.status = action === 'cancel' ? 'cancelled' : action === 'authorize' ? 'succeeded' : 'queued';
        return json({ job });
      }
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/api/feedback' && method === 'POST') {
        return json(
          { submissionId: 'fb-srv-1', feedbackId: body?.feedbackId || 'fb-1', createdAt: date, bytes: 1024 },
          201,
        );
      }
      const messages = path.match(/^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/);
      if (messages)
        return json({
          [messages[2]]: records[messages[2] === 'messages' ? 'message' : 'run'].filter(
            record => record.conversationId === messages[1],
          ),
        });
      const list = path.match(/^\/__dwn-test\/records\/([^/]+)$/);
      if (list && method === 'POST') {
        const target = (records[list[1]] ??= []);
        const entry = { id: `${list[1]}-${target.length + 1}`, ...(body?.data ?? {}) };
        target.push(entry);
        return json({ record: entry }, 201);
      }
      if (list) return json({ records: records[list[1]] ?? [] });
      if (path === '/__dwn-test/protocols')
        return json({
          protocols: appModules.map(module => ({
            ...state(module),
            paths: module.paths.map(path => path.path),
            ...(module.id === 'warranties'
              ? { parentOptions: [[PROTOCOL_CATALOG.find(entry => entry.id === 'belongings')!.definition.module]] }
              : {}),
          })),
        });
      if (path.startsWith('/__dwn-test/protocols/')) {
        const key = decodeURIComponent(path.slice('/__dwn-test/protocols/'.length)).replace(/\/records$/, '');
        const module = appModules.find(module => module.id === key || module.protocol === key);
        return module
          ? json({ protocol: state(module), records: module.id === watchlist.id ? [stockRecord] : [] })
          : json({ error: 'Unknown module' }, 404);
      }
      if (path === '/__dwn-test/wallet/connect') {
        for (const uri of body.modules ?? []) granted.add(uri);
        return json({ ok: true });
      }
      if (path.startsWith('/__dwn-test/wallet/') || path === '/__dwn-test/sync')
        return json({ ok: true, remaining: 0 });
      return json({ error: `Unmocked ${path}` }, 404);
    },
  );
  return { requests, records, jobs, reviews, app, versionId, artifact };
}
async function navigation(page: Page) {
  await page.locator('.app-shell').waitFor({ state: 'visible' });
  const button = page.getByRole('button', { name: 'Open navigation' });
  if (await button.isVisible()) await button.click();
}
const creator = (page: Page) => page.getByRole('dialog', { name: 'Create a personal app' });
const appRequirements = 'What should this app do? (optional)';
const nextStep = async (form: ReturnType<Page['getByRole']>) => {
  await form.getByRole('button', { name: 'Continue', exact: true }).click();
};

test('data, apps and background activity replace worker setup and preserve module saving controls', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByText('Think together', { exact: true })).toHaveCount(0);
  await navigation(page);
  await page.getByRole('button', { name: 'Data', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your data', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Stock Watchlist/ }).click();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  await page.getByLabel('Capture policy').selectOption('automatic');
  await expect(page.getByRole('status')).toContainText('Routine saves are automatic');
  expect(
    mock.requests.some(request => request.path === '/api/background/policies' && request.body?.mode === 'automatic'),
  ).toBe(true);
  await navigation(page);
  await page.getByRole('button', { name: 'Apps', exact: true }).click();
  await page.getByText('Suggested apps (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Build this' }).click();
  await expect(creator(page).getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
  expect(mock.jobs).toHaveLength(0);
  await nextStep(creator(page));
  await expect(creator(page).getByLabel(appRequirements)).toBeEmpty();
  await nextStep(creator(page));
  await creator(page).getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');
  const suggestedBuild = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(suggestedBuild).toMatchObject({ suggestionId: 'idea-1', modules: [STOCKS_PROTOCOL_URI], request: '' });
  expect(suggestedBuild).not.toHaveProperty('writeModules');
  await expect(page.getByRole('heading', { name: 'Your apps', exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/fleet/workers' && request.method === 'POST')).toBe(false);
  await page.screenshot({ path: `/tmp/briand-activity-${testInfo.project.name}.png`, fullPage: true });
});

test('a collection builds from two modules with a user requirement and an explicit read-only limit', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  await page.goto('/?view=data');
  await page.getByRole('button', { name: /Stock Watchlist/ }).click();
  await page.getByRole('button', { name: 'Create an app' }).click();
  const form = creator(page);
  await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
  await form.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await nextStep(form);
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  const prompt = 'Help me decide which company to research next using my watchlist and open tasks.';
  await form.getByLabel(appRequirements).fill(prompt);
  await nextStep(form);
  await form.getByRole('radio', { name: /Read only/ }).check();
  expect(mock.jobs).toHaveLength(0);
  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  const build = page.getByRole('article', { name: 'App build' });
  await expect(build).toContainText('Building your app');
  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!;
  expect(submitted.body.input).toMatchObject({
    request: prompt,
    writeModules: [],
    publish: false,
    context: { module: STOCKS_PROTOCOL_URI },
  });
  expect(submitted.body.input.modules.sort()).toEqual([STOCKS_PROTOCOL_URI, tasks.protocol].sort());
  await page.reload();
  await expect(build).toContainText('Building your app');
  await expect(page.getByRole('heading', { name: 'Your data', exact: true })).toBeVisible();
  expect(mock.requests.filter(request => request.body?.kind === 'apps.build')).toHaveLength(1);
});

test('a child collection offers to add its parent before requesting wallet access', async ({ page }) => {
  const mock = await mockWorkspace(page, { granted: [] });
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  await form.getByRole('checkbox', { name: 'Warranties', exact: true }).check();
  await expect(form.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
  await expect(form.getByRole('checkbox', { name: 'Belongings', exact: true })).not.toBeChecked();
  expect(
    mock.requests.some(request => request.path === '/__dwn-test/wallet/connect' && request.body.modules.length),
  ).toBe(false);
  await form.getByRole('button', { name: 'Add Belongings', exact: true }).click();
  await expect(form.getByRole('checkbox', { name: 'Belongings', exact: true })).toBeChecked();
  await nextStep(form);
  await nextStep(form);
  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toBeVisible();
  const expected = appModules
    .filter(module => ['warranties', 'belongings'].includes(module.id))
    .map(module => module.protocol)
    .sort();
  expect(mock.requests.find(request => request.body?.kind === 'apps.build')?.body.input.modules).toEqual(expected);
});

test('a fresh wallet can select the whole directory and grants only app storage when building', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page, { connected: false, granted: [] });
  const choices = PROTOCOL_CATALOG.filter(bundle => !isPlatformModule(bundle.definition.module)).flatMap(bundle => {
    const parents = appModuleParentOptions(bundle, PROTOCOL_CATALOG);
    return parents.length ? [{ label: bundle.label, protocol: bundle.definition.module, parentOptions: parents }] : [];
  });
  await page.route('**/__dwn-test/protocols', route => route.fulfill({ json: { protocols: choices } }));
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  const open = page.getByRole('button', { name: 'Create app', exact: true });
  await open.click();
  const form = creator(page);
  const next = form.getByRole('button', { name: 'Continue', exact: true });
  const option = (label: string) => form.getByRole('checkbox', { name: label, exact: true });
  const moduleApprovals = () =>
    mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect' && request.body.modules.length);
  await expect(next).toBeDisabled();
  for (const module of appModules.slice(0, 6)) await option(module.label).check();
  await form.getByRole('button', { name: 'Selected (6)' }).click();
  await expect(option('Learning Plans')).toHaveCount(0);
  await expect(option(appModules[5].label)).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  expect(moduleApprovals()).toHaveLength(0);
  expect(mock.jobs).toHaveLength(0);

  await open.click();
  await expect(next).toBeDisabled();
  await option(watchlist.label).check();
  const search = form.getByRole('searchbox', { name: 'Search modules' });
  await search.fill('Task');
  await expect(option('Bookmarks')).toHaveCount(0);
  await form.getByRole('button', { name: 'Select matches' }).click();
  await search.fill('');
  await expect(option(tasks.label)).toBeChecked();
  await expect(option(watchlist.label)).toBeChecked();
  await form.getByRole('button', { name: 'Select all' }).click();
  await expect(form.getByRole('button', { name: `Selected (${choices.length})` })).toBeVisible();
  await expect(option('Goals')).toBeChecked();
  await page.screenshot({ path: `/tmp/briand-app-creator-${testInfo.project.name}.png`, fullPage: true });
  await nextStep(form);
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  await nextStep(form);
  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');
  const grants = moduleApprovals();
  expect(grants).toHaveLength(1);
  expect(grants[0].body.modules).toEqual([APPS_PROTOCOL_URI]);
  expect(grants[0].body.access).toBe('write');
  const submitted = mock.requests.filter(request => request.body?.kind === 'apps.build');
  expect(submitted).toHaveLength(1);
  expect(submitted[0].body.input).toMatchObject({ request: '', publish: false });
  expect(submitted[0].body.input).not.toHaveProperty('writeModules');
  expect([...submitted[0].body.input.modules].sort()).toEqual(choices.map(module => module.protocol).sort());
});

test('a retry reuses the same build intent until the user changes its description', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const attempts: Array<{ requestId: string; input: { request: string; modules: string[] } }> = [];
  await page.route('**/api/background/jobs', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      if (body.kind === 'apps.build') {
        attempts.push(body);
        if (attempts.length <= 2) return route.fulfill({ status: 503, json: { error: 'Build request interrupted.' } });
      }
    }
    await route.fallback();
  });
  await page.goto('/?view=data&module=' + encodeURIComponent(watchlist.protocol));
  await page.getByRole('button', { name: 'Create an app' }).click();
  const form = creator(page);
  await nextStep(form);
  await form.getByLabel(appRequirements).fill('Show my tickers.');
  await nextStep(form);
  const submit = form.getByRole('button', { name: 'Build app', exact: true });
  await submit.click();
  await expect(page.getByText('Build request interrupted.', { exact: true })).toBeVisible();
  await submit.click();
  await expect.poll(() => attempts.length).toBe(2);
  await expect(submit).toBeEnabled();
  await form.getByRole('button', { name: 'Back', exact: true }).click();
  await form.getByLabel(appRequirements).fill('Group tickers by exchange.');
  await nextStep(form);
  await submit.click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');
  expect(attempts.map(attempt => attempt.input.request)).toEqual([
    'Show my tickers.',
    'Show my tickers.',
    'Group tickers by exchange.',
  ]);
  expect(attempts[0].requestId).toBeTruthy();
  expect(attempts[1].requestId).toBe(attempts[0].requestId);
  expect(attempts[2].requestId).not.toBe(attempts[1].requestId);
  expect(mock.jobs).toHaveLength(1);
});

test('an already-authorized connection stays ready after reload without another enable action', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await navigation(page);
  await expect(page.getByRole('button', { name: 'Settings and identity' })).toContainText('Wallet connected');
  await expect(page.getByRole('button', { name: /Enable background work/ })).toHaveCount(0);
  await page.reload();
  await navigation(page);
  await expect(page.getByRole('button', { name: 'Settings and identity' })).toContainText('Wallet connected');
  expect(mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect')).toHaveLength(0);
});

test('the initial wallet connection automatically supplies worker access without a second approval dialog', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, { connected: false });
  await page.route('**/src/workers-client.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
export const browserWorkers={getStatus:async()=>({machine:{machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}}}),verifyAndPinMachineEnclave:async()=>({kty:'EC'}),listPendingProposals:async()=>({proposals:[]})};
`,
    }),
  );
  let ready = false,
    transfers = 0;
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') {
      transfers++;
      ready = true;
    }
    return route.fulfill({ json: { ready, modules: ready ? [APPS_PROTOCOL_URI] : [] } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).first().click();
  await navigation(page);
  await expect(page.getByRole('button', { name: 'Settings and identity' })).toContainText('Wallet connected');
  expect(mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect')).toHaveLength(1);
  expect(transfers).toBe(1);
  await expect(page.getByRole('heading', { name: 'Enable background work', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Enable background work/ })).toHaveCount(0);
});

test('a linked request shows only the verified requester and scope, then resumes that job', async ({ page }) => {
  const mock = await mockWorkspace(page);
  let granted = false;
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: granted } }));
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') granted = true;
    return route.fulfill({ json: { ready: true, modules: granted ? [STOCKS_PROTOCOL_URI] : [] } });
  });
  await page.route('**/src/workers-client.ts*', route =>
    route.fulfill({
      contentType: 'application/javascript',
      body: `
export const browserWorkers={getStatus:async()=>({machine:{machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}}}),verifyAndPinMachineEnclave:async()=>({kty:'EC'}),listPendingProposals:async()=>({proposals:[]})};
`,
    }),
  );
  const job = {
    id: 'job-claude',
    kind: 'records.read',
    title: 'Read saved records',
    status: 'queued',
    createdAt: date,
    origin: { channel: 'mcp', actorId: 'actor-claude' },
    result: { permissionRequest: { modules: [STOCKS_PROTOCOL_URI], access: 'read', connectorName: 'Claude' } },
  };
  mock.jobs.push(job, { ...job, id: 'job-other', title: 'Unrelated request', status: 'waiting_permission' });
  await page.goto('/?view=activity&job=job-claude&module=ignored&connectorName=Untrusted');
  await expect(page.getByText('Working on your request…')).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/authorize'))).toBe(false);
  job.status = 'waiting_permission';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Claude needs wallet permission to read Stock Watchlists.')).toBeVisible();
  await expect(page.getByText('Unrelated request')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Stock Watchlist/ })).toBeVisible();
  await page.getByRole('button', { name: 'Allow access' }).click();
  await expect(page.getByRole('heading', { name: 'Request complete' })).toBeVisible();
  const wallet = mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect');
  expect(wallet.map(request => request.body)).toEqual([{ modules: [STOCKS_PROTOCOL_URI], access: 'read' }]);
  expect(
    mock.requests.filter(request => request.path.endsWith('/authorize')).map(request => [request.path, request.body]),
  ).toEqual([['/api/background/jobs/job-claude/authorize', { modules: [STOCKS_PROTOCOL_URI], access: 'read' }]]);
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Request complete' })).toBeVisible();
  expect(mock.jobs[1].status).toBe('waiting_permission');
});

test('declining a linked write request cancels only that request without opening a wallet', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.jobs.push({
    id: 'job-decline',
    kind: 'capture.records',
    title: 'Save records',
    status: 'waiting_permission',
    createdAt: date,
    origin: { channel: 'mcp', actorId: 'actor-cursor' },
    result: { permissionRequest: { modules: [STOCKS_PROTOCOL_URI], access: 'write', connectorName: 'Cursor' } },
  });
  await page.goto('/?view=activity&job=job-decline');
  await expect(page.getByText('Cursor needs wallet permission to read and save Stock Watchlists.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Request cancelled' })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-decline/cancel')).toBe(true);
  expect(
    mock.requests.some(request => request.path.endsWith('/authorize') || request.path === '/__dwn-test/wallet/connect'),
  ).toBe(false);
});

test('inline wallet access requests show Briand explanation first, open wallet only on click, and pause recoverably if closed', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-inline-access';
  const job = {
    id: 'job-native',
    kind: 'assistant.turn',
    title: 'Continue conversation',
    status: 'waiting_permission',
    createdAt: date,
    origin: { channel: 'site', actorId: 'actor-site' },
    progress: {
      conversation: { id: convId, title: 'Check my watchlist', createdAt: date, updatedAt: date },
      userMessage: {
        id: 'msg-user-1',
        logicalId: 'job-native-user',
        conversationId: convId,
        role: 'user',
        content: 'Show my saved stocks.',
        createdAt: date,
      },
      draftText: 'I need access to your **Stock Watchlists** collection to read the symbols you saved.',
    },
    result: { permissionRequest: { modules: [STOCKS_PROTOCOL_URI], access: 'write' } },
  };
  mock.jobs.push(job);
  await page.route('**/api/background/jobs', route =>
    route.fulfill({
      status: route.request().method() === 'POST' ? 202 : 200,
      json: route.request().method() === 'POST' ? { job } : { jobs: mock.jobs },
    }),
  );
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: false } }));
  let walletRequests = 0;
  await page.route('**/__dwn-test/wallet/connect', route => {
    walletRequests++;
    return route.fulfill({ status: 403, json: { error: '[@enbox/browser] Connect cancelled.' } });
  });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Show my saved stocks.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  // Briand displays its inline explanation and the inline Allow access prompt without auto-opening the wallet.
  await expect(page.getByText('I need access to your')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Allow access', exact: true })).toBeVisible();
  expect(walletRequests).toBe(0);
  // Clicking Allow access explicitly opens the wallet modal; cancelling the wallet keeps the request paused.
  await page.getByRole('button', { name: 'Allow access', exact: true }).click();
  await expect.poll(() => walletRequests).toBe(1);
  await navigation(page);
  await expect(page.getByTestId('sidebar-inbox-count')).toHaveText('1');
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-native/cancel')).toBe(false);
  expect(mock.requests.some(request => request.path.endsWith('/authorize'))).toBe(false);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  expect(walletRequests).toBe(1);
  // Opening the paused request shows recoverable Allow access + explicit Cancel without auto-opening the wallet.
  await page.goto('/?view=activity&job=job-native');
  await expect(page.getByRole('button', { name: 'Allow access', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Request cancelled' })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-native/cancel')).toBe(true);
  expect(walletRequests).toBe(1);
});

test('inline review displays research findings above proposed records and opens the wallet only on Save, never on Dismiss', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-inline-review';
  const job = {
    id: 'job-events-review',
    kind: 'assistant.turn',
    title: 'Continue conversation',
    status: 'waiting_review',
    createdAt: date,
    origin: { channel: 'site', actorId: 'actor-site' },
    progress: {
      conversation: { id: convId, title: 'AI & Identity conferences', createdAt: date, updatedAt: date },
      userMessage: {
        id: 'msg-ev-user',
        logicalId: 'job-events-review-user',
        conversationId: convId,
        role: 'user',
        content: 'Find AI and Identity conferences and save them.',
        createdAt: date,
      },
      draftText:
        'Here is a great self-sovereign identity conference:\n\n- **Internet Identity Workshop 42** in Mountain View, CA',
    },
    result: { reviewId: 'rev-iiw', reviewIds: ['rev-iiw'], requiredAccess: { [STOCKS_PROTOCOL_URI]: 'write' } },
  };
  mock.jobs.push(job);
  mock.reviews.push({
    schemaVersion: 1,
    reviewId: 'rev-iiw',
    jobId: 'job-events-review',
    reason: 'Review these fields and enable wallet access to Stock Watchlists before saving.',
    requiredAccess: { [STOCKS_PROTOCOL_URI]: 'write' },
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id: 'cand-iiw',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      data: { name: 'AI & Identity' },
      confidence: 0.99,
      evidence: {
        source: 'site',
        sourceId: 'msg-ev-user',
        conversationId: convId,
        excerpt: 'Find AI and Identity conferences',
      },
    },
  });
  await page.route('**/api/background/jobs', route =>
    route.fulfill({
      status: route.request().method() === 'POST' ? 202 : 200,
      json: route.request().method() === 'POST' ? { job } : { jobs: mock.jobs },
    }),
  );
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: false } }));
  let walletRequests = 0;
  await page.route('**/__dwn-test/wallet/connect', route => {
    walletRequests++;
    return route.fulfill({ status: 403, json: { error: '[@enbox/browser] Connect cancelled.' } });
  });
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Find AI and Identity conferences and save them.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  // Both the draft findings and the proposed record card appear inline with the wallet hint, and zero wallet popups fire automatically.
  await expect(page.getByText('Internet Identity Workshop 42')).toBeVisible();
  await expect(page.getByText('AI & Identity', { exact: true })).toBeVisible();
  await expect(page.getByText(/allow access to Stock Watchlists only when you save/i)).toBeVisible();
  expect(walletRequests).toBe(0);
  // Dismissing proposed records never opens the wallet.
  await page.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect
    .poll(() => mock.requests.some(request => request.path === '/api/background/reviews' && request.method === 'POST'))
    .toBe(true);
  expect(walletRequests).toBe(0);
});

test('a reload detaches the observer without cancelling accepted chat work', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Continue while I am away');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect
    .poll(() => mock.requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST'))
    .toBe(true);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await navigation(page);
  await page.getByRole('button', { name: 'Continue while I am away', exact: true }).click({ timeout: 12_000 });
  await expect(page.getByText('Saved after you left.')).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/cancel'))).toBe(false);
});

test('a confirmed save in chat opens its collection with the saved records already visible', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const conversation = { id: 'conversation-1', title: 'My watchlist', createdAt: date, updatedAt: date };
  mock.records.conversation.push(conversation);
  mock.records.message.push({
    id: 'message-1',
    role: 'assistant',
    content: 'Saved EXAMPLE to your watchlist.',
    conversationId: conversation.id,
    savedModules: [STOCKS_PROTOCOL_URI],
    createdAt: date,
  });
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await navigation(page);
  await page.getByRole('button', { name: 'My watchlist', exact: true }).click();
  await page.getByRole('button', { name: 'View saved records' }).click();
  await expect(page.getByRole('heading', { name: /Stock Watchlist/ })).toBeVisible();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/__dwn-test/wallet/connect')).toBe(false);
  await page.reload();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
});

test('a collection link stays on its records when the wallet becomes available after navigation', async ({ page }) => {
  await mockWorkspace(page, { connected: false });
  await page.goto('/?view=data&module=' + encodeURIComponent(STOCKS_PROTOCOL_URI));
  await page.getByRole('button', { name: 'Connect wallet', exact: true }).click();
  await expect(page.getByRole('heading', { name: /Stock Watchlist/ })).toBeVisible();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  expect(new URL(page.url()).searchParams.get('module')).toBe(STOCKS_PROTOCOL_URI);
});

test('a save to two modules preselects both, then builds, previews and publishes in the originating chat across reload', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({ id: 'thread-1', title: 'Stocks', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'saved-1',
    role: 'assistant',
    content: 'Watchlist and task saved.',
    conversationId: 'thread-1',
    savedModules: [STOCKS_PROTOCOL_URI, tasks.protocol],
    createdAt: date,
  });
  await page.goto('/?conversation=thread-1');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
  await expect(form.getByRole('checkbox', { name: tasks.label, exact: true })).toBeChecked();
  await nextStep(form);
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  await nextStep(form);
  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  const build = page.getByRole('article', { name: 'App build' });
  await expect(build).toContainText('Building your app');
  const input = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(input).toMatchObject({ request: '', publish: false });
  expect(input).not.toHaveProperty('writeModules');
  expect([...input.modules].sort()).toEqual([STOCKS_PROTOCOL_URI, tasks.protocol].sort());
  expect(mock.jobs[0].appContext).toEqual({ conversationId: 'thread-1', messageId: 'saved-1' });
  mock.jobs[0].status = 'succeeded';
  mock.jobs[0].result = { app: mock.app, versionId: mock.versionId };
  await page.reload();
  await build.getByRole('button', { name: 'Preview app' }).click();
  await expect(page.getByText('Demo screenshots (sample data)')).toBeVisible();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Desktop · Overview (sample data)');
  await expect(page.locator('iframe')).toHaveCount(0);
  await page.getByRole('button', { name: 'Close preview' }).click();
  await build.getByRole('button', { name: 'Publish app' }).click();
  await expect(build).toContainText('Publishing');
  await expect.poll(() => mock.jobs.some(job => job.kind === 'apps.publish')).toBe(true);
  const publication = mock.jobs.find(job => job.kind === 'apps.publish')!;
  expect(publication.appContext).toEqual({ buildJobId: 'job-1' });
  const publicUrl = 'https://my-watchlist.example/';
  publication.status = 'succeeded';
  publication.result = { app: mock.app, publication: { url: publicUrl } };
  Object.assign(mock.app, { status: 'published', publishedVersion: mock.versionId, publishedUrl: publicUrl });
  mock.jobs[1].publicationJob = publication;
  await page.reload();
  await expect(build.getByRole('link', { name: 'Open app' })).toHaveAttribute('href', publicUrl);
  await expect(page.getByText('Watchlist and task saved.', { exact: true })).toBeVisible();
  expect(mock.requests.filter(request => request.body?.kind === 'apps.build')).toHaveLength(1);
  expect(mock.requests.filter(request => request.body?.kind === 'apps.publish')).toHaveLength(1);
});

test('natural chat restores an older build by its message reference and follows its automatic publication', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({ id: 'chat-app', title: 'An app for my list', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'builder-reply',
    conversationId: 'chat-app',
    role: 'assistant',
    content: 'Your app is building.',
    appBuildJobIds: ['job-earlier'],
    createdAt: date,
  });
  const build = {
    id: 'job-earlier',
    kind: 'apps.build',
    status: 'succeeded',
    title: 'Make an app',
    stage: 'completed',
    createdAt: date,
    updatedAt: date,
    result: { app: mock.app, versionId: mock.versionId, publicationRequested: true },
    publicationJob: { id: 'job-publish-earlier', kind: 'apps.publish', status: 'queued', result: undefined as unknown },
  };
  mock.jobs.push(build);
  await page.route('**/api/background/jobs', route => route.fulfill({ json: { jobs: [] } }));
  await page.goto('/?conversation=chat-app');
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card).toContainText('Publishing');
  await expect(card.getByRole('link', { name: 'Open app' })).toHaveCount(0);
  build.publicationJob.status = 'succeeded';
  build.publicationJob.result = { publication: { url: 'https://earlier-app.example/' } };
  Object.assign(mock.app, {
    status: 'published',
    publishedVersion: mock.versionId,
    publishedUrl: 'https://earlier-app.example/',
  });
  await expect(card.getByRole('link', { name: 'Open app' })).toHaveAttribute('href', 'https://earlier-app.example/');
  expect(mock.requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST')).toBe(
    false,
  );
});

test('an app build question is answered in its collection without leaving Data', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const job = {
    id: 'job-question',
    kind: 'apps.build',
    status: 'waiting_review',
    title: 'Build your app',
    stage: 'waiting_review',
    createdAt: date,
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: { question: 'Which summary should the app show?' },
  };
  mock.jobs.push(job);
  let answer: unknown;
  await page.route('**/api/background/jobs/job-question/answer', route => {
    answer = route.request().postDataJSON();
    job.status = 'queued';
    return route.fulfill({ json: { job } });
  });
  await page.goto(`/?view=data&module=${encodeURIComponent(STOCKS_PROTOCOL_URI)}`);
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card.getByText('One question before building')).toBeVisible();
  await card.getByLabel('Which summary should the app show?').fill('A list of saved symbols.');
  await card.getByRole('button', { name: 'Continue build' }).click();
  await expect(card).toContainText('Building your app');
  expect(answer).toEqual({ answer: 'A list of saved symbols.', approveSharing: false });
  await expect(page.getByRole('heading', { name: 'Your data', exact: true })).toBeVisible();
});

test('sharing a field with an outside service is one clear choice, with no typing', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const job = {
    id: 'job-sharing',
    kind: 'apps.build',
    status: 'waiting_review',
    title: 'Build your app',
    stage: 'waiting_review',
    createdAt: date,
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: {
      question: 'To work, this app would share reason from Stock Watchlists with research.example.com.',
      sharingApprovals: ['key-1'],
      sharing: [{ field: 'reason', collection: 'Stock Watchlists', host: 'research.example.com' }],
    },
  };
  mock.jobs.push(job);
  let answer: unknown;
  await page.route('**/api/background/jobs/job-sharing/answer', route => {
    answer = route.request().postDataJSON();
    job.status = 'queued';
    return route.fulfill({ json: { job } });
  });
  await page.goto(`/?view=data&module=${encodeURIComponent(STOCKS_PROTOCOL_URI)}`);
  const decision = page.getByRole('region', { name: 'Sharing decision' });
  await expect(decision.getByRole('heading', { name: 'Share with research.example.com?' })).toBeVisible();
  await expect(decision.getByRole('listitem')).toHaveText('Reason from Stock Watchlistsresearch.example.com');
  await expect(decision.getByRole('checkbox')).toHaveCount(0);
  await decision.getByRole('button', { name: 'Allow' }).click();
  await expect.poll(() => answer).toEqual({ answer: 'Allow sharing.', approveSharing: true });
});

test('a connector preview link opens the requested saved app version', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto(`/?view=apps&app=${mock.app.appId}&version=${mock.versionId}`);
  await expect(page.getByRole('dialog', { name: 'My watchlist' })).toBeVisible();
  await expect(page.getByText('Demo screenshots (sample data)')).toBeVisible();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Desktop · Overview (sample data)');
  await expect(page.locator('iframe')).toHaveCount(0);
});

for (const access of ['existing', 'automatic', 'read-only']) {
  test(`revising an app with ${access} access submits the selected permission ceiling`, async ({ page }) => {
    const mock = await mockWorkspace(page);
    mock.app.manifest.bindings.push({
      module: tasks.protocol,
      fingerprint: 'example-tasks',
      paths: ['task'],
      permissions: ['read', 'write'],
    });
    await page.goto(`/?view=apps&app=${mock.app.appId}&version=${mock.versionId}`);
    await page.getByRole('button', { name: 'Edit app', exact: true }).click();
    const form = page.getByRole('dialog', { name: 'Request changes to My watchlist' });
    await expect(form.getByRole('button', { name: 'Update app' })).toBeDisabled();
    await form.getByRole('button', { name: '+ Collections' }).click();
    await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
    await expect(form.getByRole('checkbox', { name: tasks.label, exact: true })).toBeChecked();
    await form.getByRole('checkbox', { name: 'Bookmarks', exact: true }).check();
    await form.getByRole('button', { name: 'Done', exact: true }).click();
    await form.getByLabel('What should change or improve?').fill('Add a ticker filter and include Bookmarks.');
    await form.getByText('Advanced options', { exact: true }).click();
    const keepCurrent = form.getByRole('radio', { name: /Keep current access/ });
    await expect(keepCurrent).toBeChecked();
    if (access === 'automatic') await form.getByRole('radio', { name: /Choose based on app features/ }).check();
    if (access === 'read-only') await form.getByRole('radio', { name: /Read only/ }).check();
    await form.getByRole('button', { name: 'Update app', exact: true }).click();
    await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');
    const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
    const modules = [watchlist.protocol, tasks.protocol, appModules[2].protocol].sort();
    expect(submitted).toMatchObject({
      appId: mock.app.appId,
      modules,
      interactive: 'auto',
      publish: false,
      revisionAccess: access === 'existing' ? 'keep' : access,
    });
    if (access === 'existing') expect(submitted.writeModules).toBeUndefined();
    else expect(submitted.writeModules).toEqual(access === 'automatic' ? modules : []);
  });
}

test('an app preview renders demo screenshots and keeps optional actions tucked away', async ({ page }, testInfo) => {
  const mock = await mockWorkspace(page);
  await page.goto('/?view=apps');
  const previewButton = page.getByRole('button', { name: 'Preview app' });
  await expect(previewButton).toBeVisible();
  await page.screenshot({ path: `/tmp/briand-app-library-${testInfo.project.name}.png`, fullPage: true });
  await previewButton.click();
  await expect(page.getByText('Demo screenshots (sample data)')).toBeVisible();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Desktop · Overview (sample data)');
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export source' })).toBeHidden();
  await page.getByText('App options', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Export source' })).toBeVisible();
  await expect(page.getByLabel('Background refresh')).toHaveCount(0);
  expect(mock.requests.some(request => request.path.endsWith('/refresh-schedule'))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(previewButton).toBeFocused();
});

test('an app version without captured screenshots shows a clear empty state with no iframe', async ({ page }) => {
  const { app, artifact, versionId } = await mockWorkspace(page);
  artifact.previews = [];
  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);
  await expect(page.getByText('Preview screenshots aren’t available for this version yet.')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('an app preview renders desktop and mobile demo screenshots with viewport framing and external service disclosure', async ({
  page,
}) => {
  const { app, artifact, versionId } = await mockWorkspace(page);
  (app.manifest as { dataSources: unknown[] }).dataSources = [
    {
      id: 'esri-topo-tiles',
      label: 'Esri ArcGIS World Topo Tiles',
      purpose: 'display interactive map tiles',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      format: 'text',
    },
  ];
  artifact.files = [artifactFile('manifest.json', JSON.stringify(app.manifest))];
  artifact.previews = [
    {
      id: 'desktop-overview',
      caption: 'Desktop · Overview (sample data)',
      width: 1280,
      height: 800,
      viewport: 'desktop',
      mimeType: 'image/jpeg',
      data: desktopPreviewJpeg,
    },
    {
      id: 'mobile-overview',
      caption: 'Mobile · Overview (sample data)',
      width: 390,
      height: 844,
      viewport: 'mobile',
      mimeType: 'image/jpeg',
      data: mobilePreviewJpeg,
    },
    {
      id: 'desktop-map-view',
      caption: 'Desktop · Map View (sample data)',
      width: 1280,
      height: 800,
      viewport: 'desktop',
      mimeType: 'image/jpeg',
      data: desktopPreviewJpeg,
    },
  ];

  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);

  await expect(page.getByText('Demo screenshots (sample data)')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByText('1 / 3')).toBeVisible();
  await expect(page.locator('.app-viewport-badge')).toHaveText('Desktop');
  await expect(page.locator('.app-screenshot-stage')).toHaveClass(/is-desktop/);
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Desktop · Overview (sample data)');
  await expect(page.getByText('External services used by this app')).toBeVisible();
  await expect(
    page.getByText('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}'),
  ).toBeVisible();
  await expect(page.getByText('display interactive map tiles')).toBeVisible();

  await page.getByRole('button', { name: 'Next screenshot' }).click();
  await expect(page.getByText('2 / 3')).toBeVisible();
  await expect(page.locator('.app-viewport-badge')).toHaveText('Mobile');
  await expect(page.locator('.app-screenshot-stage')).toHaveClass(/is-mobile/);
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Mobile · Overview (sample data)');

  await page.getByRole('button', { name: 'Previous screenshot' }).click();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Desktop · Overview (sample data)');

  await page.getByRole('button', { name: 'Desktop · Map View (sample data)' }).click();
  await expect(page.getByText('3 / 3')).toBeVisible();
});

test('capture review makes routine saving an explicit per-module choice', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.reviews.push({
    schemaVersion: 1,
    reviewId: 'first-module-review',
    jobId: 'capture-job',
    reason: 'Review these fields before saving.',
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id: 'candidate-1',
      module: STOCKS_PROTOCOL_URI,
      path: 'watchlist',
      data: { name: 'EXAMPLE' },
      confidence: 0.99,
      evidence: { source: 'site', sourceId: 'message-1', excerpt: 'Watch EXAMPLE.' },
    },
  });
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save this watchlist to Stock Watchlists' });
  await expect(card.getByText('EXAMPLE', { exact: true })).toBeVisible();
  const optIn = card.getByRole('checkbox', { name: /Auto-save routine Stock Watchlists next time/ });
  await expect(optIn).not.toBeChecked();
  await optIn.check();
  await card.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(card).toHaveCount(0);
  const policy = mock.requests.findIndex(
    request => request.path === '/api/background/policies' && request.method === 'POST',
  );
  const verdict = mock.requests.findIndex(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(policy).toBeGreaterThan(-1);
  expect(verdict).toBeGreaterThan(policy);
  expect(mock.requests[policy].body).toMatchObject({ module: STOCKS_PROTOCOL_URI, mode: 'automatic' });
  expect(mock.requests[verdict].body.decisions).toEqual([
    { reviewId: 'first-module-review', verdict: 'approved', data: { name: 'EXAMPLE' } },
  ]);
});

test('the Inbox asks only what you can answer there, once each, and its badge counts only those', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol)],
  });
  mock.jobs.push(
    {
      id: 'job-share',
      kind: 'apps.build',
      status: 'waiting_review',
      title: 'Build your app',
      stage: 'waiting_review',
      createdAt: date,
      updatedAt: date,
      result: {
        question: 'To work, this app would share symbol from Stock Watchlists with quotes.example.com.',
        sharingApprovals: ['key-1'],
        sharing: [{ field: 'symbol', collection: 'Stock Watchlists', host: 'quotes.example.com' }],
      },
    },
    {
      id: 'job-lapsed',
      kind: 'assistant.turn',
      status: 'waiting_permission',
      title: 'Continue conversation',
      stage: 'waiting_permission',
      createdAt: date,
      updatedAt: date,
      error: { code: 'NO_DELEGATED_SESSION', message: 'Renew your wallet access to continue this job.' },
    },
    {
      id: 'job-saving',
      kind: 'assistant.turn',
      status: 'waiting_review',
      title: 'Continue conversation',
      stage: 'waiting_review',
      createdAt: date,
      updatedAt: date,
      error: { code: 'CAPTURE_REVIEW_REQUIRED', message: '1 records are waiting for your review.' },
      result: { reviewId: 'task-1', reviewIds: ['task-1'] },
    },
    {
      id: 'job-broken',
      kind: 'assistant.turn',
      status: 'failed',
      title: 'Continue conversation',
      stage: 'failed',
      createdAt: date,
      updatedAt: date,
      error: { code: 'EXECUTION_FAILED', message: 'The model was unavailable.' },
    },
  );
  mock.reviews.push({
    schemaVersion: 1,
    reviewId: 'task-1',
    jobId: 'job-saving',
    reason: 'Automatic saving is not enabled for this module version.',
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id: 'task-1',
      module: tasks.protocol,
      path: 'task',
      data: { title: 'Renew passport' },
      confidence: 0.99,
      evidence: { source: 'site', sourceId: 'm1', excerpt: 'Remind me to renew my passport.' },
    },
  });
  await page.goto('/?view=activity');
  await navigation(page);
  // Three things wait on you; the failure shows in Recent activity but cannot be cleared, so it is not counted.
  await expect(page.getByTestId('sidebar-inbox-count')).toHaveText('3');
  await page
    .getByRole('navigation', { name: 'Workspace' })
    .getByRole('button', { name: /^Inbox/ })
    .click();
  const waiting = page
    .locator('.activity-grouping')
    .filter({ has: page.getByRole('heading', { name: 'Waiting for you' }) });
  await expect(page.getByRole('article', { name: 'Save this task to Tasks' })).toBeVisible();
  // The save shows once, as its record; no second, inert card for the same request.
  await expect(waiting.getByText('1 records are waiting for your review.')).toHaveCount(0);
  const share = waiting.getByRole('region', { name: 'Sharing decision' });
  await expect(share.getByRole('heading', { name: 'Share with quotes.example.com?' })).toBeVisible();
  await expect(waiting.getByRole('textbox', { name: 'App builder answer' })).toHaveCount(0);
  await expect(waiting.getByRole('checkbox')).toHaveCount(0);
  const lapsed = waiting.getByRole('article', { name: 'Renew access for Continue conversation' });
  await expect(lapsed.getByRole('heading', { name: 'Refresh Briand’s wallet access' })).toBeVisible();
  await waiting.screenshot({ path: '/tmp/briand-inbox-waiting-' + testInfo.project.name + '.png' });
  await lapsed.getByRole('button', { name: 'Refresh and continue' }).click();
  await expect
    .poll(() =>
      mock.requests.some(
        request => request.path === '/api/background/jobs/job-lapsed/retry' && request.method === 'POST',
      ),
    )
    .toBe(true);
  // The worker got the browser's approval again before the request resumed.
  const order = mock.requests.map(request => request.method + ' ' + request.path);
  expect(order.lastIndexOf('POST /api/background/session')).toBeGreaterThan(-1);
  expect(order.lastIndexOf('POST /api/background/session')).toBeLessThan(
    order.indexOf('POST /api/background/jobs/job-lapsed/retry'),
  );
  await share.getByRole('button', { name: 'Allow' }).click();
  await expect
    .poll(() => mock.requests.find(request => request.path === '/api/background/jobs/job-share/answer')?.body)
    .toEqual({ answer: 'Allow sharing.', approveSharing: true });
});

test('one request saves its records together, skipping the ones left unticked', async ({ page }) => {
  const bills = 'https://enbox.id/modules/bills/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), bills],
  });
  const bill = (id: string, payee: string, amount: string) => ({
    schemaVersion: 1,
    reviewId: id,
    jobId: 'bills-job',
    reason: 'Automatic saving is not enabled for this module version. This change contains sensitive data.',
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id,
      module: bills,
      path: 'bill',
      data: { payee, amount: { amount, currency: 'USD' }, state: 'due', recurrence: { frequency: 'monthly' } },
      confidence: 0.99,
      evidence: {
        source: 'site',
        sourceId: 'm1',
        excerpt: 'Track rent at $3,350 a month and electricity at $125 a month.',
      },
    },
  });
  mock.reviews.push(bill('rent', 'Rent', '3350'), bill('power', 'Electricity', '125'), bill('extra', 'Parking', '80'));
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save 3 bills to Bills' });
  await expect(card.getByText('Bills can hold private details, so Briand checks first.')).toBeVisible();
  await expect(card.getByText('$3,350.00', { exact: true })).toBeVisible();
  await expect(card.getByText('Monthly', { exact: true }).first()).toBeVisible();
  await expect(card.getByText(/recordId|contextId/)).toHaveCount(0);
  await card.getByRole('checkbox', { name: 'Include Parking' }).uncheck();
  await card.getByRole('button', { name: 'Save 2 selected' }).click();
  await expect(card).toHaveCount(0);
  const decisions = mock.requests.filter(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(decisions).toHaveLength(1);
  expect(decisions[0].body.decisions.map((decision: any) => [decision.reviewId, decision.verdict])).toEqual([
    ['rent', 'approved'],
    ['power', 'approved'],
    ['extra', 'dismissed'],
  ]);
});

test('Data shows watchlists by name and loads each one’s stocks when it is opened', async ({ page }, testInfo) => {
  await mockWorkspace(page);
  const requests: Array<string | null> = [];
  await page.route(
    url => url.pathname === '/__dwn-test/protocols/stock-watchlists/records',
    route => {
      const url = new URL(route.request().url());
      const parent = url.searchParams.get('parentContextId');
      const records =
        url.searchParams.get('path') === 'watchlist'
          ? ['Research', 'Energy'].map((name, i) => ({ id: 'list' + i, contextId: 'list' + i, data: { name } }))
          : (requests.push(parent),
            [
              {
                id: 'ticker',
                contextId: parent + '/ticker',
                data: { symbol: parent === 'list0' ? 'GOOG' : 'NEE', state: 'watching' },
              },
            ]);
      return route.fulfill({ json: { records } });
    },
  );
  await page.goto('/?view=data');
  await page.getByLabel('Search module directory').fill('Stock');
  await page.getByRole('button', { name: /Stock Watchlist/ }).click();
  const research = page.getByRole('button', { name: /^Research/ });
  await expect(research).toBeVisible();
  await expect(page.getByRole('button', { name: /^Energy/ })).toBeVisible();
  expect(requests).toEqual([]);
  await research.click();
  await expect(page.getByRole('heading', { name: 'Stocks' })).toBeVisible();
  await expect(page.getByText('GOOG', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /^Energy/ }).click();
  await expect(page.getByText('NEE', { exact: true })).toBeVisible();
  expect(requests).toEqual(['list0', 'list1']);
  await expect(page.locator('.record-tree').getByText(/list0|contextId|record ID/i)).toHaveCount(0);
  await page.screenshot({ path: '/tmp/briand-directory-' + testInfo.project.name + '.png', fullPage: true });
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('button', { name: 'All modules' }).click();
    await expect(page.getByLabel('Search module directory')).toBeFocused();
    await expect(page.getByLabel('Search module directory')).toHaveValue('Stock');
  }
});

test('the module structure is folded away, then explains each record type, its fields and sharing in plain words', async ({
  page,
}) => {
  await mockWorkspace(page);
  await page.goto('/?view=data&module=stock-watchlists');
  const structure = page.getByRole('region', { name: 'How Stock Watchlists is organised' });
  await expect(page.getByText('Module structure', { exact: true })).toBeVisible();
  await expect(structure).toBeHidden();
  await page.getByText('Module structure', { exact: true }).click();
  await expect(structure.getByRole('button', { name: /^Watchlist 2 fields · holds stocks/ })).toBeVisible();
  await structure.getByRole('button', { name: /^Stock/ }).click();
  await expect(structure.getByText('Symbol', { exact: true })).toBeVisible();
  await expect(structure.getByText('Target price', { exact: true })).toBeVisible();
  await expect(structure.getByText('Amount and currency', { exact: true })).toBeVisible();
  await expect(structure.getByText('Watching', { exact: true })).toBeVisible();
  await expect(structure.getByText(/can also have notes, source, labels/)).toBeVisible();
  await expect(structure.getByRole('button', { name: /^Note/ })).toBeVisible();
  await expect(structure.getByText('Share a watchlist as')).toBeVisible();
  await expect(structure.locator('.module-sharing-roles .pill')).toHaveText(['Editor', 'Viewer']);
  await expect(structure.locator('pre')).toBeHidden();
  await expect(page.getByText(/instrument/i)).toHaveCount(0);
});

test('Data reads a composed collection from its selected parent module', async ({ page }) => {
  await mockWorkspace(page);
  const reads: string[] = [];
  await page.route(
    url => url.pathname.endsWith('/records') && url.pathname.startsWith('/__dwn-test/protocols/'),
    route => {
      const url = new URL(route.request().url());
      const path = url.searchParams.get('path');
      reads.push([url.pathname, path, url.searchParams.get('parentContextId')].join(' '));
      const records =
        path === 'item'
          ? [{ id: 'b1', contextId: 'b1', data: { name: 'Espresso Machine' } }]
          : [{ id: 'w1', data: { provider: 'Acme Care' } }];
      return route.fulfill({ json: { records } });
    },
  );
  await page.goto('/?view=data&module=warranties');
  await expect(page.getByText('Warranties is organised by item in Belongings')).toBeVisible();
  await expect(page.getByRole('button', { name: /^Espresso Machine/ })).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('Acme Care', { exact: true })).toBeVisible();
  expect(reads).toEqual([
    '/__dwn-test/protocols/belongings/records item ',
    '/__dwn-test/protocols/warranties/records item/warranty b1',
  ]);
});

test('primary navigation preserves the chat draft and shows decisions before completed jobs', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  mock.jobs.push(
    {
      id: 'old',
      kind: 'assistant.turn',
      status: 'succeeded',
      title: 'Weekend plan',
      stage: 'completed',
      createdAt: date,
    },
    {
      id: 'pending',
      kind: 'apps.build',
      status: 'waiting_review',
      title: 'Choose a calendar',
      stage: 'waiting_review',
      createdAt: date,
      result: { question: 'Which calendar should the app use?' },
    },
  );
  await page.goto('/');
  const message = page.getByRole('textbox', { name: 'Message Briand' });
  await message.fill('Draft before opening Activity');
  const nav = page.getByRole('navigation', { name: 'Workspace' });
  await expect(nav).toHaveCount(1);
  await nav.getByRole('button', { name: /^Inbox/ }).click();
  await expect(nav.getByRole('button', { name: /^Inbox/ })).toHaveAttribute('aria-current', 'page');
  const headings = page.locator('main').getByRole('heading', { level: 2 });
  await expect(headings.first()).toHaveText('Waiting for you');
  await expect(
    page.getByRole('region', { name: 'App question' }).getByText('Which calendar should the app use?'),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop background work' })).toBeHidden();
  await page.screenshot({ path: '/tmp/briand-actions-' + testInfo.project.name + '.png', fullPage: true });
  await nav.getByRole('button', { name: 'Chat' }).click();
  await expect(message).toHaveValue('Draft before opening Activity');
  expect(mock.requests.some(request => request.body?.kind === 'assistant.turn')).toBe(false);
});

test('a live change stream replaces polling: pushed jobs and reviews apply directly, and nothing polls while it is up', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  // Playwright route mocks cannot hold a response open, so a real local server streams the events.
  const clients = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream` }),
  );
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);
    const jobReads = () =>
      mock.requests.filter(request => request.path === '/api/background/jobs' && request.method === 'GET').length;
    await page.waitForTimeout(500);
    const before = jobReads();
    for (const res of clients) res.write('event: change\ndata: {"topic":"jobs"}\n\n');
    await expect.poll(jobReads).toBeGreaterThan(before);
    // Longer than the 3 s fallback cadence: a live stream means no polling at all.
    await page.waitForTimeout(4000);
    expect(mock.requests.filter(request => request.path === '/api/background/events')).toHaveLength(0);
    expect(jobReads()).toBe(before + 1);

    // A change that carries its data is applied directly: no read of /jobs or /reviews.
    const reads = () =>
      mock.requests.filter(
        request =>
          ['/api/background/jobs', '/api/background/reviews'].includes(request.path) && request.method === 'GET',
      ).length;
    await page.goto('/?view=activity');
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);
    await page.waitForTimeout(500);
    const settled = reads();
    const job = {
      id: 'job-pushed',
      kind: 'capture.records',
      status: 'running',
      stage: 'capturing',
      title: 'Organize conversation data',
      createdAt: '2026-11-19T09:00:00Z',
      updatedAt: '2026-11-19T09:00:01Z',
    };
    for (const res of clients) res.write(`event: change\ndata: ${JSON.stringify({ jobs: [job], topic: 'jobs' })}\n\n`);
    await expect(page.getByText('Organize conversation data')).toBeVisible();
    const review = {
      id: 'r1',
      reviewId: 'pushed-review',
      jobId: 'job-pushed',
      status: 'pending',
      reason: 'Review these fields.',
      createdAt: '2026-11-19T09:00:02Z',
      candidate: {
        id: 'c1',
        module: watchlist.protocol,
        path: 'watchlist',
        data: { name: 'Pushed list' },
        confidence: 0.9,
        ambiguous: false,
        evidence: { source: 'site', sourceId: 's', excerpt: 'Make a list called Pushed list' },
      },
    };
    for (const res of clients)
      res.write(`event: change\ndata: ${JSON.stringify({ reviews: [review], topic: 'reviews' })}\n\n`);
    await expect(page.getByText('Pushed list').first()).toBeVisible();
    expect(reads()).toBe(settled);
  } finally {
    for (const res of clients) res.end();
    server.close();
  }
});

test('Data lists installed collections first, most recently written on top, each with an Installed badge', async ({
  page,
}) => {
  await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, watchlist.protocol, tasks.protocol, appModules[7].protocol],
  });
  await page.goto('/?view=data');
  const wallet = page.getByRole('group', { name: 'In your Enbox Node' }).getByRole('button');
  await expect(wallet).toHaveCount(3);
  const installed = await wallet.allInnerTexts();
  expect(installed.map(text => text.match(/Tasks|Stock Watchlists|Belongings/)?.[0])).toEqual([
    'Tasks',
    'Stock Watchlists',
    'Belongings',
  ]);
  expect(installed.every(text => text.includes('Installed'))).toBe(true);
  expect(installed[0]).toMatch(/Updated .+ ago/);
  expect(installed[2]).toContain('No records yet');
  const available = await page.getByRole('group', { name: 'Available to add' }).getByRole('button').allInnerTexts();
  expect(available.length).toBe(appModules.length - 3);
  expect(available.some(text => text.includes('Installed'))).toBe(false);
});

test('replies render GitHub-style tables, and a click in the chat pane focuses the composer on desktop only', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({ id: 'budget', title: 'Budget', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'budget-reply',
    conversationId: 'budget',
    role: 'assistant',
    content: '| Expense | Monthly |\n|---|---|\n| Rent | $3,350 |',
    createdAt: date,
  });
  await page.goto('/?conversation=budget');
  await expect(page.getByRole('cell', { name: '$3,350' })).toBeVisible();
  const composer = page.getByRole('textbox', { name: 'Message Briand' });
  await expect(composer).toBeEnabled();
  await page.getByRole('cell', { name: '$3,350' }).click();
  // Touch devices keep the keyboard closed; a mouse or trackpad click starts typing.
  if (testInfo.project.name === 'mobile') await expect(composer).not.toBeFocused();
  else await expect(composer).toBeFocused();
});

test('collections are grouped by category, and platform modules are never offered', async ({ page }) => {
  await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, watchlist.protocol] });
  await page.goto('/?view=data');
  const available = page.getByRole('group', { name: 'Available to add' });
  await expect(available.getByRole('heading', { name: 'Food and shopping' })).toBeVisible();
  await expect(available.getByRole('heading', { name: 'Plans and tasks' })).toBeVisible();
  const chips = page.getByRole('group', { name: 'Filter by category' });
  await chips.getByRole('button', { name: 'Food and shopping' }).click();
  await expect(chips.getByRole('button', { name: 'Food and shopping' })).toHaveAttribute('aria-pressed', 'true');
  expect(
    (await available.getByRole('button').allInnerTexts())
      .map(text => text.match(/Pantry|Recipes|\w+/g)?.find(word => word.length > 1))
      .sort(),
  ).toEqual(['Pantry', 'Recipes']);
  await expect(page.getByRole('group', { name: 'In your Enbox Node' })).toHaveCount(0);
  await chips.getByRole('button', { name: 'All' }).click();
  await expect(
    page.getByRole('group', { name: 'In your Enbox Node' }).getByRole('button', { name: /Stock Watchlists/ }),
  ).toBeVisible();

  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  const food = form.getByRole('region', { name: 'Food and shopping' });
  await food.getByRole('button', { name: 'Add all Food and shopping' }).click();
  await expect(food.getByRole('checkbox', { name: 'Pantry', exact: true })).toBeChecked();
  await expect(food.getByRole('checkbox', { name: 'Recipes', exact: true })).toBeChecked();
  await expect(form.getByRole('button', { name: 'Selected (2)' })).toBeVisible();
});

test('a turn that saves to two collections is approved as one request', async ({ page }) => {
  const bills = 'https://enbox.id/modules/bills/v1',
    budgets = 'https://enbox.id/modules/budgets/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), bills, budgets],
  });
  const review = (id: string, module: string, path: string, data: object) => ({
    schemaVersion: 1,
    reviewId: id,
    jobId: 'turn',
    reason: 'This change contains sensitive data.',
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id,
      module,
      path,
      data,
      confidence: 0.99,
      evidence: { source: 'site', sourceId: 'm1', excerpt: 'Keep track of my expenses.' },
    },
  });
  mock.reviews.push(
    review('rent', bills, 'bill', {
      payee: 'Rent',
      amount: { amount: '3350', currency: 'USD' },
      state: 'due',
      recurrence: { frequency: 'monthly' },
    }),
    review('power', bills, 'bill', {
      payee: 'Electricity',
      amount: { amount: '125', currency: 'USD' },
      state: 'due',
      recurrence: { frequency: 'monthly' },
    }),
    review('food', budgets, 'budget', {
      name: 'Food',
      repeats: 'monthly',
      currency: 'USD',
      limit: { amount: '1200', currency: 'USD' },
    }),
  );
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save 2 bills and a budget' });
  await expect(card.getByText('These collections can hold private details, so Briand checks first.')).toBeVisible();
  await card.getByRole('tab', { name: 'Budgets (1)' }).click();
  await expect(card.getByText('$1,200.00', { exact: true })).toBeVisible();
  await card.locator('footer').getByRole('button', { name: 'Save all 3' }).click();
  await expect(card).toHaveCount(0);
  const decisions = mock.requests.filter(
    request => request.path === '/api/background/reviews' && request.method === 'POST',
  );
  expect(decisions).toHaveLength(1);
  expect(decisions[0].body.decisions.map((decision: any) => decision.reviewId)).toEqual(['rent', 'power', 'food']);
});

test('a secondary wallet approval explains itself and works in this browser and by phone', async ({
  page,
}, testInfo) => {
  await mockWorkspace(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  const mobile = testInfo.project.name === 'mobile';
  const open = (via: 'browser' | 'phone') =>
    page.evaluate(
      async ({ via, mobile }) => {
        const w = window as any;
        localStorage.removeItem('enbox:connect:sessionChoices');
        localStorage.setItem(
          'enbox:connect:lastChoice',
          JSON.stringify({ method: via, walletUrl: 'https://enbox-wallet.pages.dev' }),
        );
        const { requestWalletApproval } = await import('/src/WalletApprovalDialog.tsx' as string);
        const result = {
          connectedDid: 'did:dht:owner',
          delegatePortableDid: { uri: 'did:jwk:delegate' },
          delegateGrants: [],
          sessionRevocations: [],
        };
        w.outcome = requestWalletApproval(
          {
            appName: 'Briand',
            appIcon: '/favicon.svg',
            walletUrl: 'https://enbox-wallet.pages.dev',
            relayWalletPath: '/connect/app',
            permissionRequests: [
              {
                moduleDefinition: { module: 'https://enbox.id/modules/stock-watchlists/v1' },
                permissionScopes: [
                  { interface: 'Records', method: 'Read' },
                  { interface: 'Records', method: 'Write' },
                ],
              },
            ],
            delegatePortableDid: { uri: 'did:jwk:delegate' },
            expectedProviderDid: 'did:dht:owner',
            renewing: false,
            added: ['https://enbox.id/modules/stock-watchlists/v1'],
            reason: { said: 'I’d like for you to track these stocks for me: XYZ, GOOG, TGT, KDP, and NFLX' },
          },
          {
            isMobile: () => mobile,
            storage: localStorage,
            discoverConnectServerUrl: async () => 'https://relay.example',
            runPopup: (options: unknown) => {
              w.popupOptions = options;
              return new Promise(resolve => {
                w.finishPopup = () => resolve(result);
              });
            },
            runRelay: async (options: any) => {
              w.relayOptions = options;
              options.onWalletUriReady({
                walletUri: 'https://enbox-wallet.pages.dev/connect/app#request_uri=test',
                requestUri: 'test',
                expiresIn: 600,
              });
              await new Promise(resolve => {
                w.claim = resolve;
              });
              options.onClaimed();
              await new Promise(resolve => {
                w.handshake = resolve;
              });
              options.onVerificationReady([
                { id: 0, emoji: '🦊', label: 'Fox' },
                { id: 1, emoji: '🚀', label: 'Rocket' },
                { id: 2, emoji: '🎸', label: 'Guitar' },
              ]);
              await new Promise(resolve => {
                w.approve = resolve;
              });
              return result;
            },
          },
        ).then(
          (value: any) => ({ connected: value?.connectedDid }),
          (error: Error) => ({ error: error.message }),
        );
      },
      { via, mobile },
    );

  // In this browser: what is asked and why, then the wallet window.
  await open('browser');
  const dialog = page.getByRole('dialog', { name: 'Let Briand use Stock Watchlists' });
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText('Briand would like to read and save records in Stock Watchlists.', { exact: false }),
  ).toBeVisible();
  await expect(dialog.getByText(/You asked.*track these stocks for me/)).toBeVisible();
  await expect(dialog.getByLabel('Can read and save')).toHaveText('ReadSave');
  await expect(dialog.getByText('New', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Let Briand use Stock Watchlists' })).toBeFocused();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `/tmp/briand-approval-${testInfo.project.name}.png` });
  await dialog.getByRole('button', { name: 'Open Enbox Wallet' }).click();
  await expect(dialog.getByText(/Finish in the Enbox Wallet (window|tab)/)).toBeVisible();
  expect(
    await page.evaluate(() => {
      const o = (window as any).popupOptions;
      return [o.requestType, o.expectedProviderDid, o.delegatePortableDid.uri, o.walletUrl];
    }),
  ).toEqual(['refresh', 'did:dht:owner', 'did:jwk:delegate', 'https://enbox-wallet.pages.dev']);
  await page.evaluate(() => (window as any).finishPopup());
  await expect(dialog.getByText('Done. Briand can now use Stock Watchlists.')).toBeVisible();
  expect(await page.evaluate(() => (window as any).outcome)).toEqual({ connected: 'did:dht:owner' });
  await expect(dialog).toBeHidden();
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem('enbox:connect:sessionChoices') ?? '[]'))).toEqual([
    {
      delegateDid: 'did:jwk:delegate',
      providerDid: 'did:dht:owner',
      method: 'browser',
      walletUrl: 'https://enbox-wallet.pages.dev',
    },
  ]);

  // By phone: a QR code to scan, then 3 pre-approval SAS symbols to match in the wallet.
  await open('phone');
  await expect(dialog.getByRole('tab', { name: mobile ? 'QR code' : 'Your phone' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(dialog.locator('.stage-qr-code svg')).toBeVisible();
  if (mobile)
    await expect(dialog.getByRole('link', { name: 'Continue in Enbox Wallet' })).toHaveAttribute(
      'href',
      /request_uri=test/,
    );
  else await expect(dialog.getByText('Scan with your phone’s camera')).toBeVisible();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `/tmp/briand-approval-phone-${testInfo.project.name}.png` });
  await page.evaluate(() => (window as any).claim());
  await expect(dialog.getByText('Request received. Approve in Enbox Wallet')).toBeVisible();
  await page.evaluate(() => (window as any).handshake());
  await expect(dialog.getByText('Match these 3 symbols in Enbox Wallet')).toBeVisible();
  await expect(dialog.getByRole('list', { name: 'Verification symbols' })).toContainText('Fox');
  await expect(dialog.getByRole('list', { name: 'Verification symbols' })).toContainText('Rocket');
  await expect(dialog.getByRole('list', { name: 'Verification symbols' })).toContainText('Guitar');
  await page.evaluate(() => (window as any).approve());
  await expect(dialog.getByText('Done. Briand can now use Stock Watchlists.')).toBeVisible();
  expect(await page.evaluate(() => (window as any).relayOptions.walletUri)).toBe(
    'https://enbox-wallet.pages.dev/connect/app',
  );
  await expect(dialog).toBeHidden();

  // "Not now" cancels the way the SDK's modal does, so the waiting job can be declined.
  await open('browser');
  await dialog.getByRole('button', { name: 'Not now' }).last().click();
  expect(await page.evaluate(() => (window as any).outcome)).toEqual({ error: '[@enbox/browser] Connect cancelled.' });
});

test('a running app build says what it is doing in plain words', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.jobs.push({
    id: 'job-build-1',
    kind: 'apps.build',
    status: 'running',
    title: 'Build your app',
    stage: 'writing_app',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
  });
  await page.goto('/?view=activity');
  await expect(page.locator('.background-job')).toContainText('Working · Writing the app');
  // The app's own card carries the same line.
  await page.goto('/?view=activity&job=job-build-1');
  await expect(page.getByRole('article', { name: 'App build' }).getByRole('status')).toHaveText('Writing the app…');
  // A step the app has no words for never shows as an internal name.
  mock.jobs[0].stage = 'some_internal_step';
  await page.reload();
  await expect(page.getByRole('article', { name: 'App build' }).getByRole('status')).toHaveText('Building your app…');
});

test('Your apps updates running build repair progress and failures live over jobs stream and supports cancelling', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const clients = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream` }),
  );
  try {
    const baseJob = {
      id: 'job-live-build',
      kind: 'apps.build',
      status: 'running',
      title: 'Build your app',
      stage: 'repairing_source',
      attempts: 1,
      maxAttempts: 3,
      createdAt: date,
      updatedAt: '2026-11-15T00:00:01Z',
      nextAttemptAt: date,
      progress: { repairs: 2, maxRepairs: 3 },
    };
    mock.jobs.push(baseJob);
    await page.goto('/?view=apps&job=job-live-build');
    const card = page.getByRole('article', { name: 'App build' });
    await expect(card.getByRole('status')).toHaveText('Fixing a problem it found (attempt 2 of 3)…');
    await expect.poll(() => clients.size).toBe(1);

    // Push a terminal build failure over the jobs SSE stream without any apps event or page reload.
    const failedJob = {
      ...baseJob,
      status: 'failed',
      stage: 'build_failed',
      updatedAt: '2026-11-15T00:00:05Z',
      completedAt: '2026-11-15T00:00:05Z',
      error: {
        code: 'APP_BUILD_INVALID',
        message: 'Briand wrote this app but could not get it working after several fixes.',
      },
    };
    mock.jobs[0] = failedJob;
    for (const res of clients)
      res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [failedJob] })}\n\n`);
    await expect(card.getByRole('status')).toHaveText(
      'Briand wrote this app but could not get it working after several fixes.',
    );
    await expect(card.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();

    // Push a running build back onto the stream and verify Cancel works directly from AppBuildCard.
    const restartedJob = {
      ...baseJob,
      status: 'running',
      stage: 'writing_app',
      updatedAt: '2026-11-15T00:00:10Z',
    };
    mock.jobs[0] = restartedJob;
    for (const res of clients)
      res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [restartedJob] })}\n\n`);
    await expect(card.getByRole('status')).toHaveText('Writing the app…');
    await card.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('Build cancelled');
    expect(
      mock.requests.some(
        request => request.path === '/api/background/jobs/job-live-build/cancel' && request.method === 'POST',
      ),
    ).toBe(true);
  } finally {
    for (const res of clients) res.end();
    server.close();
  }
});

test('a save that fails says why and unlocks, and pressing Save again sends it again', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const conversation = { id: 'c-retry', title: 'Plan my week', createdAt: date, updatedAt: date };
  const asked = {
    id: 'm-ask',
    conversationId: conversation.id,
    role: 'user',
    content: 'Remind me to call the dentist and renew my passport.',
    createdAt: date,
  };
  mock.records.conversation.push(conversation);
  mock.records.message.push(asked);
  const turn: any = {
    id: 'job-turn',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'waiting_review',
    title: 'Continue conversation',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    progress: { conversation, userMessage: asked },
  };
  mock.jobs.push(turn);
  const task = (id: string, title: string) => ({
    schemaVersion: 1,
    reviewId: id,
    jobId: turn.id,
    reason: 'Automatic saving is not enabled for this module version.',
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id,
      module: tasks.protocol,
      path: 'task',
      data: { title, state: 'todo' },
      confidence: 0.99,
      evidence: { source: 'site', sourceId: asked.id, excerpt: asked.content },
    },
  });
  mock.reviews.push(task('dentist', 'Call the dentist'), task('passport', 'Renew my passport'));
  // The first save meets a worker that does not answer, then a connection that drops. The third goes through.
  const failures: Array<'timeout' | 'dropped'> = ['timeout', 'dropped'];
  let sent = 0;
  await page.route(
    url => url.pathname === '/api/background/reviews',
    async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      sent++;
      const failure = failures.shift();
      if (failure === 'timeout')
        return route.fulfill({
          status: 504,
          json: {
            error: 'Briand’s worker for your account did not answer in time. Try again.',
            code: 'WORKER_TIMEOUT',
          },
        });
      if (failure === 'dropped') return route.abort('connectionreset');
      return route.fallback();
    },
  );
  await page.goto('/');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  const card = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  const save = card.getByRole('button', { name: 'Save all 2' });

  await save.click();
  await expect(card.getByRole('alert')).toHaveText(
    'Briand’s worker for your account did not answer in time. Try again.',
  );
  await expect(save).toBeEnabled();
  await expect(card.getByRole('checkbox').first()).toBeEnabled();
  // The reason belongs to the request, not to this copy of the card: when the request runs again and the card is
  // shown anew (or the same request is opened in the Inbox), it still says what went wrong.
  await navigation(page);
  await page.locator('nav .nav-button:visible').filter({ hasText: 'Inbox' }).first().click();
  await expect(page.getByRole('article', { name: 'Save 2 tasks to Tasks' }).getByRole('alert')).toHaveText(
    'Briand’s worker for your account did not answer in time. Try again.',
  );
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(card.getByRole('alert')).toHaveText(
    'Briand’s worker for your account did not answer in time. Try again.',
  );

  // Pressing again is a new attempt, and a dropped connection is described in plain words.
  await save.click();
  await expect(card.getByRole('alert')).toHaveText('Briand could not be reached. Check your connection and try again.');
  await expect(save).toBeEnabled();
  expect(sent).toBe(2);

  Object.assign(turn, { status: 'running', stage: 'saving_requested_records' });
  await save.click();
  await expect(card).toHaveCount(0);
  expect(sent).toBe(3);
  await expect(page.getByRole('article', { name: 'Briand is working' }).getByRole('status')).toHaveText(
    'Saving to Enbox',
  );
});

test('a save request locks while it is being saved, and the chat shows the turn at work and then its reply', async ({
  page,
}) => {
  // Tasks is not granted yet, so saving goes through a wallet approval first.
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.filter(module => module !== tasks).map(module => module.protocol)],
  });
  const conversation = { id: 'c-tasks', title: 'Plan my week', createdAt: date, updatedAt: date };
  const asked = {
    id: 'm-ask',
    conversationId: conversation.id,
    role: 'user',
    content: 'Remind me to call the dentist and renew my passport.',
    createdAt: date,
  };
  mock.records.conversation.push(conversation);
  mock.records.message.push(asked);
  const turn: any = {
    id: 'job-turn',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'waiting_review',
    title: 'Continue conversation',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    progress: { conversation, userMessage: asked },
  };
  mock.jobs.push(turn);
  const task = (id: string, title: string) => ({
    schemaVersion: 1,
    reviewId: id,
    jobId: turn.id,
    reason: 'Automatic saving is not enabled for this module version.',
    status: 'pending',
    createdAt: date,
    updatedAt: date,
    candidate: {
      id,
      module: tasks.protocol,
      path: 'task',
      data: { title, state: 'todo' },
      confidence: 0.99,
      evidence: { source: 'site', sourceId: asked.id, excerpt: asked.content },
    },
  });
  mock.reviews.push(task('dentist', 'Call the dentist'), task('passport', 'Renew my passport'));
  // Hold the save open, as a real one is while each record is written to the wallet.
  let release!: () => void;
  const held = new Promise<void>(resolve => {
    release = resolve;
  });
  await page.route(
    url => url.pathname === '/api/background/reviews',
    async route => {
      if (route.request().method() === 'POST') await held;
      return route.fallback();
    },
  );
  await page.goto('/');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  const card = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  await card.getByRole('button', { name: /Edit/ }).first().click();
  await card.getByRole('button', { name: 'Save all 2' }).click();

  // Through the wallet approval and the save itself, all mutating controls on the card stay locked.
  await expect(card.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(card.getByRole('status')).toHaveText('Saving…');
  for (const control of await card.locator('input, select, textarea, button:not(.review-more-fields)').all()) {
    await expect(control).toBeDisabled();
  }
  // The Inbox shows the same request, and it is locked there too.
  await navigation(page);
  await page.locator('nav .nav-button:visible').filter({ hasText: 'Inbox' }).first().click();
  const inboxCard = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  await expect(inboxCard.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(inboxCard.getByRole('checkbox').first()).toBeDisabled();
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Saving…' })).toBeDisabled();

  // Approved: the turn runs again. The card goes, and Briand is visibly at work in its place.
  Object.assign(turn, { status: 'running', stage: 'saving_requested_records' });
  release();
  await expect(card).toHaveCount(0);
  const working = page.getByRole('article', { name: 'Briand is working' });
  await expect(working.getByRole('status')).toHaveText('Saving to Enbox');
  expect(
    mock.requests.filter(request => request.path === '/api/background/reviews' && request.method === 'POST'),
  ).toHaveLength(1);

  // Finished: the reply shows from the job at once, before the wallet's copy of the chat has it.
  const reply = {
    id: 'm-reply',
    logicalId: `${turn.id}-assistant`,
    conversationId: conversation.id,
    role: 'assistant',
    content: 'Saved **both tasks** to Tasks.',
    createdAt: date,
  };
  Object.assign(turn, {
    status: 'succeeded',
    stage: 'completed',
    result: { conversation, userMessage: asked, assistantMessage: reply },
  });
  await page.reload();
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('Saved both tasks to Tasks.');
  await expect(working).toHaveCount(0);
  expect(mock.records.message.map((message: any) => message.id)).toEqual(['m-ask']);
});

test('app builder A/B variant selector stays hidden by default, activates via ?ab=, and submits the chosen variant', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const variants = [
    {
      id: 'hydrogen-qwen4',
      label: 'Gemini 4 Hydrogen + Qwen4 Max',
      appPlanning: 'google/gemini-4-hydrogen',
      appCode: 'qwen/qwen4-max',
    },
    {
      id: 'inkling-small',
      label: 'Inkling 2 Small (plan + code)',
      appPlanning: 'thinkingmachines/inkling-2-small',
      appCode: 'thinkingmachines/inkling-2-small',
    },
  ];
  await page.route(
    url => url.pathname === '/api/status',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
          model: 'deepseek/deepseek-v4.1-flash-1017',
          models: {
            chat: 'deepseek/deepseek-v4.1-flash-1017',
            catalog: 'deepseek/deepseek-v4.1-flash-1017',
            appPlanning: 'google/gemini-4-hydrogen',
            appCode: 'qwen/qwen4-max',
            specialist: 'thinkingmachines/inkling-2-small',
            webSearch: 'deepseek/deepseek-v4.1-flash-1017',
          },
          appModelVariants: variants,
        }),
      }),
  );

  await page.goto('/?view=settings');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByLabel('App builder A/B variant')).toHaveCount(0);

  await page.goto('/?ab=inkling-small&view=settings');
  const settingsSelect = page.getByLabel('App builder A/B variant');
  await expect(settingsSelect).toBeVisible();
  await expect(settingsSelect).toHaveValue('inkling-small');

  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  await form.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await nextStep(form);
  await nextStep(form);
  const creatorSelect = form.getByLabel('App builder A/B variant');
  await expect(creatorSelect).toHaveValue('inkling-small');
  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(form).toHaveCount(0);
  await expect
    .poll(() => mock.requests.find(request => request.body?.kind === 'apps.build')?.body.input.modelVariant)
    .toBe('inkling-small');

  await page.goto('/?ab=off&view=settings');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByLabel('App builder A/B variant')).toHaveCount(0);
});

test('in-conversation feedback dialog sends traces to backend + saves local DWN receipt and ResponseDetails renders rich traces', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-fb-1';
  const buildJobId = 'job-app-fb-1';
  mock.records.conversation.push({ id: convId, title: 'Calendar Event Feedback', createdAt: date, updatedAt: date });
  mock.records.message.push(
    { id: 'msg-u1', conversationId: convId, role: 'user', content: 'Build a calendar app', createdAt: date },
    {
      id: 'msg-a1',
      conversationId: convId,
      role: 'assistant',
      content: 'I built your calendar app.',
      runId: 'turn-fb-1',
      appBuildJobIds: [buildJobId],
      createdAt: date,
    },
  );
  mock.records.trace.push(
    {
      id: 'trace-turn-1',
      schemaVersion: 1,
      traceId: 'turn-fb-1',
      kind: 'assistant.turn',
      conversationId: convId,
      userMessageId: 'msg-u1',
      assistantMessageId: 'msg-a1',
      status: 'completed',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      durationMs: 1400,
      usage: { promptTokens: 120, completionTokens: 60, totalTokens: 180 },
      recalledMemoryIds: ['mem-1'],
      recalledMemories: [{ id: 'mem-1', content: 'Prefers dark mode' }],
      systemPrompt: 'System prompt for testing.',
      rounds: [
        {
          round: 0,
          phase: 'act',
          model: 'deepseek/deepseek-v4.1-flash-1017',
          finishReason: 'tool_calls',
          durationMs: 900,
          usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
          reasoningDetails: [{ type: 'reasoning.text', text: 'Planning app build tool call.' }],
          toolCalls: [],
          toolRuns: [{ id: 'tc-1', name: 'app_build', status: 'completed', arguments: {}, durationMs: 45 }],
          subagents: [],
        },
      ],
      createdAt: date,
    },
    {
      id: 'trace-build-1',
      schemaVersion: 1,
      traceId: buildJobId,
      kind: 'apps.build',
      conversationId: convId,
      appId: 'app-preview-ui',
      status: 'completed',
      model: 'thinkingmachines/inkling-2-small',
      durationMs: 4200,
      planningAttempts: [
        {
          attempt: 1,
          startedAt: date,
          durationMs: 1200,
          model: 'thinkingmachines/inkling-2-small',
          outcome: 'planned',
        },
      ],
      codeAttempts: [
        {
          attempt: 1,
          kind: 'initial',
          startedAt: date,
          durationMs: 2800,
          model: 'thinkingmachines/inkling-2-small',
          buildCheck: { ok: true },
        },
      ],
      createdAt: date,
    },
  );
  mock.records.app.push({ id: 'app-rec-1', ...mock.app, buildJobId });
  mock.records.appVersion.push({
    id: 'ver-rec-1',
    appId: mock.app.appId,
    versionId: mock.versionId,
    source: { tsx: 'export default function App(){return null}', css: 'main{}' },
  });

  await page.goto('/?conversation=' + encodeURIComponent(convId));
  await expect(page.getByText('I built your calendar app.')).toBeVisible();

  // 1. Open Response details and inspect multi-trace view + Share button.
  await page.getByRole('button', { name: 'Response details', exact: true }).click();
  const panel = page.getByRole('complementary', { name: 'Response details' });
  await expect(panel.getByText('Assistant turn', { exact: true })).toBeVisible();
  await expect(panel.getByText('App build', { exact: true })).toBeVisible();
  await panel.getByText('App build', { exact: true }).click();
  await expect(panel.getByText('Planning attempts (1)')).toBeVisible();
  await expect(panel.getByText('Code generation attempts (1)')).toBeVisible();
  await panel.getByRole('button', { name: 'Close panel' }).click();

  // 2. Click thumbs-down on assistant message -> FeedbackDialog opens with "Something went wrong" active.
  await page.getByRole('button', { name: 'Thumbs down', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Share conversation & traces' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Something went wrong' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByText('2 messages')).toBeVisible();
  await expect(dialog.getByText('2 traces · 0 jobs')).toBeVisible();
  await expect(dialog.getByText('1 apps · 1 versions')).toBeVisible();

  await dialog.getByLabel('What happened or what did you expect?').fill('Clicking a field hid the form.');
  await dialog.getByRole('button', { name: 'Send to Briand' }).click();
  await expect(page.getByRole('dialog', { name: 'Feedback sent' })).toBeVisible();

  const fbPost = mock.requests.find(r => r.path === '/api/feedback' && r.method === 'POST');
  expect(fbPost).toBeTruthy();
  expect(fbPost!.body.rating).toBe('down');
  expect(fbPost!.body.note).toBe('Clicking a field hid the form.');
  expect(fbPost!.body.traces).toHaveLength(2);
  expect(mock.records.feedback).toHaveLength(1);
  expect(mock.records.feedback[0].serverSubmissionId).toBe('fb-srv-1');

  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Thumbs down', exact: true })).toHaveAttribute('aria-pressed', 'true');
});

test('3-step AppCreator wizard walks through collections, dapp features & live data, and access summary cleanly', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);

  const stepsNav = form.getByRole('navigation', { name: 'App setup steps' });
  await expect(stepsNav.getByRole('button', { name: /Your data/ })).toHaveAttribute('aria-current', 'step');
  await expect(stepsNav.getByRole('button', { name: /What to build/ })).toBeDisabled();

  const tray = form.getByRole('region', { name: 'Selected collections' });
  await expect(tray.getByText('Pick one or more collections below.')).toBeVisible();

  // Step 1: filter categories directly, select collections, and remove via pinned tray chip.
  await form.getByRole('checkbox', { name: watchlist.label, exact: true }).check();
  await form.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await expect(tray.getByRole('button', { name: `Remove ${watchlist.label}` })).toBeVisible();
  await expect(tray.getByRole('button', { name: `Remove ${tasks.label}` })).toBeVisible();
  await tray.getByRole('button', { name: `Remove ${watchlist.label}` }).click();
  await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).not.toBeChecked();

  await form.getByRole('group', { name: 'Filter by category' }).getByRole('button', { name: /Money/ }).click();
  await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeVisible();
  await expect(form.getByRole('checkbox', { name: tasks.label, exact: true })).toHaveCount(0);

  await nextStep(form);
  await expect(stepsNav.getByRole('button', { name: /What to build/ })).toHaveAttribute('aria-current', 'step');

  // Step 2: choose popular dapp features, external live data preset/input, and guided questions.
  await form.getByRole('button', { name: 'Charts & summaries' }).click();
  await expect(form.getByRole('button', { name: 'Charts & summaries' })).toHaveAttribute('aria-pressed', 'true');
  await form.getByLabel('External live data (optional)').fill('https://quotes.example.com/daily');
  await form.getByRole('button', { name: 'Exchange rates' }).click();
  await expect(form.getByRole('checkbox', { name: /Ask a few quick questions before building/ })).toBeChecked();
  await page.screenshot({ path: `/tmp/briand-wizard-step2-${testInfo.project.name}.png`, fullPage: true });

  await nextStep(form);
  await expect(stepsNav.getByRole('button', { name: /Launch/ })).toHaveAttribute('aria-current', 'step');

  // Step 3: inspect summary, radio wallet access cards, and auto-publish toggle before submitting.
  const summary = form.getByRole('region', { name: 'App summary' });
  await expect(summary).toContainText(tasks.label);
  await expect(summary).toContainText('Charts & summaries');
  await expect(form.getByRole('radio', { name: /Choose based on app features/ })).toBeChecked();
  await form.getByRole('checkbox', { name: /Publish automatically when the build passes/ }).check();
  await page.screenshot({ path: `/tmp/briand-wizard-step3-${testInfo.project.name}.png`, fullPage: true });

  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted.interactive).toBe(true);
  expect(submitted.publish).toBe(true);
  expect(submitted.modules).toEqual([tasks.protocol]);
  expect(submitted.request).toContain('Include summary KPIs and interactive charts.');
  expect(submitted.request).toContain(
    'External live data to include: https://quotes.example.com/daily, ECB currency exchange rates',
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('AppCreator prioritizes wallet collections, explains why Continue is disabled, and keeps parent fix visible in sticky footer', async ({
  page,
}) => {
  await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, watchlist.protocol] });
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);

  const continueBtn = form.getByRole('button', { name: 'Continue', exact: true });
  await expect(continueBtn).toBeDisabled();
  await expect(continueBtn).toBeInViewport();
  await expect(form.getByText('Pick a collection to continue')).toBeVisible();

  // Wallet-granted collections stay unique, carry the In wallet badge, filter via In wallet pill, and surface their category first.
  await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toHaveCount(1);
  const watchlistCard = form.locator('.module-option-card', { hasText: watchlist.label });
  await expect(watchlistCard.getByText('In wallet', { exact: true })).toBeVisible();
  const firstSectionLabel = await form.locator('.module-option-group').first().getAttribute('aria-label');
  expect(firstSectionLabel).toBe('Money');
  await expect(
    form.getByRole('group', { name: 'Filter by category' }).getByRole('button', { name: /In wallet/ }),
  ).toBeVisible();

  // Selecting a child collection keeps the required parent callout pinned in the sticky footer viewport.
  await form.getByRole('checkbox', { name: 'Warranties', exact: true }).check();
  await expect(continueBtn).toBeDisabled();
  await expect(form.getByText('Belongings required')).toBeInViewport();
  const addBelongings = form.getByRole('button', { name: 'Add Belongings', exact: true });
  await expect(addBelongings).toBeInViewport();
  await addBelongings.click();

  await expect(form.getByRole('checkbox', { name: 'Belongings', exact: true })).toBeChecked();
  await expect(continueBtn).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('AppBuildCard presents structured post-analysis questions one at a time cleanly', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const job = {
    id: 'job-structured-q',
    kind: 'apps.build',
    status: 'waiting_review',
    stage: 'needs_app_clarification',
    title: 'Build your app',
    createdAt: date,
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: {
      question: '1. Choose a primary layout\n2. Which extras?',
      proposal: {
        name: 'Market Desk',
        summary: 'Tracks your watchlist alongside price signals.',
        highlights: ['Sortable watchlist', 'Daily movers'],
      },
      questions: [
        {
          id: 'layout',
          prompt: 'Choose a primary layout',
          kind: 'single',
          options: [
            { label: 'Focus table', detail: 'Best for side-by-side comparison', recommended: true },
            { label: 'Card grid', detail: 'Visual overview per holding' },
          ],
        },
        {
          id: 'extras',
          prompt: 'Which extras would help?',
          kind: 'multi',
          options: [
            { label: 'Valuation notes', detail: 'Highlight your thesis beside each ticker' },
            { label: 'Live news links', detail: 'Include verified public links' },
          ],
        },
      ],
    },
  };
  mock.jobs.push(job);
  const answers: unknown[] = [];
  await page.route('**/api/background/jobs/job-structured-q/answer', route => {
    answers.push(route.request().postDataJSON());
    job.status = 'queued';
    job.stage = 'queued';
    return route.fulfill({ json: { job } });
  });

  await page.goto(`/?view=data&module=${encodeURIComponent(STOCKS_PROTOCOL_URI)}`);
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card.getByText('Plan: Market Desk')).toBeVisible();
  await expect(card.getByText('Question 1 of 2')).toBeVisible();
  // Only Question 1 is visible initially (no wall of text).
  await expect(card.getByText('Choose a primary layout')).toBeVisible();
  await expect(card.getByText('Which extras would help?')).toHaveCount(0);

  // Proposal highlights are collapsed behind Details until expanded.
  await expect(card.getByText('Sortable watchlist')).toHaveCount(0);
  await card.getByRole('button', { name: 'Details' }).click();
  await expect(card.getByText('Sortable watchlist')).toBeVisible();

  const layoutBtn = card.getByRole('button', { name: /Focus table/ });
  await expect(layoutBtn).toHaveAttribute('aria-pressed', 'true');
  await card.getByRole('button', { name: /Card grid/ }).click();
  await card.getByRole('button', { name: 'Next', exact: true }).click();

  // Now Question 2 of 2 is shown (Question 1 is hidden).
  await expect(card.getByText('Question 2 of 2')).toBeVisible();
  await expect(card.getByText('Which extras would help?')).toBeVisible();
  await expect(card.getByText('Choose a primary layout')).toHaveCount(0);

  await card.getByRole('button', { name: /Valuation notes/ }).click();
  await card.getByRole('button', { name: 'Add a note' }).click();
  await card.getByLabel('Anything else to add? (optional)').fill('Keep compact on mobile.');
  await card.getByRole('button', { name: 'Build with these choices' }).click();

  await expect.poll(() => answers.length).toBe(1);
  expect((answers[0] as any).approveSharing).toBe(false);
  expect((answers[0] as any).answer).toContain('Q: Choose a primary layout\nA: Card grid');
  expect((answers[0] as any).answer).toContain('Q: Which extras would help?\nA: Valuation notes');
  expect((answers[0] as any).answer).toContain('Additional notes: Keep compact on mobile.');
});

test('launched apps can be edited directly from Your apps library with added modules and access upgrade', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const launchedApp = mock.app as any;
  launchedApp.status = 'published';
  launchedApp.publishedVersion = mock.versionId;
  launchedApp.publishedUrl = 'https://calm-lynx.on.briand.app';
  launchedApp.manifest.dataSources = [
    { id: 'quotes', label: 'Daily Quotes', url: 'https://quotes.example.com/api?s={symbol}', format: 'json' },
  ];

  await page.goto('/?view=apps');
  await expect(page.getByText('calm-lynx.on.briand.app')).toBeVisible();
  await expect(page.getByText(/1 live source/)).toBeVisible();

  await page.getByRole('button', { name: `Edit ${mock.app.name}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Request changes to ${mock.app.name}` });
  await expect(dialog.getByText(/calm-lynx.*stays unchanged/)).toBeVisible();
  await expect(dialog.getByText('Daily Quotes')).toBeVisible();
  await dialog.getByRole('button', { name: '+ Collections' }).click();
  await dialog.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await expect(dialog.getByText(/1 added .*read-only until allowed/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Allow edits on added' }).click();
  await expect(dialog.getByRole('button', { name: 'Keep added read-only' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await dialog.getByLabel('What should change or improve?').fill('Fix focus loss on modal inputs and integrate tasks.');
  await dialog.getByText('Advanced options', { exact: true }).click();
  await expect(dialog.getByRole('radio', { name: /Keep current access/ })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: /Update live app automatically/ })).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Update app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted).toMatchObject({
    appId: mock.app.appId,
    modules: [STOCKS_PROTOCOL_URI, tasks.protocol].sort(),
    request: 'Fix focus loss on modal inputs and integrate tasks.',
    revisionAccess: 'allow-added',
    interactive: 'auto',
    publish: false,
  });
  expect(submitted.writeModules).toBeUndefined();
});

test('screenshot-only app preview works under strict production CSP with zero iframes or violations', async ({
  page,
}) => {
  await mockWorkspace(page);
  await page.addInitScript(() => {
    (window as any).__cspViolations = [];
    window.addEventListener('securitypolicyviolation', e => {
      (window as any).__cspViolations.push({
        blockedURI: e.blockedURI,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
      });
    });
  });
  await page.route(
    url => url.pathname === '/',
    async route => {
      const response = await route.fetch();
      const headers = {
        ...response.headers(),
        'x-frame-options': 'DENY',
        'content-security-policy':
          "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' https: wss: ws:; worker-src 'self' blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
      };
      await route.fulfill({ response, headers });
    },
  );
  let requestedPreviewIframe = false;
  page.on('request', req => {
    if (new URL(req.url()).pathname.includes('microapp-preview')) requestedPreviewIframe = true;
  });
  const errors: string[] = [];
  page.on('pageerror', err => errors.push(`pageerror: ${err.message}`));
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (
      text.includes('[vite]') ||
      text.includes('ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS') ||
      text.includes('status of 404')
    )
      return;
    errors.push(`console: ${text}`);
  });
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Preview app' }).click();
  await expect(page.getByText('Demo screenshots (sample data)')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  expect(requestedPreviewIframe).toBe(false);
  expect(await page.evaluate(() => (window as any).__cspViolations)).toEqual([]);
  expect(errors).toEqual([]);
});

test('failed chat turns and failed background jobs offer Report issue with failure metadata, traces, and notes', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-fail-report-1';
  const failedTurnJobId = 'job-turn-fail-1';
  const standaloneJobId = 'job-standalone-fail-1';
  mock.records.conversation.push({ id: convId, title: 'Orlando Trip Itinerary', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-u-fail',
    logicalId: `${failedTurnJobId}-user`,
    conversationId: convId,
    role: 'user',
    content: 'Save these itinerary items for Orlando.',
    createdAt: date,
  });
  mock.records.trace.push(
    {
      id: 'trace-fail-turn-1',
      schemaVersion: 1,
      traceId: failedTurnJobId,
      kind: 'assistant.turn',
      conversationId: convId,
      userMessageId: 'msg-u-fail',
      status: 'failed',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      durationMs: 12000,
      error: {
        code: 'EXECUTION_FAILED',
        message: 'DWN rate limit or transient failure',
        at: 'server/background-chat.ts:440',
      },
      rounds: [],
      createdAt: date,
    },
    {
      id: 'trace-standalone-1',
      schemaVersion: 1,
      traceId: standaloneJobId,
      kind: 'apps.build',
      appId: 'app-broken',
      status: 'failed',
      planningAttempts: [],
      codeAttempts: [],
      error: { code: 'BUILD_SANDBOX_FAILED', message: 'Sandbox exited early' },
      createdAt: date,
    },
  );
  mock.jobs.push(
    {
      id: failedTurnJobId,
      kind: 'assistant.turn',
      status: 'failed',
      title: 'Reply in Orlando Trip Itinerary',
      stage: 'answering',
      attempts: 3,
      maxAttempts: 3,
      createdAt: '2026-11-25T15:00:00Z',
      updatedAt: '2026-11-25T15:01:00Z',
      nextAttemptAt: '2026-11-25T15:01:00Z',
      completedAt: '2026-11-25T15:01:00Z',
      error: {
        code: 'EXECUTION_FAILED',
        message: 'The background operation could not finish. It will retry when possible.',
      },
      progress: {
        conversation: { id: convId, title: 'Orlando Trip Itinerary' },
        userMessage: { id: 'msg-u-fail' },
        steps: [{ id: 'tool-1', label: 'Saving to Trips', status: 'failed' }],
      },
    },
    {
      id: standaloneJobId,
      kind: 'apps.build',
      status: 'failed',
      title: 'Broken standalone app build',
      stage: 'writing_app',
      attempts: 2,
      maxAttempts: 2,
      createdAt: '2026-11-25T14:55:00Z',
      updatedAt: '2026-11-25T14:56:00Z',
      nextAttemptAt: '2026-11-25T14:56:00Z',
      completedAt: '2026-11-25T14:56:00Z',
      error: { code: 'BUILD_SANDBOX_FAILED', message: 'App build failed after repairs.' },
    },
  );

  // 1. Failed chat job shows both Retry and Report issue.
  await page.goto('/?conversation=' + encodeURIComponent(convId));
  const turnAlert = page.locator('.turn-feedback.is-error');
  await expect(turnAlert).toContainText('The background operation could not finish.');
  await expect(turnAlert.getByRole('button', { name: 'Retry' })).toBeVisible();
  await turnAlert.getByRole('button', { name: 'Report issue' }).click();

  const dialog = page.getByRole('dialog', { name: 'Report an issue' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('EXECUTION_FAILED', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/Attempt 3 of 3/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Something went wrong' })).toHaveAttribute('aria-pressed', 'true');
  await expect(dialog.getByText('1 traces · 1 jobs')).toBeVisible();

  await dialog
    .getByLabel('What happened or what did you expect?')
    .fill('Spun while saving itinerary items, failed twice.');
  await dialog.getByRole('button', { name: 'Send to Briand' }).click();
  await expect(page.getByRole('dialog', { name: 'Feedback sent' })).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();

  const firstPost = mock.requests.find(r => r.path === '/api/feedback' && r.method === 'POST');
  expect(firstPost).toBeTruthy();
  expect(firstPost!.body.rating).toBe('down');
  expect(firstPost!.body.targetTraceId).toBe(failedTurnJobId);
  expect(firstPost!.body.note).toBe('Spun while saving itinerary items, failed twice.');
  expect(firstPost!.body.failure?.errorCode).toBe('EXECUTION_FAILED');
  expect(firstPost!.body.failure?.source).toBe('chat-job');
  expect(firstPost!.body.jobs.map((j: { id: string }) => j.id)).toContain(failedTurnJobId);
  expect(firstPost!.body.traces.map((t: { traceId: string }) => t.traceId)).toContain(failedTurnJobId);

  // 2. Failed standalone background job in Inbox also offers Report issue.
  await page.goto('/?view=activity');
  const jobCard = page.locator('.background-job').filter({ hasText: 'Broken standalone app build' });
  await expect(jobCard).toBeVisible();
  await jobCard.getByRole('button', { name: 'Report issue' }).click();

  const standaloneDialog = page.getByRole('dialog', { name: 'Report an issue' });
  await expect(standaloneDialog).toBeVisible();
  await expect(standaloneDialog.getByText('BUILD_SANDBOX_FAILED', { exact: true })).toBeVisible();
  await expect(standaloneDialog.getByText('1 traces · 1 jobs')).toBeVisible();
  await standaloneDialog.getByLabel('What happened or what did you expect?').fill('App build failed cleanly.');
  await standaloneDialog.getByRole('button', { name: 'Send to Briand' }).click();
  await expect(page.getByRole('dialog', { name: 'Feedback sent' })).toBeVisible();

  const feedbackPosts = mock.requests.filter(r => r.path === '/api/feedback' && r.method === 'POST');
  expect(feedbackPosts).toHaveLength(2);
  expect(feedbackPosts[1]!.body.failure?.source).toBe('background-job');
  expect(feedbackPosts[1]!.body.failure?.jobId).toBe(standaloneJobId);
  expect(feedbackPosts[1]!.body.traces.map((t: { traceId: string }) => t.traceId)).toContain(standaloneJobId);
});

test('Data tab shows installed and workspace-accessible collections in your Enbox Node with one-click access unlock', async ({
  page,
}) => {
  const contacts = appModules.find(module => module.id === 'contacts')!;
  const bookmarks = appModules.find(module => module.id === 'bookmarks')!;
  const belongings = appModules.find(module => module.id === 'belongings')!;
  const unlocked = new Set<string>([watchlist.protocol]);
  const workspaceReady = new Set<string>([watchlist.protocol, tasks.protocol]);
  const nodeInstalled = new Set<string>([watchlist.protocol, tasks.protocol, bookmarks.protocol, contacts.protocol]);

  await mockWorkspace(page, { granted: [watchlist.protocol] });
  const connectCalls: string[][] = [];
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      for (const uri of body?.modules ?? []) workspaceReady.add(uri);
    }
    return route.fulfill({ json: { ready: true, modules: [...workspaceReady] } });
  });
  await page.route('**/__dwn-test/wallet/connect', route => {
    const body = route.request().postDataJSON();
    const modules = (body?.modules ?? []) as string[];
    connectCalls.push(modules);
    for (const uri of modules) {
      unlocked.add(uri);
      workspaceReady.add(uri);
    }
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/__dwn-test/protocols', route =>
    route.fulfill({
      json: {
        protocols: [watchlist, tasks, bookmarks, contacts, belongings].map(module => ({
          ...module,
          authorized: unlocked.has(module.protocol),
          installed: nodeInstalled.has(module.protocol),
          ...(unlocked.has(module.protocol) && module.id === watchlist.id ? { lastWrite: date } : {}),
        })),
      },
    }),
  );

  await page.goto('/?view=data');
  const inNodeGroup = page.getByRole('group', { name: 'In your Enbox Node' });
  const availableGroup = page.getByRole('group', { name: 'Available to add' });

  await expect(inNodeGroup).toContainText('Stock Watchlists');
  await expect(inNodeGroup).toContainText('Tasks');
  await expect(inNodeGroup).toContainText('Accessible via workspace');
  await expect(inNodeGroup).toContainText('Bookmarks');
  await expect(inNodeGroup).toContainText('Contacts');
  await expect(inNodeGroup).toContainText('On Enbox Node · allow access to view');
  await expect(availableGroup).toContainText('Belongings');
  await expect(availableGroup).not.toContainText('Bookmarks');

  const unlockBanner = inNodeGroup.getByRole('region', { name: 'Installed collections needing access' });
  await expect(unlockBanner).toContainText('2 collections are on your Enbox Node without access in this browser.');
  await unlockBanner.getByRole('button', { name: 'Allow access' }).click();

  await expect(unlockBanner).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Enabled browser reading for 2 collections.');
  expect(connectCalls).toHaveLength(1);
  expect(connectCalls[0].sort()).toEqual([bookmarks.protocol, contacts.protocol].sort());
});

const EVENTS_BUNDLE = PROTOCOL_CATALOG.find(entry => entry.id === 'events')!;
const EVENTS_PROTOCOL_URI = EVENTS_BUNDLE.definition.module;
const BILLS_BUNDLE = PROTOCOL_CATALOG.find(entry => entry.id === 'bills')!;
const BILLS_PROTOCOL_URI = BILLS_BUNDLE.definition.module;

function decodeQrPng(pngPath: string): string {
  const out = execFileSync(
    'python3',
    [
      '-c',
      'import sys, cv2; img = cv2.imread(sys.argv[1]); data, _, _ = cv2.QRCodeDetector().detectAndDecode(img); print(data, end="")',
      pngPath,
    ],
    { encoding: 'utf8' },
  );
  return out.trim();
}

async function captureThemeScreenshots(
  page: Page,
  name: string,
  projectName: string,
  target?: ReturnType<Page['locator']>,
) {
  const dir = process.env.BRIAND_CAPTURE_SCREENSHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate(t => {
      document.documentElement.dataset.theme = t;
    }, theme);
    await page.waitForTimeout(120);
    const outPath = join(dir, `${name}-${projectName}-${theme}.png`);
    if (target) await target.screenshot({ path: outPath });
    else await page.screenshot({ path: outPath });
  }
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'light';
  });
}

test('upgraded inline save receipt coalesces reads, masks sensitive rows, supports legacy fallback, and runs truthful tracked Undo', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI, BILLS_PROTOCOL_URI],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  const receiptsList: any[] = [
    {
      schemaVersion: 1,
      operationId: 'op-ev-1',
      jobId: 'turn-2',
      module: EVENTS_PROTOCOL_URI,
      path: 'event',
      recordId: 'rec-ev-1',
      operation: 'create',
      after: { title: 'Opening Keynote', startsAt: '2026-12-17T10:00:00Z', location: 'Main Auditorium' },
      createdAt: date,
    },
    {
      schemaVersion: 1,
      operationId: 'op-ev-2',
      jobId: 'turn-2',
      module: EVENTS_PROTOCOL_URI,
      path: 'event',
      recordId: 'rec-ev-2',
      operation: 'create',
      after: { title: 'Speaker Dinner', startsAt: '2026-12-17T19:00:00Z', location: 'Harbor Bistro' },
      createdAt: date,
    },
    {
      schemaVersion: 1,
      operationId: 'op-bill-1',
      jobId: 'turn-2',
      module: BILLS_PROTOCOL_URI,
      path: 'bill',
      recordId: 'rec-bill-1',
      operation: 'create',
      after: { payee: 'SECRET-BANK-9999', amount: { amount: '9876', currency: 'USD' }, state: 'due' },
      createdAt: date,
    },
  ];
  let receiptsFetches = 0;
  await page.route(
    url => url.pathname === '/api/background/receipts',
    route => {
      receiptsFetches += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ receipts: receiptsList }),
      });
    },
  );

  const undoSubmissions: Array<{ operationId: string; idempotencyKey?: string }> = [];
  const authCalls: Array<{ modules?: string[]; access?: unknown }> = [];
  await page.route('**/__dwn-test/wallet/connect', route => {
    const body = route.request().postDataJSON();
    authCalls.push({ modules: body?.modules, access: body?.access });
    return route.fulfill({ json: { ok: true } });
  });
  await page.route(
    url => url.pathname === '/api/background/jobs' && url.search === '',
    async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        if (body?.kind === 'capture.undo') {
          undoSubmissions.push({ operationId: body.input?.operationId, idempotencyKey: body.idempotencyKey });
          const undoJob = {
            id: `job-undo-${undoSubmissions.length}`,
            kind: 'capture.undo',
            status: 'running',
            title: 'Undo saved record',
            stage: 'undoing',
            attempts: 1,
            maxAttempts: 3,
            createdAt: date,
            updatedAt: date,
            nextAttemptAt: date,
          };
          mock.jobs.unshift(undoJob);
          return route.fulfill({
            status: 202,
            contentType: 'application/json',
            body: JSON.stringify({ job: undoJob }),
          });
        }
      }
      return route.fallback();
    },
  );

  mock.records.conversation.push({ id: 'conv-receipts', title: 'Demo day schedule', createdAt: date, updatedAt: date });
  mock.records.message.push(
    // 1. Legacy savedModules-only message -> single-line fallback with View saved records
    {
      id: 'msg-legacy',
      conversationId: 'conv-receipts',
      role: 'assistant',
      content: 'Earlier watchlist update.',
      savedModules: [STOCKS_PROTOCOL_URI],
      createdAt: '2026-11-15T00:00:00Z',
    },
    // 2. Mixed Events + sensitive Bills + duplicate opId (must dedupe!) + duplicate status (must not inflate saved count!)
    {
      id: 'msg-mixed',
      conversationId: 'conv-receipts',
      role: 'assistant',
      content: 'I saved your conference events and bill reminder.',
      savedModules: [EVENTS_PROTOCOL_URI, BILLS_PROTOCOL_URI],
      savedReceipts: [
        { operationId: 'op-ev-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' },
        { operationId: 'op-ev-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' },
        { operationId: 'op-ev-2', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' },
        { operationId: 'op-bill-1', module: BILLS_PROTOCOL_URI, path: 'bill', status: 'saved' },
        { operationId: 'op-dup-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'duplicate' },
      ],
      createdAt: '2026-11-15T00:01:00Z',
    },
    // 3. Latest Events save whose receipt arrives delayed over SSE
    {
      id: 'msg-latest',
      conversationId: 'conv-receipts',
      role: 'assistant',
      content: 'Added the afterparty to your schedule.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-ev-3', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
      createdAt: '2026-11-15T00:02:00Z',
    },
  );

  try {
    await page.goto('/?conversation=conv-receipts');
    await expect(page.getByText('I saved your conference events and bill reminder.')).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);

    // Coalesced shared read: multiple receipt messages trigger ONLY ONE initial GET /api/background/receipts!
    await expect.poll(() => receiptsFetches).toBe(1);

    // Legacy fallback rendered cleanly with View saved records
    const legacyStrip = page.locator('.inline-save-receipt.is-legacy');
    await expect(legacyStrip).toContainText('Saved to');
    await expect(legacyStrip).toContainText('Stock Watchlists');
    await expect(legacyStrip.getByRole('button', { name: 'View saved records' })).toBeVisible();

    // Mixed card: deduped count = 3 saved + 1 already saved; Events rows readable; sensitive Bills masked!
    const receiptCards = page.locator('.inline-save-receipt-card');
    await expect(receiptCards).toHaveCount(2);
    const mixedCard = receiptCards.first();
    await expect(mixedCard).toContainText('Saved 3 items · 1 already saved in');
    await expect(mixedCard).toContainText('Opening Keynote');
    await expect(mixedCard).toContainText('Main Auditorium');
    await expect(mixedCard).toContainText('Speaker Dinner');
    await expect(mixedCard).toContainText('Harbor Bistro');
    await expect(mixedCard).toContainText('Sensitive bills record');
    await expect(mixedCard).toContainText('Details hidden in chat');
    await expect(mixedCard).not.toContainText('SECRET-BANK-9999');
    await expect(mixedCard).not.toContainText('9876');

    // Delayed receipt arrives over SSE receipts topic -> hydrates latest card live without interval polling!
    const latestCard = receiptCards.nth(1);
    await expect(latestCard).toContainText('Saved item in Events');
    receiptsList.push({
      schemaVersion: 1,
      operationId: 'op-ev-3',
      jobId: 'turn-3',
      module: EVENTS_PROTOCOL_URI,
      path: 'event',
      recordId: 'rec-ev-3',
      operation: 'create',
      after: { title: 'Demo Afterparty', startsAt: '2026-12-17T21:30:00Z', location: 'Sky Lounge' },
      createdAt: date,
    });
    for (const res of clients) res.write('event: change\ndata: {"topic":"receipts"}\n\n');
    await expect(latestCard).toContainText('Demo Afterparty');
    await expect(latestCard).toContainText('Sky Lounge');

    // Capture light + dark screenshots of the upgraded receipt with readable rows + app ideas
    await captureThemeScreenshots(page, 'save-receipt', testInfo.project.name, latestCard);

    // Truthful Undo on mixedCard:
    // 1. Clicking Undo enters Undoing… and stays pending (never optimistically marked undone) while jobs run.
    await mixedCard.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(mixedCard.getByRole('button', { name: 'Undoing…' })).toBeDisabled();
    expect(undoSubmissions.map(s => s.operationId).sort()).toEqual(['op-bill-1', 'op-ev-1', 'op-ev-2']);

    // 2. Push partial outcome: 2 succeeded, 1 failed with UNDO_RECORD_CHANGED -> shows conflict + Retry remaining undo!
    const job1 = mock.jobs.find(j => j.id === 'job-undo-1')!;
    const job2 = mock.jobs.find(j => j.id === 'job-undo-2')!;
    const job3 = mock.jobs.find(j => j.id === 'job-undo-3')!;
    Object.assign(job1, { status: 'succeeded', stage: 'completed', updatedAt: '2026-11-15T00:03:00Z' });
    Object.assign(job2, {
      status: 'failed',
      stage: 'failed',
      updatedAt: '2026-11-15T00:03:00Z',
      error: { code: 'UNDO_RECORD_CHANGED', message: 'Speaker Dinner was changed elsewhere and could not be undone.' },
    });
    Object.assign(job3, { status: 'succeeded', stage: 'completed', updatedAt: '2026-11-15T00:03:00Z' });
    for (const res of clients) {
      res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [job1, job2, job3] })}\n\n`);
    }
    await expect(mixedCard.getByRole('alert')).toContainText('Undid 2 of 3 items');
    await expect(mixedCard.getByRole('alert')).toContainText('Speaker Dinner was changed elsewhere');
    const retryBtn = mixedCard.getByRole('button', { name: 'Retry remaining undo' });
    await expect(retryBtn).toBeVisible();

    // 3. Clicking Retry remaining undo submits ONLY the 1 unresolved operation (op-ev-2)!
    const beforeRetryCount = undoSubmissions.length;
    await retryBtn.click();
    await expect.poll(() => undoSubmissions.length).toBe(beforeRetryCount + 1);
    expect(undoSubmissions[beforeRetryCount]!.operationId).toBe('op-ev-2');

    // Complete the retried undo -> card marks all undone!
    const job4 = mock.jobs.find(j => j.id === 'job-undo-4')!;
    Object.assign(job4, { status: 'succeeded', stage: 'completed', updatedAt: '2026-11-15T00:04:00Z' });
    for (const res of clients) {
      res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [job4] })}\n\n`);
    }
    await expect(mixedCard).toContainText('Undone (3) in');
    await expect(mixedCard.getByRole('button', { name: /Undo|Retry remaining undo/ })).toHaveCount(0);
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});

test('instant editable app ideas open AppCreator prefilled once and suppress delete-only or covered saves', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  await page.route(
    url => url.pathname === '/api/background/apps',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: [], suggestions: [] }),
      }),
  );
  await page.route(
    url => url.pathname === '/api/background/receipts',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          receipts: [
            {
              schemaVersion: 1,
              operationId: 'op-ev-idea-1',
              jobId: 'turn-ev-1',
              module: EVENTS_PROTOCOL_URI,
              path: 'event',
              recordId: 'rec-ev-1',
              operation: 'create',
              after: { title: 'Private Secret Keynote', startsAt: '2026-12-17T10:00:00Z', location: 'Hall A' },
              createdAt: date,
            },
          ],
        }),
      }),
  );
  await page.route('**/__dwn-test/protocols', route =>
    route.fulfill({
      json: {
        protocols: [
          ...appModules.map(m => ({ ...m, authorized: true, installed: true, paths: m.paths.map(p => p.path) })),
          {
            ...EVENTS_BUNDLE,
            protocol: EVENTS_PROTOCOL_URI,
            authorized: true,
            installed: true,
            paths: protocolPaths(EVENTS_BUNDLE).map(p => p.path),
          },
        ],
      },
    }),
  );

  mock.records.conversation.push({ id: 'conv-ideas', title: 'Conference week', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-ideas-save',
    conversationId: 'conv-ideas',
    role: 'assistant',
    content: 'Saved your keynote.',
    savedModules: [EVENTS_PROTOCOL_URI],
    savedReceipts: [{ operationId: 'op-ev-idea-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
    createdAt: date,
  });

  await page.goto('/?conversation=conv-ideas');
  const card = page.locator('.inline-save-receipt-card');
  await expect(card).toContainText('Turn into an app:');
  const itineraryBtn = card.getByRole('button', { name: 'My itinerary', exact: true });
  const mapBtn = card.getByRole('button', { name: 'Event map', exact: true });
  await expect(itineraryBtn).toBeVisible();
  await expect(mapBtn).toBeVisible();

  // Click My itinerary -> opens AppCreator with Events preselected, editable prefilled request (NO private row text!), publish off by default
  await itineraryBtn.click();
  const form = creator(page);
  await expect(form.getByRole('checkbox', { name: 'Events', exact: true })).toBeChecked();
  await nextStep(form);
  const reqBox = form.getByLabel(appRequirements);
  await expect(reqBox).toHaveValue(/itinerary/i);
  const prefilled = await reqBox.inputValue();
  expect(prefilled).not.toContain('Private Secret Keynote');
  await reqBox.fill('Build my conference itinerary grouped by day with venue tags.');
  await nextStep(form);
  await form.getByRole('button', { name: 'Build app', exact: true }).click();

  await expect.poll(() => mock.requests.filter(r => r.body?.kind === 'apps.build').length).toBe(1);
  const buildInput = mock.requests.find(r => r.body?.kind === 'apps.build')!.body.input;
  expect(buildInput.modules).toEqual([EVENTS_PROTOCOL_URI]);
  expect(buildInput.publish).toBe(false);
  expect(buildInput.request).toBe('Build my conference itinerary grouped by day with venue tags.');
  expect(buildInput.context).toEqual({
    conversationId: 'conv-ideas',
    messageId: 'msg-ideas-save',
    module: EVENTS_PROTOCOL_URI,
  });

  // Delete-only receipt suppresses automatic ideas AND Create app
  mock.records.conversation.push({ id: 'conv-del', title: 'Cleanup', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-del-only',
    conversationId: 'conv-del',
    role: 'assistant',
    content: 'Removed the cancelled session.',
    savedModules: [EVENTS_PROTOCOL_URI],
    savedReceipts: [{ operationId: 'op-del-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'deleted' }],
    createdAt: date,
  });
  await page.goto('/?conversation=conv-del');
  const delCard = page.locator('.inline-save-receipt-card');
  await expect(delCard).toContainText('Removed 1 item in');
  await expect(delCard.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  await expect(page.getByText('Turn into an app:')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create app', exact: true })).toHaveCount(0);
});

test('truthful build progress, workflow_unverified held publication, and sample preview thumbnail stay consistent across Chat, Apps, and Inbox', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  const heldVerification = {
    status: 'workflow_unverified' as const,
    structuralPassed: true,
    requiredViews: [
      { id: 'desktop-overview', completed: true },
      { id: 'mobile-overview', completed: true },
    ],
    requestedCheckIds: ['create-event'],
    executedCheckIds: ['create-event'],
    passedCheckIds: [],
    failedChecks: [
      { id: 'create-event', kind: 'target_not_found' as const, summary: 'Could not find "Add event" button.' },
    ],
    timedOut: false,
  };

  // 1. Repair in progress shows truthful steps (no unrun optional steps) + repair attempt counter
  const repairingJob: any = {
    id: 'job-repair-progress',
    kind: 'apps.build',
    status: 'running',
    title: 'Build your app',
    stage: 'repairing_source',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    progress: { appName: 'Conference Itinerary', moduleLabels: ['Events'], repairs: 1, maxRepairs: 3 },
  };
  mock.jobs.push(repairingJob);
  mock.records.conversation.push({ id: 'conv-build', title: 'Build itinerary', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-build',
    conversationId: 'conv-build',
    role: 'assistant',
    content: 'Building your conference itinerary app.',
    appBuildJobIds: ['job-repair-progress'],
    createdAt: date,
  });

  await page.goto('/?conversation=conv-build');
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card).toContainText('Conference Itinerary');
  await expect(card.getByRole('status')).toHaveText('Fixing a problem it found (attempt 1 of 3)…');
  await expect(card.locator('.app-build-steps')).toContainText('Testing your app');
  await expect(card.locator('.app-build-steps li', { hasText: 'Testing your app' })).toHaveClass(/is-warn/);
  await expect(card.locator('.app-build-steps li', { hasText: 'Testing your app' })).not.toHaveClass(/is-done/);
  await expect(card.locator('.app-build-steps')).toContainText('Fixing (1)');
  await expect(card.locator('.app-build-steps')).not.toContainText('Visual review');
  await expect(card.locator('.app-build-steps')).not.toContainText('Publishing');
  await captureThemeScreenshots(page, 'build-repair', testInfo.project.name, card);

  // 2. Build completes as workflow_unverified with publicationState: 'held' -> shows badge, Sample data thumbnail, NO spinner, and Publish after review
  const heldApp = {
    ...mock.app,
    appId: 'app-held-1',
    name: 'Conference Itinerary',
    status: 'preview',
    verification: heldVerification,
  };
  await page.route(
    url => url.pathname === '/api/background/apps',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: [heldApp], suggestions: [] }),
      }),
  );
  Object.assign(repairingJob, {
    status: 'succeeded',
    stage: 'completed',
    progress: {
      appName: 'Conference Itinerary',
      moduleLabels: ['Events'],
      repairs: 1,
      maxRepairs: 3,
      verification: heldVerification,
      publicationState: 'held',
    },
    result: {
      app: heldApp,
      versionId: mock.versionId,
      verification: heldVerification,
      publicationRequested: false,
      publicationState: 'held',
    },
  });

  await page.reload();
  await expect(card).toContainText('Workflow not verified');
  await expect(card).toContainText('Automatic publishing was held so you can inspect the preview first.');
  await expect(card.getByText('Sample data', { exact: true })).toBeVisible();
  const thumbImg = card.locator('.app-card-preview-thumb img');
  await expect(thumbImg).toBeVisible();
  const dims = await thumbImg.evaluate((el: HTMLImageElement) => ({ w: el.naturalWidth, h: el.naturalHeight }));
  expect(dims.w).toBeGreaterThanOrEqual(400);
  expect(dims.h).toBeGreaterThanOrEqual(250);
  await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
  const publishReviewBtn = card.getByRole('button', { name: 'Publish after review', exact: true });
  await expect(publishReviewBtn).toBeVisible();
  await expect(card).not.toContainText('Publishing your app');
  await captureThemeScreenshots(page, 'build-held-verification', testInfo.project.name, card);

  // Apps panel and Inbox show consistent Workflow not verified status while held
  await page.goto('/?view=apps');
  await expect(page.getByText('Conference Itinerary')).toBeVisible();
  await expect(page.getByText('Workflow not verified')).toBeVisible();
  await page.goto('/?view=activity');
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Workflow not verified');

  // Clicking "Publish after review" opens owner review confirmation tied to this exact versionId
  // and MUST NOT submit apps.publish until the user explicitly confirms!
  await page.goto('/?conversation=conv-build');
  const beforePubReqs = mock.requests.filter(r => r.body?.kind === 'apps.publish').length;
  await card.getByRole('button', { name: 'Publish after review', exact: true }).click();
  const reviewDialog = page.getByRole('dialog', { name: 'Review Conference Itinerary before publishing' });
  await expect(reviewDialog).toBeVisible();
  await expect(reviewDialog).toContainText('Could not find "Add event" button.');
  expect(mock.requests.filter(r => r.body?.kind === 'apps.publish').length).toBe(beforePubReqs);
  await reviewDialog.getByRole('button', { name: 'Confirm & publish this version' }).click();
  await expect(reviewDialog).toBeHidden();
  await expect.poll(() => mock.requests.filter(r => r.body?.kind === 'apps.publish').length).toBe(beforePubReqs + 1);
  const pubSubmission = mock.requests.filter(r => r.body?.kind === 'apps.publish').at(-1)!.body;
  expect(pubSubmission.input).toMatchObject({
    appId: heldApp.appId,
    versionId: mock.versionId,
    acknowledgeUnverifiedVersionId: mock.versionId,
  });
});

test('Share app QR dialog defaults to sample data (?demo=1), switches to own wallet, decodes identically, and enforces draft/unpublished guards', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  const publishedUrl = 'https://events-demo.on.briand.app';
  const liveApp: any = {
    ...mock.app,
    appId: 'app-share-1',
    name: 'Conference Itinerary',
    status: 'published',
    currentVersion: mock.versionId,
    publishedVersion: mock.versionId,
    publishedUrl,
  };
  let appsState: any[] = [liveApp];
  await page.route(
    url => url.pathname === '/api/background/apps',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: appsState, suggestions: [] }),
      }),
  );

  // Force clipboard writeText failure to verify manual copy fallback
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async () => {
          throw new Error('Clipboard denied');
        },
      },
    });
  });

  // 1. Open Share app from AppBuildCard in Chat
  mock.jobs.push({
    id: 'job-share-build',
    kind: 'apps.build',
    status: 'succeeded',
    title: 'Build your app',
    stage: 'completed',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    result: { app: liveApp, versionId: mock.versionId, publicationRequested: true, publicationState: 'published' },
    publicationJob: {
      id: 'job-share-pub',
      kind: 'apps.publish',
      status: 'succeeded',
      stage: 'published',
      result: { app: liveApp, publication: { url: publishedUrl } },
    },
  });
  mock.records.conversation.push({ id: 'conv-share', title: 'Share itinerary', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-share',
    conversationId: 'conv-share',
    role: 'assistant',
    content: 'Your app is live!',
    appBuildJobIds: ['job-share-build'],
    createdAt: date,
  });

  await page.goto('/?conversation=conv-share');
  const buildCard = page.getByRole('article', { name: 'App build' });
  const shareTrigger = buildCard.getByRole('button', { name: 'Share app', exact: true });
  await expect(shareTrigger).toBeVisible();
  await shareTrigger.click();

  const dialog = page.getByRole('dialog', { name: 'Share Conference Itinerary' });
  await expect(dialog).toBeVisible();
  const sampleTab = dialog.getByRole('tab', { name: 'Try with sample data' });
  const walletTab = dialog.getByRole('tab', { name: 'Use your own wallet' });
  const urlInput = dialog.getByLabel('Shareable app link');
  const qrSurface = dialog.locator('.share-app-qr-surface');

  // Defaults to Try with sample data (?demo=1)
  await expect(sampleTab).toHaveAttribute('aria-selected', 'true');
  await expect(urlInput).toHaveValue('https://events-demo.on.briand.app/?demo=1');
  await expect(qrSurface).toHaveAttribute('data-share-url', 'https://events-demo.on.briand.app/?demo=1');

  // Independently decode actual rendered QR PNG in sample mode AND capture light+dark dialog screenshots
  const qrTmp = mkdtempSync(join(tmpdir(), 'briand-qr-decode-'));
  try {
    const sampleQrPng = join(qrTmp, 'sample.png');
    await qrSurface.screenshot({ path: sampleQrPng });
    expect(decodeQrPng(sampleQrPng)).toBe('https://events-demo.on.briand.app/?demo=1');
    await captureThemeScreenshots(page, 'share-dialog', testInfo.project.name, dialog);

    // Switch to Use your own wallet -> both URL input and rendered QR update to clean URL!
    await walletTab.click();
    await expect(walletTab).toHaveAttribute('aria-selected', 'true');
    await expect(urlInput).toHaveValue('https://events-demo.on.briand.app/');
    await expect(qrSurface).toHaveAttribute('data-share-url', 'https://events-demo.on.briand.app/');

    // Verify dark-mode QR is also independently decodable on solid light surface!
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await page.waitForTimeout(100);
    const walletQrPng = join(qrTmp, 'wallet-dark.png');
    await qrSurface.screenshot({ path: walletQrPng });
    expect(decodeQrPng(walletQrPng)).toBe('https://events-demo.on.briand.app/');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light';
    });
  } finally {
    rmSync(qrTmp, { recursive: true, force: true });
  }

  // Clipboard failure shows manual copy hint gracefully
  await dialog.getByRole('button', { name: 'Copy link' }).click();
  await expect(dialog.getByText(/Automatic copy is unavailable/i)).toBeVisible();

  // Escape closes dialog and returns focus to trigger
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(shareTrigger).toBeFocused();

  // 2. Newer unpublished draft -> labels "Share published version" and shows live-release note in PersonalAppsPanel
  appsState = [{ ...liveApp, currentVersion: 'v-newer-draft-2' }];
  await page.goto('/?view=apps');
  const sharePubBtn = page.getByRole('button', { name: 'Share published version', exact: true });
  await expect(sharePubBtn).toBeVisible();
  await sharePubBtn.click();
  const draftDialog = page.getByRole('dialog', { name: 'Share published version · Conference Itinerary' });
  await expect(draftDialog).toContainText('Your newer unpublished preview stays private until you publish it.');
  await page.keyboard.press('Escape');
  await expect(draftDialog).toBeHidden();

  // 3. Unpublished / deleted app hides Share app completely
  appsState = [{ ...liveApp, status: 'preview', publishedVersion: undefined, publishedUrl: undefined }];
  await page.goto('/?conversation=conv-share');
  await expect(buildCard.getByRole('button', { name: /Share app|Share published version/ })).toHaveCount(0);
});

test('Undo preserves partial 202/503 admissions, awaits delayed update receipts for write access, surfaces waits/cancellations, and survives 50-job eviction', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol)],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  // Delayed update receipt on initial load: clicking Undo must refresh/wait and request 'write' (NEVER 'delete').
  let releaseInitialReceipts!: () => void;
  const initialReceiptsHeld = new Promise<void>(resolve => {
    releaseInitialReceipts = resolve;
  });
  let receiptsCall = 0;
  const receiptsPayload = [
    {
      schemaVersion: 1,
      operationId: 'op-upd-1',
      jobId: 'turn-u1',
      module: tasks.protocol,
      path: 'task',
      recordId: 'rec-u1',
      operation: 'update',
      before: { title: 'Old Task', state: 'todo' },
      after: { title: 'Updated Task', state: 'in-progress' },
      createdAt: date,
    },
    {
      schemaVersion: 1,
      operationId: 'op-upd-2',
      jobId: 'turn-u1',
      module: tasks.protocol,
      path: 'task',
      recordId: 'rec-u2',
      operation: 'update',
      before: { title: 'Old Checklist', state: 'todo' },
      after: { title: 'Updated Checklist', state: 'done' },
      createdAt: date,
    },
  ];
  await page.route(
    url => url.pathname === '/api/background/receipts',
    async route => {
      receiptsCall += 1;
      if (receiptsCall === 1) await initialReceiptsHeld;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ receipts: receiptsPayload }),
      });
    },
  );

  const walletConnects: any[] = [];
  await page.route('**/__dwn-test/wallet/connect', route => {
    walletConnects.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: false } }));

  let failSecondUndoOnce = true;
  const undoReqs: Array<{ op: string; key?: string }> = [];
  const jobsById = new Map<string, any>();
  await page.route(
    url => url.pathname === '/api/background/jobs' && url.search === '',
    async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        if (body?.kind === 'capture.undo') {
          const op = body.input?.operationId as string;
          undoReqs.push({ op, key: body.requestId });
          if (op === 'op-upd-2' && failSecondUndoOnce) {
            failSecondUndoOnce = false;
            return route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Temporary 503' }),
            });
          }
          const job = {
            id: `job-undo-${undoReqs.length}`,
            kind: 'capture.undo',
            status: 'running',
            title: 'Undo saved record',
            stage: 'undoing',
            attempts: 1,
            maxAttempts: 3,
            createdAt: date,
            updatedAt: date,
            nextAttemptAt: date,
          };
          jobsById.set(job.id, job);
          mock.jobs.unshift(job);
          return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ job }) });
        }
      }
      if (route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jobs: mock.jobs.slice(0, 50) }),
        });
      }
      return route.fallback();
    },
  );
  await page.route(
    url => /^\/api\/background\/jobs\/job-undo-\d+$/.test(url.pathname),
    route => {
      const id = new URL(route.request().url()).pathname.split('/').pop()!;
      const job = jobsById.get(id);
      if (!job) return route.fulfill({ status: 404, json: { error: 'Not found' } });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ job }) });
    },
  );

  mock.records.conversation.push({ id: 'conv-undo-edge', title: 'Update schedule', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-upd',
    conversationId: 'conv-undo-edge',
    role: 'assistant',
    content: 'Updated two tasks.',
    savedModules: [tasks.protocol],
    savedReceipts: [
      { operationId: 'op-upd-1', module: tasks.protocol, path: 'task', status: 'saved' },
      { operationId: 'op-upd-2', module: tasks.protocol, path: 'task', status: 'saved' },
    ],
    createdAt: date,
  });

  try {
    await page.goto('/?conversation=conv-undo-edge');
    const card = page.locator('.inline-save-receipt-card');
    await expect(card).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);

    // 1. Click Undo BEFORE delayed receipts arrive -> must wait for receipt, then authorize 'write' (NOT 'delete')!
    const undoClick = card.getByRole('button', { name: 'Undo', exact: true }).click();
    await page.waitForTimeout(80);
    expect(walletConnects).toHaveLength(0);
    releaseInitialReceipts();
    await undoClick;

    await expect.poll(() => undoReqs.length).toBe(2);
    // Wallet authorization must have requested 'write' (not 'delete') for updates!
    expect(walletConnects.length).toBeGreaterThanOrEqual(1);
    const firstAuth = walletConnects[0];
    expect(firstAuth.access === 'write' || firstAuth.access?.[tasks.protocol] === 'write').toBe(true);
    expect(firstAuth.access).not.toBe('delete');
    expect(firstAuth.access?.[tasks.protocol]).not.toBe('delete');

    // 2. op-upd-1 was admitted (202), op-upd-2 returned 503 -> Retry remaining undo MUST submit ONLY op-upd-2!
    await expect(card.getByRole('alert')).toContainText(/Started undo for 1 of 2 items/);
    const retryBtn = card.getByRole('button', { name: 'Retry remaining undo' });
    await expect(retryBtn).toBeEnabled();
    await retryBtn.click();
    await expect.poll(() => undoReqs.length).toBe(3);
    expect(undoReqs[2]).toEqual({ op: 'op-upd-2', key: 'undo:op-upd-2' });

    // 3. Move job 1 to waiting_permission -> surfaces actionable Allow access / Cancel (not stuck disabled Undoing…)!
    const job1 = jobsById.get('job-undo-1')!;
    const job3 = jobsById.get('job-undo-3')!;
    Object.assign(job1, {
      status: 'waiting_permission',
      stage: 'waiting_permission',
      result: { permissionRequest: { modules: [tasks.protocol], access: 'write' } },
      updatedAt: '2026-11-15T00:02:00Z',
    });
    for (const res of clients) res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [job1] })}\n\n`);
    await expect(card.getByRole('button', { name: 'Allow access' })).toBeVisible();

    // 4. Mark job1 cancelled and job3 failed, THEN push 55 newer jobs to evict BOTH from /api/background/jobs!
    Object.assign(job1, { status: 'cancelled', stage: 'cancelled', updatedAt: '2026-11-15T00:03:00Z' });
    Object.assign(job3, {
      status: 'failed',
      stage: 'failed',
      error: { code: 'UNDO_RECORD_CHANGED', message: 'Updated Checklist changed elsewhere.' },
      updatedAt: '2026-11-15T00:03:00Z',
    });
    for (const res of clients)
      res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [job1, job3] })}\n\n`);
    await expect(card.getByRole('alert')).toContainText('Updated Checklist changed elsewhere.');

    // Push 55 unrelated jobs so /api/background/jobs (capped at 50) no longer includes job1 or job3!
    for (let i = 0; i < 55; i++) {
      mock.jobs.unshift({
        id: `job-noise-${i}`,
        kind: 'assistant.turn',
        status: 'succeeded',
        title: `Turn ${i}`,
        stage: 'completed',
        attempts: 1,
        maxAttempts: 3,
        createdAt: date,
        updatedAt: date,
        nextAttemptAt: date,
      });
    }
    for (const res of clients) res.write('event: change\ndata: {"topic":"jobs"}\n\n');
    await page.waitForTimeout(150);

    // Must RETAIN failed state & enabled Retry button (NEVER revert to infinite "Undoing…")!
    await expect(card.getByRole('alert')).toContainText('Updated Checklist changed elsewhere.');
    await expect(card.getByRole('button', { name: 'Retry remaining undo' })).toBeEnabled();
    await expect(card.getByRole('button', { name: 'Undoing…' })).toHaveCount(0);

    // Clicking retry submits BOTH cancelled (job1) and failed (job3) with deterministic :retry:1 keys (no timestamp)!
    await card.getByRole('button', { name: 'Retry remaining undo' }).click();
    await expect.poll(() => undoReqs.length).toBe(5);
    const retryKeys = undoReqs
      .slice(3)
      .map(r => r.key)
      .sort();
    expect(retryKeys).toEqual(['undo:op-upd-1:retry:1', 'undo:op-upd-2:retry:1']);
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});

test('overlapping SSE receipt invalidation queues one trailing refresh, and deleted apps revalidate on return and close open Share dialogs', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  // Part A: Delay initial receipts read; emit SSE change mid-flight -> stale first response MUST trigger ONE trailing refresh!
  let releaseFirstReceiptRead!: () => void;
  const firstReceiptHeld = new Promise<void>(resolve => {
    releaseFirstReceiptRead = resolve;
  });
  let receiptsCalls = 0;
  let receiptsData: any[] = [];
  await page.route(
    url => url.pathname === '/api/background/receipts',
    async route => {
      receiptsCalls += 1;
      const callNo = receiptsCalls;
      if (callNo === 1) {
        await firstReceiptHeld;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ receipts: [] }) });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ receipts: receiptsData }),
      });
    },
  );

  // Part B: Published app in chat; leave chat -> delete app -> return to chat -> Share hidden; also test live SSE close while open!
  const publishedUrl = 'https://live-recheck.on.briand.app';
  const liveApp: any = {
    ...mock.app,
    appId: 'app-recheck-1',
    name: 'Live Recheck App',
    status: 'published',
    currentVersion: mock.versionId,
    publishedVersion: mock.versionId,
    publishedUrl,
  };
  let appsState: any[] = [liveApp];
  let appsCalls = 0;
  await page.route(
    url => url.pathname === '/api/background/apps',
    route => {
      appsCalls += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: appsState, suggestions: [] }),
      });
    },
  );

  mock.jobs.push({
    id: 'job-recheck-build',
    kind: 'apps.build',
    status: 'succeeded',
    title: 'Build your app',
    stage: 'completed',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    result: { app: liveApp, versionId: mock.versionId, publicationRequested: true, publicationState: 'published' },
    publicationJob: {
      id: 'job-recheck-pub',
      kind: 'apps.publish',
      status: 'succeeded',
      stage: 'published',
      result: { app: liveApp, publication: { url: publishedUrl } },
    },
  });
  mock.records.conversation.push(
    { id: 'conv-stale-a', title: 'Stale test A', createdAt: date, updatedAt: date },
    { id: 'conv-stale-b', title: 'Empty chat B', createdAt: date, updatedAt: date },
  );
  mock.records.message.push({
    id: 'msg-stale-a',
    conversationId: 'conv-stale-a',
    role: 'assistant',
    content: 'Saved your event and published the app.',
    savedModules: [EVENTS_PROTOCOL_URI],
    savedReceipts: [{ operationId: 'op-trail-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
    appBuildJobIds: ['job-recheck-build'],
    createdAt: date,
  });

  try {
    await page.goto('/?conversation=conv-stale-a');
    await expect.poll(() => receiptsCalls).toBe(1);
    await expect.poll(() => clients.size).toBe(1);

    // Emit SSE 'receipts' invalidation WHILE the first /receipts read is still in flight!
    receiptsData = [
      {
        schemaVersion: 1,
        operationId: 'op-trail-1',
        jobId: 'turn-trail',
        module: EVENTS_PROTOCOL_URI,
        path: 'event',
        recordId: 'rec-trail-1',
        operation: 'create',
        after: { title: 'Trailing Refresh Event', startsAt: '2026-12-18T14:00:00Z', location: 'Room 204' },
        createdAt: date,
      },
    ];
    for (const res of clients) res.write('event: change\ndata: {"topic":"receipts"}\n\n');
    await page.waitForTimeout(60);
    releaseFirstReceiptRead();

    // Without ANY second SSE event, the single trailing refresh MUST hydrate the card automatically!
    await expect(page.locator('.inline-save-receipt-card')).toContainText('Trailing Refresh Event');
    expect(receiptsCalls).toBe(2);

    // Open Share dialog, then emit SSE 'apps' removing the app -> open Share dialog MUST close immediately!
    const buildCard = page.getByRole('article', { name: 'App build' });
    await buildCard.getByRole('button', { name: 'Share app', exact: true }).click();
    const shareDialog = page.getByRole('dialog', { name: 'Share Live Recheck App' });
    await expect(shareDialog).toBeVisible();
    appsState = [];
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect(shareDialog).toBeHidden();
    await expect(buildCard.getByRole('button', { name: /Share app|Share published version/ })).toHaveCount(0);

    // Restore app, navigate away to conv-stale-b (unsubscribes shared apps), delete app while away, return to conv-stale-a!
    appsState = [liveApp];
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect(buildCard.getByRole('button', { name: 'Share app', exact: true })).toBeVisible();

    await navigation(page);
    await page.getByRole('button', { name: 'Empty chat B', exact: true }).click();
    await expect(page.getByText('Saved your event and published the app.')).toHaveCount(0);
    const appsCallsBeforeDelete = appsCalls;
    appsState = [];

    await navigation(page);
    await page.getByRole('button', { name: 'Stale test A', exact: true }).click();
    await expect(page.getByText('Saved your event and published the app.')).toBeVisible();
    await expect.poll(() => appsCalls).toBeGreaterThan(appsCallsBeforeDelete);
    await expect(buildCard.getByRole('button', { name: /Share app|Share published version/ })).toHaveCount(0);
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});

test('unknown custom collections stay label-only even with event/task paths, and local dismissals & delete messages never mis-surface app ideas', async ({
  page,
}) => {
  const CUSTOM_URI = 'https://custom.example/modules/secret-journal/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI, CUSTOM_URI],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  await page.route(
    url => url.pathname === '/api/background/receipts',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          receipts: [
            {
              schemaVersion: 1,
              operationId: 'op-custom-ev',
              jobId: 'turn-c',
              module: CUSTOM_URI,
              path: 'event',
              recordId: 'rec-c1',
              operation: 'create',
              after: { title: 'SECRET-CUSTOM-EVENT', startsAt: '2026-12-17T10:00:00Z', location: 'PRIVATE-CLINIC' },
              createdAt: date,
            },
            {
              schemaVersion: 1,
              operationId: 'op-custom-task',
              jobId: 'turn-c',
              module: CUSTOM_URI,
              path: 'task',
              recordId: 'rec-c2',
              operation: 'create',
              after: { title: 'SECRET-CUSTOM-TASK', dueOn: '2026-12-20' },
              createdAt: date,
            },
            {
              schemaVersion: 1,
              operationId: 'op-ev-real',
              jobId: 'turn-e',
              module: EVENTS_PROTOCOL_URI,
              path: 'event',
              recordId: 'rec-e1',
              operation: 'create',
              after: { title: 'Public Meetup', startsAt: '2026-12-19T17:00:00Z', location: 'Civic Hall' },
              createdAt: date,
            },
          ],
        }),
      }),
  );

  // Server suggestion for Events + local dismissal stored in browser local state
  const eventsSuggestion = {
    schemaVersion: 1,
    suggestionId: 'sug-events-local',
    name: 'Events planner',
    description: 'Plan events',
    modules: [EVENTS_PROTOCOL_URI],
    recordCount: 2,
    status: 'available',
    createdAt: date,
  };
  let appsPayload = { apps: [] as any[], suggestions: [eventsSuggestion], accessRequired: false };
  await page.route(
    url => url.pathname === '/api/background/apps',
    route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(appsPayload) }),
  );

  mock.records.conversation.push({ id: 'conv-mask-ideas', title: 'Custom + Events', createdAt: date, updatedAt: date });
  mock.records.message.push(
    // 1. Unknown custom collection with paths named 'event' and 'task' -> MUST stay strictly label-only!
    {
      id: 'msg-custom',
      conversationId: 'conv-mask-ideas',
      role: 'assistant',
      content: 'Saved custom collection items.',
      savedModules: [CUSTOM_URI],
      savedReceipts: [
        { operationId: 'op-custom-ev', module: CUSTOM_URI, path: 'event', status: 'saved' },
        { operationId: 'op-custom-task', module: CUSTOM_URI, path: 'task', status: 'saved' },
      ],
      createdAt: '2026-11-15T00:01:00Z',
    },
    // 2. Real Events save (eligible for app ideas)
    {
      id: 'msg-real-ev',
      conversationId: 'conv-mask-ideas',
      role: 'assistant',
      content: 'Saved your meetup.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-ev-real', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
      createdAt: '2026-11-15T00:02:00Z',
    },
    // 3. Later deletion carrying savedModules -> MUST NOT displace msg-real-ev's app ideas!
    {
      id: 'msg-later-del',
      conversationId: 'conv-mask-ideas',
      role: 'assistant',
      content: 'Removed an old event.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-ev-del', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'deleted' }],
      createdAt: '2026-11-15T00:03:00Z',
    },
  );

  try {
    await page.goto('/?conversation=conv-mask-ideas');
    await expect.poll(() => clients.size).toBe(1);
    const cards = page.locator('.inline-save-receipt-card');
    await expect(cards).toHaveCount(3);

    // Custom collection card leaks ZERO fields despite having path='event' and path='task'
    const customCard = cards.nth(0);
    await expect(customCard).toContainText('Saved 2 items in');
    await expect(customCard).toContainText('Saved item in secret-journal');
    await expect(customCard).not.toContainText('SECRET-CUSTOM-EVENT');
    await expect(customCard).not.toContainText('PRIVATE-CLINIC');
    await expect(customCard).not.toContainText('SECRET-CUSTOM-TASK');

    // Earlier Events save STILL shows its rich row AND app ideas despite the later delete message!
    const eventsCard = cards.nth(1);
    await expect(eventsCard).toContainText('Public Meetup');
    await expect(eventsCard).toContainText('Civic Hall');
    await expect(eventsCard.getByRole('button', { name: 'My itinerary', exact: true })).toBeVisible();

    // Dismiss 'sug-events-local' via the real local-state path, emit an SSE 'apps' event,
    // navigate away & return -> ideas MUST stay suppressed (never reappear after refresh)!
    await page.evaluate(async () => {
      const { dismissSharedSuggestion } = await import('/src/workspace-stores.ts' as string);
      await dismissSharedSuggestion('did:jwk:user', 'sug-events-local', true);
    });
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect(eventsCard.getByRole('button', { name: 'My itinerary', exact: true })).toHaveCount(0);
    await expect(eventsCard.getByRole('button', { name: 'Event map', exact: true })).toHaveCount(0);
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});

test('evicted running Undo shows Retry immediately without SSE, Share rejects 503 and unpublished Open app, post-gap receipts refresh, and appContext running builds suppress duplicate ideas', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  // --- Part 1 (Finding H): Evict running undo with 55 newer jobs -> exact-ID fetch fails -> Retry appears with ZERO subsequent SSE ---
  let undoStatus: 'running' | 'failed' = 'running';
  let holdExactLookup = true;
  let releaseExactLookup!: () => void;
  const exactLookupGate = new Promise<void>(resolve => {
    releaseExactLookup = resolve;
  });
  let undoJobId = 'job-undo-evict-h';
  let recentJobs: any[] = [];

  await page.route(
    url => url.pathname === '/api/background/jobs',
    route => {
      if (route.request().method() === 'POST') {
        const undoJob = {
          id: undoJobId,
          kind: 'workspace.undo',
          status: 'running',
          stage: 'running',
          title: 'Undo saved item',
          attempts: 1,
          maxAttempts: 3,
          createdAt: '2026-12-16T00:01:00Z',
          updatedAt: '2026-12-16T00:01:00Z',
          nextAttemptAt: '2026-12-16T00:01:00Z',
        };
        // Evict undoJob immediately behind 55 newer jobs on the next list read
        recentJobs = Array.from({ length: 55 }, (_, i) => ({
          id: `job-newer-${i}`,
          kind: 'assistant.turn',
          status: 'succeeded',
          stage: 'completed',
          title: `Newer ${i}`,
          attempts: 1,
          maxAttempts: 3,
          createdAt: '2026-12-16T00:02:00Z',
          updatedAt: '2026-12-16T00:02:00Z',
          nextAttemptAt: '2026-12-16T00:02:00Z',
        }));
        return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ job: undoJob }) });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ jobs: recentJobs }),
      });
    },
  );
  await page.route(`**/api/background/jobs/${undoJobId}`, async route => {
    if (holdExactLookup) {
      holdExactLookup = false;
      await exactLookupGate;
    }
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        job: {
          id: undoJobId,
          kind: 'workspace.undo',
          status: undoStatus,
          stage: undoStatus === 'failed' ? 'failed' : 'running',
          title: 'Undo saved item',
          attempts: 1,
          maxAttempts: 3,
          createdAt: '2026-12-16T00:01:00Z',
          updatedAt: '2026-12-16T00:05:00Z',
          nextAttemptAt: '2026-12-16T00:01:00Z',
          ...(undoStatus === 'failed'
            ? { error: { code: 'UNDO_FAILED', message: 'DWN temporarily rejected undo.' } }
            : {}),
        },
      }),
    });
  });

  // --- Part 2 (Findings I1, I2, J): Receipts resubscription gap + 503 Share + unpublished Open app + appContext running build ---
  let receiptsCalls = 0;
  let holdFirstReceipts = true;
  let releaseFirstReceipts!: () => void;
  const firstReceiptsGate = new Promise<void>(resolve => {
    releaseFirstReceipts = resolve;
  });
  let receiptsPayload: any[] = [
    {
      id: 'rec-h-1',
      operationId: 'op-h-undo',
      jobId: 'turn-h',
      module: EVENTS_PROTOCOL_URI,
      path: 'event',
      recordId: 'r-h-1',
      operation: 'create',
      after: { title: 'Initial Title', startsAt: '2026-12-19T09:00:00Z' },
      createdAt: date,
    },
  ];
  await page.route(
    url => url.pathname === '/api/background/receipts',
    async route => {
      receiptsCalls += 1;
      const callNum = receiptsCalls;
      if (callNum === 1 && holdFirstReceipts) {
        holdFirstReceipts = false;
        await firstReceiptsGate;
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ receipts: [] }) });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ receipts: receiptsPayload }),
      });
    },
  );

  const livePublishedApp = {
    ...mock.app,
    appId: 'app-recheck-share',
    name: 'Recheck Share App',
    status: 'published',
    currentVersion: 'v-recheck-1',
    publishedVersion: 'v-recheck-1',
    publishedUrl: 'https://recheck-share.on.briand.app',
  };
  let appsRouteMode: 'published' | '503' | 'unpublished' | 'deleted' = 'published';
  await page.route(
    url => url.pathname === '/api/background/apps',
    route => {
      if (appsRouteMode === '503') {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Apps backend temporarily unavailable' }),
        });
      }
      const apps =
        appsRouteMode === 'published'
          ? [livePublishedApp]
          : appsRouteMode === 'unpublished'
            ? [{ ...livePublishedApp, status: 'preview', publishedVersion: undefined, publishedUrl: undefined }]
            : [];
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps, suggestions: [], accessRequired: false }),
      });
    },
  );

  const publishedJob = {
    id: 'job-build-recheck-share',
    kind: 'apps.build',
    status: 'succeeded',
    stage: 'completed',
    title: 'Build Recheck Share App',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    result: {
      app: livePublishedApp,
      versionId: 'v-recheck-1',
      publicationRequested: true,
      publicationState: 'published',
    },
    publicationJob: {
      id: 'job-pub-recheck-share',
      kind: 'apps.publish',
      status: 'succeeded',
      stage: 'completed',
      title: 'Publish Recheck Share App',
      attempts: 1,
      maxAttempts: 3,
      createdAt: date,
      updatedAt: date,
      nextAttemptAt: date,
      appContext: { buildJobId: 'job-build-recheck-share' },
      result: {
        app: livePublishedApp,
        publication: { url: 'https://recheck-share.on.briand.app', deploymentId: 'dep-1', publishedAt: date },
      },
    },
  };
  const activeContextBuild = {
    id: 'job-build-appctx-running',
    kind: 'apps.build',
    status: 'running',
    stage: 'writing_app',
    title: 'Build From Message Context',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    appContext: { messageId: 'msg-recheck-main', conversationId: 'conv-recheck-a' },
  };
  recentJobs = [publishedJob, activeContextBuild];

  mock.records.conversation.push(
    { id: 'conv-recheck-a', title: 'Recheck Chat A', createdAt: date, updatedAt: date },
    { id: 'conv-recheck-b', title: 'Recheck Chat B', createdAt: date, updatedAt: date },
  );
  mock.records.message.push(
    {
      id: 'msg-recheck-main',
      conversationId: 'conv-recheck-a',
      role: 'assistant',
      content: 'Saved event with running context build.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-h-undo', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
      createdAt: '2026-11-16T00:01:00Z',
    },
    {
      id: 'msg-recheck-share',
      conversationId: 'conv-recheck-a',
      role: 'assistant',
      content: 'Published app card.',
      appBuildJobIds: ['job-build-recheck-share'],
      createdAt: '2026-11-16T00:02:00Z',
    },
    {
      id: 'msg-recheck-b',
      conversationId: 'conv-recheck-b',
      role: 'assistant',
      content: 'Quiet chat B.',
      createdAt: '2026-11-16T00:03:00Z',
    },
  );

  try {
    // 1. Finding I2: Hold initial /receipts read, leave chat A -> update receipt -> return BEFORE first read finishes -> must issue 2nd GET and hydrate!
    await page.goto('/?conversation=conv-recheck-a');
    await expect.poll(() => receiptsCalls).toBe(1);
    await navigation(page);
    await page.getByRole('button', { name: 'Recheck Chat B', exact: true }).click();
    await expect(page.getByText('Quiet chat B.')).toBeVisible();
    receiptsPayload[0].after.title = 'Post-Gap Fresh Event';
    await navigation(page);
    await page.getByRole('button', { name: 'Recheck Chat A', exact: true }).click();
    await expect(page.getByText('Saved event with running context build.')).toBeVisible();
    releaseFirstReceipts();

    await expect.poll(() => receiptsCalls).toBe(2);
    const receiptCard = page.locator('.inline-save-receipt-card');
    await expect(receiptCard).toContainText('Post-Gap Fresh Event');

    // 2. Finding J: Running build referencing msg-recheck-main via appContext suppresses duplicate idea chips!
    await expect(receiptCard.getByRole('button', { name: 'My itinerary', exact: true })).toHaveCount(0);
    await expect(receiptCard.getByRole('button', { name: 'Event map', exact: true })).toHaveCount(0);

    // 3. Finding I1: Share 503 refuses to open stale QR; unpublished app removes Share, Published, and Open app; deletion closes Preview dialog!
    const buildCard = page.getByRole('article', { name: 'App build' }).filter({ hasText: 'Recheck Share App' });
    await expect(buildCard.getByRole('button', { name: 'Share app', exact: true })).toBeVisible();
    await expect(buildCard.getByRole('link', { name: 'Open app' })).toBeVisible();

    appsRouteMode = '503';
    await buildCard.getByRole('button', { name: 'Share app', exact: true }).click();
    await expect(page.getByRole('dialog', { name: /Share/ })).toHaveCount(0);
    await expect(buildCard.getByRole('alert')).toContainText(/temporarily unavailable/i);

    appsRouteMode = 'unpublished';
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect(buildCard.getByRole('button', { name: /Share app|Share published version/ })).toHaveCount(0);
    await expect(buildCard.getByRole('link', { name: 'Open app' })).toHaveCount(0);
    await expect(buildCard.getByRole('status').first()).toContainText('Preview ready');

    // Open Preview dialog then delete app via SSE -> open Preview dialog closes AND sample thumbnail disappears!
    await buildCard.getByRole('button', { name: 'Preview app', exact: true }).click();
    const previewDialog = page.getByRole('dialog', { name: 'Recheck Share App' });
    await expect(previewDialog).toBeVisible();
    appsRouteMode = 'deleted';
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect(previewDialog).toBeHidden();
    await expect(buildCard.getByRole('button', { name: /Preview Recheck Share App/ })).toHaveCount(0);
    await expect(buildCard.getByRole('button', { name: 'Preview app', exact: true })).toHaveCount(0);
    await expect(buildCard.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(buildCard.getByRole('button', { name: 'Publish app', exact: true })).toHaveCount(0);

    // 4. Finding H: Start Undo -> evicted while running behind 55 jobs -> exact-ID fetch resolves as failed with NO further SSE -> Retry appears immediately!
    await receiptCard.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(receiptCard).toContainText('Undoing…');
    undoStatus = 'failed';
    releaseExactLookup();
    await expect(receiptCard.getByRole('button', { name: 'Retry remaining undo', exact: true })).toBeVisible();
    await expect(receiptCard).toContainText('DWN temporarily rejected undo.');
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});

test('Apps page trailing 503 during Share refuses stale QR while preserving library list, and deleted chat draft hides Edit, Publish, and thumbnail across dialog close and reload', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  const livePublished = {
    ...mock.app,
    appId: 'app-panel-share-503',
    name: 'Panel Share Guard App',
    status: 'published',
    currentVersion: 'v-panel-1',
    publishedVersion: 'v-panel-1',
    publishedUrl: 'https://panel-share.on.briand.app',
  };
  const liveDraft = {
    ...mock.app,
    appId: 'app-chat-draft-del',
    name: 'Chat Draft Delete App',
    status: 'preview',
    currentVersion: 'v-draft-1',
    publishedVersion: undefined,
    publishedUrl: undefined,
  };

  let appsFetchCount = 0;
  let holdAtFetch = -1;
  let fail503AtFetch = -1;
  let releaseHeldAppsRead!: () => void;
  const heldAppsGate = new Promise<void>(resolve => {
    releaseHeldAppsRead = resolve;
  });
  let draftDeleted = false;

  await page.route(
    url => url.pathname === '/api/background/apps',
    async route => {
      appsFetchCount += 1;
      const n = appsFetchCount;
      if (n === holdAtFetch) {
        holdAtFetch = -1;
        await heldAppsGate;
      }
      if (n === fail503AtFetch) {
        fail503AtFetch = -1;
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Apps backend temporarily unavailable' }),
        });
      }
      const apps = draftDeleted ? [livePublished] : [livePublished, liveDraft];
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps, suggestions: [], accessRequired: false }),
      });
    },
  );

  const draftBuildJob = {
    id: 'job-draft-del-1',
    kind: 'apps.build',
    status: 'succeeded',
    stage: 'completed',
    title: 'Build Chat Draft Delete App',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    result: { app: liveDraft, versionId: 'v-draft-1', publicationRequested: false, publicationState: 'not_requested' },
  };
  mock.jobs.push(draftBuildJob);
  mock.records.conversation.push({
    id: 'conv-draft-del',
    title: 'Draft delete test',
    createdAt: date,
    updatedAt: date,
  });
  mock.records.message.push({
    id: 'msg-draft-del',
    conversationId: 'conv-draft-del',
    role: 'assistant',
    content: 'Your draft preview is ready.',
    appBuildJobIds: ['job-draft-del-1'],
    createdAt: date,
  });

  try {
    // 1. Finding #7a: On Apps page, SSE refresh is in flight (#2 succeeds), user clicks Share (queues #3 which returns 503)
    //    -> Share dialog MUST NOT open stale QR alongside the 503 error, while library list stays visible!
    await page.goto('/?view=apps');
    await expect(page.getByText('Panel Share Guard App')).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);

    const baselineCount = appsFetchCount;
    holdAtFetch = baselineCount + 1;
    fail503AtFetch = baselineCount + 2;
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect.poll(() => appsFetchCount).toBe(baselineCount + 1);

    await page
      .getByRole('article')
      .filter({ hasText: 'Panel Share Guard App' })
      .getByRole('button', { name: 'Share app', exact: true })
      .click();
    releaseHeldAppsRead();
    await expect.poll(() => appsFetchCount).toBe(baselineCount + 2);

    await expect(page.getByRole('dialog', { name: /Share/ })).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText(/temporarily unavailable/i);
    await expect(page.getByText('Panel Share Guard App')).toBeVisible();

    // 2. Finding #7b: Chat draft card -> open Preview -> delete draft via SSE -> Preview closes AND
    //    Edit, Publish, Preview, and sample thumbnail ALL stay hidden (including after reload)!
    await page.goto('/?conversation=conv-draft-del');
    const draftCard = page.getByRole('article', { name: 'App build' }).filter({ hasText: 'Chat Draft Delete App' });
    await expect(draftCard.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
    await expect(draftCard.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();
    await expect(draftCard.getByRole('button', { name: 'Publish app', exact: true })).toBeVisible();

    await draftCard.getByRole('button', { name: 'Preview app', exact: true }).click();
    const draftPreview = page.getByRole('dialog', { name: 'Chat Draft Delete App' });
    await expect(draftPreview).toBeVisible();

    draftDeleted = true;
    for (const res of clients) res.write('event: change\ndata: {"topic":"apps"}\n\n');
    await expect(draftPreview).toBeHidden();
    await expect(draftCard.getByRole('button', { name: 'Preview app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('button', { name: 'Publish app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('button', { name: /Preview Chat Draft Delete App/ })).toHaveCount(0);
    await expect(draftCard.getByRole('status').first()).toContainText('App deleted');

    await page.reload();
    const draftCardReloaded = page
      .getByRole('article', { name: 'App build' })
      .filter({ hasText: 'Chat Draft Delete App' });
    await expect(draftCardReloaded.getByRole('status').first()).toContainText('App deleted');
    await expect(draftCardReloaded.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(draftCardReloaded.getByRole('button', { name: 'Publish app', exact: true })).toHaveCount(0);
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});

test('Finding #11: module proposal editor guards revision conflicts without overwriting another tab and supports enum options', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol)],
  });
  const clients = new Set<ServerResponse>();
  const sseServer = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => sseServer.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route =>
    route.continue({ url: `http://127.0.0.1:${(sseServer.address() as AddressInfo).port}/stream` }),
  );

  const moduleUri = 'https://briand.app/modules/private/m0123456789abcdef01234567/v1';
  const makeDraft = (title: string) => ({
    version: 1,
    title,
    purpose: 'Track telescope targets and dated sessions.',
    notFor: 'Hardware inventory.',
    provenance: 'required',
    types: [
      {
        name: 'target',
        oneRecord: 'One celestial object',
        description: 'Target record.',
        identityKind: 'entity',
        identity: ['targetId'],
        updateRule: 'Update by targetId.',
        missingValueRule: 'Omit unknown fields.',
        fields: [
          { name: 'targetId', kind: 'id', required: true, description: 'Catalog ID' },
          { name: 'name', kind: 'text', required: true, description: 'Common name' },
        ],
      },
    ],
  });
  const makeSummary = (revision: number, title: string, proposalHash: string, contractHash: string) => ({
    proposalId: 'prop-finding11-test',
    jobId: 'job-finding11-1',
    revision,
    status: 'pending',
    title,
    purpose: 'Track telescope targets and dated sessions.',
    notFor: 'Hardware inventory.',
    moduleUri,
    proposalHash,
    contractHash,
    whyExistingFallShort: 'Bookmarks only keep URLs.',
    alternatives: [
      {
        module: 'https://enbox.id/modules/bookmarks/v1',
        label: 'Bookmarks',
        whyInsufficient: 'Links only.',
        lostInformation: ['seeing'],
      },
    ],
    types: [
      {
        name: 'target',
        oneRecord: 'One celestial object',
        identityKind: 'entity',
        identity: ['targetId'],
        updateRule: 'Update by targetId.',
        missingValueRule: 'Omit unknown fields.',
        columns: [
          { name: 'targetId', kind: 'id', required: true, description: 'Catalog ID' },
          { name: 'name', kind: 'text', required: true, description: 'Common name' },
        ],
        sampleRows: [{ targetId: 'demo-targetId-1', name: 'Sample name 1' }],
      },
    ],
    links: [],
    createdAt: date,
    updatedAt: date,
  });

  let currentRev = 1;
  const rev1Summary = makeSummary(1, 'Telescope observations', 'prop-hash-v1', 'contract-hash-v1');
  const rev2Summary = makeSummary(2, 'Remote Tab Astronomy', 'prop-hash-v2', 'contract-hash-v2');
  const makeJob = (summary: typeof rev1Summary) => ({
    id: 'job-finding11-1',
    kind: 'assistant.turn',
    status: 'waiting_review',
    stage: 'waiting_review',
    title: 'Propose private collection',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    error: { code: 'MODULE_PROPOSAL_REVIEW_REQUIRED', message: 'Review private collection.' },
    result: { moduleProposal: summary },
  });
  mock.jobs.push(makeJob(rev1Summary));

  let decidedPayload: Record<string, any> | undefined;
  await page.route('**/api/background/jobs/job-finding11-1/module-proposal', route => {
    const summary = currentRev === 1 ? rev1Summary : rev2Summary;
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        proposal: summary,
        revision: summary.revision,
        draft: makeDraft(summary.title),
        bundle: {
          id: 'custom_tele',
          label: summary.title,
          description: summary.purpose,
          source: 'imported',
          definition: { module: moduleUri, published: false, types: {}, structure: {} },
          schemas: {},
        },
        proposalHash: summary.proposalHash,
        contractHash: summary.contractHash,
      }),
    });
  });
  await page.route('**/api/background/jobs/job-finding11-1/module-proposal/decide', async route => {
    decidedPayload = JSON.parse(route.request().postData() ?? '{}');
    const savedSummary = makeSummary(3, decidedPayload?.draft?.title ?? 'Saved', 'prop-hash-v3', 'contract-hash-v3');
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ job: makeJob(savedSummary) }),
    });
  });

  try {
    await page.goto('/?view=activity');
    const card = page.getByRole('article', { name: /Private collection proposal/ });
    await expect(card).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);

    // 1. Open editor at rev 1 and type a local unsaved edit.
    await card.getByRole('button', { name: /Edit/ }).click();
    const titleInput = card.getByLabel('Collection title');
    await expect(titleInput).toHaveValue('Telescope observations');
    await titleInput.fill('Unsaved Local Title');

    // 2. Another tab updates the job to rev 2 via SSE while editor stays mounted!
    currentRev = 2;
    const rev2Job = makeJob(rev2Summary);
    mock.jobs.splice(
      mock.jobs.findIndex(j => j.id === 'job-finding11-1'),
      1,
      rev2Job,
    );
    for (const res of clients) {
      res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', detail: { jobs: [rev2Job] } })}\n\n`);
    }

    // Conflict banner appears, Save changes is disabled, and local edit stays visible for comparison!
    await expect(card.getByRole('alert')).toContainText('Proposal updated to revision 2 in another view');
    await expect(card.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    await expect(titleInput).toHaveValue('Unsaved Local Title');

    // 3. Reload revision 2 -> loads remote title and re-enables Save changes.
    await card.getByRole('button', { name: 'Reload revision 2' }).click();
    await expect(titleInput).toHaveValue('Remote Tab Astronomy');
    await expect(card.getByRole('button', { name: 'Save changes' })).toBeEnabled();

    // 4. Add an enum field: requires >= 2 comma-separated options before Add enables!
    await card.getByPlaceholder('Add field name (camelCase)').fill('skyQuality');
    await card.locator('.module-proposal-add-field select').selectOption('enum');
    const addBtn = card.locator('.module-proposal-add-field button', { hasText: 'Add' });
    await expect(addBtn).toBeDisabled();
    const enumInput = card.getByPlaceholder('Options (comma-separated, min 2)');
    await enumInput.fill('clear');
    await expect(addBtn).toBeDisabled();
    await enumInput.fill('clear, hazy, overcast');
    await expect(addBtn).toBeEnabled();
    await addBtn.click();

    // 5. Save changes posts revision 2 hashes + new enum options (NEVER stale rev 1 draft!).
    await card.getByRole('button', { name: 'Save changes' }).click();
    await expect.poll(() => decidedPayload).toBeTruthy();
    expect(decidedPayload!.revision).toBe(2);
    expect(decidedPayload!.proposalHash).toBe('prop-hash-v2');
    expect(decidedPayload!.contractHash).toBe('contract-hash-v2');
    const addedField = decidedPayload!.draft.types[0].fields.find((fld: any) => fld.name === 'skyQuality');
    expect(addedField?.enum).toEqual(['clear', 'hazy', 'overcast']);
  } finally {
    for (const res of clients) res.end();
    sseServer.close();
  }
});
