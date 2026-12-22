import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenRouterWebSearch } from './web-search.js';
const context = () => ({ signal: new AbortController().signal, callId: 'test-call' });
const rawSource = (url = 'https://developer.mozilla.org/en-US/docs/Web/JavaScript') => ({
  type: 'url_citation',
  url_citation: {
    url,
    title: 'JavaScript documentation',
    content: 'Source text about JavaScript.',
    private: 'discard me',
  },
});
const response = (annotations: unknown[] = [rawSource()]) =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: 'Untrusted helper prose must not become a source.', annotations } }],
      usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20, cost: 0.0071 },
    }),
    { headers: { 'Content-Type': 'application/json' } },
  );

test('web search sends only the bounded query to a fixed isolated helper and returns source annotations plus accounting', async () => {
  let sent: any;
  let destination = '';
  let options: RequestInit | undefined;
  const tool = new OpenRouterWebSearch({
    apiKey: 'synthetic-provider-key',
    model: 'configured-model',
    fetch: async (url, init) => {
      destination = String(url);
      options = init;
      sent = JSON.parse(String(init?.body));
      return response();
    },
  }).createTool();
  const output = await tool.execute({ query: 'JavaScript documentation', limit: 3 }, context());
  assert.equal(destination, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(options?.redirect, 'error');
  assert.equal(sent.model, 'configured-model');
  assert.equal(sent.messages.length, 2);
  assert.deepEqual(sent.messages[1], { role: 'user', content: 'JavaScript documentation' });
  assert.equal(
    sent.messages.some((message: any) => message.role === 'assistant' || message.role === 'tool'),
    false,
  );
  assert.deepEqual(sent.tool_choice, { type: 'openrouter:web_search' });
  assert.equal(sent.max_tool_calls, 1);
  assert.deepEqual(sent.tools, [
    {
      type: 'openrouter:web_search',
      parameters: { engine: 'exa', max_results: 3, max_total_results: 3, max_uses: 1, max_characters: 1800 },
    },
  ]);
  assert.equal((output.result as any).sources.length, 1);
  assert.equal((output.result as any).sources[0].excerpt, 'Source text about JavaScript.');
  assert.equal(JSON.stringify(output.result).includes('helper prose'), false);
  assert.equal(JSON.stringify(output.result).includes('discard me'), false);
  assert.equal(output.usage?.cost, 0.0071);
  assert.equal(output.usage?.totalTokens, 20);
});

test('query schema blocks destination, model and context injection before any network request', async () => {
  let requests = 0;
  const tool = new OpenRouterWebSearch({
    apiKey: 'synthetic',
    model: 'fixed',
    fetch: async () => {
      requests++;
      return response();
    },
  }).createTool();
  for (const input of [
    { query: 'valid query', url: 'http://localhost' },
    { query: 'valid query', model: 'other' },
    { query: 'valid query', memories: ['private'] },
    { query: 'a' },
    { query: 'x'.repeat(401) },
    { query: 'valid\nquery' },
    { query: 'valid query', limit: 9 },
    { query: 'valid query', limit: 1.5 },
  ])
    await assert.rejects(() => tool.execute(input, context()), /short web search query/);
  assert.equal(requests, 0);
});

test('source handling drops unsafe destinations, bounds excerpts and never fabricates missing annotations', async () => {
  const annotations = [
    rawSource('javascript:alert(1)'),
    rawSource('https://user:pass@example.org'),
    rawSource('http://127.0.0.1/admin'),
    rawSource('https://localhost/admin'),
    rawSource('http://[::1]/admin'),
    rawSource(),
    rawSource(),
    {
      type: 'url_citation',
      url_citation: { url: 'https://example.org/article', title: 'A source', content: 'A'.repeat(20000) },
    },
  ];
  const tool = new OpenRouterWebSearch({
    apiKey: 'synthetic',
    model: 'fixed',
    fetch: async () => response(annotations),
  }).createTool();
  const output = await tool.execute({ query: 'public query' }, context());
  const sources = (output.result as any).sources;
  assert.equal(sources.length, 2);
  assert.equal(sources[1].excerpt.length, 1800);
  assert.ok(sources.every((source: any) => Number.isFinite(Date.parse(source.retrievedAt))));
  const empty = await new OpenRouterWebSearch({ apiKey: 'synthetic', model: 'fixed', fetch: async () => response([]) })
    .createTool()
    .execute({ query: 'public query' }, context());
  assert.equal((empty.result as any).status, 'no-results');
  assert.deepEqual((empty.result as any).sources, []);
  assert.equal(empty.usage?.totalTokens, 20);
});

test('search is bounded per turn, cached only within a turn, and cached calls do not double-count charges', async () => {
  let requests = 0;
  const provider = new OpenRouterWebSearch({
    apiKey: 'synthetic',
    model: 'fixed',
    fetch: async () => {
      requests++;
      return response();
    },
  });
  const tool = provider.createTool();
  await tool.execute({ query: 'query 1' }, context());
  const cached = await tool.execute({ query: 'query 1' }, context());
  assert.equal(cached.usage, undefined);
  assert.equal(requests, 1);
  for (let i = 2; i <= 10; i++) await tool.execute({ query: `query ${i}` }, context());
  await assert.rejects(() => tool.execute({ query: 'query 11' }, context()), /search limit/);
  assert.equal(requests, 10);
  await provider.createTool().execute({ query: 'query 1' }, context());
  assert.equal(requests, 11);
});

test('provider failures and oversized responses expose no echoed keys, queries or raw diagnostics', async () => {
  const secret = 'synthetic-secret-never-return';
  for (const fetcher of [
    async () => new Response(JSON.stringify({ error: { message: secret, code: 429 } }), { status: 429 }),
    async () => {
      throw new Error(secret);
    },
    async () => new Response(secret),
    async () => new Response('X'.repeat(1_048_577)),
    async () => new Response('{}', { headers: { 'Content-Length': '2000000' } }),
  ]) {
    const tool = new OpenRouterWebSearch({ apiKey: secret, model: 'fixed', fetch: fetcher }).createTool();
    await assert.rejects(
      () => tool.execute({ query: 'public query' }, context()),
      error => error instanceof Error && error.message === 'Web search is temporarily unavailable. Please try again.',
    );
  }
});

test('web search falls back to web plugin and fallbackModel when primary server-tool request fails, recording only safe diagnostics', async () => {
  const calls: Array<any> = [];
  const diagnostics: Array<any> = [];
  const tool = new OpenRouterWebSearch({
    apiKey: 'synthetic-secret-key',
    model: 'deepseek/deepseek-v4.1-flash-1214',
    fallbackModel: 'deepseek/deepseek-v4.1-flash-1017',
    onDiagnostic: d => diagnostics.push(d),
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (calls.length === 1)
        return new Response(
          JSON.stringify({ error: { message: 'unsupported tool_choice synthetic-secret-key', code: 400 } }),
          { status: 400 },
        );
      if (calls.length === 2)
        return new Response(JSON.stringify({ error: { message: 'upstream unavailable', code: 503 } }), { status: 503 });
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: 'Summary',
                annotations: [
                  {
                    type: 'url_citation',
                    url: 'https://example.org/events-2027',
                    title: '2027 Events',
                    content: 'Confirmed dates for 2027.',
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16, cost: 0.002 },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    },
  }).createTool();
  const output = await tool.execute({ query: '2027 conference dates', limit: 4 }, context());
  assert.equal(calls.length, 3);
  assert.equal(calls[0].model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.deepEqual(calls[0].tool_choice, { type: 'openrouter:web_search' });
  assert.equal(calls[1].model, 'deepseek/deepseek-v4.1-flash-1214');
  assert.deepEqual(calls[1].plugins, [{ id: 'web', max_results: 4 }]);
  assert.equal(calls[1].tool_choice, undefined);
  assert.equal(calls[2].model, 'deepseek/deepseek-v4.1-flash-1017');
  assert.equal(calls[2].tool_choice, 'auto');
  assert.equal(calls[2].tools[0].parameters.engine, 'auto');
  assert.equal((output.result as any).status, 'ok');
  assert.equal((output.result as any).sources.length, 1);
  assert.equal((output.result as any).sources[0].url, 'https://example.org/events-2027');
  assert.equal(diagnostics.length, 2);
  assert.equal(diagnostics[0].httpStatus, 400);
  assert.equal(diagnostics[1].httpStatus, 503);
  assert.equal(JSON.stringify(diagnostics).includes('synthetic-secret-key'), false);
  assert.equal(JSON.stringify(diagnostics).includes('2027 conference dates'), false);
});

test('cancellation prevents dispatch and the deadline stops an uncooperative transport', async () => {
  let calls = 0;
  const aborted = new AbortController();
  aborted.abort();
  const tool = new OpenRouterWebSearch({
    apiKey: 'synthetic',
    model: 'fixed',
    fetch: async () => {
      calls++;
      return response();
    },
  }).createTool();
  await assert.rejects(() => tool.execute({ query: 'public query' }, { signal: aborted.signal, callId: 'test' }));
  assert.equal(calls, 0);
  const hold = setInterval(() => {}, 1000);
  try {
    await assert.rejects(
      () =>
        new OpenRouterWebSearch({
          apiKey: 'synthetic',
          model: 'fixed',
          timeoutMs: 10,
          fetch: async () => new Promise<Response>(() => {}),
        })
          .createTool()
          .execute({ query: 'public query' }, context()),
      /temporarily unavailable/,
    );
  } finally {
    clearInterval(hold);
  }
});
