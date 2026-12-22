import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter } from './usage-meter.js';
import type { AttachmentAnalysisInput, AttachmentAnalysisResult } from './media-analysis.js';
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
  const auth = new InferenceAuth({ audience: 'http://localhost:5173' });
  const app = createApp({
    auth,
    origin: 'http://localhost:5173',
    attachmentAnalyzer: analyze ? { analyze } : undefined,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function browser() {
    let cookie = '';
    const keys = generateKeyPairSync('ed25519');
    const delegateDid =
      'did:jwk:' + Buffer.from(JSON.stringify(keys.publicKey.export({ format: 'jwk' }))).toString('base64url');
    const account = await syntheticAccountGrant(delegateDid);
    const request = async (path: string, body?: unknown) => {
      const response = await fetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const set = response.headers.getSetCookie().find(value => value.startsWith('enbox_inference_v2='));
      if (set) cookie = set.split(';')[0];
      return response;
    };
    const login = async () => {
      const challenge = await (await request('/api/auth/challenge', {})).json();
      const proof = await syntheticAccountProof(challenge, delegateDid, account, async data =>
        sign(null, data, keys.privateKey),
      );
      assert.equal((await request('/api/auth/session', proof)).status, 200);
    };
    return { request, login, owner: account.ownerDid };
  }
  return {
    app,
    browser,
    close: async () => {
      app.locals.closeInference();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    },
  };
}
async function until(condition: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Test operation did not start.');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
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
    await until(() => releases.length === 1);
    assert.equal((await a.request('/api/inference/attachment', input)).status, 409);
    const second = b.request('/api/inference/attachment', input);
    await until(() => releases.length === 2);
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
