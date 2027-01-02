import { test, expect } from '@playwright/test';
import {
  createBackgroundSseServer,
  deferred,
  expectNoHorizontalOverflow,
  makeJob,
  makeReceipt,
  seedConversation,
  TINY_PNG_BASE64,
} from './background-api-mock';
import { BRIAND_PRIVATE_PROTOCOL_URI } from '@briand/shared/briand-private-protocol';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isPlatformModule } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { appModuleParentOptions } from '@briand/shared/personal-apps';
import {
  appModules,
  appRequirements,
  artifactFile,
  creator,
  date,
  EVENTS_BUNDLE,
  EVENTS_PROTOCOL_URI,
  mockWorkspace,
  STOCKS_PROTOCOL_URI,
  tasks,
  watchlist,
} from './workspace-mock';

/** Populates confidential desktop/mobile Playwright screenshot previews on the mocked artifact. */
function enableScreenshotPreviews(
  artifact: { files: ReturnType<typeof artifactFile>[]; previews?: unknown[] },
  manifest: unknown,
) {
  artifact.files = [artifactFile('manifest.json', JSON.stringify(manifest))];
  artifact.previews = [
    {
      id: 'desktop-overview',
      label: 'Overview',
      viewport: 'desktop',
      width: 1280,
      height: 800,
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    },
    {
      id: 'mobile-overview',
      label: 'Overview',
      viewport: 'mobile',
      width: 390,
      height: 844,
      mimeType: 'image/png',
      dataBase64: TINY_PNG_BASE64,
    },
  ];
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
    context: { module: STOCKS_PROTOCOL_URI },
  });
  expect(submitted.body.input.modules.sort()).toEqual([STOCKS_PROTOCOL_URI, tasks.protocol].sort());
  await page.reload();
  await expect(build).toContainText('Building your app');
  await expect(page.getByRole('heading', { name: 'Stock Watchlists', exact: true })).toBeVisible();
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
  const search = form.getByRole('searchbox', { name: 'Search collections' });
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
  expect(grants[0].body.modules).toEqual([BRIAND_PRIVATE_PROTOCOL_URI]);
  expect(grants[0].body.access).toBe('write');
  const submitted = mock.requests.filter(request => request.body?.kind === 'apps.build');
  expect(submitted).toHaveLength(1);
  expect(submitted[0].body.input).toMatchObject({ request: '' });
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

test('a save to two modules preselects both, then builds and previews screenshots in the originating chat across reload', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  enableScreenshotPreviews(mock.artifact, mock.app.manifest);
  seedConversation(mock.records, { id: 'thread-1', title: 'Stocks' }, [
    {
      id: 'saved-1',
      role: 'assistant',
      content: 'Watchlist and task saved.',
      savedModules: [STOCKS_PROTOCOL_URI, tasks.protocol],
    },
  ]);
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
  expect(input).toMatchObject({ request: '' });
  expect(input).not.toHaveProperty('writeModules');
  expect([...input.modules].sort()).toEqual([STOCKS_PROTOCOL_URI, tasks.protocol].sort());
  expect(mock.jobs[0].appContext).toEqual({ conversationId: 'thread-1', messageId: 'saved-1' });
  mock.jobs[0].status = 'succeeded';
  mock.jobs[0].result = { app: mock.app, versionId: mock.versionId };
  await page.reload();
  await build.getByRole('button', { name: 'Preview app' }).click();
  await expect(page.getByText('Sample data screenshots')).toBeVisible();
  await expect(page.getByTestId('private-screenshot-gallery')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByAltText('My watchlist — Overview (desktop, sample dummy data)')).toBeVisible();
  await page.getByRole('button', { name: 'Close preview' }).click();
  await expect(page.getByText('Watchlist and task saved.', { exact: true })).toBeVisible();
  expect(mock.requests.filter(request => request.body?.kind === 'apps.build')).toHaveLength(1);
});

test('natural chat restores an older build by its message reference', async ({ page }) => {
  const mock = await mockWorkspace(page);
  seedConversation(mock.records, { id: 'chat-app', title: 'An app for my list' }, [
    { id: 'builder-reply', role: 'assistant', content: 'Your app is building.', appBuildJobIds: ['job-earlier'] },
  ]);
  const build = makeJob({
    id: 'job-earlier',
    kind: 'apps.build',
    status: 'running',
    stage: 'writing_app',
    title: 'Make an app',
    result: { app: mock.app, versionId: mock.versionId },
  });
  mock.jobs.push(build);
  await page.route('**/api/background/jobs', route => route.fulfill({ json: { jobs: [] } }));
  await page.goto('/?conversation=chat-app');
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card).toContainText('Writing the app');
  build.status = 'succeeded';
  build.stage = 'completed';
  await page.reload();
  await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST')).toBe(
    false,
  );
});

test('an app build question is answered in its collection without leaving the Library', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const job = makeJob({
    id: 'job-question',
    kind: 'apps.build',
    status: 'waiting_review',
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: { question: 'Which summary should the app show?' },
  });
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
  await expect(page.getByRole('heading', { name: 'Stock Watchlists', exact: true })).toBeVisible();
});

test('sharing a field with an outside service is one clear choice, with no typing', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const job = makeJob({
    id: 'job-sharing',
    kind: 'apps.build',
    status: 'waiting_review',
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: {
      question: 'To work, this app would share reason from Stock Watchlists with research.example.com.',
      sharingApprovals: ['key-1'],
      sharing: [{ field: 'reason', collection: 'Stock Watchlists', host: 'research.example.com' }],
    },
  });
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
  enableScreenshotPreviews(mock.artifact, mock.app.manifest);
  await page.goto(`/?view=apps&app=${mock.app.appId}&version=${mock.versionId}`);
  await expect(page.getByRole('dialog', { name: 'My watchlist' })).toBeVisible();
  await expect(page.getByText('Sample data screenshots')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByAltText('My watchlist — Overview (desktop, sample dummy data)')).toBeVisible();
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
    });
    if (mode === 'keep') {
      expect(submitted.writeModules).toBeUndefined();
    } else if (mode === 'read-only') {
      expect(submitted.writeModules).toEqual([]);
    } else {
      expect(submitted.writeModules).toEqual(modules);
    }
    expect(submitted).not.toHaveProperty('revisionAccess');
  });
}

test('an app preview renders confidential screenshot gallery and keeps optional actions tucked away', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page);
  enableScreenshotPreviews(mock.artifact, mock.app.manifest);
  await page.goto('/?view=apps');
  const previewButton = page.getByRole('button', { name: 'Preview app' });
  await expect(previewButton).toBeVisible();
  await page.screenshot({ path: `/tmp/briand-app-library-${testInfo.project.name}.png`, fullPage: true });
  await previewButton.click();
  await expect(page.getByText('Sample data screenshots')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByAltText('My watchlist — Overview (desktop, sample dummy data)')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Export source' })).toBeHidden();
  await page.getByText('App options', { exact: true }).click();
  await expect(page.getByRole('button', { name: 'Export source' })).toBeVisible();
  await expect(page.getByLabel('Background refresh')).toHaveCount(0);
  expect(mock.requests.some(request => request.path.endsWith('/refresh-schedule'))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(previewButton).toBeFocused();
});

test('an app version without captured screenshots shows an empty state with no iframe', async ({ page }) => {
  const { app, versionId } = await mockWorkspace(page);
  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);
  await expect(page.getByTestId('private-screenshots-empty')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('an app preview renders screenshot gallery with desktop/mobile viewport switching and external service disclosure', async ({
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
  enableScreenshotPreviews(artifact, app.manifest);

  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);

  await expect(page.getByText('Sample data screenshots')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByAltText('My watchlist — Overview (desktop, sample dummy data)')).toBeVisible();

  const desktopBtn = page.getByRole('button', { name: 'Desktop width' });
  const mobileBtn = page.getByRole('button', { name: 'Mobile width' });
  await expect(desktopBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(mobileBtn).toHaveAttribute('aria-pressed', 'false');

  await mobileBtn.click();
  await expect(mobileBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(desktopBtn).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByAltText('My watchlist — Overview (mobile, sample dummy data)')).toBeVisible();

  await desktopBtn.click();
  await expect(desktopBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByAltText('My watchlist — Overview (desktop, sample dummy data)')).toBeVisible();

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
  mock.jobs.push(makeJob({ id: 'job-build-1', kind: 'apps.build', status: 'running', stage: 'writing_app' }));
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
    const baseJob = makeJob({
      id: 'job-live-build',
      kind: 'apps.build',
      status: 'running',
      stage: 'repairing_source',
      updatedAt: '2026-11-15T00:00:01Z',
      progress: { repairs: 2, maxRepairs: 3 },
    });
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

test('single-screen AppCreator creates an app with prompt and per-module read/write toggles cleanly', async ({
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
  await page.screenshot({ path: `/tmp/briand-app-creator-single-${testInfo.project.name}.png`, fullPage: true });

  await form.getByRole('button', { name: 'Build app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted.interactive).toBe(true);
  expect(submitted).not.toHaveProperty('publish');
  expect(submitted.modules.sort()).toEqual([watchlist.protocol, tasks.protocol].sort());
  expect(submitted.writeModules).toEqual([tasks.protocol]);
  expect(submitted.request).toBe('Show charts and exchange rates alongside my tasks.');
  await expectNoHorizontalOverflow(page);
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
  await expectNoHorizontalOverflow(page);
});

test('AppBuildCard renders inline build confirmation card, submits edited request + permissions, and supports dismiss', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const confirmJob = makeJob({
    id: 'job-confirm-dining',
    kind: 'apps.build',
    status: 'waiting_review',
    stage: 'awaiting_build_confirmation',
    error: { code: 'APP_BUILD_CONFIRM_REQUIRED', message: 'Review the proposed app before building.' },
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: {
      confirmBuild: {
        request: 'Dining guide app to track and rank restaurants.',
        modules: [STOCKS_PROTOCOL_URI],
        moduleLabels: ['Stock Watchlists'],
        writeModules: [STOCKS_PROTOCOL_URI],
      },
    },
    progress: { moduleLabels: ['Stock Watchlists'] },
  });
  mock.jobs.push(confirmJob);
  const confirmedPayloads: Array<Record<string, unknown>> = [];
  await page.route('**/api/background/jobs/job-confirm-dining/confirm-build', route => {
    confirmedPayloads.push(route.request().postDataJSON() as Record<string, unknown>);
    confirmJob.status = 'running';
    confirmJob.stage = 'planning_app';
    confirmJob.error = undefined;
    confirmJob.result = undefined;
    return route.fulfill({ status: 202, json: { job: confirmJob } });
  });

  await page.goto(`/?view=data&module=${encodeURIComponent(STOCKS_PROTOCOL_URI)}`);
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card.getByText('Ready to build')).toBeVisible();
  await expect(card.getByRole('list', { name: 'App build progress' })).toHaveCount(0);

  const textarea = card.getByRole('textbox', { name: 'App description' });
  await expect(textarea).toHaveValue('Dining guide app to track and rank restaurants.');
  await textarea.fill('Dining guide app with required exact street address and drag-to-rank list.');

  const writeToggle = card.getByRole('checkbox');
  await expect(writeToggle).toBeChecked();
  await writeToggle.uncheck();
  await expect(card.getByText('Read-only')).toBeVisible();

  await card.getByRole('button', { name: 'Build app' }).click();
  await expect.poll(() => confirmedPayloads.length).toBe(1);
  expect(confirmedPayloads[0]).toEqual({
    request: 'Dining guide app with required exact street address and drag-to-rank list.',
    writeModules: [],
  });
  await expect(card.getByText('Planning your app…')).toBeVisible();

  // Dismiss cancels an unsolicited/unwanted confirmation card cleanly.
  const dismissJob = makeJob({
    id: 'job-confirm-dismiss',
    kind: 'apps.build',
    status: 'waiting_review',
    stage: 'awaiting_build_confirmation',
    error: { code: 'APP_BUILD_CONFIRM_REQUIRED', message: 'Review the proposed app before building.' },
    appContext: { module: STOCKS_PROTOCOL_URI },
    result: {
      confirmBuild: {
        request: 'Unsolicited stock summary app.',
        modules: [STOCKS_PROTOCOL_URI],
        moduleLabels: ['Stock Watchlists'],
        writeModules: [],
      },
    },
    progress: { moduleLabels: ['Stock Watchlists'] },
  });
  mock.jobs.length = 0;
  mock.jobs.push(dismissJob);
  await page.reload();
  const dismissCard = page.getByRole('article', { name: 'App build' });
  await expect(dismissCard.getByText('Ready to build')).toBeVisible();
  await dismissCard.getByRole('button', { name: 'Dismiss' }).click();
  await expect(dismissCard.getByRole('status')).toHaveText('Build cancelled');
  expect(
    mock.requests.some(
      request => request.path === '/api/background/jobs/job-confirm-dismiss/cancel' && request.method === 'POST',
    ),
  ).toBe(true);
});

test('AppBuildCard presents structured post-analysis questions one at a time cleanly', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const job = makeJob({
    id: 'job-structured-q',
    kind: 'apps.build',
    status: 'waiting_review',
    stage: 'needs_app_clarification',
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
  });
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

test('saved apps can be edited directly from Your apps library with added modules and access upgrade', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const savedApp = mock.app as any;
  savedApp.manifest.dataSources = [
    { id: 'quotes', label: 'Daily Quotes', url: 'https://quotes.example.com/api?s={symbol}', format: 'json' },
  ];

  await page.goto('/?view=apps');
  await expect(page.getByText(/1 live source/)).toBeVisible();

  await page.getByRole('button', { name: `Edit ${mock.app.name}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Request changes to ${mock.app.name}` });
  await expect(dialog.getByText('Daily Quotes')).toBeVisible();
  await dialog.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await dialog.getByRole('button', { name: `${tasks.label} access: Read only` }).click();
  await expect(dialog.getByRole('button', { name: `${tasks.label} access: Read & write` })).toBeVisible();
  await dialog.getByLabel('What should change or improve?').fill('Fix focus loss on modal inputs and integrate tasks.');
  await dialog.getByRole('button', { name: 'Update app', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted).toMatchObject({
    appId: mock.app.appId,
    modules: [STOCKS_PROTOCOL_URI, tasks.protocol].sort(),
    request: 'Fix focus loss on modal inputs and integrate tasks.',
    writeModules: [tasks.protocol],
    interactive: 'auto',
  });
});

test('confidential app screenshot preview works under strict production CSP with zero iframes and zero violations', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  enableScreenshotPreviews(mock.artifact, mock.app.manifest);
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
          "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; connect-src 'self' https: wss: ws:; worker-src 'self' blob:; font-src 'self'; frame-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
      };
      await route.fulfill({ response, headers });
    },
  );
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
  await expect(page.getByText('Sample data screenshots')).toBeVisible();
  await expect(page.locator('iframe')).toHaveCount(0);
  await expect(page.getByAltText('My watchlist — Overview (desktop, sample dummy data)')).toBeVisible();
  expect(await page.evaluate(() => (window as any).__cspViolations)).toEqual([]);
  expect(errors).toEqual([]);
});

test('instant editable app ideas open AppCreator prefilled once and suppress delete-only or covered saves', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  mock.apps.length = 0;
  mock.receipts.push(
    makeReceipt({
      operationId: 'op-ev-idea-1',
      jobId: 'turn-ev-1',
      module: EVENTS_PROTOCOL_URI,
      path: 'event',
      recordId: 'rec-ev-1',
      after: { title: 'Private Secret Keynote', startsAt: '2026-12-17T10:00:00Z', location: 'Hall A' },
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

  seedConversation(mock.records, { id: 'conv-ideas', title: 'Conference week' }, [
    {
      id: 'msg-ideas-save',
      role: 'assistant',
      content: 'Saved your keynote.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-ev-idea-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
    },
  ]);

  await page.goto('/?conversation=conv-ideas');
  const card = page.locator('.inline-save-receipt-card');
  await expect(card).toContainText('Turn into an app:');
  const itineraryBtn = card.getByRole('button', { name: 'My itinerary', exact: true });
  const mapBtn = card.getByRole('button', { name: 'Event map', exact: true });
  await expect(itineraryBtn).toBeVisible();
  await expect(mapBtn).toBeVisible();

  // Click My itinerary -> opens AppCreator with Events preselected and an editable request without private row text.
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
  expect(buildInput).not.toHaveProperty('publish');
  expect(buildInput.request).toBe('Build my conference itinerary grouped by day with venue tags.');
  expect(buildInput.context).toEqual({
    conversationId: 'conv-ideas',
    messageId: 'msg-ideas-save',
    module: EVENTS_PROTOCOL_URI,
  });

  // Delete-only receipt suppresses automatic ideas AND Create app
  seedConversation(mock.records, { id: 'conv-del', title: 'Cleanup' }, [
    {
      id: 'msg-del-only',
      role: 'assistant',
      content: 'Removed the cancelled session.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-del-1', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'deleted' }],
    },
  ]);
  await page.goto('/?conversation=conv-del');
  const delCard = page.locator('.inline-save-receipt-card');
  await expect(delCard).toContainText('Removed 1 item in');
  await expect(delCard.getByRole('button', { name: 'Restore', exact: true })).toBeVisible();
  await expect(page.getByText('Turn into an app:')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Create app', exact: true })).toHaveCount(0);
});

test('truthful build progress, verified preview badge, and live preview launch stay consistent across Chat and Apps', async ({
  page,
}) => {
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
  const repairingJob = makeJob({
    id: 'job-repair-progress',
    kind: 'apps.build',
    status: 'running',
    stage: 'repairing_source',
    progress: { appName: 'Conference Itinerary', moduleLabels: ['Events'], repairs: 1, maxRepairs: 3 },
  });
  mock.jobs.push(repairingJob);
  seedConversation(mock.records, { id: 'conv-build', title: 'Build itinerary' }, [
    {
      id: 'msg-build',
      role: 'assistant',
      content: 'Building your conference itinerary app.',
      appBuildJobIds: ['job-repair-progress'],
    },
  ]);

  await page.goto('/?conversation=conv-build');
  const card = page.getByRole('article', { name: 'App build' });
  await expect(card).toContainText('Conference Itinerary');
  await expect(card.getByRole('status')).toHaveText('Fixing a problem it found (attempt 1 of 3)…');
  await expect(card.locator('.app-build-steps')).toContainText('Testing your app');
  await expect(card.locator('.app-build-steps li', { hasText: 'Testing your app' })).toHaveClass(/is-warn/);
  await expect(card.locator('.app-build-steps li', { hasText: 'Testing your app' })).not.toHaveClass(/is-done/);
  await expect(card.locator('.app-build-steps')).toContainText('Fixing (1)');
  await expect(card.locator('.app-build-steps')).not.toContainText('Publishing');

  // 2. Build completes as verified -> shows Verified preview badge, Preview app, and Publish app without eager ?preview=1 fetches
  const readyApp = {
    ...mock.app,
    appId: 'app-ready-1',
    name: 'Conference Itinerary',
    status: 'preview',
    verification: verifiedSummary,
  };
  mock.apps.splice(0, mock.apps.length, readyApp);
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
  expect(mock.requests.some(request => request.path.endsWith('/artifact'))).toBe(false);

  await page.goto('/?view=apps');
  await expect(page.getByText('Conference Itinerary')).toBeVisible();
  await expect(page.getByText('Preview ready')).toBeVisible();
});

test('unknown custom collections stay label-only even with event/task paths, and delete messages never displace earlier app ideas', async ({
  page,
}) => {
  const CUSTOM_URI = 'https://custom.example/modules/secret-journal/v1';
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI, CUSTOM_URI],
  });

  mock.apps.length = 0;
  mock.receipts.push(
    makeReceipt({
      operationId: 'op-custom-ev',
      jobId: 'turn-c',
      module: CUSTOM_URI,
      path: 'event',
      recordId: 'rec-c1',
      after: { title: 'SECRET-CUSTOM-EVENT', startsAt: '2026-12-17T10:00:00Z', location: 'PRIVATE-CLINIC' },
    }),
    makeReceipt({
      operationId: 'op-custom-task',
      jobId: 'turn-c',
      module: CUSTOM_URI,
      path: 'task',
      recordId: 'rec-c2',
      after: { title: 'SECRET-CUSTOM-TASK', dueOn: '2026-12-20' },
    }),
    makeReceipt({
      operationId: 'op-ev-real',
      jobId: 'turn-e',
      module: EVENTS_PROTOCOL_URI,
      path: 'event',
      recordId: 'rec-e1',
      after: { title: 'Public Meetup', startsAt: '2026-12-19T17:00:00Z', location: 'Civic Hall' },
    }),
  );

  seedConversation(mock.records, { id: 'conv-mask-ideas', title: 'Custom + Events' }, [
    // 1. Unknown custom collection with paths named 'event' and 'task' -> MUST stay strictly label-only!
    {
      id: 'msg-custom',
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
      role: 'assistant',
      content: 'Saved your meetup.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-ev-real', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'saved' }],
      createdAt: '2026-11-15T00:02:00Z',
    },
    // 3. Later deletion carrying savedModules -> MUST NOT displace msg-real-ev's app ideas!
    {
      id: 'msg-later-del',
      role: 'assistant',
      content: 'Removed an old event.',
      savedModules: [EVENTS_PROTOCOL_URI],
      savedReceipts: [{ operationId: 'op-ev-del', module: EVENTS_PROTOCOL_URI, path: 'event', status: 'deleted' }],
      createdAt: '2026-11-15T00:03:00Z',
    },
  ]);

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

test('deleted chat draft closes open Preview pane and hides Preview and Edit across reload', async ({ page }) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);

  const liveDraft = {
    ...mock.app,
    appId: 'app-chat-draft-del',
    name: 'Chat Draft Delete App',
    status: 'preview',
    currentVersion: 'v-draft-1',
    publishedVersion: undefined,
    publishedUrl: undefined,
  };

  let draftDeleted = false;
  await page.route(
    url => url.pathname === '/api/background/apps',
    route => route.fulfill({ json: { apps: draftDeleted ? [] : [liveDraft], suggestions: [], accessRequired: false } }),
  );

  mock.jobs.push(
    makeJob({
      id: 'job-draft-del-1',
      kind: 'apps.build',
      title: 'Build Chat Draft Delete App',
      result: {
        app: liveDraft,
        versionId: 'v-draft-1',
        publicationRequested: false,
        publicationState: 'not_requested',
      },
    }),
  );
  seedConversation(mock.records, { id: 'conv-draft-del', title: 'Draft delete test' }, [
    {
      id: 'msg-draft-del',
      role: 'assistant',
      content: 'Your draft preview is ready.',
      appBuildJobIds: ['job-draft-del-1'],
    },
  ]);

  try {
    await page.goto('/?conversation=conv-draft-del');
    await expect.poll(() => clients.size).toBe(1);
    const draftCard = page.getByRole('article', { name: 'App build' }).filter({ hasText: 'Chat Draft Delete App' });
    await expect(draftCard.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
    await expect(draftCard.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();

    await draftCard.getByRole('button', { name: 'Preview app', exact: true }).click();
    const draftPreview = page.getByRole('complementary', { name: 'Chat Draft Delete App preview' });
    await expect(draftPreview).toBeVisible();

    draftDeleted = true;
    send({ topic: 'apps' });
    await expect(draftPreview).toBeHidden();
    await expect(draftCard.getByRole('button', { name: 'Preview app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
    await expect(draftCard.getByRole('status').first()).toContainText('App deleted');

    await page.reload();
    const draftCardReloaded = page
      .getByRole('article', { name: 'App build' })
      .filter({ hasText: 'Chat Draft Delete App' });
    await expect(draftCardReloaded.getByRole('status').first()).toContainText('App deleted');
    await expect(draftCardReloaded.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
  } finally {
    closeSse();
  }
});

test('editing an app from the chat split pane or an apps.build card omits context.buildJobId, and clearing Selected filter restores catalog', async ({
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
  mock.apps.splice(0, mock.apps.length, splitApp);

  mock.jobs.push(
    makeJob({
      id: 'job-split-orig',
      kind: 'apps.build',
      title: 'Build Split Pane Watchlist',
      result: {
        app: splitApp,
        versionId: mock.versionId,
      },
    }),
    makeJob({
      id: 'job-followup-orig',
      kind: 'apps.build',
      stage: 'completed',
      title: 'Update Split Pane Watchlist',
      appContext: { buildJobId: 'job-split-orig', conversationId: 'conv-split-edit' },
      result: { app: splitApp, versionId: mock.versionId },
    }),
  );
  seedConversation(mock.records, { id: 'conv-split-edit', title: 'Split edit chat' }, [
    {
      id: 'msg-split-edit',
      role: 'assistant',
      content: 'Your split-pane app is ready.',
      runId: 'trace-split-edit',
      appBuildJobIds: ['job-split-orig'],
    },
  ]);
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

  // 2. Editing from a follow-up apps.build job card whose appContext has buildJobId strips buildJobId while keeping conversationId.
  await page.goto('/?view=activity&job=job-followup-orig');
  const followupCard = page.getByRole('article', { name: 'App build' });
  await followupCard.getByRole('button', { name: 'Edit app', exact: true }).click();
  const followupDialog = page.getByRole('dialog', { name: 'Request changes to Split Pane Watchlist' });
  await followupDialog.getByLabel('What should change or improve?').fill('Improve dark mode contrast.');
  await followupDialog.getByRole('button', { name: 'Update app', exact: true }).click();
  await expect.poll(() => mock.requests.filter(r => r.body?.kind === 'apps.build').length).toBe(2);
  const followupEditInput = mock.requests.filter(r => r.body?.kind === 'apps.build')[1]!.body.input;
  expect(followupEditInput.context).toEqual({ conversationId: 'conv-split-edit' });
  expect(followupEditInput.context).not.toHaveProperty('buildJobId');
});

test('standalone apps.build cards resolve version from app.currentVersion and chat Edit opens live app state', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const staleV1App = structuredClone(mock.app) as any;
  staleV1App.currentVersion = 'v1';
  staleV1App.status = 'draft';

  // Live app on Apps has since been edited to v2 with Tasks added.
  const liveV2App = mock.app as any;
  liveV2App.currentVersion = 'v2';
  liveV2App.status = 'preview';
  liveV2App.manifest.bindings.push({
    module: tasks.protocol,
    fingerprint: 'example-tasks',
    paths: ['task'],
    permissions: ['read', 'write'],
  });

  // 1. Standalone apps.build job without top-level result.versionId resolves app.currentVersion.
  mock.jobs.push(
    makeJob({
      id: 'job-build-standalone',
      kind: 'apps.build',
      stage: 'completed',
      title: 'Build My watchlist',
      result: { app: liveV2App },
    }),
    makeJob({
      id: 'job-build-v1-stale',
      kind: 'apps.build',
      title: 'Build My watchlist',
      appContext: { conversationId: 'conv-live-edit' },
      result: { app: staleV1App, versionId: 'v1' },
    }),
  );
  seedConversation(mock.records, { id: 'conv-live-edit', title: 'Live edit chat' }, [
    { id: 'msg-live-edit', role: 'assistant', content: 'Here is your app.', appBuildJobIds: ['job-build-v1-stale'] },
  ]);

  await page.goto('/?view=activity&job=job-build-standalone');
  const standaloneCard = page.getByRole('article', { name: 'App build' });
  await expect(standaloneCard.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
  await expect(standaloneCard.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/artifact'))).toBe(false);

  // 2. Editing from historical v1 chat build card opens live v2 state (Tasks checked).
  await page.goto('/?conversation=conv-live-edit');
  const buildCard = page.getByRole('article', { name: 'App build' });
  await buildCard.getByRole('button', { name: 'Edit app', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Request changes to ${mock.app.name}` });
  await expect(dialog.getByRole('checkbox', { name: watchlist.label, exact: true })).toBeChecked();
  await expect(dialog.getByRole('checkbox', { name: tasks.label, exact: true })).toBeChecked();
});

test('a newly built app never shows App deleted while the apps list refreshes, and confirms deletion on a later empty refresh', async ({
  page,
}) => {
  const mock = await mockWorkspace(page);
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);
  const time = '2026-11-15T00:00:01Z';
  let listState: 'empty-before' | 'holding-with-app' | 'deleted-after' = 'empty-before';
  let fetches = 0;
  const heldRefresh = deferred();

  await page.route('**/api/background/apps', async route => {
    fetches += 1;
    const mode = listState;
    if (mode === 'holding-with-app') {
      await heldRefresh.promise;
      return route.fulfill({ json: { apps: [mock.app], suggestions: [], accessRequired: false } });
    }
    return route.fulfill({ json: { apps: [], suggestions: [], accessRequired: false } });
  });

  try {
    const runningJob = makeJob({
      id: 'job-fresh-build',
      kind: 'apps.build',
      status: 'running',
      stage: 'writing_app',
      createdAt: time,
      updatedAt: time,
      nextAttemptAt: time,
    });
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
    heldRefresh.resolve();
    await expect(card.getByRole('status')).toHaveText('Preview ready');
    await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Edit app', exact: true })).toBeVisible();

    // A subsequent fresh refresh omitting the app confirms true deletion.
    listState = 'deleted-after';
    send({ topic: 'apps' });
    await expect(card.getByRole('status')).toHaveText('App deleted');
    await expect(card.getByRole('button', { name: 'Preview app', exact: true })).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Edit app', exact: true })).toHaveCount(0);
  } finally {
    heldRefresh.resolve();
    closeSse();
  }
});
