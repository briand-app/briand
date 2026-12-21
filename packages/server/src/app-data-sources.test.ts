import assert from 'node:assert/strict';
import test from 'node:test';
import { AppDataSources, expandAppSource } from './app-data-sources.js';
import { readFieldByPath, type AppDataSource } from '@briand/shared/app-data-sources';
import { parseCsv, parseRss } from '@briand/microapp-runtime/data-parsers';

const source: AppDataSource = {
  id: 'public-quotes',
  label: 'Public example',
  url: 'https://api.example.com/quotes/{symbol}',
  format: 'json',
  parameters: { symbol: { module: 'https://example.com/watchlist', path: 'item', field: 'symbol', sample: 'EXAMPLE' } },
};
test('public source capabilities pin exact sources, escape lookup values, cache reads and reject forgery and SSRF', async () => {
  const seen: string[] = [];
  const service = new AppDataSources({
    secret: 'test-app-source-secret-at-least-32-bytes',
    dnsLookup: async host => [{ address: host === 'private.example' ? '127.0.0.1' : '93.184.216.34', family: 4 }],
    transport: async url => {
      seen.push(url.href);
      return { body: '{"value":12,"currency":"EUR"}', contentType: 'application/json' };
    },
  });
  const token = service.issue('app-example', [source]);
  const result = await service.readCapability(token, source.id, { symbol: 'A/B' });
  assert.deepEqual(result.data, { value: 12, currency: 'EUR' });
  assert.equal(seen[0], 'https://api.example.com/quotes/A%2FB');
  await service.readCapability(token, source.id, { symbol: 'A/B' });
  assert.equal(seen.length, 1);
  await assert.rejects(service.readCapability(token + 'changed', source.id, { symbol: 'EXAMPLE' }), /Invalid/);
  await assert.rejects(service.readCapability(token, 'other-source', {}), /not authorized/);
  await assert.rejects(
    service.readCapability(token, source.id, { symbol: 'EXAMPLE', url: 'https://evil.example' }),
    /Unexpected/,
  );
  await assert.rejects(service.probe('https://private.example/metadata', 'json'), /Private and local/);
  assert.throws(
    () => expandAppSource({ ...source, url: 'https://api.example.com/?apikey=secret' }, {}),
    /parameter definition|authenticated access/,
  );
  assert.throws(() => expandAppSource(source, { symbol: '..' }), /Invalid lookup/);
  assert.equal(seen.length, 1, 'Rejected requests must not reach the transport');
});

test('generic CSV and RSS helpers preserve data without DOM parsing or HTML execution', () => {
  assert.deepEqual(parseCsv('name,value\r\n"A, B","12"\r\n"Quoted ""name""",3\r\n'), [
    { name: 'A, B', value: '12' },
    { name: 'Quoted "name"', value: '3' },
  ]);
  const items = parseRss(
    '<rss><channel><item><title><![CDATA[Example &amp; news]]></title><link>https://example.com/a?x=1&amp;y=2</link><description><![CDATA[<strong>Public</strong> summary]]></description><pubDate>2026-11-14</pubDate></item></channel></rss>',
  );
  assert.deepEqual(items, [
    {
      title: 'Example & news',
      url: 'https://example.com/a?x=1&y=2',
      summary: 'Public summary',
      publishedAt: '2026-11-14',
    },
  ]);
});

test('AppDataSources queues concurrent bursts instead of rejecting with 503 and cleans up aborted waiters', async () => {
  let inFlight = 0;
  let peakInFlight = 0;
  const gates: Array<() => void> = [];
  const service = new AppDataSources({
    secret: 'test-queue-secret-minimum-32-bytes-ok',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async url => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise<void>(resolve => gates.push(resolve));
      inFlight--;
      return { body: JSON.stringify({ q: url.searchParams.get('q') }), contentType: 'application/json' };
    },
  });
  const searchSource: AppDataSource = {
    id: 'search',
    label: 'Search',
    url: 'https://api.example.com/search?q={q}',
    format: 'json',
    parameters: { q: { module: 'https://example.com/places', path: 'place', field: 'name', sample: 'Stop' } },
  };
  const token = service.issue('app-queue-test', [searchSource]);

  const abortController = new AbortController();
  const requests = Array.from({ length: 16 }, (_, i) =>
    service.readCapability(token, 'search', { q: `stop-${i}` }, i === 12 ? abortController.signal : undefined),
  );
  // Wait for first 8 slots to enter transport while 8 wait in FIFO queue.
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(inFlight, 8);
  abortController.abort();
  await assert.rejects(requests[12], /cancelled/);

  while (gates.length || requests.some((_, idx) => idx !== 12 && false)) {
    const release = gates.shift();
    if (release) release();
    else break;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  // Drain remaining batches until all 15 non-aborted requests finish.
  for (let round = 0; round < 10 && gates.length; round++) {
    while (gates.length) gates.shift()!();
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  const results = await Promise.all(requests.filter((_, idx) => idx !== 12));
  assert.equal(results.length, 15);
  assert.equal(peakInFlight, 8);
});

test('readFieldByPath resolves flat and nested dot-paths safely and probe reports corsDirect', async () => {
  assert.equal(readFieldByPath({ symbol: 'AAPL' }, 'symbol'), 'AAPL');
  assert.equal(readFieldByPath({ instrument: { symbol: 'NVDA', exchange: 'NASDAQ' } }, 'instrument.symbol'), 'NVDA');
  assert.equal(readFieldByPath({ amount: { value: 42, currency: 'EUR' } }, 'amount.currency'), 'EUR');
  assert.equal(readFieldByPath({ amount: { currency: 'USD' } }, 'amount.missing'), undefined);
  assert.equal(readFieldByPath({ a: 1 }, '__proto__.polluted'), undefined);
  assert.equal(readFieldByPath({ a: 1 }, 'constructor.name'), undefined);

  const service = new AppDataSources({
    secret: 'test-cors-probe-secret-minimum-32-bytes!',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async url => ({
      body: '{"ok":true}',
      contentType: 'application/json',
      corsDirect: url.hostname === 'cors-open.example.com',
    }),
  });
  const open = await service.probe('https://cors-open.example.com/v1/rates', 'json');
  assert.equal(open.corsDirect, true);
  const closed = await service.probe('https://no-cors.example.com/v1/quote', 'json');
  assert.equal(closed.corsDirect, false);
});
