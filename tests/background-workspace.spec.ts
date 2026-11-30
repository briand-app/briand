import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { PROTOCOL_CATALOG } from '@briand/shared/protocol-catalog';
import { isPlatformModule } from '@briand/shared/module-directory';
import { protocolPaths } from '@briand/shared/record-schema';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { appModuleParentOptions } from '@briand/shared/personal-apps';

const date = '2026-11-15T00:00:00Z';
const appModules = ['stock-watchlists', 'tasks', 'bookmarks', 'contacts', 'pantry', 'recipes', 'learning-plans', 'goals'].map(id => {
  const bundle = PROTOCOL_CATALOG.find(entry => entry.id === id)!;
  return { ...bundle, protocol: bundle.definition.module, paths: protocolPaths(bundle) };
});
const [watchlist, tasks] = appModules;
const STOCKS_PROTOCOL_URI = watchlist.protocol;
const artifactFile = (path: string, text: string) => ({ path, data: Buffer.from(text).toString('base64'), size: Buffer.byteLength(text), sha256: 'test' });
async function mockWorkspace(page: Page, options: { connected?: boolean; granted?: string[] } = {}) {
  await mockBrowserData(page, options);
  const granted = new Set(options.granted ?? [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol)]);
  const lastWrites: Record<string, string> = { [watchlist.id]: date, [tasks.id]: new Date(Date.now() - 3 * 3600_000).toISOString() };
  const state = (module: typeof watchlist) => ({...module, authorized: granted.has(module.protocol), installed: granted.has(module.protocol) ? true : null,
    ...(granted.has(module.protocol) && lastWrites[module.id] ? { lastWrite: lastWrites[module.id] } : {})});
  const stockRecord = { id: 'watchlist-1', data: { name: 'EXAMPLE' }, updatedAt: date };
  if (options.granted) {
    await page.route('**/src/workers-client.ts*', route => route.fulfill({contentType:'application/javascript', body:
      "export const browserWorkers={getStatus:async()=>({machine:{machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}}}),verifyAndPinMachineEnclave:async()=>({kty:'EC'}),listPendingProposals:async()=>({proposals:[]})};"
    }));
  }
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [], trace: [], feedback: [], app: [], appVersion: [], review: [], receipt: [] };
  const jobs: any[] = [];
  const policies: any[] = [];
  const reviews: any[] = [];
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const versionId = `v-${'a'.repeat(40)}`;
  const app = { schemaVersion: 1, appId: 'app-preview-ui', name: 'My watchlist', description: 'A personal dashboard.', status: 'preview', currentVersion: versionId, createdAt: date, updatedAt: date, manifest: { schemaVersion: 1, appId: 'app-preview-ui', name: 'My watchlist', description: 'A personal dashboard.', runtimeVersion: 1, bindings: [{ module: STOCKS_PROTOCOL_URI, fingerprint: 'example', paths: ['watchlist', 'watchlist/stock'], permissions: ['read'] }], dataSources: [] } };
  const previewAppSource = `export function mountApp(container, host) {
    const main = document.createElement('main');
    const h2 = document.createElement('h2');
    h2.textContent = 'Example preview';
    main.append(h2);
    container.replaceChildren(main);
    host.onRendered?.(true, false);
    return { updateWalletState() {}, notifyRecordsChanged() {}, unmount() { container.replaceChildren(); } };
  }`;
  const artifact = { appId: app.appId, versionId, digest: 'test', files: [artifactFile('manifest.json', JSON.stringify(app.manifest)), artifactFile('modules.json', JSON.stringify([watchlist])), artifactFile('fixtures.json', '{}'), artifactFile('styles.css', 'body{font-family:system-ui}main{padding:30px}'), artifactFile('app.js', previewAppSource)] };
  await page.route(url => url.pathname.startsWith('/api/') || url.pathname.startsWith('/__dwn-test/'), async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method(), body = request.postDataJSON();
    requests.push({ path, method, body });
    const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/api/status') return json({ authenticated: true, principal: 'did:jwk:browser-delegate', ownerDid: 'did:jwk:user', expiresAt: '2099-01-01T00:00:00Z', inferenceReady: true, model: 'test' });
    if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [], backgroundSync: true });
    if (path === '/api/fleet/proposals') return json({ proposals: [] });
    if (path === '/api/background/session') return json({ ready: true, modules: [...granted] });
    if (path === '/api/background/access') return json({ ready: granted.has(url.searchParams.get('module') || '') });
    if (path === '/api/background/policies') {
      if (method === 'POST') { policies.splice(0, policies.length, { ...body, schemaVersion: 1, moduleFingerprint: 'test', updatedAt: date }); return json({ policy: policies[0] }); }
      return json({ policies });
    }
    if (path === '/api/background/records') return json({ records: [stockRecord] });
    if (path === '/api/background/receipts') return json({ receipts: [] });
    if (path === '/api/background/reviews' && method === 'POST') {
      const decided = body.decisions.map((decision: any) => Object.assign(reviews.find(item => item.reviewId === decision.reviewId), { status: decision.verdict === 'approved' ? 'committed' : 'dismissed' }));
      return json({ reviews: decided });
    }
    if (path === '/api/background/reviews') return json({ reviews });
    if (path.startsWith('/api/background/reviews/') && method === 'POST') { const review = reviews.find(item => path.endsWith(item.reviewId)); Object.assign(review,{status:'committed'}); return json({review}); }
    if (path === '/api/background/apps') return json({ apps: [app], suggestions: [{ schemaVersion: 1, suggestionId: 'idea-1', name: 'Watchlist dashboard', description: 'Create a table from my saved watchlist.', modules: [STOCKS_PROTOCOL_URI], recordCount: 1, status: 'available', createdAt: date }] });
    if (path.endsWith('/versions')) return json({ versions: [{ schemaVersion: 1, appId: app.appId, versionId, manifest: app.manifest, createdAt: date, artifactDigest: 'test' }] });
    if (path.endsWith('/artifact')) return json(artifact);
    if (path.endsWith('/refresh-schedule')) return json({ schedule: null });
    if (path === '/api/background/jobs' && method === 'GET') return json({ jobs, inferenceReady: true });
    if (path === '/api/background/jobs' && method === 'POST') {
      const job: any = { id: `job-${jobs.length + 1}`, kind: body.kind, appContext: body.input.context, status: 'queued', title: body.kind === 'assistant.turn' ? 'Continue conversation' : 'Build your app', stage: 'queued', attempts: 0, maxAttempts: 3, createdAt: date, updatedAt: date, nextAttemptAt: date };
      jobs.unshift(job);
      if (body.kind === 'assistant.turn') setTimeout(() => {
        const conversation = { id: 'conversation-cloud', logicalId: body.input.conversationKey, title: body.input.text.slice(0, 40), createdAt: date, updatedAt: date };
        const userMessage = { id: 'message-user', logicalId: `${job.id}-user`, conversationId: conversation.id, role: 'user', content: body.input.text, createdAt: date };
        const assistantMessage = { id: 'message-assistant', logicalId: `${job.id}-assistant`, conversationId: conversation.id, role: 'assistant', content: 'Saved after you left.', createdAt: date };
        records.conversation.push(conversation); records.message.push(userMessage, assistantMessage);
        Object.assign(job, { status: 'succeeded', stage: 'completed', result: { conversation, userMessage, assistantMessage } });
      }, 700);
      return json({ job }, 202);
    }
    if (path.startsWith('/api/background/jobs/')) {
      const [, id, action] = path.match(/^\/api\/background\/jobs\/([^/]+)(?:\/(authorize|cancel|retry|answer))?$/) || [];
      const job = jobs.find(job => job.id === id);
      if (!job) return json({ error: 'Request unavailable.' }, 404);
      if (action && method === 'POST') job.status = action === 'cancel' ? 'cancelled' : action === 'authorize' ? 'succeeded' : 'queued';
      return json({ job });
    }
    if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation });
    if (path === '/__dwn-test/memories') return json({ memories: records.memory });
    if (path === '/api/feedback' && method === 'POST') {
      return json({ submissionId: 'fb-srv-1', feedbackId: body?.feedbackId || 'fb-1', createdAt: date, bytes: 1024 }, 201);
    }
    const messages = path.match(/^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/);
    if (messages) return json({ [messages[2]]: records[messages[2] === 'messages' ? 'message' : 'run'].filter(record => record.conversationId === messages[1]) });
    const list = path.match(/^\/__dwn-test\/records\/([^/]+)$/);
    if (list && method === 'POST') {
      const target = (records[list[1]] ??= []);
      const entry = { id: `${list[1]}-${target.length + 1}`, ...(body?.data ?? {}) };
      target.push(entry);
      return json({ record: entry }, 201);
    }
    if (list) return json({ records: records[list[1]] ?? [] });
    if (path === '/__dwn-test/protocols') return json({ protocols: appModules.map(module => ({
      ...state(module), paths: module.paths.map(path => path.path),
      ...(module.id === 'learning-plans' ? { parentOptions: [[PROTOCOL_CATALOG.find(entry => entry.id === 'goals')!.definition.module]] } : {}),
    })) });
    if (path.startsWith('/__dwn-test/protocols/')) {
      const key = decodeURIComponent(path.slice('/__dwn-test/protocols/'.length)).replace(/\/records$/, '');
      const module = appModules.find(module => module.id === key || module.protocol === key);
      return module ? json({protocol:state(module), records:module.id === watchlist.id ? [stockRecord] : []}) : json({error:'Unknown module'},404);
    }
    if (path === '/__dwn-test/wallet/connect') {
      for (const uri of body.modules ?? []) granted.add(uri);
      return json({ok:true});
    }
    if (path.startsWith('/__dwn-test/wallet/') || path === '/__dwn-test/sync') return json({ ok: true, remaining: 0 });
    return json({ error: `Unmocked ${path}` }, 404);
  });
  return { requests, records, jobs, reviews, app, versionId, artifact };
}
async function navigation(page: Page) { await page.locator('.app-shell').waitFor({ state: 'visible' }); const button = page.getByRole('button', { name: 'Open navigation' }); if (await button.isVisible()) await button.click(); }
const creator = (page: Page) => page.getByRole('dialog', {name:'Create a personal app'});
const appRequirements = 'What should this app do? (optional)';
const nextStep = async (form: ReturnType<Page['getByRole']>) => {
  await form.getByRole('button', { name: 'Continue', exact: true }).click();
};

test('data, apps and background activity replace worker setup and preserve module saving controls', async ({ page }, testInfo) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  await expect(page.getByText('Think together', { exact: true })).toHaveCount(0);
  await navigation(page); await page.getByRole('button', { name: 'Data', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your data', exact: true })).toBeVisible();
  await page.getByRole('button', { name: /Stock Watchlist/ }).click();
  await expect(page.getByText('EXAMPLE', { exact: true })).toBeVisible();
  await page.getByLabel('Capture policy').selectOption('automatic');
  await expect(page.getByRole('status')).toContainText('Routine saves are automatic');
  expect(mock.requests.some(request => request.path === '/api/background/policies' && request.body?.mode === 'automatic')).toBe(true);
  await navigation(page); await page.getByRole('button', { name: 'Apps', exact: true }).click();
  await page.getByText('Suggested apps (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Build this' }).click();
  await expect(creator(page).getByRole('checkbox', {name: watchlist.label, exact: true})).toBeChecked();
  expect(mock.jobs).toHaveLength(0);
  await nextStep(creator(page));
  await expect(creator(page).getByLabel(appRequirements)).toBeEmpty();
  await nextStep(creator(page));
  await creator(page).getByRole('button', {name:'Build app', exact:true}).click();
  await expect(page.getByRole('article', {name: 'App build'})).toContainText('Building your app');
  const suggestedBuild = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(suggestedBuild).toMatchObject({suggestionId:'idea-1',modules:[STOCKS_PROTOCOL_URI],request:''});
  expect(suggestedBuild).not.toHaveProperty('writeModules');
  await expect(page.getByRole('heading', {name:'Your apps',exact:true})).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/fleet/workers' && request.method === 'POST')).toBe(false);
  await page.screenshot({ path: `/tmp/briand-activity-${testInfo.project.name}.png`, fullPage: true });
});

test('a collection builds from two modules with a user requirement and an explicit read-only limit', async ({page}) => {
  const mock = await mockWorkspace(page);
  await page.goto('/?view=data');
  await page.getByRole('button', {name: /Stock Watchlist/}).click();
  await page.getByRole('button', {name: 'Create an app'}).click();
  const form = creator(page);
  await expect(form.getByRole('checkbox', {name:watchlist.label, exact:true})).toBeChecked();
  await form.getByRole('checkbox', {name:tasks.label, exact:true}).check();
  await nextStep(form);
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  const prompt = 'Help me decide which company to research next using my watchlist and open tasks.';
  await form.getByLabel(appRequirements).fill(prompt);
  await nextStep(form);
  await form.getByRole('radio', { name: /Read only/ }).check();
  expect(mock.jobs).toHaveLength(0);
  await form.getByRole('button', {name:'Build app', exact:true}).click();
  const build = page.getByRole('article', {name:'App build'});
  await expect(build).toContainText('Building your app');
  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!;
  expect(submitted.body.input).toMatchObject({request:prompt, writeModules:[], publish:false, context:{module:STOCKS_PROTOCOL_URI}});
  expect(submitted.body.input.modules.sort()).toEqual([STOCKS_PROTOCOL_URI,tasks.protocol].sort());
  await page.reload();
  await expect(build).toContainText('Building your app');
  await expect(page.getByRole('heading',{name:'Your data', exact:true})).toBeVisible();
  expect(mock.requests.filter(request => request.body?.kind === 'apps.build')).toHaveLength(1);
});

test('a child collection offers to add its parent before requesting wallet access', async ({page}) => {
  const mock = await mockWorkspace(page, { granted: [] });
  await page.goto('/?view=apps');
  await page.getByRole('button', {name:'Create app', exact:true}).click();
  const form = creator(page);
  await form.getByRole('checkbox', {name:'Learning Plans', exact:true}).check();
  await expect(form.getByRole('button', {name:'Continue', exact:true})).toBeDisabled();
  await expect(form.getByRole('checkbox', {name:'Goals', exact:true})).not.toBeChecked();
  expect(mock.requests.some(request => request.path === '/__dwn-test/wallet/connect' && request.body.modules.length)).toBe(false);
  await form.getByRole('button', {name:'Add Goals', exact:true}).click();
  await expect(form.getByRole('checkbox', {name:'Goals', exact:true})).toBeChecked();
  await nextStep(form);
  await nextStep(form);
  await form.getByRole('button', {name:'Build app', exact:true}).click();
  await expect(page.getByRole('article', {name:'App build'})).toBeVisible();
  const expected = appModules.filter(module => ['learning-plans','goals'].includes(module.id)).map(module => module.protocol).sort();
  expect(mock.requests.find(request => request.body?.kind === 'apps.build')?.body.input.modules).toEqual(expected);
});

test('a fresh wallet can select the whole directory and grants only app storage when building', async ({page}, testInfo) => {
  const mock = await mockWorkspace(page, { connected:false, granted:[] });
  const choices = PROTOCOL_CATALOG.filter(bundle => !isPlatformModule(bundle.definition.module)).flatMap(bundle => {
    const parents = appModuleParentOptions(bundle, PROTOCOL_CATALOG);
    return parents.length ? [{ label: bundle.label, protocol: bundle.definition.module, parentOptions: parents }] : [];
  });
  await page.route('**/__dwn-test/protocols', route => route.fulfill({ json: { protocols: choices } }));
  await page.goto('/?view=apps');
  await page.getByRole('button', {name:'Connect wallet', exact:true}).click();
  const open = page.getByRole('button', {name:'Create app', exact:true});
  await open.click();
  const form = creator(page);
  const next = form.getByRole('button', {name:'Continue', exact:true});
  const option = (label: string) => form.getByRole('checkbox', {name:label,exact:true});
  const moduleApprovals = () => mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect' && request.body.modules.length);
  await expect(next).toBeDisabled();
  for (const module of appModules.slice(0,6)) await option(module.label).check();
  await form.getByRole('button', {name:'Selected (6)'}).click();
  await expect(option('Learning Plans')).toHaveCount(0);
  await expect(option(appModules[5].label)).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  expect(moduleApprovals()).toHaveLength(0);
  expect(mock.jobs).toHaveLength(0);

  await open.click();
  await expect(next).toBeDisabled();
  await option(watchlist.label).check();
  const search = form.getByRole('searchbox', {name:'Search modules'});
  await search.fill('Task');
  await expect(option('Bookmarks')).toHaveCount(0);
  await form.getByRole('button', {name:'Select matches'}).click();
  await search.fill('');
  await expect(option(tasks.label)).toBeChecked();
  await expect(option(watchlist.label)).toBeChecked();
  await form.getByRole('button', {name:'Select all'}).click();
  await expect(form.getByRole('button', {name:`Selected (${choices.length})`})).toBeVisible();
  await expect(option('Goals')).toBeChecked();
  await page.screenshot({path:`/tmp/briand-app-creator-${testInfo.project.name}.png`, fullPage:true});
  await nextStep(form);
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  await nextStep(form);
  await form.getByRole('button', {name:'Build app', exact:true}).click();
  await expect(page.getByRole('article',{name:'App build'})).toContainText('Building your app');
  const grants = moduleApprovals();
  expect(grants).toHaveLength(1);
  expect(grants[0].body.modules).toEqual([APPS_PROTOCOL_URI]);
  expect(grants[0].body.access).toBe('write');
  const submitted = mock.requests.filter(request => request.body?.kind === 'apps.build');
  expect(submitted).toHaveLength(1);
  expect(submitted[0].body.input).toMatchObject({request:'',publish:false});
  expect(submitted[0].body.input).not.toHaveProperty('writeModules');
  expect([...submitted[0].body.input.modules].sort()).toEqual(choices.map(module => module.protocol).sort());
});

test('a retry reuses the same build intent until the user changes its description', async ({page}) => {
  const mock = await mockWorkspace(page);
  const attempts: Array<{requestId:string; input:{request:string; modules:string[]}}> = [];
  await page.route('**/api/background/jobs', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      if (body.kind === 'apps.build') {
        attempts.push(body);
        if (attempts.length <= 2) return route.fulfill({status:503, json:{error:'Build request interrupted.'}});
      }
    }
    await route.fallback();
  });
  await page.goto('/?view=data&module=' + encodeURIComponent(watchlist.protocol));
  await page.getByRole('button', {name:'Create an app'}).click();
  const form = creator(page);
  await nextStep(form);
  await form.getByLabel(appRequirements).fill('Show my tickers.');
  await nextStep(form);
  const submit = form.getByRole('button',{name:'Build app',exact:true});
  await submit.click();
  await expect(page.getByText('Build request interrupted.', {exact:true})).toBeVisible();
  await submit.click();
  await expect.poll(() => attempts.length).toBe(2);
  await expect(submit).toBeEnabled();
  await form.getByRole('button', {name:'Back', exact:true}).click();
  await form.getByLabel(appRequirements).fill('Group tickers by exchange.');
  await nextStep(form);
  await submit.click();
  await expect(page.getByRole('article',{name:'App build'})).toContainText('Building your app');
  expect(attempts.map(attempt => attempt.input.request)).toEqual(['Show my tickers.', 'Show my tickers.', 'Group tickers by exchange.']);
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

test('the initial wallet connection automatically supplies worker access without a second approval dialog', async ({ page }) => {
  const mock = await mockWorkspace(page, { connected: false });
  await page.route('**/src/workers-client.ts*', route => route.fulfill({ contentType: 'application/javascript', body: `
export const browserWorkers={getStatus:async()=>({machine:{machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}}}),verifyAndPinMachineEnclave:async()=>({kty:'EC'}),listPendingProposals:async()=>({proposals:[]})};
` }));
  let ready = false, transfers = 0;
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') { transfers++; ready = true; }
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

test('a linked request shows only the verified requester and scope, then resumes that job', async ({page}) => {
  const mock = await mockWorkspace(page);
  let granted = false;
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: granted } }));
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') granted = true;
    return route.fulfill({ json: { ready: true, modules: granted ? [STOCKS_PROTOCOL_URI] : [] } });
  });
  await page.route('**/src/workers-client.ts*', route => route.fulfill({ contentType: 'application/javascript', body: `
export const browserWorkers={getStatus:async()=>({machine:{machineId:'test-machine',enclavePublicKeyJwk:{kty:'EC'}}}),verifyAndPinMachineEnclave:async()=>({kty:'EC'}),listPendingProposals:async()=>({proposals:[]})};
` }));
  const job = { id: 'job-claude', kind: 'records.read', title: 'Read saved records', status: 'queued', createdAt: date,
    origin: { channel: 'mcp', actorId: 'actor-claude' },
    result: { permissionRequest: { modules: [STOCKS_PROTOCOL_URI], access: 'read', connectorName: 'Claude' } },
  };
  mock.jobs.push(job, {...job, id:'job-other', title:'Unrelated request', status:'waiting_permission'});
  await page.goto('/?view=activity&job=job-claude&module=ignored&connectorName=Untrusted');
  await expect(page.getByText('Working on your request…')).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/authorize'))).toBe(false);
  job.status = 'waiting_permission';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Claude needs permission to read records in Stock Watchlists. Your wallet will ask you to confirm.')).toBeVisible();
  await expect(page.getByText('Unrelated request')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /Stock Watchlist/ })).toBeVisible();
  await page.getByRole('button', {name:'Allow access'}).click();
  await expect(page.getByRole('heading', {name:'Request complete'})).toBeVisible();
  const wallet = mock.requests.filter(request => request.path === '/__dwn-test/wallet/connect');
  expect(wallet.map(request => request.body)).toEqual([{modules:[STOCKS_PROTOCOL_URI],access:'read'}]);
  expect(mock.requests.filter(request => request.path.endsWith('/authorize')).map(request => [request.path,request.body]))
    .toEqual([['/api/background/jobs/job-claude/authorize',{modules:[STOCKS_PROTOCOL_URI],access:'read'}]]);
  await page.reload();
  await expect(page.getByRole('heading', {name:'Request complete'})).toBeVisible();
  expect(mock.jobs[1].status).toBe('waiting_permission');
});

test('declining a linked write request cancels only that request without opening a wallet', async ({page}) => {
  const mock = await mockWorkspace(page);
  mock.jobs.push({id:'job-decline',kind:'capture.records',title:'Save records',status:'waiting_permission',createdAt:date,
    origin:{channel:'mcp',actorId:'actor-cursor'},result:{permissionRequest:{modules:[STOCKS_PROTOCOL_URI],access:'write',connectorName:'Cursor'}}});
  await page.goto('/?view=activity&job=job-decline');
  await expect(page.getByText('Cursor needs permission to read and save records in Stock Watchlists. Your wallet will ask you to confirm.')).toBeVisible();
  await page.getByRole('button',{name:'Decline',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Request cancelled'})).toBeVisible();
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-decline/cancel')).toBe(true);
  expect(mock.requests.some(request => request.path.endsWith('/authorize') || request.path === '/__dwn-test/wallet/connect')).toBe(false);
});

test('closing the wallet during a native save ends that request and does not ask again after reload', async ({page}) => {
  const mock = await mockWorkspace(page);
  const job = {id:'job-native',kind:'assistant.turn',title:'Continue conversation',status:'waiting_permission',createdAt:date,
    origin:{channel:'site',actorId:'actor-site'},result:{permissionRequest:{modules:[STOCKS_PROTOCOL_URI],access:'write'}}};
  mock.jobs.push(job);
  await page.route('**/api/background/jobs', route => route.fulfill({status:route.request().method() === 'POST' ? 202 : 200,
    json:route.request().method() === 'POST' ? {job} : {jobs:mock.jobs}}));
  await page.route('**/api/background/access?*', route => route.fulfill({json:{ready:false}}));
  let walletRequests = 0;
  await page.route('**/__dwn-test/wallet/connect', route => {
    walletRequests++;
    return route.fulfill({status:403,json:{error:'[@enbox/browser] Connect cancelled.'}});
  });
  await page.goto('/');
  await page.getByRole('textbox',{name:'Message Briand'}).fill('Save these stocks.');
  await page.getByRole('button',{name:'Send message',exact:true}).click();
  await expect(page.getByRole('alert')).toContainText('You declined wallet access.');
  expect(mock.requests.some(request => request.path === '/api/background/jobs/job-native/cancel')).toBe(true);
  await page.reload();
  await expect(page.getByRole('textbox',{name:'Message Briand'})).toBeVisible();
  expect(walletRequests).toBe(1);
  expect(mock.requests.some(request => request.path.endsWith('/authorize'))).toBe(false);
});

test('a reload detaches the observer without cancelling accepted chat work', async ({ page }) => {
  const mock = await mockWorkspace(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('Continue while I am away');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => mock.requests.some(request => request.path === '/api/background/jobs' && request.method === 'POST')).toBe(true);
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await navigation(page);
  await page.getByRole('button', { name: 'Continue while I am away', exact: true }).click({ timeout: 12_000 });
  await expect(page.getByText('Saved after you left.')).toBeVisible();
  expect(mock.requests.some(request => request.path.endsWith('/cancel'))).toBe(false);
});

test('a confirmed save in chat opens its collection with the saved records already visible', async ({page}) => {
  const mock = await mockWorkspace(page);
  const conversation = {id:'conversation-1',title:'My watchlist',createdAt:date,updatedAt:date};
  mock.records.conversation.push(conversation);
  mock.records.message.push({id:'message-1',role:'assistant',content:'Saved EXAMPLE to your watchlist.',conversationId:conversation.id,
    savedModules:[STOCKS_PROTOCOL_URI],createdAt:date});
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: 'Message Briand' })).toBeVisible();
  await navigation(page);
  await page.getByRole('button',{name:'My watchlist',exact:true}).click();
  await page.getByRole('button',{name:'View saved records'}).click();
  await expect(page.getByRole('heading',{name:/Stock Watchlist/})).toBeVisible();
  await expect(page.getByText('EXAMPLE',{exact:true})).toBeVisible();
  expect(mock.requests.some(request => request.path === '/__dwn-test/wallet/connect')).toBe(false);
  await page.reload();
  await expect(page.getByText('EXAMPLE',{exact:true})).toBeVisible();
});

test('a collection link stays on its records when the wallet becomes available after navigation', async ({page}) => {
  await mockWorkspace(page, { connected: false });
  await page.goto('/?view=data&module=' + encodeURIComponent(STOCKS_PROTOCOL_URI));
  await page.getByRole('button', {name: 'Connect wallet', exact: true}).click();
  await expect(page.getByRole('heading', {name: /Stock Watchlist/})).toBeVisible();
  await expect(page.getByText('EXAMPLE', {exact: true})).toBeVisible();
  expect(new URL(page.url()).searchParams.get('module')).toBe(STOCKS_PROTOCOL_URI);
});

test('a save to two modules preselects both, then builds, previews and publishes in the originating chat across reload', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({ id:'thread-1', title:'Stocks', createdAt:date, updatedAt:date });
  mock.records.message.push({ id:'saved-1', role:'assistant', content:'Watchlist and task saved.', conversationId:'thread-1', savedModules:[STOCKS_PROTOCOL_URI,tasks.protocol], createdAt:date });
  await page.goto('/?conversation=thread-1');
  await page.getByRole('button', {name:'Create app', exact:true}).click();
  const form = creator(page);
  await expect(form.getByRole('checkbox', {name:watchlist.label, exact:true})).toBeChecked();
  await expect(form.getByRole('checkbox', {name:tasks.label, exact:true})).toBeChecked();
  await nextStep(form);
  await expect(form.getByLabel(appRequirements)).toBeEmpty();
  await nextStep(form);
  await form.getByRole('button', {name:'Build app', exact:true}).click();
  const build = page.getByRole('article',{name:'App build'});
  await expect(build).toContainText('Building your app');
  const input = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(input).toMatchObject({request:'', publish:false});
  expect(input).not.toHaveProperty('writeModules');
  expect([...input.modules].sort()).toEqual([STOCKS_PROTOCOL_URI,tasks.protocol].sort());
  expect(mock.jobs[0].appContext).toEqual({ conversationId: 'thread-1', messageId: 'saved-1' });
  mock.jobs[0].status = 'succeeded'; mock.jobs[0].result = { app:mock.app,versionId:mock.versionId };
  await page.reload();
  await build.getByRole('button',{name:'Preview app'}).click();
  await expect(page.frameLocator('iframe[title="Micro-dapp preview"]').getByRole('heading', {name:'Example preview'})).toBeVisible();
  await page.getByRole('button', {name:'Close preview'}).click();
  await build.getByRole('button',{name:'Publish app'}).click();
  await expect(build).toContainText('Publishing');
  const publication = mock.jobs[0];
  expect(publication.appContext).toEqual({buildJobId:'job-1'});
  const publicUrl = 'https://my-watchlist.example/';
  publication.status = 'succeeded'; publication.result = {app:mock.app,publication:{url:publicUrl}};
  mock.jobs[1].publicationJob = publication;
  await page.reload();
  await expect(build.getByRole('link',{name:'Open app'})).toHaveAttribute('href',publicUrl);
  await expect(page.getByText('Watchlist and task saved.',{exact:true})).toBeVisible();
  expect(mock.requests.filter(request => request.body?.kind === 'apps.build')).toHaveLength(1);
  expect(mock.requests.filter(request => request.body?.kind === 'apps.publish')).toHaveLength(1);
});

test('natural chat restores an older build by its message reference and follows its automatic publication', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({id:'chat-app',title:'An app for my list',createdAt:date,updatedAt:date});
  mock.records.message.push({id:'builder-reply',conversationId:'chat-app',role:'assistant',content:'Your app is building.',appBuildJobIds:['job-earlier'],createdAt:date});
  const build = {id:'job-earlier',kind:'apps.build',status:'succeeded',title:'Make an app',stage:'completed',createdAt:date,updatedAt:date,
    result:{app:mock.app,versionId:mock.versionId,publicationRequested:true},
    publicationJob:{id:'job-publish-earlier',kind:'apps.publish',status:'queued',result:undefined as unknown}};
  mock.jobs.push(build);
  await page.route('**/api/background/jobs', route => route.fulfill({json:{jobs:[]}}));
  await page.goto('/?conversation=chat-app');
  const card=page.getByRole('article',{name:'App build'});
  await expect(card).toContainText('Publishing');
  await expect(card.getByRole('link',{name:'Open app'})).toHaveCount(0);
  build.publicationJob.status='succeeded';
  build.publicationJob.result={publication:{url:'https://earlier-app.example/'}};
  await expect(card.getByRole('link',{name:'Open app'})).toHaveAttribute('href','https://earlier-app.example/');
  expect(mock.requests.some(request=>request.path==='/api/background/jobs' && request.method==='POST')).toBe(false);
});

test('an app build question is answered in its collection without leaving Data', async ({page}) => {
  const mock=await mockWorkspace(page);
  const job={id:'job-question',kind:'apps.build',status:'waiting_review',title:'Build your app',stage:'waiting_review',createdAt:date,
    appContext:{module:STOCKS_PROTOCOL_URI},result:{question:'Which summary should the app show?'}};
  mock.jobs.push(job);
  let answer:unknown;
  await page.route('**/api/background/jobs/job-question/answer',route=>{answer=route.request().postDataJSON();job.status='queued';return route.fulfill({json:{job}});});
  await page.goto(`/?view=data&module=${encodeURIComponent(STOCKS_PROTOCOL_URI)}`);
  const card=page.getByRole('article',{name:'App build'});
  await expect(card.getByText('One question before building')).toBeVisible();
  await card.getByLabel('Which summary should the app show?').fill('A list of saved symbols.');
  await card.getByRole('button',{name:'Continue build'}).click();
  await expect(card).toContainText('Building your app');
  expect(answer).toEqual({answer:'A list of saved symbols.',approveSharing:false});
  await expect(page.getByRole('heading',{name:'Your data',exact:true})).toBeVisible();
});

test('sharing a field with an outside service is one clear choice, with no typing', async ({page}) => {
  const mock=await mockWorkspace(page);
  const job={id:'job-sharing',kind:'apps.build',status:'waiting_review',title:'Build your app',stage:'waiting_review',createdAt:date,
    appContext:{module:STOCKS_PROTOCOL_URI},result:{question:'To work, this app would share reason from Stock Watchlists with research.example.com.',
      sharingApprovals:['key-1'],sharing:[{field:'reason',collection:'Stock Watchlists',host:'research.example.com'}]}};
  mock.jobs.push(job);
  let answer:unknown;
  await page.route('**/api/background/jobs/job-sharing/answer',route=>{answer=route.request().postDataJSON();job.status='queued';return route.fulfill({json:{job}});});
  await page.goto(`/?view=data&module=${encodeURIComponent(STOCKS_PROTOCOL_URI)}`);
  const decision=page.getByRole('region',{name:'Sharing decision'});
  await expect(decision.getByRole('heading',{name:'Share with research.example.com?'})).toBeVisible();
  await expect(decision.getByRole('listitem')).toHaveText('Reason from Stock Watchlistsresearch.example.com');
  await expect(decision.getByRole('checkbox')).toHaveCount(0);
  await decision.getByRole('button',{name:'Allow'}).click();
  await expect.poll(()=>answer).toEqual({answer:'Allow sharing.',approveSharing:true});
});

test('a connector preview link opens the requested saved app version', async ({page}) => {
  const mock = await mockWorkspace(page);
  await page.goto(`/?view=apps&app=${mock.app.appId}&version=${mock.versionId}`);
  await expect(page.getByRole('dialog',{name:'My watchlist'})).toBeVisible();
  await expect(page.frameLocator('iframe[title="Micro-dapp preview"]').getByRole('heading',{name:'Example preview'})).toBeVisible();
});

for (const access of ['existing', 'automatic']) {
  test(`revising an app with ${access} access submits the selected permission ceiling`, async ({page}) => {
    const mock = await mockWorkspace(page);
    mock.app.manifest.bindings.push({module:tasks.protocol, fingerprint:'example-tasks', paths:['task'], permissions:['read','write']});
    await page.goto(`/?view=apps&app=${mock.app.appId}&version=${mock.versionId}`);
    await page.getByRole('button', {name:'Edit app', exact:true}).click();
    const form = page.getByRole('dialog', {name:'Edit My watchlist'});
    await expect(form.getByRole('checkbox', {name:watchlist.label,exact:true})).toBeChecked();
    await expect(form.getByRole('checkbox', {name:tasks.label,exact:true})).toBeChecked();
    await form.getByRole('checkbox', {name:'Bookmarks',exact:true}).check();
    await nextStep(form);
    await nextStep(form);
    const keepCurrent = form.getByRole('radio', { name: /Keep current access/ });
    await expect(keepCurrent).toBeChecked();
    if (access === 'automatic') await form.getByRole('radio', { name: /Choose based on app features/ }).check();
    await form.getByRole('button', {name:'Build new version',exact:true}).click();
    await expect(page.getByRole('article',{name:'App build'})).toContainText('Building your app');
    const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
    const modules = [watchlist.protocol, tasks.protocol, appModules[2].protocol].sort();
    expect(submitted).toMatchObject({appId:mock.app.appId, modules, writeModules:access === 'automatic' ? modules : [tasks.protocol], publish:false});
  });
}

test('an app preview renders sample data and keeps optional actions tucked away', async ({ page }, testInfo) => {
  const mock = await mockWorkspace(page); await page.goto('/?view=apps');
  const previewButton = page.getByRole('button', {name:'Preview app'});
  await expect(previewButton).toBeVisible();
  await page.screenshot({path:`/tmp/briand-app-library-${testInfo.project.name}.png`,fullPage:true});
  await previewButton.click();
  await expect(page.frameLocator('iframe[title="Micro-dapp preview"]').getByRole('heading', { name: 'Example preview' })).toBeVisible();
  await expect(page.getByText('Preview with sample data')).toBeVisible();
  await expect(page.getByRole('button', {name:'Export source'})).toBeHidden();
  await page.getByText('App options', {exact:true}).click();
  await expect(page.getByRole('button', {name:'Export source'})).toBeVisible();
  await expect(page.getByLabel('Background refresh')).toHaveCount(0);
  expect(mock.requests.some(request => request.path.endsWith('/refresh-schedule'))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(previewButton).toBeFocused();
});

test('the embedded preview validates edits against the selected module before returning a sample receipt', async ({page}) => {
  const { app, artifact, versionId, requests } = await mockWorkspace(page);
  app.manifest.bindings[0].permissions.push('write');
  const previewApp = `export function mountApp(container, host) {
    const args = { module: ${JSON.stringify(watchlist.protocol)}, path: 'watchlist' };
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Add watchlist';
    button.addEventListener('click', async () => {
      try {
        try {
          await host.request('records.create', { ...args, data: {} });
          button.textContent = 'Unexpected receipt';
          return;
        } catch (err) {
          const msg = String(err?.message ?? err);
          if (!msg.includes('name')) {
            button.textContent = msg || 'Unexpected receipt';
            return;
          }
        }
        const receipt = await host.request('records.create', { ...args, data: { name: 'Weekly research' } });
        if (receipt?.recordId && receipt.contextId === receipt.recordId) {
          const listed = await host.request('records.list', args);
          button.textContent = listed.records.map(row => row.data.name).join(', ');
        } else {
          button.textContent = 'Unexpected receipt';
        }
      } catch (err) {
        button.textContent = String(err?.message ?? err) || 'Unexpected receipt';
      }
    });
    container.replaceChildren(button);
    host.onRendered?.(true, false);
    return { updateWalletState() {}, notifyRecordsChanged() {}, unmount() { container.replaceChildren(); } };
  }`;
  artifact.files = artifact.files.map(file => file.path === 'app.js' ? artifactFile(file.path, previewApp)
    : file.path === 'manifest.json' ? artifactFile(file.path, JSON.stringify(app.manifest)) : file);
  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);
  const preview = page.frameLocator('iframe[title="Micro-dapp preview"]');
  await preview.getByRole('button', {name:'Add watchlist'}).click();
  await expect(preview.getByRole('button', {name:'Weekly research'})).toBeVisible();
  expect(requests.some(request => request.path === '/__dwn-test/wallet/connect')).toBe(false);
});

test('an app preview with captured screenshots renders the demo screenshot gallery and external service disclosure', async ({ page }) => {
  const { app, artifact, versionId } = await mockWorkspace(page);
  (app.manifest as { dataSources: unknown[] }).dataSources = [
    {
      id: 'osm-tiles',
      label: 'OpenStreetMap Tiles',
      purpose: 'display interactive map tiles',
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      format: 'text',
    },
  ];
  const sampleJpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64',
  ).toString('base64');
  artifact.files = artifact.files.map(file =>
    file.path === 'manifest.json' ? artifactFile(file.path, JSON.stringify(app.manifest)) : file,
  );
  (artifact as typeof artifact & { previews?: unknown[] }).previews = [
    { id: 'overview', caption: 'Overview (demo data)', width: 1280, height: 800, mimeType: 'image/jpeg', data: sampleJpeg },
    { id: 'map-view', caption: 'Map View (demo data)', width: 1280, height: 800, mimeType: 'image/jpeg', data: sampleJpeg },
  ];

  await page.goto(`/?view=apps&app=${app.appId}&version=${versionId}`);

  await expect(page.getByText('Demo screenshots (sample data)')).toBeVisible();
  await expect(page.locator('iframe[title="Micro-dapp preview"]')).toHaveCount(0);
  await expect(page.getByText('1 / 2')).toBeVisible();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Overview (demo data)');
  await expect(page.getByText('External services used by this app')).toBeVisible();
  await expect(page.getByText('https://tile.openstreetmap.org/{z}/{x}/{y}.png')).toBeVisible();
  await expect(page.getByText('display interactive map tiles')).toBeVisible();

  await page.getByRole('button', { name: 'Next screenshot' }).click();
  await expect(page.getByText('2 / 2')).toBeVisible();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Map View (demo data)');

  await page.getByRole('button', { name: 'Previous screenshot' }).click();
  await expect(page.locator('.app-screenshot-stage figcaption')).toHaveText('Overview (demo data)');

  await page.getByRole('button', { name: 'Map View (demo data)' }).click();
  await expect(page.getByText('2 / 2')).toBeVisible();
});


test('capture review makes routine saving an explicit per-module choice',async({page})=>{
  const mock=await mockWorkspace(page);
  mock.reviews.push({schemaVersion:1,reviewId:'first-module-review',jobId:'capture-job',reason:'Review these fields before saving.',status:'pending',createdAt:date,updatedAt:date,candidate:{id:'candidate-1',module:STOCKS_PROTOCOL_URI,path:'watchlist',data:{name:'EXAMPLE'},confidence:0.99,evidence:{source:'site',sourceId:'message-1',excerpt:'Watch EXAMPLE.'}}});
  await page.goto('/?view=activity');
  const card=page.getByRole('article',{name:'Save this watchlist to Stock Watchlists'});
  await expect(card.getByText('EXAMPLE',{exact:true})).toBeVisible();
  const optIn=card.getByRole('checkbox',{name:/Save routine Stock Watchlists records without asking/});
  await expect(optIn).not.toBeChecked();
  await optIn.check();
  await card.getByRole('button',{name:'Save',exact:true}).click();
  await expect(card).toHaveCount(0);
  const policy=mock.requests.findIndex(request=>request.path==='/api/background/policies'&&request.method==='POST');
  const verdict=mock.requests.findIndex(request=>request.path==='/api/background/reviews'&&request.method==='POST');
  expect(policy).toBeGreaterThan(-1);expect(verdict).toBeGreaterThan(policy);
  expect(mock.requests[policy].body).toMatchObject({module:STOCKS_PROTOCOL_URI,mode:'automatic'});
  expect(mock.requests[verdict].body.decisions).toEqual([{reviewId:'first-module-review',verdict:'approved',data:{name:'EXAMPLE'}}]);
});

test('the Inbox asks only what you can answer there, once each, and its badge counts only those', async ({page}, testInfo) => {
  const mock=await mockWorkspace(page,{granted:[APPS_PROTOCOL_URI,...appModules.map(module=>module.protocol)]});
  mock.jobs.push(
    {id:'job-share',kind:'apps.build',status:'waiting_review',title:'Build your app',stage:'waiting_review',createdAt:date,updatedAt:date,
      result:{question:'To work, this app would share symbol from Stock Watchlists with quotes.example.com.',sharingApprovals:['key-1'],sharing:[{field:'symbol',collection:'Stock Watchlists',host:'quotes.example.com'}]}},
    {id:'job-lapsed',kind:'assistant.turn',status:'waiting_permission',title:'Continue conversation',stage:'waiting_permission',createdAt:date,updatedAt:date,
      error:{code:'NO_DELEGATED_SESSION',message:'Renew your wallet access to continue this job.'}},
    {id:'job-saving',kind:'assistant.turn',status:'waiting_review',title:'Continue conversation',stage:'waiting_review',createdAt:date,updatedAt:date,
      error:{code:'CAPTURE_REVIEW_REQUIRED',message:'1 records are waiting for your review.'},result:{reviewId:'task-1',reviewIds:['task-1']}},
    {id:'job-broken',kind:'assistant.turn',status:'failed',title:'Continue conversation',stage:'failed',createdAt:date,updatedAt:date,error:{code:'EXECUTION_FAILED',message:'The model was unavailable.'}},
  );
  mock.reviews.push({schemaVersion:1,reviewId:'task-1',jobId:'job-saving',reason:'Automatic saving is not enabled for this module version.',status:'pending',createdAt:date,updatedAt:date,
    candidate:{id:'task-1',module:tasks.protocol,path:'task',data:{title:'Renew passport'},confidence:0.99,evidence:{source:'site',sourceId:'m1',excerpt:'Remind me to renew my passport.'}}});
  await page.goto('/?view=activity');
  await navigation(page);
  // Three things wait on you; the failure shows in Recent activity but cannot be cleared, so it is not counted.
  await expect(page.getByTestId('sidebar-inbox-count')).toHaveText('3');
  await page.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:/^Inbox/}).click();
  const waiting=page.locator('.activity-grouping').filter({has:page.getByRole('heading',{name:'Waiting for you'})});
  await expect(page.getByRole('article',{name:'Save this task to Tasks'})).toBeVisible();
  // The save shows once, as its record; no second, inert card for the same request.
  await expect(waiting.getByText('1 records are waiting for your review.')).toHaveCount(0);
  const share=waiting.getByRole('region',{name:'Sharing decision'});
  await expect(share.getByRole('heading',{name:'Share with quotes.example.com?'})).toBeVisible();
  await expect(waiting.getByRole('textbox',{name:'App builder answer'})).toHaveCount(0);
  await expect(waiting.getByRole('checkbox')).toHaveCount(0);
  const lapsed=waiting.getByRole('article',{name:'Renew access for Continue conversation'});
  await expect(lapsed.getByRole('heading',{name:'Refresh Briand’s wallet access'})).toBeVisible();
  await waiting.screenshot({path:'/tmp/briand-inbox-waiting-' + testInfo.project.name + '.png'});
  await lapsed.getByRole('button',{name:'Refresh and continue'}).click();
  await expect.poll(()=>mock.requests.some(request=>request.path==='/api/background/jobs/job-lapsed/retry'&&request.method==='POST')).toBe(true);
  // The worker got the browser's approval again before the request resumed.
  const order=mock.requests.map(request=>request.method+' '+request.path);
  expect(order.lastIndexOf('POST /api/background/session')).toBeGreaterThan(-1);
  expect(order.lastIndexOf('POST /api/background/session')).toBeLessThan(order.indexOf('POST /api/background/jobs/job-lapsed/retry'));
  await share.getByRole('button',{name:'Allow'}).click();
  await expect.poll(()=>mock.requests.find(request=>request.path==='/api/background/jobs/job-share/answer')?.body).toEqual({answer:'Allow sharing.',approveSharing:true});
});

test('one request saves its records together, skipping the ones left unticked',async({page})=>{
  const bills='https://enbox.id/modules/bills/v1';
  const mock=await mockWorkspace(page,{granted:[APPS_PROTOCOL_URI,...appModules.map(module=>module.protocol),bills]});
  const bill=(id:string,payee:string,amount:string)=>({schemaVersion:1,reviewId:id,jobId:'bills-job',reason:'Automatic saving is not enabled for this module version. This change contains sensitive data.',status:'pending',createdAt:date,updatedAt:date,
    candidate:{id,module:bills,path:'bill',data:{payee,amount:{amount,currency:'USD'},state:'due',recurrence:{frequency:'monthly'}},confidence:0.99,evidence:{source:'site',sourceId:'m1',excerpt:'Track rent at $3,350 a month and electricity at $125 a month.'}}});
  mock.reviews.push(bill('rent','Rent','3350'),bill('power','Electricity','125'),bill('extra','Parking','80'));
  await page.goto('/?view=activity');
  const card=page.getByRole('article',{name:'Save 3 bills to Bills'});
  await expect(card.getByText('Bills can hold sensitive details, so Briand checks with you first.')).toBeVisible();
  await expect(card.getByText('$3,350.00',{exact:true})).toBeVisible();
  await expect(card.getByText('Monthly',{exact:true}).first()).toBeVisible();
  await expect(card.getByText(/recordId|contextId/)).toHaveCount(0);
  await card.getByRole('checkbox',{name:'Include Parking'}).uncheck();
  await card.getByRole('button',{name:'Save 2 selected'}).click();
  await expect(card).toHaveCount(0);
  const decisions=mock.requests.filter(request=>request.path==='/api/background/reviews'&&request.method==='POST');
  expect(decisions).toHaveLength(1);
  expect(decisions[0].body.decisions.map((decision:any)=>[decision.reviewId,decision.verdict])).toEqual([['rent','approved'],['power','approved'],['extra','dismissed']]);
});

test('Data shows watchlists by name and loads each one’s stocks when it is opened', async ({ page }, testInfo) => {
  await mockWorkspace(page);
  const requests: Array<string | null> = [];
  await page.route(url => url.pathname === '/__dwn-test/protocols/stock-watchlists/records', route => {
    const url = new URL(route.request().url());
    const parent = url.searchParams.get('parentContextId');
    const records = url.searchParams.get('path') === 'watchlist'
      ? ['Research', 'Energy'].map((name, i) => ({ id: 'list' + i, contextId: 'list' + i, data: { name } }))
      : (requests.push(parent), [{ id: 'ticker', contextId: parent + '/ticker', data: { symbol: parent === 'list0' ? 'GOOG' : 'NEE', state: 'watching' } }]);
    return route.fulfill({ json: { records } });
  });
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
  await page.screenshot({path:'/tmp/briand-directory-' + testInfo.project.name + '.png', fullPage: true});
  if (testInfo.project.name === 'mobile') {
    await page.getByRole('button', {name:'All modules'}).click();
    await expect(page.getByLabel('Search module directory')).toBeFocused();
    await expect(page.getByLabel('Search module directory')).toHaveValue('Stock');
  }
});

test('the module structure is folded away, then explains each record type, its fields and sharing in plain words', async ({ page }) => {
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
  await page.route(url => url.pathname.endsWith('/records') && url.pathname.startsWith('/__dwn-test/protocols/'), route => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path');
    reads.push([url.pathname, path, url.searchParams.get('parentContextId')].join(' '));
    const records = path === 'goal' ? [{id:'g1',contextId:'g1',data:{name:'Learn French'}}] : [{id:'p1',data:{title:'Speaking practice'}}];
    return route.fulfill({ json:{ records } });
  });
  await page.goto('/?view=data&module=learning-plans');
  await expect(page.getByText('Learning Plans is organised by goal in Goals')).toBeVisible();
  await expect(page.getByRole('button', {name: /^Learn French/})).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByText('Speaking practice', {exact: true})).toBeVisible();
  expect(reads).toEqual(['/__dwn-test/protocols/goals/records goal ', '/__dwn-test/protocols/learning-plans/records goal/plan g1']);
});

test('primary navigation preserves the chat draft and shows decisions before completed jobs', async ({ page }, testInfo) => {
  const mock = await mockWorkspace(page);
  mock.jobs.push(
    {id:'old',kind:'assistant.turn',status:'succeeded',title:'Weekend plan',stage:'completed',createdAt:date},
    {id:'pending',kind:'apps.build',status:'waiting_review',title:'Choose a calendar',stage:'waiting_review',createdAt:date,result:{question:'Which calendar should the app use?'}},
  );
  await page.goto('/');
  const message = page.getByRole('textbox', {name:'Message Briand'});
  await message.fill('Draft before opening Activity');
  const nav = page.getByRole('navigation', {name:'Workspace'});
  await expect(nav).toHaveCount(1);
  await nav.getByRole('button', {name:/^Inbox/}).click();
  await expect(nav.getByRole('button', {name:/^Inbox/})).toHaveAttribute('aria-current', 'page');
  const headings = page.locator('main').getByRole('heading', { level: 2 });
  await expect(headings.first()).toHaveText('Waiting for you');
  await expect(page.getByRole('region', {name:'App question'}).getByText('Which calendar should the app use?')).toBeVisible();
  await expect(page.getByRole('button', {name:'Stop background work'})).toBeHidden();
  await page.screenshot({path:'/tmp/briand-actions-' + testInfo.project.name + '.png',fullPage:true});
  await nav.getByRole('button', {name:'Chat'}).click();
  await expect(message).toHaveValue('Draft before opening Activity');
  expect(mock.requests.some(request => request.body?.kind === 'assistant.turn')).toBe(false);
});

test('a live change stream replaces polling: pushed jobs and reviews apply directly, and nothing polls while it is up', async ({ page }) => {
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
  await page.route('**/api/background/stream', route => route.continue({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream` }));
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);
    const jobReads = () => mock.requests.filter(request => request.path === '/api/background/jobs' && request.method === 'GET').length;
    await page.waitForTimeout(500);
    const before = jobReads();
    for (const res of clients) res.write('event: change\ndata: {"topic":"jobs"}\n\n');
    await expect.poll(jobReads).toBeGreaterThan(before);
    // Longer than the 3 s fallback cadence: a live stream means no polling at all.
    await page.waitForTimeout(4000);
    expect(mock.requests.filter(request => request.path === '/api/background/events')).toHaveLength(0);
    expect(jobReads()).toBe(before + 1);

    // A change that carries its data is applied directly: no read of /jobs or /reviews.
    const reads = () => mock.requests.filter(request => ['/api/background/jobs', '/api/background/reviews'].includes(request.path) && request.method === 'GET').length;
    await page.goto('/?view=activity');
    await expect(page.getByRole('heading', { name: 'Inbox' })).toBeVisible();
    await expect.poll(() => clients.size).toBe(1);
    await page.waitForTimeout(500);
    const settled = reads();
    const job = { id: 'job-pushed', kind: 'capture.records', status: 'running', stage: 'capturing', title: 'Organize conversation data', createdAt: '2026-11-19T09:00:00Z', updatedAt: '2026-11-19T09:00:01Z' };
    for (const res of clients) res.write(`event: change\ndata: ${JSON.stringify({ jobs: [job], topic: 'jobs' })}\n\n`);
    await expect(page.getByText('Organize conversation data')).toBeVisible();
    const review = { id: 'r1', reviewId: 'pushed-review', jobId: 'job-pushed', status: 'pending', reason: 'Review these fields.', createdAt: '2026-11-19T09:00:02Z',
      candidate: { id: 'c1', module: watchlist.protocol, path: 'watchlist', data: { name: 'Pushed list' }, confidence: 0.9, ambiguous: false, evidence: { source: 'site', sourceId: 's', excerpt: 'Make a list called Pushed list' } } };
    for (const res of clients) res.write(`event: change\ndata: ${JSON.stringify({ reviews: [review], topic: 'reviews' })}\n\n`);
    await expect(page.getByText('Pushed list').first()).toBeVisible();
    expect(reads()).toBe(settled);
  } finally {
    for (const res of clients) res.end();
    server.close();
  }
});

test('Data lists installed collections first, most recently written on top, each with an Installed badge', async ({ page }) => {
  await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, watchlist.protocol, tasks.protocol, appModules[7].protocol] });
  await page.goto('/?view=data');
  const wallet = page.getByRole('group', { name: 'In your Enbox Node' }).getByRole('button');
  await expect(wallet).toHaveCount(3);
  const installed = await wallet.allInnerTexts();
  expect(installed.map(text => text.match(/Tasks|Stock Watchlists|Goals/)?.[0])).toEqual(['Tasks', 'Stock Watchlists', 'Goals']);
  expect(installed.every(text => text.includes('Installed'))).toBe(true);
  expect(installed[0]).toMatch(/Updated .+ ago/);
  expect(installed[2]).toContain('No records yet');
  const available = await page.getByRole('group', { name: 'Available to add' }).getByRole('button').allInnerTexts();
  expect(available.length).toBe(appModules.length - 3);
  expect(available.some(text => text.includes('Installed'))).toBe(false);
});

test('replies render GitHub-style tables, and a click in the chat pane focuses the composer on desktop only', async ({ page }, testInfo) => {
  const mock = await mockWorkspace(page);
  mock.records.conversation.push({ id: 'budget', title: 'Budget', createdAt: date, updatedAt: date });
  mock.records.message.push({ id: 'budget-reply', conversationId: 'budget', role: 'assistant', content: '| Expense | Monthly |\n|---|---|\n| Rent | $3,350 |', createdAt: date });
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
  expect((await available.getByRole('button').allInnerTexts()).map(text => text.match(/Pantry|Recipes|\w+/g)?.find(word => word.length > 1)).sort()).toEqual(['Pantry', 'Recipes']);
  await expect(page.getByRole('group', { name: 'In your Enbox Node' })).toHaveCount(0);
  await chips.getByRole('button', { name: 'All' }).click();
  await expect(page.getByRole('group', { name: 'In your Enbox Node' }).getByRole('button', { name: /Stock Watchlists/ })).toBeVisible();

  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Create app', exact: true }).click();
  const form = creator(page);
  const plans = form.getByRole('region', { name: 'Plans and tasks' });
  await plans.getByRole('button', { name: 'Add all Plans and tasks' }).click();
  await expect(plans.getByRole('checkbox', { name: 'Tasks', exact: true })).toBeChecked();
  await expect(plans.getByRole('checkbox', { name: 'Goals', exact: true })).toBeChecked();
  await expect(form.getByRole('button', { name: 'Selected (2)' })).toBeVisible();
});

test('a turn that saves to two collections is approved as one request', async ({ page }) => {
  const bills = 'https://enbox.id/modules/bills/v1', budgets = 'https://enbox.id/modules/budgets/v1';
  const mock = await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, ...appModules.map(module => module.protocol), bills, budgets] });
  const review = (id: string, module: string, path: string, data: object) => ({ schemaVersion: 1, reviewId: id, jobId: 'turn', reason: 'This change contains sensitive data.', status: 'pending', createdAt: date, updatedAt: date,
    candidate: { id, module, path, data, confidence: 0.99, evidence: { source: 'site', sourceId: 'm1', excerpt: 'Keep track of my expenses.' } } });
  mock.reviews.push(
    review('rent', bills, 'bill', { payee: 'Rent', amount: { amount: '3350', currency: 'USD' }, state: 'due', recurrence: { frequency: 'monthly' } }),
    review('power', bills, 'bill', { payee: 'Electricity', amount: { amount: '125', currency: 'USD' }, state: 'due', recurrence: { frequency: 'monthly' } }),
    review('food', budgets, 'budget', { name: 'Food', repeats: 'monthly', currency: 'USD', limit: { amount: '1200', currency: 'USD' } }));
  await page.goto('/?view=activity');
  const card = page.getByRole('article', { name: 'Save 2 bills and a budget' });
  await expect(card.getByText('These collections can hold sensitive details, so Briand checks with you first.')).toBeVisible();
  await expect(card.getByText('$1,200.00', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Save all 3' }).click();
  await expect(card).toHaveCount(0);
  const decisions = mock.requests.filter(request => request.path === '/api/background/reviews' && request.method === 'POST');
  expect(decisions).toHaveLength(1);
  expect(decisions[0].body.decisions.map((decision: any) => decision.reviewId)).toEqual(['rent', 'power', 'food']);
});

test('a secondary wallet approval explains itself and works in this browser and by phone', async ({ page }, testInfo) => {
  await mockWorkspace(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Hi, I’m Briand.' })).toBeVisible();
  const mobile = testInfo.project.name === 'mobile';
  const open = (via: 'browser' | 'phone') => page.evaluate(async ({ via, mobile }) => {
    const w = window as any;
    localStorage.removeItem('enbox:connect:sessionChoices');
    localStorage.setItem('enbox:connect:lastChoice', JSON.stringify({ method: via, walletUrl: 'https://enbox-wallet.pages.dev' }));
    const { requestWalletApproval } = await import('/src/WalletApprovalDialog.tsx' as string);
    const result = { connectedDid: 'did:dht:owner', delegatePortableDid: { uri: 'did:jwk:delegate' }, delegateGrants: [], sessionRevocations: [] };
    w.outcome = requestWalletApproval({
      appName: 'Briand', appIcon: '/favicon.svg', walletUrl: 'https://enbox-wallet.pages.dev', relayWalletPath: '/connect/app',
      permissionRequests: [{ moduleDefinition: { module: 'https://enbox.id/modules/stock-watchlists/v2' }, permissionScopes: [{ interface: 'Records', method: 'Read' }, { interface: 'Records', method: 'Write' }] }],
      delegatePortableDid: { uri: 'did:jwk:delegate' }, expectedProviderDid: 'did:dht:owner', renewing: false,
      added: ['https://enbox.id/modules/stock-watchlists/v2'], reason: { said: 'I’d like for you to track these stocks for me: XYZ, GOOG, TGT, KDP, and NFLX' },
    }, {
      isMobile: () => mobile, storage: localStorage, discoverConnectServerUrl: async () => 'https://relay.example',
      runPopup: (options: unknown) => { w.popupOptions = options; return new Promise(resolve => { w.finishPopup = () => resolve(result); }); },
      runRelay: async (options: any) => {
        w.relayOptions = options;
        options.onWalletUriReady({ walletUri: 'https://enbox-wallet.pages.dev/connect/app#request_uri=test', requestUri: 'test', expiresIn: 600 });
        await new Promise(resolve => { w.claim = resolve; });
        options.onClaimed();
        await new Promise(resolve => { w.handshake = resolve; });
        options.onVerificationReady([
          { id: 0, emoji: '🦊', label: 'Fox' },
          { id: 1, emoji: '🚀', label: 'Rocket' },
          { id: 2, emoji: '🎸', label: 'Guitar' },
        ]);
        await new Promise(resolve => { w.approve = resolve; });
        return result;
      },
    }).then((value: any) => ({ connected: value?.connectedDid }), (error: Error) => ({ error: error.message }));
  }, { via, mobile });

  // In this browser: what is asked and why, then the wallet window.
  await open('browser');
  const dialog = page.getByRole('dialog', { name: 'Let Briand use Stock Watchlists' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Briand would like to read and save records in Stock Watchlists.', { exact: false })).toBeVisible();
  await expect(dialog.getByText(/You asked.*track these stocks for me/)).toBeVisible();
  await expect(dialog.getByLabel('Can read and save')).toHaveText('ReadSave');
  await expect(dialog.getByText('New', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Let Briand use Stock Watchlists' })).toBeFocused();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `/tmp/briand-approval-${testInfo.project.name}.png` });
  await dialog.getByRole('button', { name: 'Open Enbox Wallet' }).click();
  await expect(dialog.getByText(/Finish in the Enbox Wallet (window|tab)/)).toBeVisible();
  expect(await page.evaluate(() => { const o = (window as any).popupOptions; return [o.requestType, o.expectedProviderDid, o.delegatePortableDid.uri, o.walletUrl]; }))
    .toEqual(['refresh', 'did:dht:owner', 'did:jwk:delegate', 'https://enbox-wallet.pages.dev']);
  await page.evaluate(() => (window as any).finishPopup());
  await expect(dialog.getByText('Done. Briand can now use Stock Watchlists.')).toBeVisible();
  expect(await page.evaluate(() => (window as any).outcome)).toEqual({ connected: 'did:dht:owner' });
  await expect(dialog).toBeHidden();
  expect(JSON.parse(await page.evaluate(() => localStorage.getItem('enbox:connect:sessionChoices') ?? '[]'))).toEqual([
    { delegateDid: 'did:jwk:delegate', providerDid: 'did:dht:owner', method: 'browser', walletUrl: 'https://enbox-wallet.pages.dev' }]);

  // By phone: a QR code to scan, then 3 pre-approval SAS symbols to match in the wallet.
  await open('phone');
  await expect(dialog.getByRole('tab', { name: mobile ? 'QR code' : 'Your phone' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.locator('.stage-qr-code svg')).toBeVisible();
  if (mobile) await expect(dialog.getByRole('link', { name: 'Continue in Enbox Wallet' })).toHaveAttribute('href', /request_uri=test/);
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
  expect(await page.evaluate(() => (window as any).relayOptions.walletUri)).toBe('https://enbox-wallet.pages.dev/connect/app');
  await expect(dialog).toBeHidden();

  // "Not now" cancels the way the SDK's modal does, so the waiting job can be declined.
  await open('browser');
  await dialog.getByRole('button', { name: 'Not now' }).last().click();
  expect(await page.evaluate(() => (window as any).outcome)).toEqual({ error: '[@enbox/browser] Connect cancelled.' });
});

test('a running app build says what it is doing in plain words', async ({ page }) => {
  const mock = await mockWorkspace(page);
  mock.jobs.push({ id: 'job-build-1', kind: 'apps.build', status: 'running', title: 'Build your app', stage: 'writing_app', attempts: 1, maxAttempts: 3, createdAt: date, updatedAt: date, nextAttemptAt: date });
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

test('Your apps updates running build repair progress and failures live over jobs stream and supports cancelling', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const clients = new Set<ServerResponse>();
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write('event: ready\ndata: {}\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  await page.route('**/api/background/stream', route => route.continue({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/stream` }));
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
      error: { code: 'APP_BUILD_INVALID', message: 'Briand wrote this app but could not get it working after several fixes.' },
    };
    mock.jobs[0] = failedJob;
    for (const res of clients) res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [failedJob] })}\n\n`);
    await expect(card.getByRole('status')).toHaveText('Briand wrote this app but could not get it working after several fixes.');
    await expect(card.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();

    // Push a running build back onto the stream and verify Cancel works directly from AppBuildCard.
    const restartedJob = {
      ...baseJob,
      status: 'running',
      stage: 'writing_app',
      updatedAt: '2026-11-15T00:00:10Z',
    };
    mock.jobs[0] = restartedJob;
    for (const res of clients) res.write(`event: change\ndata: ${JSON.stringify({ topic: 'jobs', jobs: [restartedJob] })}\n\n`);
    await expect(card.getByRole('status')).toHaveText('Writing the app…');
    await card.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('Build cancelled');
    expect(mock.requests.some(request => request.path === '/api/background/jobs/job-live-build/cancel' && request.method === 'POST')).toBe(true);
  } finally {
    for (const res of clients) res.end();
    server.close();
  }
});

test('a save that fails says why and unlocks, and pressing Save again sends it again', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const conversation = { id: 'c-retry', title: 'Plan my week', createdAt: date, updatedAt: date };
  const asked = { id: 'm-ask', conversationId: conversation.id, role: 'user', content: 'Remind me to call the dentist and renew my passport.', createdAt: date };
  mock.records.conversation.push(conversation); mock.records.message.push(asked);
  const turn: any = { id: 'job-turn', kind: 'assistant.turn', status: 'waiting_review', stage: 'waiting_review', title: 'Continue conversation', attempts: 1, maxAttempts: 3,
    createdAt: date, updatedAt: date, nextAttemptAt: date, progress: { conversation, userMessage: asked } };
  mock.jobs.push(turn);
  const task = (id: string, title: string) => ({ schemaVersion: 1, reviewId: id, jobId: turn.id, reason: 'Automatic saving is not enabled for this module version.', status: 'pending', createdAt: date, updatedAt: date,
    candidate: { id, module: tasks.protocol, path: 'task', data: { title, state: 'todo' }, confidence: 0.99, evidence: { source: 'site', sourceId: asked.id, excerpt: asked.content } } });
  mock.reviews.push(task('dentist', 'Call the dentist'), task('passport', 'Renew my passport'));
  // The first save meets a worker that does not answer, then a connection that drops. The third goes through.
  const failures: Array<'timeout' | 'dropped'> = ['timeout', 'dropped'];
  let sent = 0;
  await page.route(url => url.pathname === '/api/background/reviews', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    sent++;
    const failure = failures.shift();
    if (failure === 'timeout') return route.fulfill({ status: 504, json: { error: 'Briand’s worker for your account did not answer in time. Try again.', code: 'WORKER_TIMEOUT' } });
    if (failure === 'dropped') return route.abort('connectionreset');
    return route.fallback();
  });
  await page.goto('/');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  const card = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  const save = card.getByRole('button', { name: 'Save all 2' });

  await save.click();
  await expect(card.getByRole('alert')).toHaveText('Briand’s worker for your account did not answer in time. Try again.');
  await expect(save).toBeEnabled();
  await expect(card.getByRole('checkbox').first()).toBeEnabled();
  // The reason belongs to the request, not to this copy of the card: when the request runs again and the card is
  // shown anew (or the same request is opened in the Inbox), it still says what went wrong.
  await navigation(page);
  await page.locator('nav .nav-button:visible').filter({ hasText: 'Inbox' }).first().click();
  await expect(page.getByRole('article', { name: 'Save 2 tasks to Tasks' }).getByRole('alert')).toHaveText('Briand’s worker for your account did not answer in time. Try again.');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(card.getByRole('alert')).toHaveText('Briand’s worker for your account did not answer in time. Try again.');

  // Pressing again is a new attempt, and a dropped connection is described in plain words.
  await save.click();
  await expect(card.getByRole('alert')).toHaveText('Briand could not be reached. Check your connection and try again.');
  await expect(save).toBeEnabled();
  expect(sent).toBe(2);

  Object.assign(turn, { status: 'running', stage: 'saving_requested_records' });
  await save.click();
  await expect(card).toHaveCount(0);
  expect(sent).toBe(3);
  await expect(page.getByRole('article', { name: 'Briand is working' }).getByRole('status')).toHaveText('Saving to Enbox');
});

test('a save request locks while it is being saved, and the chat shows the turn at work and then its reply', async ({ page }) => {
  // Tasks is not granted yet, so saving goes through a wallet approval first.
  const mock = await mockWorkspace(page, { granted: [APPS_PROTOCOL_URI, ...appModules.filter(module => module !== tasks).map(module => module.protocol)] });
  const conversation = { id: 'c-tasks', title: 'Plan my week', createdAt: date, updatedAt: date };
  const asked = { id: 'm-ask', conversationId: conversation.id, role: 'user', content: 'Remind me to call the dentist and renew my passport.', createdAt: date };
  mock.records.conversation.push(conversation); mock.records.message.push(asked);
  const turn: any = { id: 'job-turn', kind: 'assistant.turn', status: 'waiting_review', stage: 'waiting_review', title: 'Continue conversation', attempts: 1, maxAttempts: 3,
    createdAt: date, updatedAt: date, nextAttemptAt: date, progress: { conversation, userMessage: asked } };
  mock.jobs.push(turn);
  const task = (id: string, title: string) => ({ schemaVersion: 1, reviewId: id, jobId: turn.id, reason: 'Automatic saving is not enabled for this module version.', status: 'pending', createdAt: date, updatedAt: date,
    candidate: { id, module: tasks.protocol, path: 'task', data: { title, state: 'todo' }, confidence: 0.99, evidence: { source: 'site', sourceId: asked.id, excerpt: asked.content } } });
  mock.reviews.push(task('dentist', 'Call the dentist'), task('passport', 'Renew my passport'));
  // Hold the save open, as a real one is while each record is written to the wallet.
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === '/api/background/reviews', async route => {
    if (route.request().method() === 'POST') await held;
    return route.fallback();
  });
  await page.goto('/');
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  const card = page.getByRole('article', { name: 'Save 2 tasks to Tasks' });
  await card.getByRole('button', { name: /Edit/ }).first().click();
  await card.getByRole('button', { name: 'Save all 2' }).click();

  // Through the wallet approval and the save itself, nothing on the card can be changed or sent again.
  await expect(card.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(card.getByRole('status')).toHaveText('Saving to your Enbox Node…');
  for (const control of await card.locator('input, select, textarea, button').all()) await expect(control).toBeDisabled();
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
  expect(mock.requests.filter(request => request.path === '/api/background/reviews' && request.method === 'POST')).toHaveLength(1);

  // Finished: the reply shows from the job at once, before the wallet's copy of the chat has it.
  const reply = { id: 'm-reply', logicalId: `${turn.id}-assistant`, conversationId: conversation.id, role: 'assistant', content: 'Saved **both tasks** to Tasks.', createdAt: date };
  Object.assign(turn, { status: 'succeeded', stage: 'completed', result: { conversation, userMessage: asked, assistantMessage: reply } });
  await page.reload();
  await navigation(page);
  await page.getByRole('button', { name: 'Plan my week', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('Saved both tasks to Tasks.');
  await expect(working).toHaveCount(0);
  expect(mock.records.message.map((message: any) => message.id)).toEqual(['m-ask']);
});

test('app builder A/B variant selector stays hidden by default, activates via ?ab=, and submits the chosen variant', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const variants = [
    { id: 'hydrogen-qwen4', label: 'Gemini 4 Hydrogen + Qwen4 Max', appPlanning: 'google/gemini-4-hydrogen', appCode: 'qwen/qwen4-max' },
    { id: 'inkling-small', label: 'Inkling 2 Small (plan + code)', appPlanning: 'thinkingmachines/inkling-2-small', appCode: 'thinkingmachines/inkling-2-small' },
  ];
  await page.route(url => url.pathname === '/api/status', route => route.fulfill({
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
  }));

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
  await expect.poll(() => mock.requests.find(request => request.body?.kind === 'apps.build')?.body.input.modelVariant).toBe('inkling-small');

  await page.goto('/?ab=off&view=settings');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.getByLabel('App builder A/B variant')).toHaveCount(0);
});

test('in-conversation feedback dialog sends traces to backend + saves local DWN receipt and ResponseDetails renders rich traces', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-fb-1';
  const buildJobId = 'job-app-fb-1';
  mock.records.conversation.push({ id: convId, title: 'Calendar Event Feedback', createdAt: date, updatedAt: date });
  mock.records.message.push(
    { id: 'msg-u1', conversationId: convId, role: 'user', content: 'Build a calendar app', createdAt: date },
    { id: 'msg-a1', conversationId: convId, role: 'assistant', content: 'I built your calendar app.', runId: 'turn-fb-1', appBuildJobIds: [buildJobId], createdAt: date },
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
      planningAttempts: [{ attempt: 1, startedAt: date, durationMs: 1200, model: 'thinkingmachines/inkling-2-small', outcome: 'planned' }],
      codeAttempts: [{ attempt: 1, kind: 'initial', startedAt: date, durationMs: 2800, model: 'thinkingmachines/inkling-2-small', buildCheck: { ok: true } }],
      createdAt: date,
    },
  );
  mock.records.app.push({ id: 'app-rec-1', ...mock.app, buildJobId });
  mock.records.appVersion.push({ id: 'ver-rec-1', appId: mock.app.appId, versionId: mock.versionId, source: { tsx: 'export default function App(){return null}', css: 'main{}' } });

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

test('3-step AppCreator wizard walks through collections, dapp features & live data, and access summary cleanly', async ({ page }, testInfo) => {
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
  expect(submitted.request).toContain('External live data to include: https://quotes.example.com/daily, ECB currency exchange rates');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('AppCreator prioritizes wallet collections, explains why Continue is disabled, and keeps parent fix visible in sticky footer', async ({ page }) => {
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
  await expect(form.getByRole('group', { name: 'Filter by category' }).getByRole('button', { name: /In wallet/ })).toBeVisible();

  // Selecting a child collection keeps the required parent callout pinned in the sticky footer viewport.
  await form.getByRole('checkbox', { name: 'Learning Plans', exact: true }).check();
  await expect(continueBtn).toBeDisabled();
  await expect(form.getByText('Goals required')).toBeInViewport();
  const addGoals = form.getByRole('button', { name: 'Add Goals', exact: true });
  await expect(addGoals).toBeInViewport();
  await addGoals.click();

  await expect(form.getByRole('checkbox', { name: 'Goals', exact: true })).toBeChecked();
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

test('launched apps can be edited directly from Your apps library with added modules and access upgrade', async ({ page }) => {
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
  const dialog = page.getByRole('dialog', { name: `Edit ${mock.app.name}` });
  await expect(dialog.getByText(/Updating calm-lynx\.on\.briand\.app/)).toBeVisible();

  // Add Tasks module -> shows read-only warning + 1-click button to allow edits on newly added collection.
  await dialog.getByRole('checkbox', { name: tasks.label, exact: true }).check();
  await expect(dialog.getByText(/1 added collection will stay read-only/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Allow edits on added collections' }).click();

  // Step 2 reveals existing live sources on the launched app and change description.
  await nextStep(dialog);
  await expect(dialog.getByText('Daily Quotes')).toBeVisible();

  await dialog.getByLabel('What should change or improve? (optional)').fill('Fix focus loss on modal inputs and integrate tasks.');
  await nextStep(dialog);
  await expect(dialog.getByRole('radio', { name: /Choose based on app features/ })).toBeChecked();
  await dialog.getByRole('button', { name: 'Build new version', exact: true }).click();
  await expect(page.getByRole('article', { name: 'App build' })).toContainText('Building your app');

  const submitted = mock.requests.find(request => request.body?.kind === 'apps.build')!.body.input;
  expect(submitted.appId).toBe(mock.app.appId);
  expect(submitted.modules.sort()).toEqual([STOCKS_PROTOCOL_URI, tasks.protocol].sort());
  expect(submitted.writeModules.sort()).toEqual([STOCKS_PROTOCOL_URI, tasks.protocol].sort());
  expect(submitted.request).toBe('Fix focus loss on modal inputs and integrate tasks.');
  expect(submitted.interactive).toBeUndefined();
});

test('embedded app preview works when the parent document enforces production script-src self CSP', async ({ page }) => {
  await mockWorkspace(page);
  await page.addInitScript(() => {
    (window as any).__cspViolations = [];
    window.addEventListener('securitypolicyviolation', (e) => {
      (window as any).__cspViolations.push({
        blockedURI: e.blockedURI,
        violatedDirective: e.violatedDirective,
        effectiveDirective: e.effectiveDirective,
      });
    });
  });
  await page.route(url => url.pathname === '/', async (route) => {
    const response = await route.fetch();
    const headers = {
      ...response.headers(),
      'x-frame-options': 'DENY',
      // Keep blob: excluded from the parent script-src (same restriction that broke srcdoc)
      // while permitting Vite dev mode's inline React Refresh preamble and HMR ws: on '/'.
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' https: wss: ws:; worker-src 'self' blob:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    };
    await route.fulfill({ response, headers });
  });
  let previewHeaders: Record<string, string> | undefined;
  page.on('response', response => {
    if (new URL(response.url()).pathname === '/assets/microapp-preview.html') {
      previewHeaders = response.headers();
    }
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
    ) return;
    errors.push(`console: ${text}`);
  });
  await page.goto('/?view=apps');
  await page.getByRole('button', { name: 'Preview app' }).click();
  await expect(page.frameLocator('iframe[title="Micro-dapp preview"]').getByRole('heading', { name: 'Example preview' })).toBeVisible();
  expect(previewHeaders?.['x-frame-options']).toBe('SAMEORIGIN');
  expect(previewHeaders?.['content-security-policy']).toContain("script-src 'self' blob:");
  expect(await page.evaluate(() => (window as any).__cspViolations)).toEqual([]);
  expect(errors).toEqual([]);
});

test('failed chat turns and failed background jobs offer Report issue with failure metadata, traces, and notes', async ({ page }) => {
  const mock = await mockWorkspace(page);
  const convId = 'conv-fail-report-1';
  const failedTurnJobId = 'job-turn-fail-1';
  const standaloneJobId = 'job-standalone-fail-1';
  mock.records.conversation.push({ id: convId, title: 'Orlando Trip Itinerary', createdAt: date, updatedAt: date });
  mock.records.message.push(
    { id: 'msg-u-fail', logicalId: `${failedTurnJobId}-user`, conversationId: convId, role: 'user', content: 'Save these itinerary items for Orlando.', createdAt: date },
  );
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
      error: { code: 'EXECUTION_FAILED', message: 'DWN rate limit or transient failure', at: 'server/background-chat.ts:440' },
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
      error: { code: 'EXECUTION_FAILED', message: 'The background operation could not finish. It will retry when possible.' },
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

  await dialog.getByLabel('What happened or what did you expect?').fill('Spun while saving itinerary items, failed twice.');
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

test('Data tab shows installed and workspace-accessible collections in your Enbox Node with one-click access unlock', async ({ page }) => {
  const contacts = appModules.find(module => module.id === 'contacts')!;
  const bookmarks = appModules.find(module => module.id === 'bookmarks')!;
  const goals = appModules.find(module => module.id === 'goals')!;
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
  await page.route('**/__dwn-test/protocols', route => route.fulfill({
    json: {
      protocols: [watchlist, tasks, bookmarks, contacts, goals].map(module => ({
        ...module,
        authorized: unlocked.has(module.protocol),
        installed: nodeInstalled.has(module.protocol),
        ...(unlocked.has(module.protocol) && module.id === watchlist.id ? { lastWrite: date } : {}),
      })),
    },
  }));

  await page.goto('/?view=data');
  const inNodeGroup = page.getByRole('group', { name: 'In your Enbox Node' });
  const availableGroup = page.getByRole('group', { name: 'Available to add' });

  await expect(inNodeGroup).toContainText('Stock Watchlists');
  await expect(inNodeGroup).toContainText('Tasks');
  await expect(inNodeGroup).toContainText('Accessible via workspace');
  await expect(inNodeGroup).toContainText('Bookmarks');
  await expect(inNodeGroup).toContainText('Contacts');
  await expect(inNodeGroup).toContainText('On Enbox Node · allow access to view');
  await expect(availableGroup).toContainText('Goals');
  await expect(availableGroup).not.toContainText('Bookmarks');

  const unlockBanner = inNodeGroup.getByRole('region', { name: 'Installed collections needing access' });
  await expect(unlockBanner).toContainText('2 collections are on your Enbox Node without access in this browser.');
  await unlockBanner.getByRole('button', { name: 'Allow access' }).click();

  await expect(unlockBanner).toHaveCount(0);
  await expect(page.getByRole('status')).toContainText('Enabled browser reading for 2 collections.');
  expect(connectCalls).toHaveLength(1);
  expect(connectCalls[0].sort()).toEqual([bookmarks.protocol, contacts.protocol].sort());
});
