import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import { DidJwk } from '@enbox/dids';
import { Enbox } from '@enbox/api';
import { EnboxUserAgent } from '@enbox/agent';
import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { processConnectedGrants } from '@enbox/auth';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { InferenceAuth, INFERENCE_COOKIE, InferenceAuthenticationError } from './inference-auth.js';
import { type InferenceChallenge, type InferenceProof } from '@briand/shared/auth-contract';
import { signInferenceChallenge, ensureInferenceSession, retrySignInNow } from '@briand/web/inference-auth';
import {
  api as frontendApi,
  ApiError,
  clearInferenceSessionToken,
  getInferenceSessionToken,
  setApiOriginForTesting,
} from '@briand/web/api';

const audience = 'https://enbox.pages.dev';
function browser(origin: string | undefined = audience) {
  let cookie = '';
  let options: any;
  const req = { headers: { ...(origin ? { origin } : {}), cookie: '' } } as Request;
  const res = {
    cookie(name: string, value: string, configuration: any) {
      cookie = `${name}=${value}`;
      req.headers.cookie = cookie;
      options = configuration;
    },
    clearCookie() {
      cookie = '';
      req.headers.cookie = '';
    },
  } as unknown as Response;
  return {
    req,
    res,
    get cookie() {
      return cookie;
    },
    get options() {
      return options;
    },
  };
}
async function proof(
  challenge: InferenceChallenge,
  did: Awaited<ReturnType<typeof DidJwk.create>>,
  account?: Awaited<ReturnType<typeof syntheticAccountGrant>>,
): Promise<InferenceProof> {
  const signer = await did.getSigner();
  return syntheticAccountProof(
    challenge,
    did.uri,
    account ?? (await syntheticAccountGrant(did.uri, { management: true })),
    data => signer.sign({ data }),
  );
}

const allowManagement = async () => true;

test('real browser-key proof creates an authenticated session, mints Bearer token + rotates secure cookies, and expires without server storage', async () => {
  let now = Date.now();
  const auth = new InferenceAuth({ audience, secure: true, now: () => now, managementVerifier: allowManagement });
  const b = browser();
  const did = await DidJwk.create();
  const challenge = auth.challenge(b.req, b.res);
  const anonymous = b.cookie;
  assert.equal(
    b.options.maxAge,
    2 * 60_000,
    'Abandoned anonymous challenges must not occupy the 12-hour authenticated-session window.',
  );
  const signed = await proof(challenge, did);
  const status = await auth.establish(b.req, b.res, signed);
  assert.match(status.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(status, {
    authenticated: true,
    principal: did.uri,
    ownerDid: signed.ownerDid,
    expiresAt: new Date(now + 12 * 3600000).toISOString(),
    token: status.token,
    canManageWorkspace: true,
  });
  assert.equal(auth.principal(b.req), did.uri);
  assert.notEqual(b.cookie, anonymous);
  assert.ok(b.cookie.startsWith(INFERENCE_COOKIE + '='));
  assert.equal(b.options.httpOnly, true);
  assert.equal(b.options.secure, true);
  assert.equal(b.options.sameSite, 'strict');
  assert.equal(auth.account(b.req), signed.ownerDid);
  assert.equal('grants' in status, false);
  assert.deepEqual(auth.status(b.req), {
    authenticated: true,
    principal: did.uri,
    ownerDid: signed.ownerDid,
    expiresAt: new Date(now + 12 * 3600000).toISOString(),
    canManageWorkspace: true,
  });
  assert.deepEqual(
    new InferenceAuth({ audience, secure: true }).status(b.req),
    { authenticated: false },
    'Restart loses inference auth only.',
  );
  now += 12 * 3600000;
  assert.equal(auth.principal(b.req), undefined);
  assert.deepEqual(auth.status(b.req), { authenticated: false });
});

test('cross-origin Bearer sessions work without cookies, fail closed on invalid Bearer headers, and revoke on logout', async () => {
  const auth = new InferenceAuth({
    audience: 'https://briand.app, https://briand.pages.dev',
    secure: true,
    managementVerifier: allowManagement,
  });
  const allowedOrigin = 'https://briand.pages.dev';
  const noopRes = { cookie() {}, clearCookie() {} } as unknown as Response;
  const did = await DidJwk.create();

  const challenge = auth.challenge({ headers: { origin: allowedOrigin } } as Request, noopRes);
  assert.equal(challenge.audience, allowedOrigin);
  const signed = await proof(challenge, did);
  const established = await auth.establish({ headers: { origin: allowedOrigin } } as Request, noopRes, signed);
  assert.match(established.token, /^[A-Za-z0-9_-]{43}$/);

  const bearerReq = { headers: { origin: allowedOrigin, authorization: `Bearer ${established.token}` } } as Request;
  assert.equal(auth.principal(bearerReq), did.uri);
  assert.equal(auth.account(bearerReq), signed.ownerDid);
  assert.deepEqual(auth.status(bearerReq), {
    authenticated: true,
    principal: did.uri,
    ownerDid: signed.ownerDid,
    expiresAt: established.expiresAt,
    canManageWorkspace: true,
  });

  // Invalid Bearer header must fail closed even if a valid cookie is also present.
  const forgedWithCookie = {
    headers: {
      authorization: 'Bearer invalid-token',
      cookie: `${INFERENCE_COOKIE}=${established.token}`,
    },
  } as Request;
  assert.equal(auth.principal(forgedWithCookie), undefined);
  assert.equal(auth.account(forgedWithCookie), undefined);
  assert.deepEqual(auth.status(forgedWithCookie), { authenticated: false });

  // Logout with Bearer token revokes the session.
  auth.logout(bearerReq, noopRes);
  assert.equal(auth.principal(bearerReq), undefined);
  assert.equal(auth.account(bearerReq), undefined);
  assert.deepEqual(auth.status(bearerReq), { authenticated: false });
});

test('challenges are cookie-bound when cookies are sent, single-use, audience-bound, and cannot nominate another principal', async () => {
  const auth = new InferenceAuth({ audience, secure: true, managementVerifier: allowManagement });
  const alice = browser(),
    other = browser();
  const aliceDid = await DidJwk.create(),
    attacker = await DidJwk.create();
  const challenge = auth.challenge(alice.req, alice.res);
  const signed = await proof(challenge, aliceDid);
  auth.challenge(other.req, other.res);
  await assert.rejects(() => auth.establish(other.req, other.res, signed), InferenceAuthenticationError);
  const altered = { ...signed, delegateDid: attacker.uri };
  await assert.rejects(() => auth.establish(alice.req, alice.res, altered), InferenceAuthenticationError);
  await assert.rejects(
    () => auth.establish(alice.req, alice.res, signed),
    /missing or expired/,
    'A failed signature consumes the nonce.',
  );
  const retry = auth.challenge(alice.req, alice.res);
  const changedAudience = await proof({ ...retry, audience: 'https://attacker.example' }, aliceDid);
  await assert.rejects(() => auth.establish(alice.req, alice.res, changedAudience), InferenceAuthenticationError);
  const success = auth.challenge(alice.req, alice.res);
  const valid = await proof(success, aliceDid);
  await auth.establish(alice.req, alice.res, valid);
  await assert.rejects(() => auth.establish(alice.req, alice.res, valid), /missing or expired/);
});

test('expired challenges, foreign origins, owner claims, network DIDs and private key fields fail closed', async () => {
  let now = Date.now();
  const auth = new InferenceAuth({ audience, secure: true, now: () => now });
  const b = browser();
  const did = await DidJwk.create();
  const expired = auth.challenge(b.req, b.res);
  const stale = await proof(expired, did);
  now += 120001;
  await assert.rejects(() => auth.establish(b.req, b.res, stale), /missing or expired/);
  assert.throws(
    () => auth.challenge(browser('https://evil.example').req, b.res),
    error => error instanceof InferenceAuthenticationError && error.status === 403,
  );
  assert.throws(
    () => auth.challenge(browser('https://preview-42.enbox.pages.dev').req, b.res),
    error => error instanceof InferenceAuthenticationError && error.status === 403,
  );
  assert.throws(
    () => auth.challenge(browser('https://evil-enbox.pages.dev').req, b.res),
    error => error instanceof InferenceAuthenticationError && error.status === 403,
  );
  assert.throws(
    () => auth.challenge(browser('http://preview.enbox.pages.dev').req, b.res),
    error => error instanceof InferenceAuthenticationError && error.status === 403,
  );
  for (const invalidDid of [
    'did:web:127.0.0.1',
    'did:dht:remote',
    'did:jwk:' +
      Buffer.from(JSON.stringify({ kty: 'OKP', crv: 'Ed25519', x: 'a'.repeat(43), d: 'private-material' })).toString(
        'base64url',
      ),
  ]) {
    const challenge = auth.challenge(b.req, b.res);
    await assert.rejects(
      () =>
        auth.establish(b.req, b.res, {
          ...stale,
          challengeId: challenge.id,
          delegateDid: invalidDid,
          signature: 'a'.repeat(86),
        }),
      InferenceAuthenticationError,
    );
  }
  const challenge = auth.challenge(b.req, b.res);
  await assert.rejects(
    () => auth.establish(b.req, b.res, { ...stale, challengeId: challenge.id, privateKeys: [] }),
    error => error instanceof InferenceAuthenticationError && error.status === 400,
  );
  assert.throws(() => new InferenceAuth({ audience: 'https://enbox.pages.dev/path' }), /origin/);
  assert.throws(() => new InferenceAuth({ audience: 'http://external.example' }), /HTTPS/);
});

test('logout invalidates only its session and legacy delegation cookies are ignored', async () => {
  const auth = new InferenceAuth({ audience, secure: true, managementVerifier: allowManagement });
  const a = browser(),
    b = browser();
  const first = await DidJwk.create(),
    second = await DidJwk.create();
  for (const [client, did] of [
    [a, first],
    [b, second],
  ] as const)
    await auth.establish(client.req, client.res, await proof(auth.challenge(client.req, client.res), did));
  const oldCookie = a.cookie;
  auth.logout(a.req, a.res);
  assert.equal(auth.principal({ headers: { cookie: oldCookie } } as Request), undefined);
  assert.equal(auth.principal(b.req), second.uri);
  assert.equal(auth.principal({ headers: { cookie: 'enbox_session=' + 'a'.repeat(64) } } as Request), undefined);
  assert.equal(
    auth.account({ headers: { cookie: oldCookie.replace('enbox_inference_v2=', 'enbox_inference_v1=') } } as Request),
    undefined,
  );
  assert.deepEqual(auth.status(a.req), { authenticated: false });
});

test('usage account attribution survives delegate rotation and cannot swap a signed owner or grant', async () => {
  const auth = new InferenceAuth({ audience, secure: true, managementVerifier: allowManagement });
  const owner = await DidJwk.create(),
    otherOwner = await DidJwk.create();
  const first = await DidJwk.create(),
    second = await DidJwk.create();
  const a = browser(),
    b = browser();
  for (const [client, delegate] of [
    [a, first],
    [b, second],
  ] as const) {
    const association = await syntheticAccountGrant(delegate.uri, { owner, management: true });
    await auth.establish(
      client.req,
      client.res,
      await proof(auth.challenge(client.req, client.res), delegate, association),
    );
    assert.equal(auth.account(client.req), owner.uri);
    assert.equal(auth.principal(client.req), delegate.uri);
  }
  const association = await syntheticAccountGrant(first.uri, { owner, management: true });
  const otherAssociation = await syntheticAccountGrant(first.uri, { owner: otherOwner, management: true });
  const original = await proof(auth.challenge(a.req, a.res), first, association);
  await assert.rejects(
    auth.establish(a.req, a.res, { ...original, ownerDid: otherOwner.uri, grant: otherAssociation.grant }),
    InferenceAuthenticationError,
  );
  assert.equal(
    auth.account(a.req),
    owner.uri,
    'An invalid reassociation must not replace the existing verified account.',
  );
});

test('account sessions expire with their signed grant and logout cannot be undone by asynchronous proof verification', async () => {
  let now = Date.now();
  const auth = new InferenceAuth({ audience, secure: true, now: () => now, managementVerifier: allowManagement });
  const b = browser();
  const delegate = await DidJwk.create();
  const association = await syntheticAccountGrant(delegate.uri, { expiresAt: now + 60000, management: true });
  const result = await auth.establish(b.req, b.res, await proof(auth.challenge(b.req, b.res), delegate, association));
  assert.equal(result.authenticated, true);
  if (result.authenticated) assert.equal(Date.parse(result.expiresAt), now + 60000);
  assert.equal(b.options.maxAge, 60000);
  now += 60000;
  assert.equal(auth.account(b.req), undefined);
  const fresh = await syntheticAccountGrant(delegate.uri, { expiresAt: now + 60000, management: true });
  const signed = await proof(auth.challenge(b.req, b.res), delegate, fresh);
  const verifying = auth.establish(b.req, b.res, signed);
  auth.logout(b.req, b.res);
  await assert.rejects(verifying, /missing or expired/);
  assert.equal(auth.account(b.req), undefined);
  assert.equal(b.cookie, '');
});

test('configured development origins are selected explicitly, never from Host headers', () => {
  const auth = new InferenceAuth({ audience: ['http://localhost:5173', 'http://127.0.0.1:5173'] });
  const b = browser('http://127.0.0.1:5173');
  b.req.headers.host = 'attacker.example';
  assert.equal(auth.challenge(b.req, b.res).audience, 'http://127.0.0.1:5173');
  const native = browser(undefined);
  native.req.headers.origin = undefined;
  assert.equal(auth.challenge(native.req, native.res).audience, 'http://localhost:5173');
});

test('5,000 unauthenticated /api/auth/challenge requests do NOT evict established authenticated sessions or block legitimate sign-in', async () => {
  const auth = new InferenceAuth({
    audience,
    secure: true,
    maxEntries: 100,
    maxPendingChallenges: 1_000,
    managementVerifier: allowManagement,
  });
  const establishedClient = browser();
  const establishedDid = await DidJwk.create();
  const initialChallenge = auth.challenge(establishedClient.req, establishedClient.res);
  const initialSigned = await proof(initialChallenge, establishedDid);
  const established = await auth.establish(establishedClient.req, establishedClient.res, initialSigned);
  assert.equal(established.authenticated, true);

  // Flood 5,000 unauthenticated challenge requests from distinct anonymous callers
  const noopRes = { cookie() {}, clearCookie() {} } as unknown as Response;
  for (let i = 0; i < 5_000; i++) {
    const ch = auth.challenge({ headers: { origin: audience } } as Request, noopRes);
    assert.ok(ch.id && ch.nonce);
  }

  // Established session MUST remain valid via both cookie and Bearer token
  assert.equal(auth.principal(establishedClient.req), establishedDid.uri);
  assert.equal(auth.account(establishedClient.req), initialSigned.ownerDid);
  assert.deepEqual(auth.status(establishedClient.req), {
    authenticated: true,
    principal: establishedDid.uri,
    ownerDid: initialSigned.ownerDid,
    expiresAt: established.expiresAt,
    canManageWorkspace: true,
  });
  const bearerReq = { headers: { origin: audience, authorization: `Bearer ${established.token}` } } as Request;
  assert.equal(auth.principal(bearerReq), establishedDid.uri);

  // A new legitimate user can still sign in cleanly after the challenge flood
  const newcomer = browser();
  const newcomerDid = await DidJwk.create();
  const newcomerChallenge = auth.challenge(newcomer.req, newcomer.res);
  const newcomerEstablished = await auth.establish(
    newcomer.req,
    newcomer.res,
    await proof(newcomerChallenge, newcomerDid),
  );
  assert.equal(newcomerEstablished.authenticated, true);
  assert.equal(auth.principal(newcomer.req), newcomerDid.uri);
});

test('browser uses its managed delegate KMS and attaches Bearer tokens across VITE_API_ORIGIN without cookies or key export', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'enbox-browser-proof-'));
  const fixture = await PlatformAgentTestHarness.setup({
    agentClass: EnboxUserAgent,
    agentStores: 'memory',
    testDataLocation: dir,
  });
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { configurable: true, value: new URL(audience) });
  let enboxApi: Enbox | undefined;
  try {
    clearInferenceSessionToken();
    setApiOriginForTesting();
    await fixture.createAgentDid({ publish: false });
    const identity = await fixture.agent.identity.create({
      didMethod: 'jwk',
      metadata: { name: 'Synthetic browser delegate' },
    });
    enboxApi = new Enbox({
      agent: fixture.agent,
      connectedDid: fixture.agent.agentDid.uri,
      delegateDid: identity.did.uri,
    });
    const association = await syntheticAccountGrant(identity.did.uri, {
      owner: fixture.agent.agentDid,
      management: true,
    });
    await processConnectedGrants({
      agent: fixture.agent as EnboxUserAgent,
      connectedDid: fixture.agent.agentDid.uri,
      delegateDid: identity.did.uri,
      grants: [association.grant],
    });
    const auth = new InferenceAuth({ audience, secure: true, managementVerifier: allowManagement });
    const noopRes = { cookie() {}, clearCookie() {} } as unknown as Response;
    const paths: string[] = [];
    const seenCredentials: (RequestCredentials | undefined)[] = [];
    const seenAuth: (string | undefined)[] = [];
    let unavailable = false;

    setApiOriginForTesting('https://api.briand.app/');
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      paths.push(url);
      seenCredentials.push(init?.credentials);
      const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
      seenAuth.push(authHeader);
      const req = { headers: { origin: audience, ...(authHeader ? { authorization: authHeader } : {}) } } as Request;
      if (url === 'https://api.briand.app/api/status') return Response.json(auth.status(req));
      if (url === 'https://api.briand.app/api/auth/challenge') return Response.json(auth.challenge(req, noopRes));
      if (url === 'https://api.briand.app/api/auth/session') {
        if (unavailable)
          return Response.json(
            { error: 'DWN permission status is unavailable.', code: 'WORKSPACE_DWN_UNAVAILABLE' },
            { status: 503 },
          );
        const sent = JSON.parse(String(init?.body));
        assert.deepEqual(Object.keys(sent).sort(), ['challengeId', 'delegateDid', 'grant', 'ownerDid', 'signature']);
        assert.deepEqual(Object.keys(sent.grant.authorization), ['signature']);
        assert.equal(sent.ownerDid, fixture.agent.agentDid.uri);
        return Response.json(await auth.establish(req, noopRes, sent));
      }
      if (url === 'https://api.briand.app/api/inference') {
        assert.equal(auth.principal(req), identity.did.uri);
        return Response.json({ ok: true });
      }
      if (url === 'https://api.briand.app/api/auth/logout') {
        auth.logout(req, noopRes);
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected endpoint: ${url}`);
    });

    const result = await ensureInferenceSession(enboxApi);
    assert.equal(result.principal, identity.did.uri);
    assert.equal(result.ownerDid, fixture.agent.agentDid.uri);
    const issuedToken = getInferenceSessionToken();
    assert.ok(issuedToken && /^[A-Za-z0-9_-]{43}$/.test(issuedToken));
    assert.deepEqual(paths, [
      'https://api.briand.app/api/status',
      'https://api.briand.app/api/auth/challenge',
      'https://api.briand.app/api/auth/session',
    ]);
    assert.ok(seenCredentials.every(mode => mode === 'omit'));

    paths.length = 0;
    seenAuth.length = 0;
    await ensureInferenceSession(enboxApi);
    assert.equal(paths.length, 0, 'Warm cached session avoids redundant /api/status round-trips.');

    // Within 30s of expiry, ensureInferenceSession re-verifies with Bearer token against /api/status.
    const nearExpiry = t.mock.method(Date, 'now', () => Date.parse(result.expiresAt) - 10_000);
    await ensureInferenceSession(enboxApi);
    nearExpiry.mock.restore();
    assert.deepEqual(paths, ['https://api.briand.app/api/status']);
    assert.deepEqual(seenAuth, [`Bearer ${issuedToken}`]);

    const inferred = await frontendApi<{ ok: boolean }>('/inference', {
      method: 'POST',
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }], memories: [], coordinate: false }),
    });
    assert.equal(inferred.ok, true);

    await frontendApi('/auth/logout', { method: 'POST', body: '{}' });
    assert.equal(getInferenceSessionToken(), undefined);

    // Simultaneous UI polls share a failed sign-in, and later polls wait before
    // retrying. Recovery uses the same managed browser key without a new prompt.
    unavailable = true;
    paths.length = 0;
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => ensureInferenceSession(enboxApi!)));
    assert.ok(attempts.every(item => item.status === 'rejected'));
    assert.ok(
      attempts[0]?.status === 'rejected' &&
        attempts[0].reason instanceof ApiError &&
        attempts[0].reason.code === 'WORKSPACE_DWN_UNAVAILABLE',
    );
    assert.equal(paths.filter(path => path.endsWith('/auth/session')).length, 1);
    for (let i = 0; i < 6; i++) await assert.rejects(ensureInferenceSession(enboxApi), /DWN permission/);
    assert.equal(paths.length, 3, 'No status, challenge or session retry during backoff.');
    const now = Date.now();
    const clock = t.mock.method(Date, 'now', () => now + 31_000);
    unavailable = false;
    assert.equal((await ensureInferenceSession(enboxApi)).authenticated, true);
    assert.equal(paths.filter(path => path.endsWith('/auth/session')).length, 2);
    clock.mock.restore();

    // retrySignInNow() clears the 30s backoff immediately so explicit retries make a real attempt.
    unavailable = true;
    await frontendApi('/auth/logout', { method: 'POST', body: '{}' });
    await assert.rejects(
      ensureInferenceSession(enboxApi),
      error => error instanceof ApiError && error.code === 'WORKSPACE_DWN_UNAVAILABLE',
    );
    const duringBackoffCount = paths.length;
    await assert.rejects(ensureInferenceSession(enboxApi), /DWN permission/);
    assert.equal(paths.length, duringBackoffCount);
    unavailable = false;
    retrySignInNow();
    assert.equal((await ensureInferenceSession(enboxApi)).authenticated, true);
    assert.ok(paths.length > duringBackoffCount);

    await assert.rejects(
      signInferenceChallenge(enboxApi, {
        ...auth.challenge({ headers: { origin: audience } } as Request, noopRes),
        audience: 'https://other.example',
      }),
      /challenge/,
    );

    // A delegate holding only a read-only Assistant grant fails immediately without falling back.
    const readOnlyIdentity = await fixture.agent.identity.create({
      didMethod: 'jwk',
      metadata: { name: 'Read-only delegate' },
    });
    const readOnlyGrant = await syntheticAccountGrant(readOnlyIdentity.did.uri, {
      owner: fixture.agent.agentDid,
      management: false,
    });
    await processConnectedGrants({
      agent: fixture.agent as EnboxUserAgent,
      connectedDid: fixture.agent.agentDid.uri,
      delegateDid: readOnlyIdentity.did.uri,
      grants: [readOnlyGrant.grant],
    });
    const readOnlyEnbox = new Enbox({
      agent: fixture.agent,
      connectedDid: fixture.agent.agentDid.uri,
      delegateDid: readOnlyIdentity.did.uri,
    });
    try {
      await assert.rejects(
        signInferenceChallenge(readOnlyEnbox, auth.challenge({ headers: { origin: audience } } as Request, noopRes)),
        /Renew your wallet access to enable workspace controls\./,
      );
    } finally {
      readOnlyEnbox.close();
    }
  } finally {
    clearInferenceSessionToken();
    setApiOriginForTesting();
    enboxApi?.close();
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else Reflect.deleteProperty(globalThis, 'location');
    await fixture.closeStorage();
    await rm(dir, { recursive: true, force: true });
  }
});
