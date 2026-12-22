import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter } from './usage-meter.js';
import type { AttachmentAnalysisInput, AttachmentAnalysisResult } from './media-analysis.js';
import { until } from './test-support/background-workspace-harness.js';
import { createTestAppServer } from './test-support/http-test-harness.js';
const input = {
  filename: 'private-fixture.png',
  mimeType: 'image/png',
  data: 'c3ludGhldGlj',
  question: 'Describe the attached image.',
};
const result: AttachmentAnalysisResult = {
  status: 'ready',
  text: 'A synthetic red square.',
  coverage: 'Synthetic bounded test.',
  model: 'test/media',
  usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
};
async function harness(
  analyze?: (input: AttachmentAnalysisInput, options: { signal: AbortSignal }) => Promise<AttachmentAnalysisResult>,
) {
  const started = await createTestAppServer({
    attachmentAnalyzer: analyze ? { analyze } : undefined,
  });
  const browser = async () => {
    const client = started.browser();
    const account = await client.getAccount();
    return { request: client.request, login: client.login, owner: account.ownerDid };
  };
  return {
    app: started.app,
    browser,
    close: started.close,
  };
}

test('attachment analysis requires verified account auth and exact payload fields before dispatch', async () => {
  let called = 0;
  const h = await harness(async () => {
    called++;
    return result;
  });
  try {
    const browser = await h.browser();
    assert.equal((await browser.request('/api/inference/attachment', input)).status, 401);
    assert.equal(called, 0);
    await browser.login();
    for (const body of [
      { ...input, model: 'attacker/model' },
      { ...input, url: 'http://localhost' },
      { ...input, ownerDid: 'forged' },
      [],
      { ...input, filename: '' },
    ])
      assert.equal((await browser.request('/api/inference/attachment', body)).status, 400);
    assert.equal(called, 0);
    const response = await browser.request('/api/inference/attachment', input);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), result);
    assert.equal(called, 1);
    assert.match(response.headers.get('cache-control') || '', /no-store/);
  } finally {
    await h.close();
  }
});

test('large media input is admitted separately while ordinary inference keeps its small body limit', async () => {
  let length = 0;
  const h = await harness(async body => {
    length = body.data.length;
    return result;
  });
  try {
    const browser = await h.browser();
    await browser.login();
    const data = 'a'.repeat(300000);
    assert.equal((await browser.request('/api/inference/attachment', { ...input, data })).status, 200);
    assert.equal(length, data.length);
    assert.equal(
      (await browser.request('/api/inference', { messages: [{ role: 'user', content: data }] })).status,
      413,
    );
    assert.equal(
      (await browser.request('/api/inference/attachment', { ...input, data: 'a'.repeat(13 * 1024 * 1024) })).status,
      413,
    );
    assert.equal(
      (await browser.request('/api/inference/attachment', input)).status,
      200,
      'Body parser rejection must release its admission slot.',
    );
  } finally {
    await h.close();
  }
});

test('media concurrency is bounded per account and globally before processing bodies', async () => {
  const releases: (() => void)[] = [];
  const h = await harness(async () => {
    await new Promise<void>(resolve => releases.push(resolve));
    return result;
  });
  try {
    const a = await h.browser(),
      b = await h.browser(),
      c = await h.browser();
    await Promise.all([a.login(), b.login(), c.login()]);
    const first = a.request('/api/inference/attachment', input);
    await until(() => releases.length === 1, 'first attachment operation to start', 3000, 5);
    assert.equal((await a.request('/api/inference/attachment', input)).status, 409);
    const second = b.request('/api/inference/attachment', input);
    await until(() => releases.length === 2, 'second attachment operation to start', 3000, 5);
    assert.equal((await c.request('/api/inference/attachment', input)).status, 503);
    for (const release of releases) release();
    assert.equal((await first).status, 200);
    assert.equal((await second).status, 200);
    assert.equal(await h.app.locals.waitForIdle(1000), true);
  } finally {
    for (const release of releases) release();
    await h.close();
  }
});

test('media provider calls inherit the verified account scope without putting file data into usage records', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'synthetic',
    fetch: async () =>
      new Response(
        JSON.stringify({
          id: 'gen-media-http',
          model: 'actual/media',
          usage: {
            prompt_tokens: 50,
            completion_tokens: 10,
            prompt_tokens_details: { image_tokens: 40 },
            cost: 0.0001,
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
  });
  const h = await harness(async body => {
    const response = await meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'test/media', messages: [{ role: 'user', content: body.data }] }),
    });
    await response.json();
    return result;
  });
  try {
    const browser = await h.browser();
    await browser.login();
    assert.equal((await browser.request('/api/inference/attachment', input)).status, 200);
    const rows = ledger.list(browser.owner).entries;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].purpose, 'media');
    assert.equal((rows[0].usage?.prompt_tokens_details as any).image_tokens, 40);
    assert.equal(JSON.stringify(rows).includes(input.filename), false);
    assert.equal(JSON.stringify(rows).includes(input.data), false);
  } finally {
    await h.close();
    await meter.close();
    ledger.close();
  }
});
