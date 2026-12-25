import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import type { BearerDid } from '@enbox/dids';
import { syntheticAccountGrant, syntheticAccountProof } from '@briand/shared/synthetic-account';
import { createApp, type AppOptions } from '../app.js';
import { InferenceAuth } from '../inference-auth.js';

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export async function startHttpServer(app: Express): Promise<{
  server: Server;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    server,
    baseUrl,
    close: async () => {
      app.locals.closeInference?.();
      await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
    },
  };
}

interface TestBrowserClientOptions {
  origin?: string;
  mode?: 'cookie' | 'bearer';
  owner?: BearerDid;
  management?: boolean;
  timeoutMs?: number;
}

function createTestBrowserClient(baseUrl: string, options: TestBrowserClientOptions = {}) {
  const clientOrigin = options.origin ?? 'http://localhost:5173';
  const mode = options.mode ?? 'cookie';
  let cookie = '';
  let bearerToken = '';
  const keys = generateKeyPairSync('ed25519');
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  const did = `did:jwk:${Buffer.from(JSON.stringify(publicJwk)).toString('base64url')}`;
  const associationPromise = syntheticAccountGrant(did, {
    ...(options.owner ? { owner: options.owner } : {}),
    management: options.management ?? true,
  });

  const request = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(baseUrl + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        origin: clientOrigin,
        'content-type': 'application/json',
        ...(mode === 'cookie' && cookie ? { cookie } : {}),
        ...(mode === 'bearer' && bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(options.timeoutMs ? { signal: AbortSignal.timeout(options.timeoutMs) } : {}),
    });
    if (mode === 'cookie') {
      const set = response.headers.getSetCookie().find(value => value.startsWith('enbox_inference_v2='));
      if (set) cookie = set.split(';')[0]!;
    }
    return response;
  };

  const login = async () => {
    const association = await associationPromise;
    const chalRes = await request('/api/auth/challenge', {});
    assert.equal(chalRes.status, 200);
    const chalCookie = (chalRes.headers.get('set-cookie') || '').split(';')[0];
    const challenge = await chalRes.json();
    const proof = await syntheticAccountProof(challenge, did, association, async data =>
      sign(null, data, keys.privateKey),
    );
    const response = await request('/api/auth/session', proof, chalCookie ? { cookie: chalCookie } : {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as { principal: string; ownerDid: string; token: string };
    assert.equal(body.principal, did);
    assert.match(body.token, /^[A-Za-z0-9_-]{43}$/);
    if (mode === 'bearer') bearerToken = body.token;
    return body.token;
  };

  return {
    did,
    request,
    login,
    getAccount: () => associationPromise,
  };
}

export async function mintBrowserToken(
  baseUrl: string,
  options: { origin?: string; owner?: BearerDid; management?: boolean } = {},
): Promise<{ ownerDid: string; token: string; delegateDid: string }> {
  const client = createTestBrowserClient(baseUrl, {
    origin: options.origin ?? 'http://127.0.0.1:5173',
    mode: 'bearer',
    owner: options.owner,
    management: options.management,
  });
  const token = await client.login();
  const { ownerDid } = await client.getAccount();
  return { ownerDid, token, delegateDid: client.did };
}

export interface TestAppServerOptions extends Omit<AppOptions, 'auth'> {
  auth?: InferenceAuth;
  audience?: string | readonly string[];
  secure?: boolean;
  management?: boolean;
  managementVerifier?: ConstructorParameters<typeof InferenceAuth>[0]['managementVerifier'];
  timeoutMs?: number;
}

export async function createTestAppServer(options: TestAppServerOptions = {}) {
  const defaultOrigin = options.origin ?? 'http://localhost:5173';
  const primaryOrigin = defaultOrigin.split(',')[0]!.trim();
  const auth =
    options.auth ??
    new InferenceAuth({
      audience: options.audience ?? defaultOrigin,
      secure: options.secure ?? options.production ?? false,
      managementVerifier: options.managementVerifier ?? (async () => true),
    });
  const {
    auth: _auth,
    audience: _audience,
    secure: _secure,
    management,
    managementVerifier: _mv,
    timeoutMs,
    ...appOptions
  } = options;
  const app = createApp({
    ...appOptions,
    auth,
    origin: defaultOrigin,
  });
  const started = await startHttpServer(app);
  const browser = (opts: TestBrowserClientOptions = {}) =>
    createTestBrowserClient(started.baseUrl, {
      origin: primaryOrigin,
      management,
      timeoutMs,
      ...opts,
    });
  return {
    app,
    auth,
    server: started.server,
    baseUrl: started.baseUrl,
    browser,
    close: started.close,
  };
}
