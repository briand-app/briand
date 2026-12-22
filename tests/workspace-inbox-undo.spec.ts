import { test, expect } from '@playwright/test';
import { APPS_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { createBackgroundSseServer, mockEnclaveClientModule } from './background-api-mock';
import {
  appModules,
  BILLS_PROTOCOL_URI,
  captureThemeScreenshots,
  date,
  EVENTS_PROTOCOL_URI,
  mockWorkspace,
  navigation,
  STOCKS_PROTOCOL_URI,
  tasks,
} from './workspace-mock';

test('a linked request shows only the verified requester and scope, then resumes that job', async ({ page }) => {
  const mock = await mockWorkspace(page);
  let granted = false;
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: granted } }));
  await page.route('**/api/background/session*', route => {
    if (route.request().method() === 'POST') granted = true;
    return route.fulfill({ json: { ready: true, modules: granted ? [STOCKS_PROTOCOL_URI] : [] } });
  });
  await mockEnclaveClientModule(page);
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

test('upgraded inline save receipt coalesces reads, masks sensitive rows, supports legacy fallback, and runs truthful tracked Undo', async ({
  page,
}, testInfo) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI, BILLS_PROTOCOL_URI],
  });
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);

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

  const undoSubmissions: Array<{ operationId: string; idempotencyKey?: string; jobId: string }> = [];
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
          const jobId = `job-undo-${undoSubmissions.length + 1}`;
          undoSubmissions.push({ operationId: body.input?.operationId, idempotencyKey: body.idempotencyKey, jobId });
          const undoJob = {
            id: jobId,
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
    send({ topic: 'receipts' });
    await expect(latestCard).toContainText('Demo Afterparty');
    await expect(latestCard).toContainText('Sky Lounge');

    // Capture light + dark screenshots of the upgraded receipt with readable rows + app ideas
    await captureThemeScreenshots(page, 'save-receipt', testInfo.project.name, latestCard);

    // Truthful Undo on mixedCard:
    // 1. Clicking Undo enters Undoing… and stays pending (never optimistically marked undone) while jobs run.
    await mixedCard.getByRole('button', { name: 'Undo', exact: true }).click();
    await expect(mixedCard.getByRole('button', { name: 'Undoing…' })).toBeDisabled();
    await expect
      .poll(() => undoSubmissions.map(s => s.operationId).sort())
      .toEqual(['op-bill-1', 'op-ev-1', 'op-ev-2']);

    // 2. Push partial outcome: 2 succeeded, 1 failed with UNDO_RECORD_CHANGED -> shows conflict + Retry remaining undo!
    const ev2JobId = undoSubmissions.find(s => s.operationId === 'op-ev-2')!.jobId;
    const initialUndoJobs = undoSubmissions.map(s => mock.jobs.find(j => j.id === s.jobId)!);
    for (const job of initialUndoJobs) {
      if (job.id === ev2JobId) {
        Object.assign(job, {
          status: 'failed',
          stage: 'failed',
          updatedAt: '2026-11-15T00:03:00Z',
          error: {
            code: 'UNDO_RECORD_CHANGED',
            message: 'Speaker Dinner was changed elsewhere and could not be undone.',
          },
        });
      } else {
        Object.assign(job, { status: 'succeeded', stage: 'completed', updatedAt: '2026-11-15T00:03:00Z' });
      }
    }
    send({ topic: 'jobs', jobs: initialUndoJobs });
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
    const job4 = mock.jobs.find(j => j.id === undoSubmissions[beforeRetryCount]!.jobId)!;
    Object.assign(job4, { status: 'succeeded', stage: 'completed', updatedAt: '2026-11-15T00:04:00Z' });
    send({ topic: 'jobs', jobs: [job4] });
    await expect(mixedCard).toContainText('Undone (3) in');
    await expect(mixedCard.getByRole('button', { name: /Undo|Retry remaining undo/ })).toHaveCount(0);
  } finally {
    closeSse();
  }
});

test('Undo preserves partial 202/503 admissions, awaits delayed update receipts for write access, surfaces waits/cancellations, and survives 50-job eviction', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol)],
  });
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);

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
    send({ topic: 'jobs', jobs: [job1] });
    await expect(card.getByRole('button', { name: 'Allow access' })).toBeVisible();

    // 4. Mark job1 cancelled and job3 failed, THEN push 55 newer jobs to evict BOTH from /api/background/jobs!
    Object.assign(job1, { status: 'cancelled', stage: 'cancelled', updatedAt: '2026-11-15T00:03:00Z' });
    Object.assign(job3, {
      status: 'failed',
      stage: 'failed',
      error: { code: 'UNDO_RECORD_CHANGED', message: 'Updated Checklist changed elsewhere.' },
      updatedAt: '2026-11-15T00:03:00Z',
    });
    send({ topic: 'jobs', jobs: [job1, job3] });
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
    send({ topic: 'jobs' });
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
    closeSse();
  }
});

test('overlapping SSE receipt invalidation queues one trailing refresh, and deleted apps revalidate on return and close open Share dialogs', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const { clients, send, close: closeSse } = await createBackgroundSseServer(page);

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
    send({ topic: 'receipts' });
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
    send({ topic: 'apps' });
    await expect(shareDialog).toBeHidden();
    await expect(buildCard.getByRole('button', { name: /Share app|Share published version/ })).toHaveCount(0);

    // Restore app, navigate away to conv-stale-b (unsubscribes shared apps), delete app while away, return to conv-stale-a!
    appsState = [liveApp];
    send({ topic: 'apps' });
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
    closeSse();
  }
});

test('evicted running Undo shows Retry immediately without SSE, Share rejects 503 and unpublished Open app, post-gap receipts refresh, and appContext running builds suppress duplicate ideas', async ({
  page,
}) => {
  const mock = await mockWorkspace(page, {
    granted: [APPS_PROTOCOL_URI, ...appModules.map(m => m.protocol), EVENTS_PROTOCOL_URI],
  });
  const { send, close: closeSse } = await createBackgroundSseServer(page);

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
    send({ topic: 'apps' });
    await expect(buildCard.getByRole('button', { name: /Share app|Share published version/ })).toHaveCount(0);
    await expect(buildCard.getByRole('link', { name: 'Open app' })).toHaveCount(0);
    await expect(buildCard.getByRole('status').first()).toContainText('Preview ready');

    // Open Preview split pane then delete app via SSE -> open Preview pane closes AND sample thumbnail disappears!
    await buildCard.getByRole('button', { name: 'Preview app', exact: true }).click();
    const previewPane = page.getByRole('complementary', { name: 'Recheck Share App preview' });
    await expect(previewPane).toBeVisible();
    appsRouteMode = 'deleted';
    send({ topic: 'apps' });
    await expect(previewPane).toBeHidden();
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
    closeSse();
  }
});
