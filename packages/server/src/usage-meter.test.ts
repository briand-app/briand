import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenRouterClient } from './inference.js';
import { SafetyClassifier } from './safety-classifier.js';
import { UsageLedger } from './usage-ledger.js';
import { UsageMeter, withUsageScope, type UsageLedgerSink } from './usage-meter.js';
import { OpenRouterWebSearch } from './web-search.js';

const accountId = 'did:example:meter-owner';
const scope = { accountId, operationId: 'operation-1', purpose: 'answer' as const };
const request = (stream = false) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: 'requested-model',
    stream,
    messages: [{ role: 'user', content: 'PRIVATE_REQUEST_TEXT' }],
  }),
});
const json = (body: string, headers: Record<string, string> = {}, status = 200) =>
  new Response(body, { status, headers: { 'Content-Type': 'application/json', ...headers } });
const sse = (events: string[], headers: Record<string, string> = {}) => {
  const body = events.map(event => `data: ${event}\r\n\r\n`).join('');
  const bytes = new TextEncoder().encode(body);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream', ...headers } },
  );
};
const usage =
  '"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"cost":0.000123,"arbitrary_note":"PRIVATE_PROVIDER_TEXT"}';
const entries = (ledger: UsageLedger) => ledger.list(accountId, { limit: 100 }).entries;

test('nonstream observations store micro-USD cost and token counts without private content', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  let sent: RequestInit | undefined;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async (_input, init) => {
      sent = init;
      return json(
        `{"id":"gen-json","model":"actual-model","provider":"Groq","choices":[{"message":{"content":"PRIVATE_RESPONSE_TEXT"},"finish_reason":"stop"}],${usage}}`,
      );
    }) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      const response = await meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
        ...request(),
        headers: { 'x-enbox-usage-purpose': 'web-search' },
      });
      assert.match(await response.text(), /PRIVATE_RESPONSE_TEXT/);
    });
    await meter.drain();
    const row = entries(ledger)[0];
    assert.equal(row.purpose, 'web-search');
    assert.equal(row.provider, 'openrouter');
    assert.equal(row.actualModel, 'actual-model');
    assert.equal(row.costMicros, 123);
    assert.equal(row.reportedCostDecimal, '0.000123');
    assert.equal(row.inputTokens, 10);
    assert.equal(row.outputTokens, 5);
    assert.equal(new Headers(sent?.headers).get('x-enbox-usage-purpose'), null);
    assert.ok(!JSON.stringify(row).includes('PRIVATE_'));
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('stream final usage after finish_reason and error-frame accounting are observed before application parsing', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async () =>
      sse(
        [
          '{"id":"gen-stream","model":"routed-model","choices":[{"delta":{"content":"PRIVATE_STREAM 🐕"},"finish_reason":"stop"}]}',
          `{"id":"gen-stream","error":{"message":"PRIVATE_FAILURE"},${usage}}`,
          '[DONE]',
        ],
        { 'X-Generation-Id': 'gen-stream' },
      )) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      await (await meter.fetch('https://openrouter.ai/api/v1/chat/completions', request(true))).text();
    });
    const row = entries(ledger)[0];
    assert.equal(row.status, 'failed');
    assert.equal(row.generationId, 'gen-stream');
    assert.equal(row.outputTokens, 5);
    assert.equal(row.costMicros, 123);
    assert.equal(row.reportedCostDecimal, '0.000123');
    assert.ok(!JSON.stringify(row).includes('PRIVATE_'));
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('actual inference client cancellation after usage and DONE completes accounting before socket EOF', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  let cancelled = false;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `data: {"id":"gen-done_with_underscore","model":"actual","choices":[{"delta":{"content":"Valid answer."},"finish_reason":"stop"}]}\n\ndata: {"id":"gen-done_with_underscore",${usage}}\n\ndata: [DONE]\n\n`,
              ),
            );
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream', 'X-Generation-Id': 'gen-done_with_underscore' } },
      )) as typeof fetch,
  });
  try {
    const client = new OpenRouterClient({ apiKey: 'test', model: 'test', fetch: meter.fetch });
    const result = await withUsageScope(scope, () => client.run({ messages: [{ role: 'user', content: 'Hello' }] }));
    await meter.drain();
    assert.equal(result.content, 'Valid answer.');
    assert.equal(cancelled, true);
    const row = entries(ledger)[0];
    assert.equal(row.status, 'completed');
    assert.equal(row.generationId, 'gen-done_with_underscore');
    assert.equal(row.inputTokens, 10);
    assert.equal(row.reportedCostDecimal, '0.000123');
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('actual inference client drains delayed bounded JSON error accounting without exposing the provider body', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const id = `gen-${'long_identifier_'.repeat(12)}`;
  let attempt = 0;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async () => {
      const attemptId = ++attempt === 1 ? id : `${id}-retry`;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":'));
            setTimeout(() => {
              controller.enqueue(
                new TextEncoder().encode(`{"message":"PRIVATE_ERROR_PAYLOAD"},"id":"${attemptId}",${usage}}`),
              );
              controller.close();
            }, 20);
          },
        }),
        { status: 502, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch,
  });
  try {
    const client = new OpenRouterClient({ apiKey: 'test', model: 'test', fetch: meter.fetch, retryDelayMs: 0 });
    await assert.rejects(
      withUsageScope(scope, () => client.run({ messages: [{ role: 'user', content: 'Hello' }] })),
      (error: any) => {
        assert.ok(!error.message.includes('PRIVATE_ERROR_PAYLOAD'));
        return true;
      },
    );
    await meter.drain();
    const rows = entries(ledger);
    assert.equal(rows.length, 2);
    for (const [row, expectedId] of [
      [rows[1], id],
      [rows[0], `${id}-retry`],
    ] as const) {
      assert.equal(row.status, 'failed');
      assert.equal(row.generationId, expectedId);
      assert.equal(row.inputTokens, 10);
      assert.equal(row.reportedCostDecimal, '0.000123');
      assert.ok(!JSON.stringify(row).includes('PRIVATE_ERROR_PAYLOAD'));
    }
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('JSON errors from streaming requests preserve usage, and conflicting generation IDs never replace the header ID', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async () =>
      json(
        `{"id":"gen-conflicting","error":{"message":"PRIVATE_FAILURE"},${usage}}`,
        { 'X-Generation-Id': 'gen-authoritative' },
        502,
      )) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      await (await meter.fetch('https://openrouter.ai/api/v1/chat/completions', request(true))).json();
    });
    const row = entries(ledger)[0];
    assert.equal(row.generationId, 'gen-authoritative');
    assert.equal(row.status, 'unknown');
    assert.equal(row.inputTokens, 10);
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('aborting after headers retains generation identity with unknown cost rather than zero', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const abort = new AbortController();
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"id":"gen-aborted","choices":[{"delta":{"content":"PRIVATE"}}]}\n\n'),
            );
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream', 'X-Generation-Id': 'gen-aborted' } },
      )) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      const response = await meter.fetch('https://openrouter.ai/api/v1/chat/completions', {
        ...request(true),
        signal: abort.signal,
      });
      const reader = response.body!.getReader();
      await reader.read();
      abort.abort();
      await assert.rejects(reader.read());
    });
    await meter.drain();
    const row = entries(ledger)[0];
    assert.equal(row.status, 'cancelled');
    assert.equal(row.generationId, 'gen-aborted');
    assert.equal(row.costMicros, null);
    assert.equal(row.reportedCostDecimal, null);
    assert.equal(ledger.listUnpricedGenerations().length, 1);
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('generation cost fetch updates unpriced rows once settled and waits while provisional', async () => {
  let now = Date.parse('2026-11-05T10:00:00Z');
  let gets = 0;
  const ledger = new UsageLedger({ path: ':memory:', now: () => new Date(now).toISOString() });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    now: () => now,
    fetch: (async (input, init) => {
      if (init?.method !== 'GET') return json('{"id":"gen-reconcile","model":"actual"}');
      assert.match(String(input), /\/generation\?id=gen-reconcile$/);
      gets++;
      return json(
        gets === 1
          ? '{"data":{"id":"gen-reconcile","total_cost":0,"finish_reason":null,"generation_time":null,"cancelled":true}}'
          : '{"data":{"id":"gen-reconcile","total_cost":0.00125,"finish_reason":"stop","generation_time":240,"model":"actual","native_tokens_prompt":21,"native_tokens_completion":8,"prompt":"PRIVATE_PROMPT"}}',
      );
    }) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      await (await meter.fetch('https://openrouter.ai/api/v1/chat/completions', request())).text();
    });
    const original = entries(ledger)[0].id;
    await meter.reconcileOnce();
    assert.equal(entries(ledger)[0].costMicros, null);
    now += 20_000;
    await meter.reconcileOnce();
    const row = entries(ledger)[0];
    assert.equal(entries(ledger).length, 1);
    assert.equal(row.id, original);
    assert.equal(row.costMicros, 1_250);
    assert.equal(row.reportedCostDecimal, '0.00125');
    assert.equal(row.inputTokens, 21);
    assert.equal(row.outputTokens, 8);
    assert.ok(!JSON.stringify(row).includes('PRIVATE_PROMPT'));
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('oversized SSE content frames cannot hide a later accounting frame', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async () =>
      sse(
        [
          JSON.stringify({ choices: [{ delta: { content: 'PRIVATE'.repeat(50_000) } }] }),
          `{"id":"gen-large",${usage}}`,
          '[DONE]',
        ],
        { 'X-Generation-Id': 'gen-large' },
      )) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      await (await meter.fetch('https://openrouter.ai/api/v1/chat/completions', request(true))).text();
    });
    assert.equal(entries(ledger)[0].inputTokens, 10);
    assert.ok(!JSON.stringify(entries(ledger)).includes('PRIVATE'));
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('durable begin is required before dispatch and shutdown is bounded even when a transport ignores abort', async () => {
  let calls = 0;
  const failing = new UsageMeter({
    ledger: {
      begin() {
        throw new Error('disk unavailable');
      },
    } as unknown as UsageLedgerSink,
    apiKey: 'test',
    fetch: (async () => {
      calls++;
      return json('{}');
    }) as typeof fetch,
  });
  await assert.rejects(
    withUsageScope(scope, () => failing.fetch('https://openrouter.ai/api/v1/chat/completions', request())),
    /disk unavailable/,
  );
  assert.equal(calls, 0);
  await failing.close();

  const ledger = new UsageLedger({ path: ':memory:' });
  let resolve!: (response: Response) => void;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    closeTimeoutMs: 10,
    fetch: (async () =>
      new Promise<Response>(done => {
        resolve = done;
      })) as typeof fetch,
  });
  const pending = withUsageScope(scope, () => meter.fetch('https://openrouter.ai/api/v1/chat/completions', request()));
  await meter.close();
  assert.equal(entries(ledger)[0].status, 'unknown');
  assert.equal(entries(ledger)[0].reportedCostDecimal, null);
  ledger.close();
  resolve(json(`{"id":"gen-late",${usage}}`));
  const late = await pending;
  await assert.rejects(late.text());
});

test('answering, memory, safety and isolated search use one accounting boundary', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  let calls = 0;
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    fetch: (async (_input, init) => {
      calls++;
      assert.equal(new Headers(init?.headers).get('x-enbox-usage-purpose'), null);
      assert.equal(new Headers(init?.headers).get('x-enbox-usage-stage'), null);
      const body = JSON.parse(String(init?.body));
      const id = `gen-purpose-${calls}`;
      if (body.stream)
        return sse([
          JSON.stringify({
            id,
            model: body.model,
            choices: [{ delta: { content: 'Answer.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.001 },
          }),
          '[DONE]',
        ]);
      if (body.response_format || body.model === 'openai/gpt-oss-safeguard-20b')
        return json(
          JSON.stringify({
            id,
            model: body.model,
            choices: [{ message: { content: '{"allowed":true,"categories":[]}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.001 },
          }),
        );
      return json(
        JSON.stringify({
          id,
          model: body.model,
          choices: [
            {
              message: {
                annotations: [
                  {
                    type: 'url_citation',
                    url_citation: {
                      url: 'https://example.com/source',
                      title: 'Public source',
                      content: 'Public excerpt',
                    },
                  },
                ],
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, cost: 0.0071 },
        }),
      );
    }) as typeof fetch,
  });
  try {
    await withUsageScope(scope, async () => {
      const client = new OpenRouterClient({ apiKey: 'test', model: 'answer-model', fetch: meter.fetch });
      await client.run({ messages: [{ role: 'user', content: 'Test' }] });
      await client.generate({ system: 'Memory task', prompt: 'Test' });
      await new SafetyClassifier({ apiKey: 'test', fetch: meter.fetch }).check({ stage: 'input', content: 'Test' });
      const web = new OpenRouterWebSearch({ apiKey: 'test', model: 'answer-model', fetch: meter.fetch }).createTool();
      const context = { signal: new AbortController().signal, callId: 'web' };
      await web.execute({ query: 'public subject' }, context);
      await web.execute({ query: 'public subject' }, context);
    });
    assert.equal(calls, 4);
    assert.deepEqual(
      entries(ledger)
        .map(row => row.purpose)
        .sort(),
      ['answer', 'memory', 'safety', 'web-search'],
    );
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('oversized non-SSE JSON responses preserve generation id, model, and reported usage cost', async () => {
  const ledger = new UsageLedger({ path: ':memory:' });
  const bigBase64 = 'A'.repeat(1_300_000);
  const bigPayload = `{"id":"gen-img-oversized","model":"google/gemini-3.1-flash-image","provider":"Google","choices":[{"finish_reason":"stop","message":{"role":"assistant","images":[{"type":"image_url","image_url":{"url":"data:image/png;base64,${bigBase64}"}}]}}],${usage}}`;
  const meter = new UsageMeter({ ledger, apiKey: 'test', fetch: (async () => json(bigPayload)) as typeof fetch });
  try {
    await withUsageScope({ accountId, operationId: 'oversized-json-op', purpose: 'media' }, async () => {
      const res = await meter.fetch('https://openrouter.ai/api/v1/chat/completions', request());
      await res.text();
    });
    await meter.drain();
    const row = entries(ledger)[0];
    assert.equal(row.status, 'completed');
    assert.equal(row.generationId, 'gen-img-oversized');
    assert.equal(row.actualModel, 'google/gemini-3.1-flash-image');
    assert.equal(row.inputTokens, 10);
    assert.equal(row.outputTokens, 5);
    assert.equal(row.costMicros, 123);
    assert.equal(row.reportedCostDecimal, '0.000123');
  } finally {
    await meter.close();
    ledger.close();
  }
});
