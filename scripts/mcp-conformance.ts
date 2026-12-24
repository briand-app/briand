import { execFile } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { createApp } from '../packages/server/src/app.js';
import { InferenceAuth } from '../packages/server/src/inference-auth.js';
import { issueTestAccessToken } from '../packages/server/src/test-support/mcp-http-harness.js';
import { OAuthIssuer } from '../packages/server/src/wallet-oauth/oidc-issuer.js';

const execFileAsync = promisify(execFile);

const SERVER_2025_SCENARIOS = [
  'server-initialize',
  'ping',
  'tools-list',
  'resources-list',
  'prompts-list',
  'dns-rebinding-protection',
];

async function runConformance(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const bin = resolve(process.cwd(), 'node_modules/.bin/conformance');
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      maxBuffer: 10 * 1024 * 1024,
      env: process.env,
    });
    return { ok: true, stdout, stderr };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? e.message ?? '' };
  }
}

async function main(): Promise<void> {
  const ownerDid = 'did:example:mcp-conformance-owner';
  const issuer = new OAuthIssuer({ masterKey: 'conformance-master-key-at-least-32-bytes' });
  const app = createApp({
    origin: 'http://127.0.0.1:5173',
    auth: new InferenceAuth({ audience: 'http://127.0.0.1:5173' }),
    oauthIssuer: issuer,
    inference: {
      model: 'conformance-fixture',
      generate: async () => ({
        content: '{}',
        reasoningDetails: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: 'stop',
      }),
      run: async () => {
        throw new Error('Not used in conformance check.');
      },
    },
  });

  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolveListen => server.once('listening', resolveListen));
  const appPort = (server.address() as { port: number }).port;
  const appBaseUrl = `http://127.0.0.1:${appPort}`;

  let token = '';
  // Thin loopback proxy that injects Authorization for the conformance suite
  // while preserving Host, Origin, Accept, MCP-Protocol-Version, etc.
  const proxy = createServer((req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    if (!headers.authorization) {
      headers.authorization = `Bearer ${token}`;
    }
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: appPort,
        path: req.url,
        method: req.method,
        headers,
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on('error', err => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end(String(err));
    });
    req.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await new Promise<void>(resolveListen => proxy.once('listening', resolveListen));
  const proxyPort = (proxy.address() as { port: number }).port;
  const proxyBaseUrl = `http://127.0.0.1:${proxyPort}`;
  const proxyMcpUrl = `${proxyBaseUrl}/mcp`;

  // Issue a real OAuth access token for a standard connector registration bound to proxyMcpUrl.
  const entry = await issuer.connectController.upsertConnectorEntry({
    ownerDid,
    clientId: 'conformance-client',
    displayName: 'MCP Conformance Suite',
    allowedProtocols: [],
    allowedMemoryScopes: ['*'],
    grantedScopes: ['memory:read', 'memory:propose', 'module:read', 'module:prepare', 'session:read'],
  });
  const minted = await issueTestAccessToken(issuer, {
    entry,
    resource: proxyMcpUrl,
  });
  token = minted.access_token;

  let failures = 0;
  try {
    for (const scenario of SERVER_2025_SCENARIOS) {
      const result = await runConformance([
        'server',
        '--url',
        proxyMcpUrl,
        '--spec-version',
        '2025-11-25',
        '--scenario',
        scenario,
      ]);
      const icon = result.ok ? 'PASS' : 'FAIL';
      console.log(`[2025-11-25 ${scenario}] ${icon}`);
      if (!result.ok || process.env.VERBOSE_CONFORMANCE === '1') {
        if (result.stdout.trim()) console.log(result.stdout.trim());
        if (result.stderr.trim()) console.error(result.stderr.trim());
      }
      if (!result.ok) failures += 1;
    }

    const authResult = await runConformance([
      'authorization',
      '--url',
      appBaseUrl,
      '--spec-version',
      '2025-11-25',
      '--scenario',
      'authorization-server-metadata-endpoint',
    ]);
    console.log(`[2025-11-25 authorization-server-metadata-endpoint] ${authResult.ok ? 'PASS' : 'FAIL'}`);
    if (!authResult.ok || process.env.VERBOSE_CONFORMANCE === '1') {
      if (authResult.stdout.trim()) console.log(authResult.stdout.trim());
      if (authResult.stderr.trim()) console.error(authResult.stderr.trim());
    }
    if (!authResult.ok) failures += 1;
  } finally {
    await new Promise<void>(resolveClose => proxy.close(() => resolveClose()));
    proxy.closeAllConnections();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    server.closeAllConnections();
    app.locals.closeInference();
    issuer.close();
  }

  if (failures > 0) {
    console.error(`\nMCP conformance failed: ${failures} scenario(s) failed.`);
    process.exit(1);
  }
  console.log('\nAll MCP conformance scenarios passed with 0 failures.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
