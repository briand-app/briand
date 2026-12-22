import test from 'node:test';
import assert from 'node:assert/strict';
import { DidJwk, type BearerDid } from '@enbox/dids';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter } from './usage-meter.js';
import type { InferenceProvider } from './inference.js';
import { generateResult, inferenceResult } from './test-support/background-workspace-harness.js';
import { createTestAppServer } from './test-support/http-test-harness.js';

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
      return inferenceResult('Safe reply', { model: 'requested/model', usage: zero });
    },
    async generate() {
      await recorded('memory');
      return generateResult('{"memories":[]}', { usage: zero });
    },
  };
  const started = await createTestAppServer({ inference: provider, usageLedger: ledger });
  const browser = async (owner?: BearerDid) => {
    const client = started.browser({ owner });
    const account = await client.getAccount();
    return { owner: account.owner, accountId: account.ownerDid, request: client.request, login: client.login };
  };
  return {
    ledger,
    browser,
    dispatches: () => dispatched,
    close: async () => {
      await started.close();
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
