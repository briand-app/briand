import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { DidJwk, type BearerDid } from '@enbox/dids';
import { createApp } from './app.js';
import { InferenceAuth } from './inference-auth.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter } from './usage-meter.js';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import type { InferenceProvider, InferenceResult } from './inference.js';

async function harness() {
  const ledger = new UsageLedger({ path: ':memory:' });
  let dispatched = 0;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'synthetic',
    fetch: async (_url, init) => {
      assert.equal(new Headers(init?.headers).has('x-enbox-usage-purpose'), false);
      dispatched++;
      return new Response(
        '{"id":"gen-usage-api-' +
          dispatched +
          '","model":"actual/model","provider":"Test provider","choices":[{"finish_reason":"stop","message":{"content":"DO_NOT_STORE_REPLY"}}],"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120,"prompt_tokens_details":{"cached_tokens":60,"cache_write_tokens":5},"completion_tokens_details":{"reasoning_tokens":7},"cost":0.000000000000000123456789}}',
        { headers: { 'Content-Type': 'application/json' } },
      );
    },
  });
  const zero = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  const recorded = async (purpose: string) => {
    const response = await meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { 'x-enbox-usage-purpose': purpose },
      body: JSON.stringify({
        model: 'requested/model',
        stream: false,
        messages: [{ role: 'user', content: 'DO_NOT_STORE_PROMPT' }],
      }),
    });
    await response.text();
  };
  const provider: InferenceProvider = {
    model: 'requested/model',
    async run() {
      await Promise.all(['answer', 'specialist', 'safety', 'web-search'].map(recorded));
      return {
        content: 'Safe reply',
        model: 'requested/model',
        usage: zero,
        reasoningDetails: [],
        subagents: [],
        toolRuns: [],
        actions: [],
        durationMs: 1,
        generationIds: [],
        finishReason: 'stop',
      } satisfies InferenceResult;
    },
    async generate() {
      await recorded('memory');
      return { content: '{"memories":[]}', reasoningDetails: [], usage: zero, finishReason: 'stop' };
    },
  };
  const auth = new InferenceAuth({ audience: 'http://localhost:5173' });
  const app = createApp({ auth, inference: provider, usageLedger: ledger, origin: 'http://localhost:5173' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  async function browser(owner?: BearerDid) {
    let cookie = '';
    const keys = generateKeyPairSync('ed25519');
    const delegate =
      'did:jwk:' + Buffer.from(JSON.stringify(keys.publicKey.export({ format: 'jwk' }))).toString('base64url');
    const account = await syntheticAccountGrant(delegate, { owner });
    const request = async (path: string, body?: unknown) => {
      const response = await fetch(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { origin: 'http://localhost:5173', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const updated = response.headers.getSetCookie().find(value => value.startsWith('enbox_inference_v2='));
      if (updated) cookie = updated.split(';')[0];
      return response;
    };
    const login = async () => {
      const challenge = await (await request('/api/auth/challenge', {})).json();
      const response = await request(
        '/api/auth/session',
        await syntheticAccountProof(challenge, delegate, account, async bytes => sign(null, bytes, keys.privateKey)),
      );
      assert.equal(response.status, 200);
    };
    return { owner: account.owner, accountId: account.ownerDid, request, login };
  }
  return {
    ledger,
    browser,
    dispatches: () => dispatched,
    close: async () => {
      app.locals.closeInference();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
      await meter.close();
      ledger.close();
    },
  };
}

test('usage is measured from individual provider calls with verified owner scope across browser delegates', async () => {
  const h = await harness();
  try {
    const owner = await DidJwk.create();
    const first = await h.browser(owner),
      second = await h.browser(owner),
      other = await h.browser();
    assert.equal((await first.request('/api/usage')).status, 401);
    await first.login();
    await second.login();
    await other.login();
    const stream = await first.request('/api/inference', {
      messages: [{ role: 'user', content: 'A synthetic request.' }],
      memories: [],
    });
    assert.equal(stream.status, 200);
    await stream.text();
    const memory = await second.request('/api/inference/memory', {
      userMessage: 'A synthetic preference.',
      assistantMessage: 'Acknowledged.',
      existing: [],
    });
    assert.equal(memory.status, 200);
    await memory.text();
    const response = await second.request('/api/usage');
    assert.equal(response.status, 200);
    const own = await response.json();
    assert.equal(own.accountId, first.accountId);
    assert.equal(own.trackingOnly, true);
    assert.equal(own.entries.length, 1);
    assert.equal(own.summary.inputTokens.total, '100');
    assert.equal(own.summary.outputTokens.total, '20');
    assert.equal(own.entries[0].actualModel, 'actual/model');
    assert.equal(own.entries[0].requestedModel, 'requested/model');
    assert.equal(JSON.stringify(own).includes('DO_NOT_STORE'), false);
    assert.equal(JSON.stringify(own).includes('safety'), false);
    assert.equal(JSON.stringify(own).includes('cost'), false);
    assert.equal(JSON.stringify(own).includes('cached'), false);
    const admin = h.ledger.summary(first.accountId);
    assert.equal(admin.attempts, 5);
    assert.equal(admin.inputTokens.total, '500');
    assert.equal(admin.cachedInputTokens.total, '300');
    assert.equal(admin.providerReportedCost.total, '0.000000000000000617283945');
    const separate = await (await other.request('/api/usage')).json();
    assert.deepEqual(separate.summary.inputTokens.total, null);
    assert.deepEqual(separate.entries, []);
    assert.equal(h.dispatches(), 5);
  } finally {
    await h.close();
  }
});

test('usage queries cannot select other owners, mutate prices or escape bounded pagination/date ranges', async () => {
  const h = await harness();
  try {
    const browser = await h.browser();
    await browser.login();
    for (const suffix of [
      '?accountId=someone-else',
      '?limit=1000',
      '?limit=NaN',
      '?cursor=1%20OR%201',
      '?from=invalid',
      '?from=2020-01-01&to=2026-01-01',
      '?from=2026-01-02&to=2026-01-01',
    ])
      assert.equal((await browser.request('/api/usage' + suffix)).status, 400);
    assert.equal((await browser.request('/api/usage', { limits: { daily: 100 }, prices: { model: 1 } })).status, 404);
    assert.equal(h.dispatches(), 0);
  } finally {
    await h.close();
  }
});
