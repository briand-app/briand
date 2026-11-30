import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { authorizeOpenProvider } from './enbox.js';

test('public DWN provider registration validates state and does not follow interactive redirects', async () => {
  const params = {
    dwnEndpoint: 'https://dwn.example',
    authorizeUrl: 'https://dwn.example/provider-auth/authorize?state=expected',
    state: 'expected',
  };
  let response = Response.json({ code: 'one-use-code', state: 'expected' });
  const fetchMock = mock.method(globalThis, 'fetch', async (_url: unknown, options?: RequestInit) => {
    assert.equal(options?.redirect, 'manual');
    return response;
  });
  try {
    assert.deepEqual(await authorizeOpenProvider(params), { code: 'one-use-code', state: 'expected' });
    response = Response.json({ code: 'one-use-code', state: 'wrong' });
    await assert.rejects(authorizeOpenProvider(params), /invalid authorization/);
    response = new Response(null, { status: 302, headers: { location: 'https://login.example' } });
    await assert.rejects(authorizeOpenProvider(params), /interactive registration/);
    await assert.rejects(
      authorizeOpenProvider({ ...params, authorizeUrl: 'https://other.example/authorize' }),
      /interactive registration/,
    );
    assert.equal(fetchMock.mock.callCount(), 3, 'Foreign provider URLs are rejected before making requests');
  } finally {
    fetchMock.mock.restore();
  }
});
