import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { createBackgroundSseServer } from './background-api-mock';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isPlatformModule } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { appModuleParentOptions } from '@briand/shared/personal-apps';
import {
  appModules,
  appRequirements,
  artifactFile,
  captureThemeScreenshots,
  creator,
  date,
  decodeQrPng,
  EVENTS_BUNDLE,
  EVENTS_PROTOCOL_URI,
  mockWorkspace,
  STOCKS_PROTOCOL_URI,
  tasks,
  watchlist,
} from './workspace-mock';

const SAMPLE_APP_JS = 'export default function App() { return "Live preview"; }';

/** Enables live draft preview by populating `app.js` in the mocked artifact and serving a minimal sandbox handshake on `preview.on.briand.app/sandbox`. */
async function enableLiveDraftPreview(
  page: Page,
  artifact: { files: ReturnType<typeof artifactFile>[] },
  manifest: unknown,
) {
  artifact.files = [
    artifactFile('manifest.json', JSON.stringify(manifest)),
    artifactFile('app.js', SAMPLE_APP_JS),
    artifactFile('styles.css', 'body { font-family: sans-serif; }'),
    artifactFile('modules.json', '[]'),
    artifactFile('fixtures.json', '{}'),
  ];
  await page.route('https://preview.on.briand.app/sandbox', route =>
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><html><body><main id="root">Booting…</main><script>
        window.addEventListener('message', (event) => {
          const data = event.data;
          if (!data || data.type !== 'briand:preview-boot' || !event.ports || !event.ports[0]) return;
          const port = event.ports[0];
          const root = document.getElementById('root');
          root.dataset.theme = data.theme || 'light';
          root.textContent = 'Live preview: ' + ((data.manifest && data.manifest.name) || 'App');
          port.onmessage = (e) => {
            if (e.data && e.data.type === 'briand:preview-theme') root.dataset.theme = e.data.theme;
          };
          port.postMessage({ type: 'briand:preview-mounted' });
        });
        window.parent.postMessage({ type: 'briand:preview-ready' }, '*');
      </script></body></html>`,
    }),
  );
}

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
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  const prompt = 'Help me decide which company to research next using my watchlist and open tasks.';
  await form.getByLabel(appRequirements).fill(prompt);
  await form.getByRole('button', { name: `${watchlist.label} access: Read & write` }).click();
  await form.getByRole('button', { name: `${tasks.label} access: Read & write` }).click();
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
  const submit = form.getByRole('button', { name: 'Build app', exact: true });
  const option = (label: string) => form.getByRole('checkbox', { name: label, exact: true });
  const moduleApprovals = () =>
    mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect' && request.body.modules.length);
  await expect(submit).toBeDisabled();
  for (const module of appModules.slice(0, 6)) await option(module.label).check();
  await form.getByRole('button', { name: 'Selected (6)' }).click();
  await expect(option('Learning Plans')).toHaveCount(0);
  await expect(option(appModules[5].label)).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  expect(moduleApprovals()).toHaveLength(0);
  expect(mock.jobs).toHaveLength(0);

  await open.click();
  await expect(submit).toBeDisabled();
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
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  await submit.click();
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
  await form.getByLabel(appRequirements).fill('Show my tickers.');
  const submit = form.getByRole('button', { name: 'Build app', exact: true });
  await submit.click();
  await expect(page.getByText('Build request interrupted.', { exact: true })).toBeVisible();
  await submit.click();
  await expect.poll(() => attempts.length).toBe(2);
  await expect(submit).toBeEnabled();
  await form.getByLabel(appRequirements).fill('Group tickers by exchange.');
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

test('a save to two modules preselects both, then builds, previews and publishes in the originating chat across reload', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  await enableLiveDraftPreview(page, mock.artifact, mock.app.manifest);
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
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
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
  await expect(page.getByText('Sample data (draft)')).toBeVisible();
  const previewFrame = page.locator('iframe.app-live-iframe');
  await expect(previewFrame).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
  await expect(previewFrame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(page.frameLocator('iframe.app-live-iframe').getByText('Live preview: My watchlist')).toBeVisible();
  expect(mock.requests.some(request => (request as { url?: string }).url?.includes('preview=1'))).toBe(false);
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
  await enableLiveDraftPreview(page, mock.artifact, mock.app.manifest);
  await page.goto(`/?view=apps&app=${mock.app.appId}&version=${mock.versionId}`);
  await expect(page.getByRole('dialog', { name: 'My watchlist' })).toBeVisible();
  await expect(page.getByText('Sample data (draft)')).toBeVisible();
  await expect(page.frameLocator('iframe.app-live-iframe').getByText('Live preview: My watchlist')).toBeVisible();
});

for (const mode of ['keep', 'all-write', 'read-only'] as const) {
  test(`revising an app with ${mode} access submits the selected per-module permissions`, async ({ page }) => {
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
    await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
    await expect(form.getByRole('checkbox', { name: tasks.label, exact: true })).toBeChecked();
    await form.getByRole('checkbox', { name: 'Bookmarks', exact: true }).check();
    await form.getByLabel('What should change or improve?').fill('Add a ticker filter and include Bookmarks.');
    if (mode === 'all-write') {
      await form.getByRole('button', { name: `${watchlist.label} access: Read only` }).click();
      await form.getByRole('button', { name: 'Bookmarks access: Read only' }).click();
    }
    if (mode === 'read-only') {
      await form.getByRole('button', { name: `${tasks.label} access: Read & write` }).click();
    }
    await form.getByRole('button', { name: 'Update app', exact: true }).click();
    await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');
    const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
    const modules = [watchlist.protocol, tasks.protocol, appModules[2].protocol].sort();
    expect(submitted).toMatchObject({
      appId: mock.app.appId,
      modules,
      interactive: 'auto',
      publish: false,
    });
    if (mode === 'keep') {
      expect(submitted.revisionAccess).toBe('keep');
      expect(submitted.writeModules).toBeUndefined();
    } else if (mode === 'read-only') {
      expect(submitted.revisionAccess).toBe('read-only');
      expect(submitted.writeModules).toEqual([]);
    } else {
      expect(submitted.writeModules).toEqual(modules);
    }
  });
}

test('an app preview renders live interactive preview and keeps optional actions tucked away', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  await enableLiveDraftPreview(page, mock.artifact, mock.app.manifest);
  await page.goto('/?view=apps');
  const previewButton = page.getByRole('button', { name: 'Preview app' });
  await expect(previewButton).toBeVisible();
  await page.screenshot({ path: `/tmp/briand-app-library-${testInfo.project.name}.png`, fullPage: true });
  await previewButton.click();
  await expect(page.getByText('Sample data (draft)')).toBeVisible();
  await expect(page.frameLocator('iframe.app-live-iframe').getByText('Live preview: My watchlist')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export source' })).toBeHidden();
  await page.getByText('App options', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Export source' })).toBeVisible();
  await expect(page.getByLabel('Background refresh')).toHaveCount(0);
  expect(mock.requests.some(request => request.path.endsWith('/refresh-schedule'))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(previewButton).toBeFocused();
});

test('an app version without an interactive bundle shows a clear error state with no iframe', async ({ page }) => {
  const { app, versionId } = await mockWorkspace(page);
  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);
  await expect(page.getByRole('alert')).toContainText('This version does not contain an interactive bundle.');
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('an app preview renders live interactive preview with desktop/mobile viewport switching and external service disclosure', async ({
  page,
}) => {
  const { app, artifact, versionId, requests } = await mockWorkspace(page);
  (app.manifest as { dataSources: unknown[] }).dataSources = [
    {
      id: 'esri-topo-tiles',
      label: 'Esri ArcGIS World Topo Tiles',
      purpose: 'display interactive map tiles',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      format: 'text',
    },
  ];
  await enableLiveDraftPreview(page, artifact, app.manifest);

  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);

  await expect(page.getByText('Sample data (draft)')).toBeVisible();
  const stage = page.locator('.app-live-stage');
  const frame = page.locator('iframe.app-live-iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(page.frameLocator('iframe.app-live-iframe').getByText('Live preview: My watchlist')).toBeVisible();

  const desktopBtn = page.getByRole('button', { name: 'Desktop width' });
  const mobileBtn = page.getByRole('button', { name: 'Mobile width' });
  await expect(stage).toHaveClass(/is-desktop/);
  await expect(desktopBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(mobileBtn).toHaveAttribute('aria-pressed', 'false');

  await mobileBtn.click();
  await expect(stage).toHaveClass(/is-mobile/);
  await expect(mobileBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(desktopBtn).toHaveAttribute('aria-pressed', 'false');

  await desktopBtn.click();
  await expect(stage).toHaveClass(/is-desktop/);
  await expect(desktopBtn).toHaveAttribute('aria-pressed', 'true');

  const servicesBtn = page.getByRole('button', { name: '1 service' });
  await expect(servicesBtn).toHaveAttribute('aria-expanded', 'false');
  await servicesBtn.click();
  await expect(servicesBtn).toHaveAttribute('aria-expanded', 'true');
  const servicesDrawer = page.getByRole('region', { name: 'External services' });
  await expect(servicesDrawer).toContainText('Esri ArcGIS World Topo Tiles');
  await expect(servicesDrawer).toContainText(
    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
  );
  await expect(servicesDrawer).toContainText('display interactive map tiles');
  expect(requests.some(request => (request as { url?: string }).url?.includes('preview=1'))).toBe(false);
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
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);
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
    send({ topic: 'jobs', jobs: [failedJob] });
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
    send({ topic: 'jobs', jobs: [restartedJob] });
    await expect(card.getByRole('status')).toHaveText('Writing the app…');
    await card.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('Build cancelled');
    expect(
      mock.requests.some(
        request => request.path === '/api/background/jobs/job-live-build/cancel' && request.method === 'POST',
      ),
    ).toBe(true);
  } finally {
    closeSse();
  }
});

test('single-screen AppCreator creates an app with prompt, per-module read/write toggles, and auto-publish cleanly', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);

  await form.getByLabel(appRequirements).fill('Show charts and exchange rates alongside my tasks.');
  await form.getByRole('checkbox', { name: watchlist.label, exact: true }).check();
  await form.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await form.getByRole('button', { name: `${watchlist.label} access: Read & write` }).click();
  await expect(form.getByRole('button', { name: `${watchlist.label} access: Read only` })).toBeVisible();
  await expect(form.getByRole('checkbox', { name: /Ask a few quick questions before building/ })).toBeChecked();
  await form.getByRole('checkbox', { name: /Publish automatically when the build passes/ }).check();
  await page.screenshot({ path: `/tmp/briand-app-creator-single-${testInfo.project.name}.png`, fullPage: true });

  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted.interactive).toBe(true);
  expect(submitted.publish).toBe(true);
  expect(submitted.modules.sort()).toEqual([watchlist.protocol, tasks.protocol].sort());
  expect(submitted.writeModules).toEqual([tasks.protocol]);
  expect(submitted.request).toBe('Show charts and exchange rates alongside my tasks.');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('AppCreator prioritizes wallet collections, explains why Build app is disabled, and keeps parent fix visible in sticky footer', async ({
  page,
}) => {
  await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, watchlist.protocol] });
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);

  const submitBtn = form.getByRole('button', { name: 'Build app', exact: true });
  await expect(submitBtn).toBeDisabled();
  await expect(submitBtn).toBeInViewport();
  await expect(form.getByText('Pick a collection to continue')).toBeVisible();

  await expect(form.getByRole('checkbox', { name: watchlist.label, exact: true })).toHaveCount(1);
  const firstCard = form.locator('.module-option-card').first();
  await expect(firstCard).toContainText(watchlist.label);
  await expect(firstCard.getByText('In wallet', { exact: true })).toBeVisible();

  await form.getByRole('checkbox', { name: 'Warranties', exact: true }).check();
  await expect(submitBtn).toBeDisabled();
  await expect(form.getByText('Belongings required')).toBeInViewport();
  const addBelongings = form.getByRole('button', { name: 'Add Belongings', exact: true });
  await expect(addBelongings).toBeInViewport();
  await addBelongings.click();

  await expect(form.getByRole('checkbox', { name: 'Belongings', exact: true })).toBeChecked();
  await expect(submitBtn).toBeEnabled();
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
  await dialog.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await dialog.getByRole('button', { name: `${tasks.label} access: Read only` }).click();
  await expect(dialog.getByRole('button', { name: `${tasks.label} access: Read & write` })).toBeVisible();
  await dialog.getByLabel('What should change or improve?').fill('Fix focus loss on modal inputs and integrate tasks.');
  await expect(dialog.getByRole('checkbox', { name: /Update live app automatically/ })).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Update app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted).toMatchObject({
    appId: mock.app.appId,
    modules: [STOCKS_PROTOCOL_URI, tasks.protocol].sort(),
    request: 'Fix focus loss on modal inputs and integrate tasks.',
    writeModules: [tasks.protocol],
    interactive: 'auto',
    publish: false,
  });
});

test('live interactive app preview works under strict production CSP with isolated sandbox iframe and zero violations', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  await enableLiveDraftPreview(page, mock.artifact, mock.app.manifest);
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
          "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' https: wss: ws:; worker-src 'self' blob:; font-src 'self'; frame-src 'self' https://*.on.briand.app; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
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
  await expect(page.getByText('Sample data (draft)')).toBeVisible();
  const frame = page.locator('iframe.app-live-iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(page.frameLocator('iframe.app-live-iframe').getByText('Live preview: My watchlist')).toBeVisible();
  expect(requestedPreviewIframe).toBe(false);
  expect(await page.evaluate(() => (window as any).__cspViolations)).toEqual([]);
  expect(errors).toEqual([]);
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
  const reqBox = form.getByLabel(appRequirements);
  await expect(reqBox).toHaveValue(/itinerary/i);
  const prefilled = await reqBox.inputValue();
  expect(prefilled).not.toContain('Private Secret Keynote');
  await reqBox.fill('Build my conference itinerary grouped by day with venue tags.');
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

test('truthful build progress, verified preview badge, and live preview launch stay consistent across Chat and Apps', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  const verifiedSummary = {
    status: 'verified' as const,
    structuralPassed: true,
    requiredViews: [
      { id: 'desktop-overview', completed: true },
      { id: 'mobile-overview', completed: true },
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
  await expect(card.locator('.app-build-steps')).not.toContainText('Publishing');
  await captureThemeScreenshots(page, 'build-repair', testInfo.project.name, card);

  // 2. Build completes as verified -> shows Verified preview badge, Preview app, and Publish app without eager ?preview=1 fetches
  const readyApp = {
    ...mock.app,
    appId: 'app-ready-1',
    name: 'Conference Itinerary',
    status: 'preview',
    verification: verifiedSummary,
  };
  await page.route(
    url => url.pathname === '/api/background/apps',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: [readyApp], suggestions: [] }),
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
      verification: verifiedSummary,
      publicationState: 'not_requested',
    },
    result: {
      app: readyApp,
      versionId: mock.versionId,
      verification: verifiedSummary,
      publicationRequested: false,
      publicationState: 'not_requested',
    },
  });

  await page.reload();
  await expect(card).toContainText('Verified preview');
  await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Publish app', exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/artifact'))).toBe(false);

  await page.goto('/?view=apps');
  await expect(page.getByText('Conference Itinerary')).toBeVisible();
  await expect(page.getByText('Preview ready')).toBeVisible();

  await page.goto('/?conversation=conv-build');
  const beforePubReqs = mock.requests.filter(r => r.body?.kind === 'apps.publish').length;
  await card.getByRole('button', { name: 'Publish app', exact: true }).click();
  await expect.poll(() => mock.requests.filter(r => r.body?.kind === 'apps.publish').length).toBe(beforePubReqs + 1);
  const pubSubmission = mock.requests.filter(r => r.body?.kind === 'apps.publish').at(-1)!.body;
  expect(pubSubmission.input).toMatchObject({
    appId: readyApp.appId,
    versionId: mock.versionId,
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
    expect(await decodeQrPng(sampleQrPng)).toBe('https://events-demo.on.briand.app/?demo=1');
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
    expect(await decodeQrPng(walletQrPng)).toBe('https://events-demo.on.briand.app/');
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

test('unknown custom collections stay label-only even with event/task paths, and delete messages never displace earlier app ideas', async ({
  page,
}) => {
  const CUSTOM_URI = 'https://custom.example/modules/secret-journal/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI, CUSTOM_URI],
  });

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

  await page.route(
    url => url.pathname === '/api/background/apps',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: [], accessRequired: false }),
      }),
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

  await page.goto('/?conversation=conv-mask-ideas');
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
});

test('Apps page trailing 503 during Share refuses stale QR while preserving library list, and deleted chat draft hides Preview, Edit, and Publish across dialog close and reload', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);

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
    send({ topic: 'apps' });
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
    //    Preview, Edit, and Publish ALL stay hidden (including after reload)!
    await page.goto('/?conversation=conv-draft-del');
    const draftCard = page.getByRole('article', { name: 'App build' }).filter({ hasText: 'Chat Draft Delete App' });
    await expect(draftCard.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
    await expect(draftCard.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();
    await expect(draftCard.getByRole('button', { name: 'Publish app', exact: true })).toBeVisible();

    await draftCard.getByRole('button', { name: 'Preview app', exact: true }).click();
    const draftPreview = page.getByRole('complementary', { name: 'Chat Draft Delete App preview' });
    await expect(draftPreview).toBeVisible();

    draftDeleted = true;
    send({ topic: 'apps' });
    await expect(draftPreview).toBeHidden();
    await expect(draftCard.getByRole('button', { name: 'Preview app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('button', { name: 'Publish app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('status').first()).toContainText('App deleted');

    await page.reload();
    const draftCardReloaded = page
      .getByRole('article', { name: 'App build' })
      .filter({ hasText: 'Chat Draft Delete App' });
    await expect(draftCardReloaded.getByRole('status').first()).toContainText('App deleted');
    await expect(draftCardReloaded.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(draftCardReloaded.getByRole('button', { name: 'Publish app', exact: true })).toHaveCount(0);
  } finally {
    closeSse();
  }
});

test('editing an app from the chat split pane or an apps.publish card omits context.buildJobId, and clearing Selected filter restores catalog', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const splitApp = {
    ...mock.app,
    appId: 'app-split-edit-1',
    name: 'Split Pane Watchlist',
    status: 'preview',
    currentVersion: mock.versionId,
  };
  await page.route(
    url => url.pathname === '/api/background/apps',
    route =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apps: [splitApp], suggestions: [], accessRequired: false }),
      }),
  );

  const buildJob = {
    id: 'job-split-orig',
    kind: 'apps.build',
    status: 'succeeded',
    stage: 'completed',
    title: 'Build Split Pane Watchlist',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    result: {
      app: splitApp,
      versionId: mock.versionId,
      publicationRequested: false,
      publicationState: 'not_requested',
    },
  };
  const publishJob = {
    id: 'job-pub-orig',
    kind: 'apps.publish',
    status: 'succeeded',
    stage: 'published',
    title: 'Publish Split Pane Watchlist',
    attempts: 1,
    maxAttempts: 3,
    createdAt: date,
    updatedAt: date,
    nextAttemptAt: date,
    appContext: { buildJobId: 'job-split-orig', conversationId: 'conv-split-edit' },
    result: { app: splitApp, versionId: mock.versionId, publication: { url: 'https://split-edit.on.briand.app' } },
  };
  mock.jobs.push(buildJob, publishJob);
  mock.records.conversation.push({ id: 'conv-split-edit', title: 'Split edit chat', createdAt: date, updatedAt: date });
  mock.records.trace.push({
    id: 'trace-split-edit',
    schemaVersion: 1,
    traceId: 'trace-split-edit',
    kind: 'assistant.turn',
    conversationId: 'conv-split-edit',
    status: 'completed',
    model: 'test-model',
    createdAt: date,
  });
  mock.records.message.push({
    id: 'msg-split-edit',
    conversationId: 'conv-split-edit',
    role: 'assistant',
    content: 'Your split-pane app is ready.',
    runId: 'trace-split-edit',
    appBuildJobIds: ['job-split-orig'],
    createdAt: date,
  });

  // 1. Open in chat split pane -> hide via topbar -> reopen via message "Response details" opens Details tab -> switch back to app -> Edit omits context.buildJobId.
  await page.goto('/?conversation=conv-split-edit');
  const buildCard = page.getByRole('article', { name: 'App build' });
  await buildCard.getByRole('button', { name: 'Preview app', exact: true }).click();
  const splitPane = page.getByRole('complementary', { name: 'Split Pane Watchlist preview' });
  await expect(splitPane).toBeVisible();
  await page.getByRole('button', { name: 'Hide response details', exact: true }).click();
  await expect(splitPane).toBeHidden();
  await page.getByRole('button', { name: 'Response details', exact: true }).click();
  const detailsPane = page.getByRole('complementary', { name: 'Response details' });
  await expect(detailsPane).toBeVisible();
  await expect(detailsPane.getByRole('tab', { name: 'Details', exact: true })).toHaveAttribute('aria-selected', 'true');
  await detailsPane.getByRole('tab', { name: 'Split Pane Watchlist', exact: true }).click();
  await expect(splitPane).toBeVisible();
  await splitPane.getByRole('button', { name: 'Edit', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Request changes to Split Pane Watchlist' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Selected (1)' }).click();
  await dialog.getByRole('checkbox', { name: watchlist.label, exact: true }).uncheck();
  await expect(dialog.getByText('No modules available.')).toHaveCount(0);
  await expect(dialog.getByRole('checkbox', { name: tasks.label, exact: true })).toBeVisible();
  await dialog.getByRole('checkbox', { name: watchlist.label, exact: true }).check();

  await dialog.getByLabel('What should change or improve?').fill('Add a compact sparkline column.');
  await dialog.getByRole('button', { name: 'Update app', exact: true }).click();
  await expect.poll(() => mock.requests.filter(r => r.body?.kind === 'apps.build').length).toBe(1);
  const splitInput = mock.requests.find(r => r.body?.kind === 'apps.build')!.body.input;
  expect(splitInput.appId).toBe(splitApp.appId);
  expect(splitInput.context).toBeUndefined();

  // 2. Editing from an apps.publish job card whose appContext has buildJobId strips buildJobId while keeping conversationId.
  await page.goto('/?view=activity&job=job-pub-orig');
  const pubCard = page.getByRole('article', { name: 'App build' });
  await pubCard.getByRole('button', { name: 'Edit app', exact: true }).click();
  const pubDialog = page.getByRole('dialog', { name: 'Request changes to Split Pane Watchlist' });
  await pubDialog.getByLabel('What should change or improve?').fill('Improve dark mode contrast.');
  await pubDialog.getByRole('button', { name: 'Update app', exact: true }).click();
  await expect.poll(() => mock.requests.filter(r => r.body?.kind === 'apps.build').length).toBe(2);
  const pubEditInput = mock.requests.filter(r => r.body?.kind === 'apps.build')[1]!.body.input;
  expect(pubEditInput.context).toEqual({ conversationId: 'conv-split-edit' });
  expect(pubEditInput.context).not.toHaveProperty('buildJobId');
});

test('standalone apps.publish cards resolve version from app/publication and chat Edit opens live app state', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const staleV1App = structuredClone(mock.app) as any;
  staleV1App.currentVersion = 'v1';
  staleV1App.status = 'draft';
  staleV1App.publishedUrl = undefined;
  staleV1App.publishedVersion = undefined;

  // Live app on Apps has since been edited to v2 with Tasks added and published.
  const liveV2App = mock.app as any;
  liveV2App.currentVersion = 'v2';
  liveV2App.status = 'published';
  liveV2App.publishedVersion = 'v2';
  liveV2App.publishedUrl = 'https://live-v2.on.briand.app';
  liveV2App.manifest.bindings.push({
    module: tasks.protocol,
    fingerprint: 'example-tasks',
    paths: ['task'],
    permissions: ['read', 'write'],
  });

  // 1. Standalone apps.publish job without top-level result.versionId (matches server publish.ts).
  mock.jobs.push(
    {
      id: 'job-pub-standalone',
      kind: 'apps.publish',
      status: 'succeeded',
      stage: 'published',
      title: 'Publish My watchlist',
      attempts: 1,
      maxAttempts: 3,
      createdAt: date,
      updatedAt: date,
      nextAttemptAt: date,
      result: {
        app: liveV2App,
        publication: { url: 'https://live-v2.on.briand.app', versionId: 'v2' },
      },
    },
    {
      id: 'job-build-v1-stale',
      kind: 'apps.build',
      status: 'succeeded',
      stage: 'completed',
      title: 'Build My watchlist',
      attempts: 1,
      maxAttempts: 3,
      createdAt: date,
      updatedAt: date,
      nextAttemptAt: date,
      appContext: { conversationId: 'conv-live-edit' },
      result: { app: staleV1App, versionId: 'v1' },
    },
  );
  mock.records.conversation.push({ id: 'conv-live-edit', title: 'Live edit chat', createdAt: date, updatedAt: date });
  mock.records.message.push({
    id: 'msg-live-edit',
    conversationId: 'conv-live-edit',
    role: 'assistant',
    content: 'Here is your app.',
    appBuildJobIds: ['job-build-v1-stale'],
    createdAt: date,
  });

  await page.goto('/?view=activity&job=job-pub-standalone');
  const pubCard = page.getByRole('article', { name: 'App build' });
  await expect(pubCard.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
  await expect(pubCard.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/artifact'))).toBe(false);

  // 2. Editing from historical v1 chat build card opens live v2 state (Tasks checked + publishedUrl notice).
  await page.goto('/?conversation=conv-live-edit');
  const buildCard = page.getByRole('article', { name: 'App build' });
  await buildCard.getByRole('button', { name: 'Edit app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Request changes to ${mock.app.name}` });
  await expect(dialog.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: tasks.label, exact: true })).toBeChecked();
  await expect(dialog.getByText(/live-v2\.on\.briand\.app.*stays unchanged/)).toBeVisible();
});

test('a newly built app never shows App deleted while the apps list refreshes, and confirms deletion on a later empty refresh', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);
  const time = '2026-11-15T00:00:01Z';
  let listState: 'empty-before' | 'holding-with-app' | 'deleted-after' = 'empty-before';
  let fetches = 0;
  let releaseHeld!: () => void;
  const heldRefresh = new Promise<void>(resolve => {
    releaseHeld = resolve;
  });

  await page.route('**/api/background/apps', async route => {
    fetches += 1;
    const mode = listState;
    if (mode === 'holding-with-app') {
      await heldRefresh;
      return route.fulfill({ json: { apps: [mock.app], suggestions: [], accessRequired: false } });
    }
    return route.fulfill({ json: { apps: [], suggestions: [], accessRequired: false } });
  });

  try {
    const runningJob = {
      id: 'job-fresh-build',
      kind: 'apps.build',
      status: 'running',
      title: 'Build your app',
      stage: 'writing_app',
      attempts: 1,
      maxAttempts: 3,
      createdAt: time,
      updatedAt: time,
      nextAttemptAt: time,
    };
    mock.jobs.push(runningJob);

    await page.goto('/?view=apps&job=job-fresh-build');
    const card = page.getByRole('article', { name: 'App build' });
    await expect(card.getByRole('status')).toHaveText('Writing the app…');
    await expect.poll(() => clients.size).toBe(1);
    await expect.poll(() => fetches).toBeGreaterThan(0);

    // Build succeeds over SSE while the next /api/background/apps read is held.
    listState = 'holding-with-app';
    const doneJob = {
      ...runningJob,
      status: 'succeeded',
      stage: 'completed',
      updatedAt: '2026-11-15T00:00:05Z',
      completedAt: '2026-11-15T00:00:05Z',
      result: { app: mock.app, versionId: mock.versionId },
    };
    mock.jobs[0] = doneJob;
    send({ topic: 'jobs', jobs: [doneJob] });

    await expect(card.getByRole('status')).toHaveText('Preview ready');
    await expect(card).not.toContainText('App deleted');
    await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();

    // Releasing the held refresh with [mock.app] keeps Preview ready and actions visible.
    releaseHeld();
    await expect(card.getByRole('status')).toHaveText('Preview ready');
    await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Publish app', exact: true })).toBeVisible();

    // A subsequent fresh refresh omitting the app confirms true deletion.
    listState = 'deleted-after';
    send({ topic: 'apps' });
    await expect(card.getByRole('status')).toHaveText('App deleted');
    await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Publish app', exact: true })).toHaveCount(0);
  } finally {
    releaseHeld();
    closeSse();
  }
});
