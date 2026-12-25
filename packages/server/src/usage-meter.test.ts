import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { EntitlementError, EntitlementLedger } from './entitlement-ledger.js';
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

test('25 exhausted failing rows from account A cannot starve an older valid generation from account B', async () => {
  let now = Date.parse('2026-11-05T10:00:00Z');
  const lookups: string[] = [];
  const ledger = new UsageLedger({ path: ':memory:', now: () => new Date(now).toISOString() });
  const meter = new UsageMeter({
    ledger,
    apiKey: 'test',
    now: () => now,
    fetch: (async input => {
      const id = new URL(String(input)).searchParams.get('id') ?? '';
      lookups.push(id);
      if (id === 'gen-owner-b-valid') {
        return json(
          JSON.stringify({
            data: { id, total_cost: 0.00125, finish_reason: 'stop', generation_time: 240 },
          }),
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch,
  });
  try {
    const validId = ledger.begin({
      accountId: 'owner-b',
      operationId: 'op-b',
      purpose: 'answer',
      requestedModel: 'requested-model',
      streaming: false,
    });
    ledger.finish(validId, { status: 'completed', generationId: 'gen-owner-b-valid' });

    for (let i = 0; i < 25; i++) {
      const errId = ledger.begin({
        accountId: 'owner-a',
        operationId: `op-a-${i}`,
        purpose: 'answer',
        requestedModel: 'requested-model',
        streaming: false,
      });
      ledger.finish(errId, { status: 'cancelled', generationId: `gen-owner-a-err-${i}` });
    }

    for (let pass = 0; pass < 12; pass++) {
      await meter.reconcileOnce();
      now += 3_600_001;
    }

    assert.equal(ledger.accountSpentMicros('owner-b'), 1_250);
    assert.equal(ledger.accountSpentMicros('owner-a'), 0);
    const ownerAEntries = ledger.list('owner-a', { limit: 100 }).entries;
    assert.equal(ownerAEntries.length, 25);
    assert.ok(ownerAEntries.every(row => row.costMicros === null && row.reportedCostDecimal === null));
    assert.equal(lookups.length, 251);

    // Exhausted rows are retired and cause zero further lookups
    await meter.reconcileOnce();
    assert.equal(lookups.length, 251);
  } finally {
    await meter.close();
    ledger.close();
  }
});

test('reconciliation backoff and exhaustion persist across SQLite restart and never block newer valid rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'enbox-meter-reconcile-'));
  const dbPath = join(dir, 'usage.sqlite');
  let now = Date.parse('2026-11-05T10:00:00Z');
  const lookups: string[] = [];
  const makeFetch = (): typeof fetch =>
    (async input => {
      const id = new URL(String(input)).searchParams.get('id') ?? '';
      lookups.push(id);
      if (id.startsWith('gen-owner-b-')) {
        return json(
          JSON.stringify({
            data: { id, total_cost: 0.00125, finish_reason: 'stop', generation_time: 240 },
          }),
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

  let ledger = new UsageLedger({ path: dbPath, now: () => new Date(now).toISOString() });
  let meter = new UsageMeter({ ledger, apiKey: 'test', now: () => now, fetch: makeFetch() });
  try {
    // 25 OLDER failing rows from account A fill the first batch completely
    for (let i = 0; i < 25; i++) {
      const errId = ledger.begin({
        accountId: 'owner-a',
        operationId: `op-a-${i}`,
        purpose: 'answer',
        requestedModel: 'requested-model',
        streaming: false,
      });
      ledger.finish(errId, { status: 'cancelled', generationId: `gen-owner-a-err-${i}` });
    }
    // 26th row: valid unpriced generation from account B
    const validId = ledger.begin({
      accountId: 'owner-b',
      operationId: 'op-b-1',
      purpose: 'answer',
      requestedModel: 'requested-model',
      streaming: false,
    });
    ledger.finish(validId, { status: 'completed', generationId: 'gen-owner-b-1' });

    // Pass 1 puts all 25 account-A rows into active backoff (attempts=1, nextAt=now+10s)
    await meter.reconcileOnce();
    assert.equal(lookups.length, 25);
    assert.equal(ledger.accountSpentMicros('owner-b'), 0);

    // Restart SQLite ledger + UsageMeter mid-backoff (only +1s elapsed)
    await meter.close();
    ledger.close();
    now += 1_000;
    ledger = new UsageLedger({ path: dbPath, now: () => new Date(now).toISOString() });
    meter = new UsageMeter({ ledger, apiKey: 'test', now: () => now, fetch: makeFetch() });

    // Backed-off rows are skipped before LIMIT; account B's row is immediately priced
    await meter.reconcileOnce();
    assert.equal(lookups.length, 26);
    assert.equal(lookups[25], 'gen-owner-b-1');
    assert.equal(ledger.accountSpentMicros('owner-b'), 1_250);

    // Exhaust the 25 failing rows over the remaining 9 passes
    for (let pass = 0; pass < 9; pass++) {
      now += 3_600_001;
      await meter.reconcileOnce();
    }
    assert.equal(lookups.length, 251);

    // Restart again after exhaustion and verify retirement persists across restart
    await meter.close();
    ledger.close();
    now += 7_200_000;
    ledger = new UsageLedger({ path: dbPath, now: () => new Date(now).toISOString() });
    meter = new UsageMeter({ ledger, apiKey: 'test', now: () => now, fetch: makeFetch() });

    const validId2 = ledger.begin({
      accountId: 'owner-b',
      operationId: 'op-b-2',
      purpose: 'answer',
      requestedModel: 'requested-model',
      streaming: false,
    });
    ledger.finish(validId2, { status: 'completed', generationId: 'gen-owner-b-2' });

    await meter.reconcileOnce();
    assert.equal(lookups.length, 252);
    assert.equal(lookups[251], 'gen-owner-b-2');
    assert.equal(ledger.accountSpentMicros('owner-b'), 2_500);
    assert.equal(ledger.listUnpricedGenerations(25, now, 10).length, 0);
  } finally {
    await meter.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('beforeDispatch reserveLlm prevents concurrent overspend and reconcileOnce settles charged cancellations', async () => {
  const entLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: true });
  const ledger = new UsageLedger({ path: ':memory:' });
  const alice = 'did:dht:concurrent-alice';
  entLedger.adminAdjustAccount(alice, { llmUsdCents: 3 }); // 30,000 micros

  let releaseFirst!: () => void;
  const firstHold = new Promise<void>(r => {
    releaseFirst = r;
  });

  const meter = new UsageMeter({
    ledger,
    apiKey: 'master',
    beforeDispatch: async sc => {
      if (!sc.accountId || sc.accountId.startsWith('system:')) return;
      const resv = entLedger.reserveLlm(sc.accountId, ledger.accountSpentMicros(sc.accountId), 25_000);
      return { release: resv.release };
    },
    fetch: async input => {
      if (String(input).includes('/generation')) {
        return json(
          JSON.stringify({
            data: {
              id: 'gen-cancelled-cost',
              total_cost: 0.0025,
              finish_reason: null,
              generation_time: 120,
              cancelled: true,
            },
          }),
        );
      }
      return new Response(
        new ReadableStream({
          async start(controller) {
            await firstHold;
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"id":"gen-1","usage":{"prompt_tokens":10,"completion_tokens":5,"cost":0.025}}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });

  try {
    const send = (operationId: string) =>
      withUsageScope({ accountId: alice, operationId, purpose: 'answer' }, () =>
        meter.fetch('https://openrouter.ai/api/v1/chat/completions', request(true)),
      );
    const [r1, r2] = await Promise.all([send('op-1'), send('op-2')]);
    assert.equal(entLedger.reservedLlmMicros(alice), 30_000);

    await assert.rejects(
      () => send('op-3'),
      (err: unknown) => err instanceof EntitlementError && err.status === 402 && err.code === 'LLM_CREDITS_REQUIRED',
    );

    releaseFirst();
    await Promise.all([r1.text(), r2.text()]);
    await meter.drain();
    assert.equal(entLedger.reservedLlmMicros(alice), 0);

    // Cancelled generation with positive generation_time & total_cost reconciles instead of staying pending forever
    const cancelAttempt = ledger.begin({
      accountId: alice,
      operationId: 'op-cancel',
      purpose: 'answer',
      requestedModel: 'm',
      streaming: true,
    });
    ledger.finish(cancelAttempt, { status: 'cancelled', generationId: 'gen-cancelled-cost' });
    await meter.reconcileOnce();
    const settled = ledger.list(alice).entries.find(e => e.id === cancelAttempt);
    assert.equal(settled?.costMicros, 2500);
    assert.equal(settled?.reportedCostDecimal, '0.0025');
  } finally {
    await meter.close();
    ledger.close();
    entLedger.close();
  }
});
