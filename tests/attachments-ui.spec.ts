import { test, expect, type Page } from '@playwright/test';
import { mockBrowserData } from './browser-data-mock';
import { mockBackgroundApi } from './background-api-mock';
import { ATTACHMENT_PROTOCOL_URI } from '@briand/shared/attachment-protocol';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
async function fixture(page: Page, options: { loseFirstUpload?: boolean; connected?: boolean } = {}) {
  await mockBrowserData(page, { connected: options.connected });
  let allowed = false,
    lost = false;
  const files = new Map<string, any>();
  const records: Record<string, any[]> = { conversation: [], message: [], memory: [], run: [], trace: [] };
  const requests: { path: string; body: any; method: string }[] = [];
  await page.route('**/src/attachment-store.ts*', route => {
    if (new URL(route.request().url()).searchParams.has('attachmentFixtureActual')) return route.fallback();
    return route.fulfill({
      contentType: 'application/javascript',
      body: `
import {browserData} from '/src/enbox-client.ts';
import {inspectAttachmentMimeType} from '/src/attachment-store.ts?attachmentFixtureActual=1';
export {inspectAttachmentMimeType};
async function q(path,body,method){const response=await fetch('/__attachment-test'+path,{method:method||(body===undefined?'GET':'POST'),headers:{'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});const value=await response.json();if(!response.ok)throw new Error(value.error);return value;}
export const browserAttachments={
 authorized:async owner=>{await browserData.localAccess(owner);return(await q('/access')).allowed;},
 ensureAccess:async owner=>{await browserData.localAccess(owner);await q('/enable',{});},
 saveDraft:async(owner,uploadId,file,options={})=>{await browserData.localAccess(owner);options.signal?.throwIfAborted();options.onProgress?.({stage:'saving'});const mimeType=await inspectAttachmentMimeType(file,file.name);const bytes=new Uint8Array(await file.arrayBuffer());let text='';for(let offset=0;offset<bytes.length;offset+=8192)text+=String.fromCharCode(...bytes.slice(offset,offset+8192));const value=await q('/files',{uploadId,filename:file.name,mimeType,size:file.size,data:btoa(text)});options.onProgress?.({stage:'saved'});return value.ref;},
 read:async(owner,recordId,signal)=>{await browserData.localAccess(owner);const value=await q('/files/'+recordId);signal?.throwIfAborted();await browserData.localAccess(owner);const bytes=Uint8Array.from(atob(value.data),c=>c.charCodeAt(0));const blob=new Blob([bytes],{type:value.ref.mimeType});const mimeType=await inspectAttachmentMimeType(blob,value.ref.filename);return{filename:value.ref.filename,mimeType,blob:blob.slice(0,blob.size,mimeType)};},
 removeDraft:async(owner,uploadId)=>{await browserData.localAccess(owner);await q('/drafts/'+uploadId,undefined,'DELETE');},remove:async()=>{},
};`,
    });
  });
  await page.route(
    url =>
      url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/__dwn-test/') ||
      url.pathname.startsWith('/__attachment-test/'),
    async route => {
      const request = route.request(),
        path = new URL(request.url()).pathname,
        body = request.postDataJSON(),
        method = request.method();
      requests.push({ path, body, method });
      const json = (data: unknown, status = 200) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (path === '/api/status')
        return json({
          authenticated: true,
          principal: 'did:jwk:browser-delegate',
          ownerDid: 'did:jwk:user',
          expiresAt: '2099-01-01T00:00:00Z',
          inferenceReady: true,
        });
      if (path === '/api/fleet/proposals') return json({ proposals: [] });
      if (path === '/api/connectors') return json({ connectors: [], serverProposals: [], preparedDrafts: [] });
      if (path === '/__attachment-test/access') return json({ allowed });
      if (path === '/__attachment-test/enable') {
        allowed = true;
        return json({ ok: true });
      }
      if (path === '/__attachment-test/files' && method === 'POST') {
        let file = files.get(body.uploadId);
        if (!file) {
          file = {
            data: body.data,
            ref: {
              recordId: 'file-' + (files.size + 1),
              filename: body.filename,
              mimeType: body.mimeType,
              size: body.size,
              pendingSync: true,
              url: 'javascript:alert(1)',
              data: 'must-not-persist',
            },
          };
          files.set(body.uploadId, file);
        }
        if (options.loseFirstUpload && !lost) {
          lost = true;
          return json({ error: 'The upload reply was lost. Retry the same file.' }, 503);
        }
        return json(file);
      }
      if (path.startsWith('/__attachment-test/files/')) {
        const file = [...files.values()].find(file => file.ref.recordId === path.split('/').pop());
        return file ? json(file) : json({ error: 'File not found' }, 404);
      }
      if (path.startsWith('/__attachment-test/drafts/')) {
        files.delete(path.split('/').pop()!);
        return json({ ok: true });
      }
      if (path === '/__dwn-test/sync') return json({ remaining: 0 });
      if (path === '/__dwn-test/wallet/connect') {
        allowed ||= body.modules.includes(ATTACHMENT_PROTOCOL_URI);
        return json({ ok: true });
      }
      if (path === '/__dwn-test/conversations') return json({ conversations: records.conversation });
      if (path === '/__dwn-test/memories') return json({ memories: records.memory });
      if (path === '/__dwn-test/protocols') return json({ protocols: [] });
      const recordPath = /^\/__dwn-test\/records\/([^/]+)(?:\/([^/]+))?$/.exec(path);
      if (recordPath) {
        const [, type, id] = recordPath;
        const collection = records[type];
        if (method === 'GET') return json({ records: collection });
        if (method === 'POST') {
          const record = { ...body.data, id: type + '-' + (collection.length + 1) };
          collection.push(record);
          return json({ record });
        }
        if (method === 'PATCH') {
          const record = collection.find(item => item.id === id);
          Object.assign(record, body.changes);
          return json({ record });
        }
      }
      const history = /^\/__dwn-test\/conversations\/([^/]+)\/(messages|runs)$/.exec(path);
      if (history) {
        const [, id, kind] = history;
        return json({
          [kind]: records[kind === 'messages' ? 'message' : 'run'].filter(item => item.conversationId === id),
        });
      }
      if (path === '/api/inference/memory')
        return json({ content: '{"memories":[]}', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } });
      if (path === '/api/inference/attachment')
        return json({
          status: 'ready',
          text: 'The image contains a small shape.',
          coverage: 'One image was inspected; fine details may be omitted.',
          model: 'test/media',
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
        });
      if (path === '/api/inference') {
        const result = {
          content: 'I reviewed the available attachment context.',
          model: 'test/model',
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
          reasoningDetails: [],
          subagents: [],
          toolRuns: [],
          actions: [],
          generationIds: [],
          durationMs: 1,
          finishReason: 'stop',
        };
        return route.fulfill({
          contentType: 'application/x-ndjson',
          body:
            JSON.stringify({ type: 'delta', content: result.content }) +
            '\n' +
            JSON.stringify({ type: 'done', result }) +
            '\n',
        });
      }
      return json({ error: 'Unexpected endpoint ' + path }, 500);
    },
  );
  await mockBackgroundApi(page, records, {
    requests,
    answer: 'I reviewed the available attachment context.',
    attachments: (refs, text) =>
      refs.map(ref => {
        const file = [...files.values()].find(file => file.ref.recordId === ref.recordId);
        const analysis =
          ref.mimeType === 'text/plain'
            ? { status: 'ready', text: Buffer.from(file.data, 'base64').toString('utf8') }
            : text.length > 8000
              ? { status: 'failed', coverage: 'Use 8,000 characters or fewer for attachment analysis.' }
              : ref.mimeType.startsWith('image/')
                ? { status: 'ready', text: 'The image contains a small shape.' }
                : { status: 'unsupported' };
        return { ...ref, analysis };
      }),
  });
  await page.route('**/api/background/session*', route =>
    route.fulfill({ json: { ready: true, modules: allowed ? [ATTACHMENT_PROTOCOL_URI] : [] } }),
  );
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: allowed } }));
  return { files, records, requests };
}
async function enable(page: Page) {
  await page.getByRole('button', { name: 'Enable attachments', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
}
async function openNavigation(page: Page) {
  await page.locator('.app-shell').waitFor();
  const menu = page.getByRole('button', { name: 'Open navigation', exact: true });
  if (await menu.isVisible()) await menu.click();
}

test('sends a file-only message after explicit access and keeps bounded untrusted text with durable refs', async ({
  page,
}) => {
  const mock = await fixture(page);
  await page.goto('/');
  await page
    .getByLabel('Choose attachments', { exact: true })
    .setInputFiles({ name: 'totals.txt', mimeType: 'text/plain', buffer: Buffer.from('Quarterly total: 42') });
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
  await enable(page);
  await expect(page.getByRole('list', { name: 'Selected attachments' })).toContainText('totals.txt');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('reviewed the available attachment context');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  const user = mock.records.message.find(item => item.role === 'user');
  expect(user.content).toBe('');
  expect(user.attachments[0]).toMatchObject({
    recordId: 'file-1',
    filename: 'totals.txt',
    analysis: { status: 'ready', text: 'Quarterly total: 42' },
  });
  expect(user.attachments[0]).not.toHaveProperty('data');
  expect(user.attachments[0]).not.toHaveProperty('url');
  expect(user.attachments[0]).not.toHaveProperty('pendingSync');
  const submitted = mock.requests.find(item => item.path === '/api/background/jobs' && item.method === 'POST')!.body;
  expect(submitted.kind).toBe('assistant.turn');
  expect(submitted.input.attachments[0]).toMatchObject({ recordId: 'file-1', filename: 'totals.txt' });
  expect(submitted.input.attachments[0]).not.toHaveProperty('data');
  expect(submitted.input.attachments[0]).not.toHaveProperty('url');
  expect(
    mock.requests.filter(item => item.path === '/api/inference/attachment' || item.path === '/api/inference/memory'),
  ).toHaveLength(0);
  expect(mock.requests.filter(item => item.path === '/__attachment-test/enable')).toHaveLength(1);
  expect(
    mock.requests.findIndex(item => item.path === '/__attachment-test/files' && item.method === 'POST'),
  ).toBeLessThan(mock.requests.findIndex(item => item.path === '/api/background/jobs' && item.method === 'POST'));
  await page.reload();
  await openNavigation(page);
  await page.getByRole('button', { name: 'totals.txt', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Message attachments' })).toContainText('totals.txt');
  await expect(page.locator('.message-user')).not.toContainText('No response was saved');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download totals.txt', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('totals.txt');
});

test('accepts pasted images and dropped files without executing HTML, and submits only durable file references for cloud analysis', async ({
  page,
}) => {
  const mock = await fixture(page);
  await page.goto('/');
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('What is in this image?');
  await page.evaluate(png => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([Uint8Array.from(atob(png), char => char.charCodeAt(0))], 'pasted.png', { type: 'image/png' }),
    );
    document
      .querySelector('textarea')!
      .dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, png);
  await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(['<html><script>window.ATTACHMENT_EXECUTED=true</script></html>'], 'page.html', { type: 'text/html' }),
    );
    document
      .querySelector('main')!
      .dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole('list', { name: 'Selected attachments' }).locator('li')).toHaveCount(2);
  await enable(page);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('reviewed the available attachment context');
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeVisible();
  expect(mock.requests.filter(item => item.path === '/api/inference/attachment')).toHaveLength(0);
  const submitted = mock.requests.find(item => item.path === '/api/background/jobs' && item.method === 'POST')!.body;
  expect(submitted.input.text).toBe('What is in this image?');
  expect(submitted.input.attachments).toHaveLength(2);
  await expect(page.getByRole('button', { name: 'Preview page.html', exact: true })).toHaveCount(0);
  await expect(page.locator('.message-attachments iframe,.message-attachments object')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).ATTACHMENT_EXECUTED)).toBeUndefined();
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download page.html', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('page.html');
  expect(await page.evaluate(() => (window as any).ATTACHMENT_EXECUTED)).toBeUndefined();
  await page.getByRole('button', { name: 'Preview pasted.png', exact: true }).click();
  await expect(page.getByRole('img', { name: 'pasted.png', exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(mock.requests.some(item => item.path === '/api/inference/memory')).toBe(false);
  await page.evaluate(() => {
    const original = URL.revokeObjectURL.bind(URL);
    (window as any).revokedAttachmentUrls = [];
    URL.revokeObjectURL = url => {
      (window as any).revokedAttachmentUrls.push(url);
      original(url);
    };
  });
  await page.evaluate(async () => {
    const path = '/src/enbox-client.ts';
    const { browserData } = await import(path);
    browserData.getSnapshot().connection = 'revoked';
    await browserData.flushPending();
  });
  await expect(page.getByRole('img', { name: 'pasted.png', exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).revokedAttachmentUrls.length)).toBeGreaterThan(0);
});

test('keeps unsent files and the stable upload ID when a saved upload reply is lost', async ({ page }) => {
  const mock = await fixture(page, { loseFirstUpload: true });
  await page.goto('/');
  await page
    .getByLabel('Choose attachments', { exact: true })
    .setInputFiles({ name: 'retry.txt', mimeType: 'text/plain', buffer: Buffer.from('Retry data') });
  await enable(page);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('list', { name: 'Selected attachments' })).toContainText('retry.txt');
  await expect(page.getByRole('list', { name: 'Selected attachments' }).getByRole('alert')).toContainText(
    'upload reply was lost',
  );
  expect(mock.records.message).toHaveLength(0);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('reviewed the available attachment context');
  const uploads = mock.requests.filter(item => item.path === '/__attachment-test/files' && item.method === 'POST');
  expect(uploads).toHaveLength(2);
  expect(uploads[0].body.uploadId).toBe(uploads[1].body.uploadId);
  expect(mock.files.size).toBe(1);
  expect(mock.records.message.filter(item => item.role === 'user')).toHaveLength(1);
  expect(mock.records.message[0].attachments[0].recordId).toBe('file-1');
});

test('does not silently truncate the user question for paid media analysis', async ({ page }) => {
  const mock = await fixture(page);
  await page.goto('/');
  await page
    .getByLabel('Choose attachments', { exact: true })
    .setInputFiles({ name: 'question.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.getByRole('textbox', { name: 'Message Briand' }).fill('x'.repeat(8001));
  await enable(page);
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.locator('.message-assistant')).toContainText('reviewed the available attachment context');
  expect(mock.requests.filter(item => item.path === '/api/inference/attachment')).toHaveLength(0);
  expect(mock.records.message[0].attachments[0].analysis).toMatchObject({ status: 'failed' });
  await expect(page.getByRole('list', { name: 'Message attachments' })).toContainText('8,000 characters or fewer');
});

test('hides attachment picker until connected, then preserves selected files when enabling attachments', async ({
  page,
}) => {
  const mock = await fixture(page, { connected: false });
  await page.goto('/');
  await expect(page.getByLabel('Choose attachments', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign in with Enbox Wallet', exact: true }).click();
  await page.getByLabel('Choose attachments', { exact: true }).setInputFiles({
    name: 'after-connect.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('A draft after connection'),
  });
  await expect(
    page.getByText('Files are saved in your Enbox Node so Briand can read them in your chats.'),
  ).toBeVisible();
  await expect(page.getByRole('list', { name: 'Selected attachments' })).toContainText('after-connect.txt');
  await enable(page);
  await expect(page.getByRole('button', { name: 'Send message', exact: true })).toBeEnabled();
  await expect(page.getByRole('list', { name: 'Selected attachments' })).toContainText('after-connect.txt');
  expect(
    mock.requests.filter(item => item.path === '/__dwn-test/wallet/connect').map(item => item.body.modules),
  ).toEqual([[]]);
  expect(mock.requests.filter(item => item.path === '/__attachment-test/enable')).toHaveLength(1);
  expect(mock.requests.some(item => item.path === '/api/inference')).toBe(false);
});

test('ReviewRequest validates 0-byte and 16 MiB file limits before wallet access or draft upload and handles clear, replace, approve, and dismiss', async ({
  page,
}) => {
  const mock = await fixture(page);
  const billUri = 'https://enbox.id/modules/bills/v1';
  const filesUri = 'https://enbox.id/modules/files/v1';
  const nowIso = '2026-12-18T12:00:00.000Z';
  const makeReview = (id: string, jobId: string, payee: string) => ({
    id,
    schemaVersion: 1,
    reviewId: id,
    jobId,
    status: 'pending',
    reason: 'Attach your bill receipt.',
    requiredAccess: { [billUri]: 'write' },
    createdAt: nowIso,
    updatedAt: nowIso,
    candidate: {
      id: `cand-${id}`,
      module: billUri,
      path: 'bill',
      operation: 'create',
      data: { payee, state: 'due', amount: { amount: '95', currency: 'USD' } },
      fileRequests: [
        { field: 'receipt', label: `${payee} receipt`, accept: ['application/pdf', 'image/png', 'text/plain'] },
      ],
      evidence: {
        source: 'site',
        sourceId: `msg-${id}`,
        conversationId: `conv-${id}`,
        excerpt: 'Attach your bill receipt.',
      },
      confidence: 0.95,
    },
  });
  const reviewList: any[] = [
    makeReview('rev-file-1', 'job-file-1', 'Solar Co'),
    makeReview('rev-file-2', 'job-file-2', 'Water Co'),
  ];
  const reviewJobs = [
    {
      id: 'job-file-1',
      kind: 'capture.records',
      title: 'Save Solar Co bill',
      status: 'waiting_review',
      stage: 'waiting_review',
      attempts: 1,
      maxAttempts: 3,
      createdAt: nowIso,
      updatedAt: nowIso,
      result: { reviewId: 'rev-file-1', reviewIds: ['rev-file-1'], requiredAccess: { [billUri]: 'write' } },
    },
    {
      id: 'job-file-2',
      kind: 'capture.records',
      title: 'Save Water Co bill',
      status: 'waiting_review',
      stage: 'waiting_review',
      attempts: 1,
      maxAttempts: 3,
      createdAt: nowIso,
      updatedAt: nowIso,
      result: { reviewId: 'rev-file-2', reviewIds: ['rev-file-2'], requiredAccess: { [billUri]: 'write' } },
    },
  ];
  const reviewPosts: any[] = [];
  await page.route('**/api/background/jobs*', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { jobs: reviewJobs, inferenceReady: true } });
    return route.fallback();
  });
  await page.route('**/api/background/reviews*', route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      reviewPosts.push(body);
      for (const decision of body.decisions ?? []) {
        const match = reviewList.find(item => item.reviewId === decision.reviewId);
        if (match) {
          match.status = decision.verdict === 'approved' ? 'committed' : 'dismissed';
          match.updatedAt = new Date().toISOString();
        }
      }
      return route.fulfill({ json: { reviews: reviewList } });
    }
    return route.fulfill({ json: { reviews: reviewList } });
  });
  await page.route('**/api/background/records*', route => {
    if (new URL(route.request().url()).searchParams.get('module') === filesUri) {
      return route.fulfill({ json: { records: [{ id: 'wf-1', data: { name: 'existing-receipt.pdf' } }] } });
    }
    return route.fulfill({ json: { records: [] } });
  });
  await page.route('**/__dwn-test/protocols/**', route => {
    const key = decodeURIComponent(
      new URL(route.request().url()).pathname.slice('/__dwn-test/protocols/'.length),
    ).replace(/\/records$/, '');
    const mod =
      key === filesUri
        ? {
            id: 'files',
            protocol: filesUri,
            definition: { module: filesUri },
            label: 'Files',
            installed: true,
            configured: true,
            access: 'read',
            paths: [{ path: 'file', schema: { type: 'object', additionalProperties: true } }],
          }
        : {
            id: 'bills',
            protocol: billUri,
            definition: { module: billUri },
            label: 'Bills',
            installed: true,
            configured: true,
            access: 'write',
            paths: [{ path: 'bill', schema: { type: 'object', additionalProperties: true } }],
          };
    return route.fulfill({ json: { protocol: mod, records: [] } });
  });
  await page.route('**/api/background/session*', route =>
    route.fulfill({ json: { ready: true, modules: [billUri, filesUri, ATTACHMENT_PROTOCOL_URI] } }),
  );
  await page.route('**/api/background/access?*', route => route.fulfill({ json: { ready: true } }));
  await page.goto('/?view=activity');
  const solarCard = page.locator('.review-request').filter({ hasText: 'Solar Co' }).first();
  const waterCard = page.locator('.review-request').filter({ hasText: 'Water Co' }).first();
  await expect(solarCard).toBeVisible();
  await expect(waterCard).toBeVisible();

  // Dismiss unattached Water Co review without requesting wallet access or enabling attachments.
  const walletConnectBefore = mock.requests.filter(r => r.path === '/__dwn-test/wallet/connect').length;
  await waterCard.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect.poll(() => reviewPosts.length).toBe(1);
  expect(reviewPosts[0].decisions).toEqual([{ reviewId: 'rev-file-2', verdict: 'dismissed' }]);
  expect(mock.requests.filter(r => r.path === '/__attachment-test/enable')).toHaveLength(0);
  expect(mock.requests.filter(r => r.path === '/__dwn-test/wallet/connect')).toHaveLength(walletConnectBefore);

  // Select existing file & clear via select
  const select = solarCard.getByLabel('Solar Co receipt');
  const saveBtn = solarCard.getByRole('button', { name: 'Save', exact: true });
  await expect(select).toBeVisible();
  await expect(saveBtn).toBeDisabled();
  await select.selectOption('wf-1');
  await expect(solarCard.getByText('Attached: existing-receipt.pdf')).toBeVisible();
  await expect(saveBtn).toBeEnabled();
  await select.selectOption('');
  await expect(solarCard.getByText('Attached: existing-receipt.pdf')).toHaveCount(0);
  await expect(saveBtn).toBeDisabled();

  // 0 bytes rejected before wallet access or draft upload
  const fileInput = solarCard.locator('.review-file-requests input[type="file"]');
  await fileInput.setInputFiles({ name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) });
  await expect(solarCard.getByRole('alert')).toContainText('Selected file is empty');
  expect(mock.requests.filter(r => r.path === '/__attachment-test/enable')).toHaveLength(0);
  expect(mock.requests.filter(r => r.path === '/__attachment-test/files')).toHaveLength(0);

  // 16 MiB + 1 byte rejected before wallet access or draft upload
  await fileInput.setInputFiles({
    name: 'too-big.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(16 * 1024 * 1024 + 1, 1),
  });
  await expect(solarCard.getByRole('alert')).toContainText('maximum 16 MiB');
  expect(mock.requests.filter(r => r.path === '/__attachment-test/enable')).toHaveLength(0);
  expect(mock.requests.filter(r => r.path === '/__attachment-test/files')).toHaveLength(0);

  // Exactly 16 MiB accepted
  await fileInput.setInputFiles({
    name: 'exact-16m.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.alloc(16 * 1024 * 1024, 1),
  });
  await expect(solarCard.getByText('Attached: exact-16m.bin')).toBeVisible();
  await expect(saveBtn).toBeEnabled();

  // Replace uploaded file
  await fileInput.setInputFiles({ name: 'replacement.txt', mimeType: 'text/plain', buffer: Buffer.from('receipt v2') });
  await expect(solarCard.getByText('Attached: replacement.txt')).toBeVisible();
  await expect(solarCard.getByText('Attached: exact-16m.bin')).toHaveCount(0);

  // Clear button removes file and disables Save
  await solarCard.getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(solarCard.getByText('Attached: replacement.txt')).toHaveCount(0);
  await expect(saveBtn).toBeDisabled();

  // Select existing file and approve -> sends clean fileLinks without stale cleared keys
  await select.selectOption('wf-1');
  await expect(saveBtn).toBeEnabled();
  await saveBtn.click();
  await expect.poll(() => reviewPosts.length).toBe(2);
  expect(reviewPosts[1].decisions).toHaveLength(1);
  expect(reviewPosts[1].decisions[0]).toMatchObject({
    reviewId: 'rev-file-1',
    verdict: 'approved',
    fileLinks: [{ field: 'receipt', kind: 'file', recordId: 'wf-1' }],
  });
});
