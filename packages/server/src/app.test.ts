import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CloudCoordinator } from './cloud-coordinator.js';
import { EntitlementLedger } from './entitlement-ledger.js';
import { FleetLedger } from './fleet-ledger.js';
import type { InferenceProvider, InferenceRequest, InferenceResult } from './inference.js';
import { parseCookieHeader, readRawBody } from './internal-http.js';
import { readBoundedBody, readBoundedJson } from './openrouter-http.js';
import { generateResult, inferenceResult } from './test-support/background-workspace-harness.js';
import { createTestAppServer } from './test-support/http-test-harness.js';
import { UsageLedger } from './usage-ledger.js';

const execFileAsync = promisify(execFile);

const usage = { promptTokens: 4, completionTokens: 2, totalTokens: 6 };
const result = (content = 'A browser-owned answer.'): InferenceResult =>
  inferenceResult(content, {
    reasoningDetails: [{ text: 'Provider trace.' }],
    usage,
    generationIds: ['synthetic-generation'],
  });
async function harness(
  options: {
    origin?: string;
    audience?: string | readonly string[];
    production?: boolean;
    secure?: boolean;
    management?: boolean;
    managementRevoked?: () => boolean;
    run?: (input: InferenceRequest) => Promise<InferenceResult>;
  } = {},
) {
  const calls: InferenceRequest[] = [];
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const provider: InferenceProvider = {
    model: 'test-model',
    async run(input) {
      calls.push(input);
      if (options.run) return options.run(input);
      input.onEvent?.({ type: 'delta', content: 'A browser-owned answer.' });
      return result();
    },
    async generate(input) {
      assert.match(input.system, /catalogue a personal memory store/);
      return generateResult('{"memories":[]}', { usage });
    },
  };
  const started = await createTestAppServer({
    inference: provider,
    usageLedger,
    origin: options.origin,
    audience: options.audience,
    production: options.production,
    secure: options.secure,
    management: options.management,
    managementVerifier: async () => !options.managementRevoked?.(),
    oauthMasterKey: options.production ? 'test-production-oauth-master-key-32-bytes!' : undefined,
  });
  const browser = (mode: 'cookie' | 'bearer' = 'cookie', clientOrigin?: string) =>
    started.browser({ mode, ...(clientOrigin ? { origin: clientOrigin } : {}) });
  return {
    ...browser(),
    browser,
    calls,
    app: started.app,
    url: started.baseUrl,
    close: async () => {
      await started.close();
      usageLedger.close();
    },
  };
}

test('auth authenticates browser key possession without wallet delegation or a server data identity', async () => {
  const h = await harness();
  try {
    const initial = await (await h.request('/api/status')).json();
    assert.equal(initial.authenticated, false);
    assert.equal(initial.serverDwnAccess, false);
    assert.equal(initial.storage, 'personal-dwn');
    assert.equal(initial.serverDid, undefined);
    assert.equal((await h.request('/api/usage')).status, 401);
    await h.login();
    const status = await (await h.request('/api/status')).json();
    assert.equal(status.authenticated, true);
    assert.equal(status.principal, h.did);
    assert.equal((await h.request('/api/usage')).status, 200);
    await h.request('/api/auth/logout', {});
    assert.equal((await h.request('/api/usage')).status, 401);
  } finally {
    await h.close();
  }
});

test('direct cross-origin Authorization: Bearer authentication works on /api/status, /api/usage, and /api/auth/logout without cookies', async () => {
  const h = await harness({
    origin: 'https://enbox.id, https://enbox.pages.dev',
    production: true,
    secure: true,
  });
  try {
    const client = h.browser('bearer', 'https://enbox.pages.dev');
    const unauthStatus = await client.request('/api/status', undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(unauthStatus.status, 200);
    assert.equal(unauthStatus.headers.get('access-control-allow-origin'), 'https://enbox.pages.dev');
    assert.equal(unauthStatus.headers.get('vary'), 'Origin');
    assert.equal((await unauthStatus.json()).authenticated, false);

    const token = await client.login();
    assert.ok(token);

    const authedStatus = await client.request('/api/status', undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(authedStatus.status, 200);
    const statusBody = await authedStatus.json();
    assert.equal(statusBody.authenticated, true);
    assert.equal(statusBody.principal, client.did);
    assert.equal('token' in statusBody, false);

    const usageRes = await client.request('/api/usage', undefined, { 'sec-fetch-site': 'cross-site' });
    assert.equal(usageRes.status, 200);
    assert.equal(usageRes.headers.get('access-control-allow-origin'), 'https://enbox.pages.dev');

    const logoutRes = await client.request('/api/auth/logout', {}, { 'sec-fetch-site': 'cross-site' });
    assert.equal(logoutRes.status, 200);
    assert.equal((await (await client.request('/api/status')).json()).authenticated, false);
    assert.equal((await client.request('/api/usage')).status, 401);
  } finally {
    await h.close();
  }
});

test('retired server storage, browser-inference, and fleet routes return 404', async () => {
  const h = await harness();
  try {
    await h.login();
    for (const path of [
      '/api/conversations',
      '/api/memories',
      '/api/protocols',
      '/api/auth/connect',
      '/api/assistant/protocols',
      '/api/inference',
      '/api/inference/turns/t1/results',
      '/api/inference/memory',
      '/api/inference/attachment',
      '/api/fleet/status',
      '/api/fleet/workers',
      '/api/hooks/old-trigger',
    ])
      assert.equal((await h.request(path, {})).status, 404, path);
  } finally {
    await h.close();
  }
});

test('strict CORS allows configured APP_ORIGIN preflight while rejecting wildcard Pages previews and unapproved Origins with 403', async () => {
  const h = await harness({
    origin: 'https://briand.app, https://briand.pages.dev, https://enbox.id',
    production: true,
    secure: true,
  });
  try {
    // Un-origined health check succeeds for infrastructure probes.
    const health = await fetch(h.url + '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('vary'), 'Origin');
    assert.equal(health.headers.get('access-control-allow-origin'), null);
    assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');

    // Approved APP_ORIGIN values pass OPTIONS preflight with 204 and /api/auth/challenge.
    for (const approved of ['https://briand.app', 'https://briand.pages.dev', 'https://enbox.id']) {
      const preflight = await fetch(h.url + '/api/background/jobs', {
        method: 'OPTIONS',
        headers: {
          origin: approved,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'content-type, authorization',
        },
      });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), approved);
      assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      assert.equal(preflight.headers.get('access-control-allow-headers'), 'Content-Type, Authorization, X-Enbox-Owner');
      assert.equal(preflight.headers.get('access-control-max-age'), '600');
      assert.equal(preflight.headers.get('vary'), 'Origin');

      for (const putPath of ['/api/background/memory/dream/schedule', '/api/background/push/preferences']) {
        const putPreflight = await fetch(h.url + putPath, {
          method: 'OPTIONS',
          headers: {
            origin: approved,
            'access-control-request-method': 'PUT',
            'access-control-request-headers': 'content-type, authorization, x-enbox-owner',
          },
        });
        assert.equal(putPreflight.status, 204, putPath);
        assert.equal(putPreflight.headers.get('access-control-allow-origin'), approved);
        assert.ok(
          (putPreflight.headers.get('access-control-allow-methods') ?? '').split(/,\s*/).includes('PUT'),
          `PUT must be allowed in CORS preflight for ${putPath}`,
        );
      }

      const healthCors = await fetch(h.url + '/healthz', { headers: { origin: approved } });
      assert.equal(healthCors.status, 200);
      assert.equal(healthCors.headers.get('access-control-allow-origin'), approved);

      const chal = await fetch(h.url + '/api/auth/challenge', {
        method: 'POST',
        headers: { origin: approved, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(chal.status, 200);
      assert.equal((await chal.json()).audience, approved);
    }

    // Unapproved Origins (including wildcard *.pages.dev previews) are rejected with 403.
    for (const disallowed of [
      'https://preview-42.briand.pages.dev',
      'https://preview-42.enbox.pages.dev',
      'https://evil.example',
      'https://evil-enbox.pages.dev',
      'https://evil-briand.pages.dev',
      'http://preview.briand.pages.dev',
      'http://preview.enbox.pages.dev',
      'http://localhost:5173',
    ]) {
      const badPreflight = await fetch(h.url + '/api/background/jobs', {
        method: 'OPTIONS',
        headers: { origin: disallowed },
      });
      assert.equal(badPreflight.status, 403);
      assert.equal(badPreflight.headers.get('access-control-allow-origin'), null);

      const badStatus = await fetch(h.url + '/api/status', { headers: { origin: disallowed } });
      assert.equal(badStatus.status, 403);
      assert.equal(badStatus.headers.get('access-control-allow-origin'), null);

      const badChallenge = await fetch(h.url + '/api/auth/challenge', {
        method: 'POST',
        headers: { origin: disallowed, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(badChallenge.status, 403);

      const badHealth = await fetch(h.url + '/healthz', { headers: { origin: disallowed } });
      assert.equal(badHealth.status, 403);
    }

    // Cross-site state-changing request with stripped/absent Origin fails closed with 403.
    const strippedOrigin = await fetch(h.url + '/api/auth/challenge', {
      method: 'POST',
      headers: { 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(strippedOrigin.status, 403);
  } finally {
    await h.close();
  }
});

test('pure static Cloudflare Pages verifier removes pages/worker.js and forbids _worker.js and _routes.json', async () => {
  assert.equal(existsSync(resolve('pages/worker.js')), false, 'Legacy Cloudflare Pages proxy worker must not exist.');
  assert.equal(existsSync(resolve('pages')), false, 'Legacy pages/ directory must be removed.');
  const scriptPath = fileURLToPath(new URL('../../../apps/web/scripts/build-pages.mjs', import.meta.url));
  const tempWorkspace = await mkdtemp(join(tmpdir(), 'enbox-static-dist-'));
  const fakeDist = join(tempWorkspace, 'dist');
  try {
    await mkdir(fakeDist, { recursive: true });
    await writeFile(join(fakeDist, 'index.html'), '<!doctype html><title>Enbox</title>');
    await writeFile(join(fakeDist, '_headers'), '/*\n  X-Frame-Options: DENY\n');
    const ok = await execFileAsync(process.execPath, [scriptPath], { cwd: tempWorkspace });
    assert.match(ok.stdout, /pure static frontend/);

    await writeFile(join(fakeDist, '_worker.js'), 'export default {}');
    await assert.rejects(() => execFileAsync(process.execPath, [scriptPath], { cwd: tempWorkspace }), /_worker\.js/);
    await rm(join(fakeDist, '_worker.js'));

    await writeFile(join(fakeDist, '_routes.json'), '{}');
    await assert.rejects(() => execFileAsync(process.execPath, [scriptPath], { cwd: tempWorkspace }), /_routes\.json/);
  } finally {
    await rm(tempWorkspace, { recursive: true, force: true });
  }
});

test('expected-owner headers fence wallet switches and background listings stay clean before session setup', async () => {
  const h = await harness({ management: true });
  try {
    await h.login();
    const status = await (await h.request('/api/status')).json();
    assert.equal(status.backgroundAccess, 'separate-wallet-delegation');
    assert.equal(
      (await h.request('/api/background/jobs', undefined, { 'X-Enbox-Owner': 'did:jwk:another-owner' })).status,
      401,
    );
    const jobs = await h.request('/api/background/jobs', undefined, { 'X-Enbox-Owner': status.ownerDid });
    assert.equal(jobs.status, 200);
    assert.deepEqual((await jobs.json()).jobs, []);
    assert.equal(
      h.app.locals.backgroundWorkspace.coordinator.fleetLedger.getMachine(status.ownerDid),
      undefined,
      'Inspecting jobs does not provision a machine or confer DWN authority.',
    );
    // Just after a wallet connects there is no background session yet: nothing to review, not a sign-in failure.
    for (const [path, key] of [
      ['/api/background/reviews', 'reviews'],
      ['/api/background/receipts', 'receipts'],
    ] as const) {
      const response = await h.request(path, undefined, { 'X-Enbox-Owner': status.ownerDid });
      assert.equal(response.status, 200, path);
      assert.deepEqual(await response.json(), { [key]: [], backgroundConnected: false });
    }
  } finally {
    await h.close();
  }
});

test('open tabs hear about their own job changes over one stream, which ends when the Gateway stops', async () => {
  const h = await harness({ management: true });
  let closed = false;
  try {
    assert.equal(
      (await h.browser().request('/api/background/stream')).status,
      401,
      'the stream needs a signed-in session',
    );
    await h.login();
    const status = await (await h.request('/api/status')).json();
    const stream = await h.request('/api/background/stream');
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const until = async (pattern: RegExp) => {
      const deadline = Date.now() + 3000;
      while (!pattern.test(text)) {
        const next = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error(`No ${pattern} in ${JSON.stringify(text)}`)),
              Math.max(1, deadline - Date.now()),
            ),
          ),
        ]);
        if (next.done) break;
        text += decoder.decode(next.value, { stream: true });
      }
      return pattern.test(text);
    };
    assert.ok(await until(/event: ready\n/));
    // Not yet runnable, so only the queued event is recorded.
    const enqueue = (ownerDid: string) =>
      h.app.locals.coordinator.jobs.enqueue({
        ownerDid,
        kind: 'memory.propose',
        title: 'Propose memory',
        input: {},
        idempotencyKey: crypto.randomUUID(),
        availableAt: Date.now() + 3_600_000,
      });
    enqueue('did:jwk:someone-else');
    const mine = enqueue(status.ownerDid);
    // The event carries the job itself, so the tab updates without asking.
    assert.ok(await until(/event: change\ndata: \{"jobs":\[.*"topic":"jobs"\}/));
    const pushed = JSON.parse(text.split('event: change\ndata: ')[1].split('\n')[0]);
    assert.deepEqual(
      pushed.jobs.map((job: { id: string; status: string }) => [job.id, job.status]),
      [[mine.id, 'queued']],
    );
    assert.equal(text.match(/event: change/g)?.length, 1, "another account's job is not announced here");
    await h.close();
    closed = true;
    assert.equal((await reader.read()).done, true, 'shutdown ends open streams instead of waiting on them');
  } finally {
    if (!closed) await h.close();
  }
});

test('server/app enforces strict script-src self and DENY framing on all routes without preview-iframe relaxation', async () => {
  const h = await harness();
  try {
    for (const path of ['/', '/assets/microapp-preview.html']) {
      const res = await fetch(h.url + path);
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /script-src 'self'(?:;|$)/);
      assert.match(csp, /frame-ancestors 'none'/);
    }
  } finally {
    await h.close();
  }
});

test('serves admin UI static JS/CSS assets from adminHtmlPath directory and 404s missing assets instead of HTML', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'briand-admin-static-'));
  const adminDist = join(root, 'admin-dist');
  const webDist = join(root, 'web-dist');
  mkdirSync(join(adminDist, 'assets'), { recursive: true });
  mkdirSync(join(webDist, 'assets'), { recursive: true });
  writeFileSync(join(adminDist, 'admin.html'), '<!doctype html><title>Admin</title>');
  writeFileSync(join(adminDist, 'assets', 'admin-test.js'), 'console.log("admin");');
  writeFileSync(join(adminDist, 'assets', 'admin-test.css'), 'body{color:#fff}');
  writeFileSync(join(webDist, 'index.html'), '<!doctype html><title>Web</title>');
  writeFileSync(join(webDist, 'assets', 'web-test.js'), 'console.log("web");');

  const started = await createTestAppServer({
    audience: 'https://admin.briand.app',
    secure: false,
    origin: 'https://briand.app',
    production: true,
    oauthMasterKey: 'a'.repeat(32),
    adminHost: 'admin.briand.app',
    adminHtmlPath: join(adminDist, 'admin.html'),
    webDistDir: webDist,
  });
  const base = started.baseUrl;
  try {
    const adminHeaders = { 'x-forwarded-host': 'admin.briand.app' };
    const htmlRes = await fetch(`${base}/`, { headers: adminHeaders });
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') || '', /text\/html/);
    assert.match(await htmlRes.text(), /<title>Admin<\/title>/);

    const jsRes = await fetch(`${base}/assets/admin-test.js`, { headers: adminHeaders });
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get('content-type') || '', /javascript/);
    assert.equal(await jsRes.text(), 'console.log("admin");');

    const cssRes = await fetch(`${base}/assets/admin-test.css`, { headers: adminHeaders });
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
    assert.equal(await cssRes.text(), 'body{color:#fff}');

    // Missing asset must 404 rather than return admin.html as text/html
    const missingRes = await fetch(`${base}/assets/admin-missing.js`, { headers: adminHeaders });
    assert.equal(missingRes.status, 404);
    assert.doesNotMatch(missingRes.headers.get('content-type') || '', /text\/html/);

    // Non-admin host (/admin path) can still load admin assets while keeping web assets primary
    const fallbackJs = await fetch(`${base}/assets/admin-test.js`);
    assert.equal(fallbackJs.status, 200);
    assert.match(fallbackJs.headers.get('content-type') || '', /javascript/);
    const webJs = await fetch(`${base}/assets/web-test.js`);
    assert.equal(webJs.status, 200);
    assert.match(webJs.headers.get('content-type') || '', /javascript/);
  } finally {
    await started.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('createErrorHandler redacts unhandled 500s in production while preserving explicit errors', async () => {
  const { createErrorHandler } = await import('./app/security-middleware.js');
  const { TurnError } = await import('./http-error.js');
  const handler = createErrorHandler([], { production: true });
  const run = (error: unknown) => {
    const out: [number, unknown] = [0, null];
    const res: any = {
      headersSent: false,
      locals: {},
      status: (s: number) => ((out[0] = s), res),
      json: (b: unknown) => ((out[1] = b), res),
    };
    handler(error, { method: 'GET', baseUrl: '' } as any, res, () => {});
    return out;
  };
  const expHttp = Object.assign(new Error('Explicit Http.'), { status: 500, expose: true, code: 'EX_CODE' });
  const raw500 = Object.assign(new Error('SQLITE: secret'), { code: 'ERR_SQLITE' });
  assert.deepEqual(run(raw500), [500, { error: 'Internal server error.' }]);
  assert.deepEqual(run(new TurnError(500, 'Explicit turn.')), [500, { error: 'Explicit turn.' }]);
  assert.deepEqual(run(expHttp), [500, { error: 'Explicit Http.', code: 'EX_CODE' }]);
  assert.deepEqual(run(new TurnError(400, 'Invalid input.')), [400, { error: 'Invalid input.' }]);
});

test('injected adminRouter enforces CORS isolation and case-sensitive routing in production', async () => {
  const { Router } = await import('express');
  const entitlementLedger = new EntitlementLedger({ path: ':memory:', defaultEnforced: false });
  const fleetLedger = new FleetLedger({ path: ':memory:' });
  const usageLedger = new UsageLedger({ path: ':memory:' });
  const coordinator = new CloudCoordinator({ fleetLedger, beforeMachineWake: () => {} });
  const adminRouter = Router();
  adminRouter.get('/overview', (_req, res) => res.json({ ok: true }));

  const started = await createTestAppServer({
    origin: 'https://briand.app,https://briand.pages.dev',
    audience: ['https://briand.app', 'https://briand.pages.dev'],
    publicIssuerUrl: 'https://api.briand.app',
    oauthMasterKey: 'wave1-hardening-test-secret-key-32b',
    production: true,
    secure: false,
    coordinator,
    usageLedger,
    entitlementLedger,
    adminRouter,
    adminOrigins: ['https://admin.example.test'],
  });
  try {
    for (const path of ['/api/admin/overview', '/API/admin/overview']) {
      for (const badOrigin of ['https://preview-abc.briand.pages.dev', 'https://briand.app', 'https://evil.example']) {
        const res = await fetch(`${started.baseUrl}${path}`, { headers: { Origin: badOrigin } });
        assert.equal(res.status, 403, `${path} with ${badOrigin} must be 403`);
      }
    }
    const okRes = await fetch(`${started.baseUrl}/api/admin/overview`, {
      headers: { Origin: 'https://admin.example.test' },
    });
    assert.equal(okRes.status, 200);

    const upperRes = await fetch(`${started.baseUrl}/API/admin/overview`);
    assert.equal(upperRes.status, 404);
    assert.equal(upperRes.headers.get('access-control-allow-origin'), null);
  } finally {
    await started.close();
    await coordinator.close();
    fleetLedger.close();
    usageLedger.close();
    entitlementLedger.close();
  }
});

test('internal HTTP cookie/body helpers and bounded OpenRouter readers enforce prototype, abort, and size limits', async () => {
  const ck = 'a=1; b=hello%20world; a=2; bad=%E0%A4%A; __proto__=evil; constructor=evil; prototype=evil';
  assert.deepEqual(parseCookieHeader(undefined), {});
  assert.deepEqual(parseCookieHeader(ck), { a: '1', b: 'hello world', bad: '%E0%A4%A' });
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);

  const emit = (evs: string[]) => {
    const req: any = new EventEmitter();
    const pr = readRawBody(req, 1024);
    req.emit('data', Buffer.from('hello'));
    for (const e of evs) req.emit(e);
    return pr;
  };
  await assert.rejects(emit(['aborted']), /aborted/i);
  await assert.rejects(emit(['close']), /closed/i);
  assert.equal(Buffer.from(await emit(['end', 'close'])).toString('utf8'), 'hello');

  const lim = { maxBytes: 64 };
  const ac = new AbortController();
  ac.abort(new Error('cancelled'));
  assert.equal(await readBoundedBody(new Response('hi'), lim), 'hi');
  assert.equal(await readBoundedBody(new Response('u'), undefined, lim), 'u');
  assert.deepEqual(await readBoundedJson(Response.json({ ok: true }), lim), { ok: true });
  assert.deepEqual(await readBoundedJson(Response.json({ n: 7 }), undefined, lim), { n: 7 });
  await assert.rejects(readBoundedBody(new Response('x'), ac.signal, lim), /cancelled/);
  await assert.rejects(readBoundedBody(new Response('1234567890'), { maxBytes: 4 }), /exceeded size limit/i);
});
