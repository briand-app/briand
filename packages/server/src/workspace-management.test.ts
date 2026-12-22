import assert from 'node:assert/strict';
import test from 'node:test';
import { DwnPermissionGrant } from '@enbox/agent';
import { PermissionsModule, DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';
import { WORKSPACE_PROTOCOL_URI } from '@briand/shared/workspace-protocol';
import { BRIAND_PROTOCOL_URI } from '@briand/shared/briand-protocol';
import { syntheticAccountProof } from '@briand/shared/synthetic-account';
import { InferenceAuth } from './inference-auth.js';
import { createApp } from './app.js';
import { verifyWorkloadGrantProof } from './account-proof.js';
import { WorkspaceManagementVerifier, WorkspacePermissionCheckError } from './workspace-management.js';
import { signInferenceChallenge } from '@briand/web/inference-auth';
import { createBackgroundDwnHarness } from './test-support/background-dwn-harness.js';

test('control APIs require explicit broad workspace-write authority and recheck public revocation without any gateway DWN key', async () => {
  const f = await createBackgroundDwnHarness();
  const previousLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  Object.defineProperty(globalThis, 'location', { value: { origin: 'http://localhost:5173' }, configurable: true });
  const origin = 'http://localhost:5173';
  const auth = new InferenceAuth({ audience: origin });
  const app = createApp({ auth, origin, didResolver: f.harness.agent.did, dwnRpcClient: f.rpc });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const verifier = new WorkspaceManagementVerifier({ rpc: f.rpc, didResolver: f.harness.agent.did });
  try {
    const { enbox } = await f.acquire();
    const delegateDid = enbox.delegateDid!;
    const signer = await (await enbox.agent.did.get({ didUri: delegateDid }))!.getSigner();
    const choose = (module: string, method: string) =>
      f.sessionPayload.delegateGrants.find(message => {
        const grant = DwnPermissionGrant.parse(message);
        return (
          grant.scope.interface === 'Records' &&
          'module' in grant.scope &&
          grant.scope.module === module &&
          grant.scope.method === method
        );
      })!;
    const publicGrant = (message: any) => ({
      recordId: message.recordId,
      contextId: message.contextId,
      descriptor: message.descriptor,
      authorization: { signature: message.authorization.signature },
      encodedData: message.encodedData,
    });
    const management = publicGrant(choose(WORKSPACE_PROTOCOL_URI, 'Write'));
    const read = publicGrant(choose(BRIAND_PROTOCOL_URI, 'Read'));
    const login = async (grant: unknown) => {
      const challenge = await (
        await fetch(base + '/api/auth/challenge', {
          method: 'POST',
          headers: { Origin: origin, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).json();
      const proof =
        grant === management
          ? await signInferenceChallenge(enbox, challenge, true)
          : await syntheticAccountProof(challenge, delegateDid, { ownerDid: f.owner.did.uri, grant }, data =>
              signer.sign({ data }),
            );
      const response = await fetch(base + '/api/auth/session', {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(proof),
      });
      return { status: response.status, body: await response.json() };
    };
    const ownerSigner = await f.owner.did.getSigner();
    for (const restrictions of [{ modulePath: 'receipt' }, { contextId: management.recordId }]) {
      const narrowed = await PermissionsModule.createGrant({
        signer: {
          keyId: ownerSigner.keyId,
          algorithm: ownerSigner.algorithm,
          sign: data => ownerSigner.sign({ data }),
        },
        grantedTo: delegateDid,
        dateExpires: new Date(Date.now() + 60000).toISOString().replace('Z', '000Z'),
        delegated: true,
        scope: {
          interface: DwnInterfaceName.Records,
          method: DwnMethodName.Write,
          module: WORKSPACE_PROTOCOL_URI,
          ...restrictions,
        },
      });
      assert.equal(
        (await login(narrowed.dataEncodedMessage)).status,
        401,
        'Narrow record authority must not become workspace administration.',
      );
    }
    const weak = await login(read);
    assert.equal(weak.status, 200);
    assert.equal(weak.body.canManageWorkspace, undefined);
    for (const path of [
      '/api/background/jobs',
      '/api/background/apps',
      '/api/connectors',
      '/api/background/machine/status',
    ]) {
      const response = await fetch(base + path, {
        headers: { Origin: origin, Authorization: `Bearer ${weak.body.token}` },
      });
      assert.equal(response.status, 403, path);
      assert.equal((await response.json()).code, 'WORKSPACE_MANAGEMENT_REQUIRED');
    }
    const strong = await login(management);
    assert.equal(strong.status, 200);
    assert.equal(strong.body.canManageWorkspace, true);
    assert.equal(
      (
        await fetch(base + '/api/background/jobs', {
          headers: { Origin: origin, Authorization: `Bearer ${strong.body.token}` },
        })
      ).status,
      200,
    );
    const parsed = DwnPermissionGrant.parse(management);
    assert.equal(await verifier.check(f.owner.did.uri, parsed.id), true);
    await f.harness.agent.permissions.createRevocation({ author: f.owner.did.uri, grant: parsed, store: true });
    assert.equal(await verifier.check(f.owner.did.uri, parsed.id), false);
    // Reads may reuse a check for up to a minute; any change is re-checked live.
    const write = await fetch(base + '/api/background/jobs', {
      method: 'POST',
      headers: { Origin: origin, Authorization: `Bearer ${strong.body.token}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(write.status, 401, 'A revoked management capability cannot change background work.');
    assert.equal(
      (
        await fetch(base + '/api/background/jobs', {
          headers: { Origin: origin, Authorization: `Bearer ${strong.body.token}` },
        })
      ).status,
      401,
      'Revocation also ends the session for reads.',
    );
    assert.equal((await login(management)).status, 401, 'A revoked management capability cannot mint another session.');
    await assert.rejects(
      verifyWorkloadGrantProof(read, f.owner.did.uri, delegateDid, [WORKSPACE_PROTOCOL_URI], Date.now(), true, 'Write'),
    );
  } finally {
    if (previousLocation) Object.defineProperty(globalThis, 'location', previousLocation);
    else delete (globalThis as any).location;
    app.locals.closeInference();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await verifier.close();
    await f.close();
  }
});

test('permission lookup failures remain closed and distinguish identity, endpoint and transport problems', async () => {
  const endpoints = ['https://first.dwn.test', 'https://second.dwn.test'];
  let advertised = [...endpoints],
    resolved = true,
    calls = 0;
  let statuses: Array<number | 'unreachable'> = [404, 404];
  const verifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [],
    didResolver: {
      resolve: async () => ({
        didDocument: resolved
          ? {
              id: 'did:example:owner',
              service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: advertised }],
            }
          : undefined,
      }),
    } as any,
    rpc: {
      sendDwnRequest: async ({ dwnUrl }: { dwnUrl: string }) => {
        calls++;
        const code = statuses[endpoints.indexOf(dwnUrl)];
        if (code === 'unreachable') throw new Error('Transport details must not reach the client');
        return { status: { code } };
      },
    } as any,
  });
  try {
    assert.equal(
      await verifier.check('did:example:owner', 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      true,
    );
    statuses = [404, 'unreachable'];
    await assert.rejects(
      verifier.check('did:example:owner', 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      error =>
        error instanceof WorkspacePermissionCheckError &&
        error.code === 'WORKSPACE_DWN_UNAVAILABLE' &&
        JSON.stringify(error.endpointStatuses) === '[404,"unreachable"]',
    );
    statuses = [200, 'unreachable'];
    assert.equal(
      await verifier.check('did:example:owner', 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      false,
      'A known revocation must win even if another endpoint is down.',
    );
    advertised = ['https://username:password@invalid.dwn.test'];
    const before = calls;
    await assert.rejects(
      verifier.check('did:example:owner', 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      error => error instanceof WorkspacePermissionCheckError && error.code === 'WORKSPACE_DWN_INVALID',
    );
    assert.equal(calls, before, 'Never contact an endpoint containing credentials.');
    resolved = false;
    await assert.rejects(
      verifier.check('did:example:owner', 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      error => error instanceof WorkspacePermissionCheckError && error.code === 'WORKSPACE_IDENTITY_UNAVAILABLE',
    );
  } finally {
    await verifier.close();
  }
});

test('an identity without DWN services checks only the configured default, without failing over on an outage', async () => {
  const calls: string[] = [];
  let available = true,
    revoked = false;
  const primary = 'https://primary.dwn.test';
  const verifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [],
    defaultDwnEndpoints: [primary, 'https://unused.dwn.test'],
    didResolver: { resolve: async () => ({ didDocument: { id: 'did:jwk:synthetic', verificationMethod: [] } }) } as any,
    rpc: {
      sendDwnRequest: async ({ dwnUrl }: { dwnUrl: string }) => {
        calls.push(dwnUrl);
        if (!available || dwnUrl !== primary) throw new Error('Unavailable data server');
        return { status: { code: revoked ? 200 : 404 } };
      },
    } as any,
  });
  try {
    const grant = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    assert.equal(await verifier.check('did:jwk:synthetic', grant), true);
    assert.deepEqual(calls, [primary], 'An unused discovery fallback must not block a JWK identity.');
    revoked = true;
    assert.equal(await verifier.check('did:jwk:synthetic', grant), false);
    available = false;
    await assert.rejects(
      verifier.check('did:jwk:synthetic', grant),
      error => error instanceof WorkspacePermissionCheckError && error.code === 'WORKSPACE_DWN_UNAVAILABLE',
    );
    assert.ok(
      calls.every(endpoint => endpoint === primary),
      'An unreachable default must never silently switch revocation authority.',
    );
  } finally {
    await verifier.close();
  }
});

test('retries transient DID resolution and DWN read errors once-to-twice, but never retries invalid DWN URLs or confirmed revocations', async () => {
  const grant = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

  // 1. Transient DID resolution failure on attempt 1 -> valid DID doc on attempt 2 succeeds.
  let resolveAttempt = 0;
  const didRetryVerifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [10, 20],
    didResolver: {
      resolve: async () => {
        resolveAttempt++;
        if (resolveAttempt === 1) return { didDocument: undefined };
        return {
          didDocument: {
            id: 'did:dht:new-user',
            service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: 'https://dwn.test' }],
          },
        };
      },
    } as any,
    rpc: { sendDwnRequest: async () => ({ status: { code: 404 } }) } as any,
  });
  try {
    assert.equal(await didRetryVerifier.check('did:dht:new-user', grant), true);
    assert.equal(resolveAttempt, 2);
  } finally {
    await didRetryVerifier.close();
  }

  // 2. Transient DWN error on attempt 1 -> 404 on attempt 2 succeeds.
  let rpcAttempt = 0;
  const dwnRetryVerifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [10, 20],
    didResolver: {
      resolve: async () => ({
        didDocument: {
          id: 'did:dht:user2',
          service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: 'https://dwn.test' }],
        },
      }),
    } as any,
    rpc: {
      sendDwnRequest: async () => {
        rpcAttempt++;
        if (rpcAttempt === 1) throw new Error('Transient DWN socket error');
        return { status: { code: 404 } };
      },
    } as any,
  });
  try {
    assert.equal(await dwnRetryVerifier.check('did:dht:user2', grant), true);
    assert.equal(rpcAttempt, 2);
  } finally {
    await dwnRetryVerifier.close();
  }

  // 3. Permanent WORKSPACE_DWN_INVALID fails immediately without retrying; confirmed 200 revocation returns false without retrying.
  let invalidResolveCalls = 0;
  let invalidRpcCalls = 0;
  const invalidVerifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [10, 20],
    didResolver: {
      resolve: async () => {
        invalidResolveCalls++;
        return {
          didDocument: {
            id: 'did:dht:bad-url',
            service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: 'https://user:pass@bad.dwn.test' }],
          },
        };
      },
    } as any,
    rpc: {
      sendDwnRequest: async () => {
        invalidRpcCalls++;
        return { status: { code: 404 } };
      },
    } as any,
  });
  try {
    await assert.rejects(
      invalidVerifier.check('did:dht:bad-url', grant),
      error => error instanceof WorkspacePermissionCheckError && error.code === 'WORKSPACE_DWN_INVALID',
    );
    assert.equal(invalidResolveCalls, 1);
    assert.equal(invalidRpcCalls, 0);
  } finally {
    await invalidVerifier.close();
  }

  let revokedRpcCalls = 0;
  const revokedVerifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [10, 20],
    didResolver: {
      resolve: async () => ({
        didDocument: {
          id: 'did:dht:revoked',
          service: [{ id: '#dwn', type: 'DecentralizedWebNode', serviceEndpoint: 'https://dwn.test' }],
        },
      }),
    } as any,
    rpc: {
      sendDwnRequest: async () => {
        revokedRpcCalls++;
        return { status: { code: 200 } };
      },
    } as any,
  });
  try {
    assert.equal(await revokedVerifier.check('did:dht:revoked', grant), false);
    assert.equal(revokedRpcCalls, 1);
  } finally {
    await revokedVerifier.close();
  }

  // 4. All DWN endpoints confirming inactive or suspended tenant fail immediately with WORKSPACE_TENANT_INACTIVE (no retries).
  let inactiveCalls = 0;
  const inactiveVerifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [10, 20],
    didResolver: {
      resolve: async () => ({
        didDocument: {
          id: 'did:dht:inactive',
          service: [
            {
              id: '#dwn',
              type: 'DecentralizedWebNode',
              serviceEndpoint: ['https://east.dwn.test', 'https://west.dwn.test'],
            },
          ],
        },
      }),
    } as any,
    rpc: {
      sendDwnRequest: async () => {
        inactiveCalls++;
        return { status: { code: 401, detail: 'DID did:dht:inactive is not an active tenant.' } };
      },
    } as any,
  });
  try {
    await assert.rejects(
      inactiveVerifier.check('did:dht:inactive', grant),
      error => error instanceof WorkspacePermissionCheckError && error.code === 'WORKSPACE_TENANT_INACTIVE',
    );
    assert.equal(inactiveCalls, 2, 'Expected a single attempt across both DWN endpoints with zero retries.');
  } finally {
    await inactiveVerifier.close();
  }

  // 5. Partial tenant-inactive + unreachable endpoint stays closed as WORKSPACE_DWN_UNAVAILABLE after retries.
  let mixedCalls = 0;
  const mixedVerifier = new WorkspaceManagementVerifier({
    retryDelaysMs: [10],
    didResolver: {
      resolve: async () => ({
        didDocument: {
          id: 'did:dht:mixed',
          service: [
            {
              id: '#dwn',
              type: 'DecentralizedWebNode',
              serviceEndpoint: ['https://east.dwn.test', 'https://west.dwn.test'],
            },
          ],
        },
      }),
    } as any,
    rpc: {
      sendDwnRequest: async ({ dwnUrl }: { dwnUrl: string }) => {
        mixedCalls++;
        if (dwnUrl === 'https://east.dwn.test') {
          return { status: { code: 401, detail: 'DID did:dht:mixed is not an active tenant.' } };
        }
        throw new Error('Transient timeout');
      },
    } as any,
  });
  try {
    await assert.rejects(
      mixedVerifier.check('did:dht:mixed', grant),
      error => error instanceof WorkspacePermissionCheckError && error.code === 'WORKSPACE_DWN_UNAVAILABLE',
    );
    assert.equal(mixedCalls, 4, 'Expected 2 endpoints x 2 attempts when one endpoint is unreachable.');
  } finally {
    await mixedVerifier.close();
  }
});
