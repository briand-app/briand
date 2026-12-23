import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  createWebFetchTool,
  extractHtmlDocument,
  MAX_FETCH_DECOMPRESSED_BYTES,
  MAX_WEB_FETCHES,
  readPinnedResponse,
} from './web-fetch.js';

const publicDns = async () => [{ address: '93.184.216.34', family: 4 as const }];

test('extractHtmlDocument extracts title, description, JSON-LD structured data, strips scripts, and decodes entities', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Grandma&rsquo;s Pancake Recipe &amp; Tips</title>
      <meta name="description" content="Fluffy Sunday pancakes in 15 minutes.">
      <script type="application/ld+json">{"@type":"Recipe","name":"Sunday Pancakes","prepTime":"PT15M"}</script>
      <style>body { display: none; }</style>
    </head>
    <body>
      <script>window.__secret = "ignore";</script>
      <h1>Sunday Pancakes</h1>
      <p>Mix flour, milk &amp; eggs&#x21;<!-- hidden comment --></p>
      <ul><li>1 cup flour</li><li>1 tbsp sugar</li></ul>
    </body>
  </html>`;
  const parsed = extractHtmlDocument(html);
  assert.equal(parsed.title, 'Grandma’s Pancake Recipe & Tips');
  assert.equal(parsed.description, 'Fluffy Sunday pancakes in 15 minutes.');
  assert.deepEqual(parsed.structuredData, [{ '@type': 'Recipe', name: 'Sunday Pancakes', prepTime: 'PT15M' }]);
  assert.match(parsed.content, /Sunday Pancakes/);
  assert.match(parsed.content, /Mix flour, milk & eggs!/);
  assert.match(parsed.content, /1 cup flour/);
  assert.ok(!parsed.content.includes('__secret'));
  assert.ok(!parsed.content.includes('display: none'));
  assert.ok(!parsed.content.includes('hidden comment'));
});

test('web_fetch rejects private IPs, credentialed URLs, custom ports, and binary MIME types', async () => {
  const ctx = { signal: new AbortController().signal, callId: 'wf-1' };

  for (const blockedUrl of [
    'http://127.0.0.1/secret',
    'http://10.0.0.5/internal',
    'https://localhost/admin',
    'https://metadata.internal/latest',
    'https://user:pass@example.com/private',
    'https://example.com:8443/custom-port',
    'https://example.com/data?api_key=sk_test_12345',
    'https://example.com/data?token=secret-jwt-value',
    'ftp://example.com/file',
  ]) {
    const tool = createWebFetchTool({ dnsLookup: publicDns });
    await assert.rejects(
      tool.execute({ url: blockedUrl }, ctx),
      /valid public|standard HTTP|credentials|query parameters/i,
      blockedUrl,
    );
  }

  for (const privateIp of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', 'fc00::1', '::ffff:127.0.0.1']) {
    const tool = createWebFetchTool({
      dnsLookup: async () => [{ address: privateIp, family: privateIp.includes(':') ? 6 : 4 }],
      transport: async () => {
        throw new Error('transport must not be called for blocked IP');
      },
    });
    await assert.rejects(
      tool.execute({ url: 'https://public.example.test/page' }, ctx),
      /private or local/i,
      privateIp,
    );
  }

  const binaryTool = createWebFetchTool({
    dnsLookup: publicDns,
    transport: async () => ({
      statusCode: 200,
      headers: { 'content-type': 'application/pdf' },
      body: Buffer.from('%PDF-1.5'),
    }),
  });
  await assert.rejects(
    binaryTool.execute({ url: 'https://example.com/doc.pdf' }, ctx),
    /Unsupported web content type/i,
  );
});

test('web_fetch follows bounded public redirects, blocks redirects to private hosts, caches URLs, and enforces MAX_WEB_FETCHES', async () => {
  const ctx = { signal: new AbortController().signal, callId: 'wf-2' };
  let transportCalls = 0;

  const tool = createWebFetchTool({
    dnsLookup: async host =>
      host === 'ssrf-hop.example.test'
        ? [{ address: '169.254.169.254', family: 4 }]
        : [{ address: '93.184.216.34', family: 4 }],
    transport: async url => {
      transportCalls++;
      if (url.hostname === 'short.example.test') {
        return {
          statusCode: 302,
          headers: { location: 'https://dest.example.test/article' },
          body: Buffer.alloc(0),
        };
      }
      if (url.hostname === 'evil-redirect.example.test') {
        return {
          statusCode: 302,
          headers: { location: 'https://ssrf-hop.example.test/meta' },
          body: Buffer.alloc(0),
        };
      }
      if (url.hostname === 'loop.example.test') {
        return {
          statusCode: 301,
          headers: { location: `https://loop.example.test/hop-${transportCalls}` },
          body: Buffer.alloc(0),
        };
      }
      if (url.pathname.endsWith('.json')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: Buffer.from(JSON.stringify({ price: 42.5, symbol: 'NVDA' })),
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: Buffer.from(
          '<html><head><title>Article Page</title></head><body><p>' + 'A'.repeat(17_000) + '</p></body></html>',
        ),
      };
    },
  });

  // Follow valid redirect, truncate >16,000-char body, populate WebSource.
  const first = (await tool.execute({ url: 'https://short.example.test/go' }, ctx)).result as any;
  assert.equal(first.status, 'ok');
  assert.equal(first.finalUrl, 'https://dest.example.test/article');
  assert.equal(first.title, 'Article Page');
  assert.equal(first.truncated, true);
  assert.equal(first.content.length, 16_000);
  assert.equal(first.sources.length, 1);
  assert.equal(first.sources[0].url, 'https://dest.example.test/article');

  // Repeated fetch of identical URL hits per-turn cache without another transport call.
  const countBeforeCache = transportCalls;
  const cached = (await tool.execute({ url: 'https://short.example.test/go' }, ctx)).result as any;
  assert.equal(transportCalls, countBeforeCache);
  assert.equal(cached.finalUrl, 'https://dest.example.test/article');

  // Redirect targeting metadata IP is rejected cleanly.
  await assert.rejects(tool.execute({ url: 'https://evil-redirect.example.test/go' }, ctx), /private or local/i);

  // Redirect loop > MAX_REDIRECTS is rejected.
  await assert.rejects(tool.execute({ url: 'https://loop.example.test/start' }, ctx), /redirected too many times/i);

  // Remaining fetches up to MAX_WEB_FETCHES succeed, then hit limit.
  for (let i = 4; i <= MAX_WEB_FETCHES; i++) {
    const res = (await tool.execute({ url: `https://dest.example.test/data-${i}.json` }, ctx)).result as any;
    assert.equal(res.status, 'ok');
    assert.match(res.content, /"symbol": "NVDA"/);
  }
  await assert.rejects(
    tool.execute({ url: 'https://dest.example.test/overflow.json' }, ctx),
    /limit for this reply has been reached/i,
  );
});

test('readPinnedResponse rejects gzip zip-bombs even on boundary chunk instead of resolving truncated', async () => {
  const bomb = gzipSync(Buffer.alloc(MAX_FETCH_DECOMPRESSED_BYTES + 256 * 1024, 'A'));
  assert.ok(bomb.byteLength < 65_536, 'zip-bomb fixture must be compact before decompression');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
    res.end(bomb);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    await assert.rejects(
      readPinnedResponse(
        new URL(`http://bomb.example:${port}/`),
        { address: '127.0.0.1', family: 4 },
        AbortSignal.timeout(5_000),
      ),
      /expanded past the safe size limit/i,
    );
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('web_fetch passes AbortSignal to resolveSafeAddress so hung DNS lookups time out cleanly', async () => {
  const tool = createWebFetchTool({
    timeoutMs: 40,
    dnsLookup: () => new Promise(() => {}),
  });
  await assert.rejects(
    tool.execute(
      { url: 'https://slow-dns.example.test/page' },
      { signal: new AbortController().signal, callId: 'wf-dns-timeout' },
    ),
    /timed out/i,
  );
});
