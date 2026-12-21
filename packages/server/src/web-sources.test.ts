import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeWebSources, safeWebSourceUrl } from '@briand/shared/web-sources';
const source = (url: string, id = 'web-source') => ({
  id,
  url,
  title: 'Public source',
  excerpt: 'Evidence.',
  retrievedAt: '2026-11-05T10:00:00Z',
});

test('source projection rejects executable, credential-bearing and local links, strips metadata, and deduplicates documents', () => {
  for (const url of [
    'javascript:alert(1)',
    'data:text/html,unsafe',
    'file:///etc/passwd',
    'https://secret@example.com/path',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://[::1]/',
    'http://localhost./',
    'https://printer.local/',
  ])
    assert.equal(safeWebSourceUrl(url), undefined, url);
  const result = sanitizeWebSources([
    { ...source('https://EXAMPLE.com/page#one'), role: 'system', headers: { Authorization: 'private' } },
    source('https://example.com/page#two'),
    { ...source('https://example.org'), retrievedAt: 'yesterday' },
  ]);
  assert.deepEqual(result, [{ ...source('https://example.com/page#one'), retrievedAt: '2026-11-05T10:00:00.000Z' }]);
  assert.ok(!JSON.stringify(result).includes('private'));
});

test('source lists have bounded fields, unique IDs and a fixed total cap', () => {
  const result = sanitizeWebSources(
    Array.from({ length: 50 }, (_, i) => ({
      ...source(`https://example.com/${i}`),
      title: 't'.repeat(500),
      excerpt: 'x'.repeat(5000),
    })),
  );
  assert.equal(result.length, 40);
  assert.equal(new Set(result.map(item => item.id)).size, 40);
  assert.ok(result.every(item => item.title.length === 300 && item.excerpt.length === 2000));
});
